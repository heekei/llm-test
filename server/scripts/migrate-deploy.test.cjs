const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createClient } = require('@libsql/client');

const root = path.resolve(__dirname, '../..');
const prisma = path.join(root, 'node_modules/.bin/prisma');
let script;
const migration = '20261127010000_restore_agent_columns';
const expected = {
  Task: ['mode', 'tools', 'maxIterations', 'agentTimeoutSec', 'dockerImage'],
  TaskRun: ['agentTrace', 'agentStats', 'sandboxId'],
};
let temp;
let fixture;
let config;

function command(binary, args, database) {
  return spawnSync(binary, args, {
    cwd: temp,
    env: { ...process.env, DATABASE_URL: `file:${database}` },
    encoding: 'utf8',
  });
}

function run(database) {
  return command(process.execPath, [script], database);
}

async function query(database, sql) {
  const client = createClient({ url: `file:${database}` });
  try {
    return (await client.execute(sql)).rows;
  } finally {
    client.close();
  }
}

function clone(name) {
  const database = path.join(temp, `${name}.db`);
  fs.copyFileSync(fixture, database);
  return database;
}

function successful(result) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

async function assertColumns(database) {
  for (const [table, names] of Object.entries(expected)) {
    const columns = await query(database, `PRAGMA table_info("${table}")`);
    for (const name of names) {
      const column = columns.find((item) => item.name === name);
      assert.ok(column, `${table}.${name} missing`);
      assert.equal(column.type, ['maxIterations', 'agentTimeoutSec'].includes(name) ? 'INTEGER' : 'TEXT');
      assert.equal(column.notnull, name === 'mode' ? 1 : 0);
      assert.equal(column.dflt_value, name === 'mode' ? "'simple'" : null);
    }
  }
}

before(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-migrate-test-'));
  const source = path.join(root, 'server/prisma');
  const full = path.join(temp, 'server/prisma');
  const old = path.join(temp, 'old');
  fs.mkdirSync(path.join(temp, 'server/scripts'), { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir');
  script = path.join(temp, 'server/scripts/migrate-deploy.cjs');
  fs.copyFileSync(path.join(__dirname, 'migrate-deploy.cjs'), script);
  const copyPrisma = (destination, include) => {
    const sourceMigrations = path.join(source, 'migrations');
    const targetMigrations = path.join(destination, 'migrations');
    fs.mkdirSync(targetMigrations, { recursive: true });
    fs.copyFileSync(path.join(source, 'schema.prisma'), path.join(destination, 'schema.prisma'));
    fs.copyFileSync(path.join(sourceMigrations, 'migration_lock.toml'), path.join(targetMigrations, 'migration_lock.toml'));
    for (const entry of fs.readdirSync(sourceMigrations, { withFileTypes: true })) {
      if (!entry.isDirectory() || !include(entry.name)) continue;
      const directory = path.join(targetMigrations, entry.name);
      fs.mkdirSync(directory);
      fs.copyFileSync(path.join(sourceMigrations, entry.name, 'migration.sql'), path.join(directory, 'migration.sql'));
    }
  };
  copyPrisma(full, () => true);
  copyPrisma(old, (name) => name < '20261127000000');
  const makeConfig = (name, base) => {
    const file = path.join(temp, `${name}.config.ts`);
    fs.writeFileSync(file, `export default { schema: ${JSON.stringify(path.join(base, 'schema.prisma'))}, migrations: { path: ${JSON.stringify(path.join(base, 'migrations'))} }, datasource: { url: process.env.DATABASE_URL } };\n`);
    return file;
  };
  const oldConfig = makeConfig('old', old);
  config = path.join(temp, 'server/prisma.config.ts');
  fs.writeFileSync(config, `export default { schema: ${JSON.stringify(path.join(full, 'schema.prisma'))}, migrations: { path: ${JSON.stringify(path.join(full, 'migrations'))} }, datasource: { url: process.env.DATABASE_URL } };\n`);
  fixture = path.join(temp, 'fixture.db');
  successful(command(prisma, ['migrate', 'deploy', '--config', oldConfig], fixture));
  await query(fixture, `INSERT INTO "Task" ("id", "title", "prompt", "updatedAt") VALUES ('task', 'original', 'prompt', CURRENT_TIMESTAMP)`);
  await query(fixture, `INSERT INTO "TaskRun" ("id", "taskId", "modelId", "output") VALUES ('run', 'task', 'model', 'answer')`);
});

after(() => { if (temp) fs.rmSync(temp, { recursive: true, force: true }); });

test('ambiguous database URLs are rejected without creating or modifying either file', async () => {
  for (const existing of [false, true]) {
    const suffix = existing ? 'existing' : 'absent';
    const encoded = path.join(temp, `encoded%20${suffix}.db`);
    const decoded = path.join(temp, `encoded ${suffix}.db`);
    if (existing) {
      fs.copyFileSync(fixture, encoded);
      fs.copyFileSync(fixture, decoded);
    }
    const before = existing ? [fs.readFileSync(encoded), fs.readFileSync(decoded)] : null;
    const result = run(encoded);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DATABASE_URL/);
    if (existing) {
      assert.deepEqual(fs.readFileSync(encoded), before[0]);
      assert.deepEqual(fs.readFileSync(decoded), before[1]);
    } else {
      assert.equal(fs.existsSync(encoded), false);
      assert.equal(fs.existsSync(decoded), false);
    }
  }
  for (const name of ['control\nname.db', 'back\\slash.db', 'trailing.db ', 'nested/../dot.db']) {
    const database = `${temp}/${name}`;
    const result = run(database);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DATABASE_URL/);
    assert.equal(fs.existsSync(database), false);
  }
});

