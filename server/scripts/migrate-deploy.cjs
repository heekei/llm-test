const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { spawnSync } = require('node:child_process');
const { createClient } = require('@libsql/client');

const server = path.resolve(__dirname, '..');
const migrationsDir = path.join(server, 'prisma/migrations');
const restoreMigration = '20261127010000_restore_agent_columns';
const requiredHistory = [
  '20260608101816_init',
  '20260609034420_add_default_targets',
  '20260609044930_add_ai_scores',
  '20260609060000_add_thinking_fields',
  '20260609070000_add_thinking_output',
  '20260611000000_add_attachments',
];
const columns = {
  Task: {
    mode: "TEXT NOT NULL DEFAULT 'simple'",
    tools: 'TEXT',
    maxIterations: 'INTEGER',
    agentTimeoutSec: 'INTEGER',
    dockerImage: 'TEXT',
  },
  TaskRun: { agentTrace: 'TEXT', agentStats: 'TEXT', sandboxId: 'TEXT' },
};

function fail(message) {
  throw new Error(`${message}。请停止服务、备份数据库并检查 migration 历史和字段定义；不要重置数据库或手动标记迁移。`);
}

function prisma(args, url) {
  const result = spawnSync(process.execPath, [require.resolve('prisma/build/index.js'), ...args], {
    cwd: server,
    env: { ...process.env, DATABASE_URL: url, DOTENV_CONFIG_PATH: os.devNull },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Prisma 命令失败（退出码 ${result.status}）`);
}

function deployEarlierMigrations(names, url) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-prisma-migrations-'));
  try {
    const target = path.join(temporary, 'migrations');
    fs.mkdirSync(target);
    fs.copyFileSync(path.join(migrationsDir, 'migration_lock.toml'), path.join(target, 'migration_lock.toml'));
    for (const name of names.filter((item) => item < restoreMigration)) {
      const directory = path.join(target, name);
      fs.mkdirSync(directory);
      fs.copyFileSync(path.join(migrationsDir, name, 'migration.sql'), path.join(directory, 'migration.sql'));
    }
    const config = path.join(temporary, 'prisma.config.ts');
    fs.writeFileSync(config, `export default { schema: ${JSON.stringify(path.join(server, 'prisma/schema.prisma'))}, migrations: { path: ${JSON.stringify(target)} }, datasource: { url: process.env.DATABASE_URL } };\n`);
    prisma(['migrate', 'deploy', '--config', config], url);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

async function validateColumns(client) {
  const missing = [];
  for (const [table, definitions] of Object.entries(columns)) {
    const tableSql = (await client.execute({ sql: "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", args: [table] })).rows[0]?.sql;
    if (tableSql && /\bCHECK\s*\(/i.test(tableSql)) fail(`${table} 表含额外 CHECK constraint`);
    const triggers = (await client.execute({ sql: "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?", args: [table] })).rows;
    if (triggers.length) fail(`${table} 表含 trigger，无法安全验证字段行为`);
    const foreignKeys = (await client.execute(`PRAGMA foreign_key_list("${table}")`)).rows;
    if (foreignKeys.some((key) => Object.keys(definitions).some((name) => name.toLowerCase() === key.from.toLowerCase()))) {
      fail(`${table} 的 Agent 字段含额外外键 constraint`);
    }
    const indexes = (await client.execute(`PRAGMA index_list("${table}")`)).rows;
    for (const index of indexes.filter((item) => item.unique)) {
      const indexColumns = (await client.execute({ sql: 'SELECT * FROM pragma_index_info(?)', args: [index.name] })).rows;
      if (indexColumns.some((item) => !item.name || Object.keys(definitions).some((name) => name.toLowerCase() === item.name.toLowerCase()))) {
        fail(`${table} 的 Agent 字段含额外唯一 constraint`);
      }
    }
    const rows = (await client.execute(`PRAGMA table_xinfo("${table}")`)).rows;
    if (!rows.length) fail(`缺少 ${table} 表`);
    for (const [name, definition] of Object.entries(definitions)) {
      const column = rows.find((row) => row.name.toLowerCase() === name.toLowerCase());
      if (!column) {
        missing.push({ table, name, definition });
        continue;
      }
      const isMode = table === 'Task' && name === 'mode';
      const valid = column.name === name && column.type.toUpperCase() === (definition.startsWith('INTEGER') ? 'INTEGER' : 'TEXT') &&
        column.notnull === (isMode ? 1 : 0) && column.dflt_value === (isMode ? "'simple'" : null) &&
        column.pk === 0 && column.hidden === 0;
      if (!valid) fail(`${table}.${name} 字段定义不兼容（conflict）`);
    }
  }
  return missing;
}

async function main() {
  if (process.argv.length !== 2) fail('此命令不接受参数');
  const url = process.env.DATABASE_URL;
  if (!url || !url.startsWith('file:/') || url.startsWith('file://') || url.includes('?') || url.includes('#')) {
    fail('DATABASE_URL 必须显式指定本地绝对路径，例如 file:/absolute/path/database.db');
  }
  if (/[%\\\x00-\x1f\x7f-\x9f]/u.test(url) || url.endsWith(' ') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(url)) {
    fail('DATABASE_URL 含不安全的转义、控制字符或路径片段；请使用未经编码的绝对路径，含空格时用 shell 引号包裹');
  }
  const database = fileURLToPath(url);
  if (!path.isAbsolute(database)) fail('DATABASE_URL 必须是绝对路径');

  const migrationFiles = new Map();
  for (const name of fs.readdirSync(migrationsDir)) {
    const file = path.join(migrationsDir, name, 'migration.sql');
    if (fs.existsSync(file)) migrationFiles.set(name, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  }
  if (!migrationFiles.has(restoreMigration)) fail(`缺少 ${restoreMigration} migration 文件`);
  const expectedSql = Object.entries(columns).flatMap(([table, definitions]) =>
    Object.entries(definitions).map(([name, definition]) => `ALTER TABLE "${table}" ADD COLUMN "${name}" ${definition};`),
  ).join('\n');
  const actualSql = fs.readFileSync(path.join(migrationsDir, restoreMigration, 'migration.sql'), 'utf8').replace(/\r\n/g, '\n').trim();
  if (actualSql !== expectedSql) fail(`${restoreMigration} migration 内容与预检定义不一致`);
  if (!fs.existsSync(database)) {
    prisma(['migrate', 'deploy'], url);
    return;
  }

  const client = createClient({ url });
  let needsResolve = false;
  try {
    const tables = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows.map((row) => row.name);
    if (!tables.length) {
      client.close();
      prisma(['migrate', 'deploy'], url);
      return;
    }
    if (!tables.includes('_prisma_migrations')) fail('非空数据库缺少 Prisma migration 历史');
    const history = (await client.execute('SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations')).rows;
    const applied = new Set();
    for (const row of history) {
      if (!row.finished_at || row.rolled_back_at || applied.has(row.migration_name)) fail(`migration 历史不完整或重复：${row.migration_name}`);
      if (migrationFiles.get(row.migration_name) !== row.checksum) fail(`migration 历史缺失或 checksum 不匹配：${row.migration_name}`);
      applied.add(row.migration_name);
    }
    for (const name of requiredHistory) if (!applied.has(name)) fail(`缺少必要的历史 migration：${name}`);
    let gap = false;
    for (const name of [...migrationFiles.keys()].sort()) {
      if (!applied.has(name)) gap = true;
      else if (gap) fail(`migration 历史存在缺口：${name} 之前有未应用的迁移`);
    }
    if ([...applied].some((name) => name > restoreMigration) && !applied.has(restoreMigration)) {
      fail('存在较新的 migration，但 Agent 字段迁移未记录');
    }
    const missing = await validateColumns(client);
    if (applied.has(restoreMigration) && missing.length) fail('Agent 字段 migration 已记录，但字段缺失');
    const total = Object.values(columns).reduce((count, table) => count + Object.keys(table).length, 0);
    if (!applied.has(restoreMigration) && missing.length < total) {
      if ([...migrationFiles.keys()].some((name) => name < restoreMigration && !applied.has(name))) {
        deployEarlierMigrations([...migrationFiles.keys()], url);
      }
      if (missing.length) {
        const tx = await client.transaction('write');
        try {
          for (const column of missing) await tx.execute(`ALTER TABLE "${column.table}" ADD COLUMN "${column.name}" ${column.definition}`);
          if ((await validateColumns(tx)).length) fail('补齐后仍有 Agent 字段缺失');
          await tx.commit();
        } finally {
          tx.close();
        }
      }
      needsResolve = true;
    }
  } finally {
    client.close();
  }
  if (needsResolve) prisma(['migrate', 'resolve', '--applied', restoreMigration], url);
  prisma(['migrate', 'deploy'], url);
}

main().catch((error) => {
  console.error(`数据库升级已停止：${error.message}`);
  process.exitCode = 1;
});