test('a database URL with an unencoded space uses the intended file', async () => {
  const database = path.join(temp, 'ordinary space.db');
  successful(run(database));
  await assertColumns(database);
  assert.equal(fs.existsSync(path.join(temp, 'ordinary%20space.db')), false);
});

test('unexpected arguments are rejected before modifying a partial database', async () => {
  const database = clone('bad-arguments');
  await query(database, `ALTER TABLE "Task" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'simple'`);
  const result = command(process.execPath, [script, '--unexpected'], database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /参数/);
  assert.ok(!(await query(database, 'PRAGMA table_info("Task")')).some((column) => column.name === 'tools'));
});

test('Prisma subprocess does not load a local dotenv file', async () => {
  const database = clone('dotenv');
  const configText = fs.readFileSync(config, 'utf8');
  const envFile = path.join(temp, 'server/.env');
  try {
    fs.writeFileSync(envFile, 'PRISMA_DOTENV_SENTINEL=loaded\n');
    fs.writeFileSync(config, `import 'dotenv/config';\nif (process.env.PRISMA_DOTENV_SENTINEL) throw new Error('unexpected dotenv load');\n${configText}`);
    successful(run(database));
  } finally {
    fs.writeFileSync(config, configText);
    fs.rmSync(envFile, { force: true });
  }
});

test('a gap immediately before the restore migration is rejected without writes', async () => {
  const database = clone('history-gap-restore');
  successful(run(database));
  await query(database, `DELETE FROM _prisma_migrations WHERE migration_name >= '20261127020000' OR migration_name = '20261127000000_add_blind_reviews'`);
  const before = (await query(database, 'SELECT count(*) AS n FROM _prisma_migrations'))[0].n;
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /migration/i);
  assert.equal((await query(database, 'SELECT count(*) AS n FROM _prisma_migrations'))[0].n, before);
});

test('fresh migrate deploy creates all agent columns', async () => {
  const database = path.join(temp, 'fresh.db');
  successful(command(prisma, ['migrate', 'deploy', '--config', config], database));
  await assertColumns(database);
});

test('safe deploy initializes a new or empty local database', async () => {
  for (const name of ['new', 'empty']) {
    const database = path.join(temp, `${name}.db`);
    if (name === 'empty') await query(database, 'PRAGMA user_version');
    successful(run(database));
    await assertColumns(database);
  }
});

test('legacy database without columns deploys and keeps data; repeated run succeeds', async () => {
  const database = clone('none');
  successful(run(database));
  successful(run(database));
  await assertColumns(database);
  assert.equal((await query(database, 'SELECT mode FROM "Task" WHERE id = \'task\''))[0].mode, 'simple');
  assert.equal((await query(database, `SELECT inputSnapshot FROM "TaskRun" WHERE id = 'run'`))[0].inputSnapshot, null);
  assert.equal((await query(database, 'SELECT output FROM "TaskRun" WHERE id = \'run\''))[0].output, 'answer');
});

test('partial compatible columns are completed without changing existing values', async () => {
  const database = clone('partial');
  await query(database, `ALTER TABLE "Task" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'simple'`);
  await query(database, 'ALTER TABLE "TaskRun" ADD COLUMN "agentTrace" TEXT');
  await query(database, `UPDATE "Task" SET mode = 'agentic' WHERE id = 'task'`);
  await query(database, `UPDATE "TaskRun" SET agentTrace = 'trace' WHERE id = 'run'`);
  successful(run(database));
  successful(run(database));
  await assertColumns(database);
  assert.equal((await query(database, 'SELECT mode FROM "Task" WHERE id = \'task\''))[0].mode, 'agentic');
  assert.equal((await query(database, 'SELECT agentTrace FROM "TaskRun" WHERE id = \'run\''))[0].agentTrace, 'trace');
  assert.equal((await query(database, `SELECT count(*) AS n FROM _prisma_migrations WHERE migration_name = '${migration}' AND finished_at IS NOT NULL`))[0].n, 1);
});

test('all existing compatible columns preserve values', async () => {
  const database = clone('all');
  for (const statement of [
    `ALTER TABLE "Task" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'simple'`,
    'ALTER TABLE "Task" ADD COLUMN "tools" TEXT',
    'ALTER TABLE "Task" ADD COLUMN "maxIterations" INTEGER',
    'ALTER TABLE "Task" ADD COLUMN "agentTimeoutSec" INTEGER',
    'ALTER TABLE "Task" ADD COLUMN "dockerImage" TEXT',
    'ALTER TABLE "TaskRun" ADD COLUMN "agentTrace" TEXT',
    'ALTER TABLE "TaskRun" ADD COLUMN "agentStats" TEXT',
    'ALTER TABLE "TaskRun" ADD COLUMN "sandboxId" TEXT',
  ]) await query(database, statement);
  await query(database, `UPDATE "Task" SET tools = 'existing' WHERE id = 'task'`);
  successful(run(database));
  successful(run(database));
  assert.equal((await query(database, 'SELECT tools FROM "Task" WHERE id = \'task\''))[0].tools, 'existing');
});

test('existing blind reviews and run data survive a partial-column upgrade', async () => {
  const database = clone('reviews');
  const reviewSchema = path.join(temp, 'review-schema');
  fs.cpSync(path.join(temp, 'old'), reviewSchema, { recursive: true });
  fs.cpSync(path.join(temp, 'server/prisma/migrations/20261127000000_add_blind_reviews'), path.join(reviewSchema, 'migrations/20261127000000_add_blind_reviews'), { recursive: true });
  const reviewConfig = path.join(temp, 'reviews.config.ts');
  fs.writeFileSync(reviewConfig, `export default { schema: ${JSON.stringify(path.join(reviewSchema, 'schema.prisma'))}, migrations: { path: ${JSON.stringify(path.join(reviewSchema, 'migrations'))} }, datasource: { url: process.env.DATABASE_URL } };\n`);
  successful(command(prisma, ['migrate', 'deploy', '--config', reviewConfig], database));
  await query(database, `INSERT INTO "TaskRun" ("id", "taskId", "modelId", "output") VALUES ('run2', 'task', 'model2', 'second answer')`);
  await query(database, `INSERT INTO "BlindReview" ("id", "runAId", "runBId", "verdict", "reason") VALUES ('review', 'run', 'run2', 'A', 'reason')`);
  await query(database, 'ALTER TABLE "TaskRun" ADD COLUMN "agentStats" TEXT');
  await query(database, `UPDATE "TaskRun" SET agentStats = 'existing stats' WHERE id = 'run'`);
  const reviewsBefore = await query(database, 'SELECT id, runAId, runBId, verdict, reason, createdAt FROM "BlindReview"');
  const runsBefore = await query(database, 'SELECT id, taskId, modelId, output, agentStats FROM "TaskRun" ORDER BY id');
  successful(run(database));
  assert.deepEqual(await query(database, 'SELECT id, runAId, runBId, verdict, reason, createdAt FROM "BlindReview"'), reviewsBefore);
  assert.deepEqual(await query(database, 'SELECT id, taskId, modelId, output, agentStats FROM "TaskRun" ORDER BY id'), runsBefore);
});

test('conflicting column stops before adding anything', async () => {
  const database = clone('conflict');
  await query(database, 'ALTER TABLE "Task" ADD COLUMN "mode" INTEGER');
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mode|conflict|incompatible/i);
  assert.ok(!(await query(database, 'PRAGMA table_info("Task")')).some((column) => column.name === 'tools'));
});

test('a compatible-looking column with an extra CHECK constraint is rejected without writes', async () => {
  const database = clone('check');
  await query(database, `ALTER TABLE "Task" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'simple' CHECK (mode = 'simple')`);
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CHECK|constraint/i);
  assert.ok(!(await query(database, 'PRAGMA table_info("Task")')).some((column) => column.name === 'tools'));
});

test('a changed restoration migration is not silently marked applied', async () => {
  const database = clone('changed-restore');
  await query(database, `ALTER TABLE "Task" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'simple'`);
  const file = path.join(temp, 'server/prisma/migrations', migration, 'migration.sql');
  const original = fs.readFileSync(file, 'utf8');
  try {
    fs.appendFileSync(file, '\nALTER TABLE "Task" ADD COLUMN "unexpected" TEXT;\n');
    const result = run(database);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /migration/i);
    assert.ok(!(await query(database, 'PRAGMA table_info("Task")')).some((column) => column.name === 'tools'));
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('missing or altered migration history stops without writes', async () => {
  const database = clone('history');
  await query(database, `UPDATE _prisma_migrations SET checksum = 'wrong' WHERE migration_name = '20260608101816_init'`);
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /history|checksum|migration/i);
  assert.ok(!(await query(database, 'PRAGMA table_info("Task")')).some((column) => column.name === 'mode'));
});

test('a missing earlier migration is rejected before writes', async () => {
  const database = clone('history-gap');
  await query(database, `DELETE FROM _prisma_migrations WHERE migration_name = '20260611000000_add_attachments'`);
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /migration/i);
  assert.ok(!(await query(database, 'PRAGMA table_info("Task")')).some((column) => column.name === 'mode'));
});

test('a migration gap before a newer recorded migration is rejected without writes', async () => {
  const database = clone('history-gap-later');
  successful(run(database));
  await query(database, `DELETE FROM _prisma_migrations WHERE migration_name = '20261127000000_add_blind_reviews'`);
  const before = (await query(database, 'SELECT count(*) AS n FROM _prisma_migrations'))[0].n;
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /migration/i);
  assert.equal((await query(database, 'SELECT count(*) AS n FROM _prisma_migrations'))[0].n, before);
});

test('a recorded restore migration with missing columns is rejected', async () => {
  const database = clone('missing-after-record');
  successful(run(database));
  await query(database, 'ALTER TABLE "Task" DROP COLUMN "tools"');
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /migration/i);
  assert.ok(!(await query(database, 'PRAGMA table_info("Task")')).some((column) => column.name === 'tools'));
});

test('nonempty database without migration history is rejected', async () => {
  const database = path.join(temp, 'untracked.db');
  await query(database, 'CREATE TABLE "Task" (id TEXT)');
  const result = run(database);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /history|migration/i);
});
