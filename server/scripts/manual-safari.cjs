'use strict';

const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { accessSync, mkdtempSync, rmSync } = require('node:fs');
const { devNull, tmpdir } = require('node:os');
const { dirname, join, resolve, sep } = require('node:path');

async function main() {
  const root = resolve(__dirname, '../..');
  const dist = join(root, 'server/dist/src');
  const web = join(root, 'web/dist');
  accessSync(join(dist, 'app.module.js'));
  accessSync(join(web, 'index.html'));
  const stop = new AbortController();
  const done = new Promise(resolve => stop.signal.addEventListener('abort', resolve, { once: true }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop.abort());
  const dir = mkdtempSync(join(tmpdir(), 'llm-safari-manual-'));
  let app;
  try {
    const filename = join(dir, 'demo.db').split(sep).join('/');
    if (/[%?#\\\x00-\x1f]/u.test(filename)) throw new Error('临时目录路径不能无歧义地用作 SQLite URL');
    process.chdir(dir);
    Object.assign(process.env, {
      DATABASE_URL: `file:${filename.startsWith('/') ? filename : `/${filename}`}`,
      ENCRYPTION_KEY: randomBytes(32).toString('hex'), DOTENV_CONFIG_PATH: devNull, CHECKPOINT_DISABLE: '1',
    });
    const cli = join(dirname(require.resolve('prisma/package.json')), 'build/index.js');
    execFileSync(process.execPath, [cli, 'migrate', 'deploy', '--config', join(root, 'server/prisma.config.ts')], { stdio: 'pipe' });
    const { Test } = require('@nestjs/testing');
    const { ValidationPipe } = require('@nestjs/common');
    const { AppModule } = require(join(dist, 'app.module'));
    const { AdapterFactory } = require(join(dist, 'llm/factories/adapter.factory'));
    const { DockerService } = require(join(dist, 'agent/docker.service'));
    const { PrismaService } = require(join(dist, 'prisma/prisma.service'));
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AdapterFactory).useValue({ get() { throw new Error('人工验收不调用模型'); } })
      .overrideProvider(DockerService).useValue({})
      .compile();
    app = mod.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));

    let creates = 0;
    const pages = /^\/(?:history|tasks(?:\/[\w-]+)?|compare\/[\w-]+)?$/;
    const assets = /^\/(?:assets\/[\w.-]+|favicon\.svg|icons\.svg)$/;
    const reads = /^\/api\/(?:tasks(?:\/[\w-]+(?:\/compare)?)?|providers|models|runs(?:\/[\w-]+\/ai-score-status)?)$/;
    app.use((req, res, next) => {
      const host = `127.0.0.1:${req.socket.localPort}`;
      if (req.headers.host !== host) return res.sendStatus(403);
      res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; form-action 'self'");
      res.set('Cache-Control', 'no-store');
      if (req.method === 'GET' && (assets.test(req.path) || pages.test(req.path) || reads.test(req.path))) return next();
      if (req.method === 'POST' && req.path === '/api/tasks' && req.headers.origin === `http://${host}` && req.is('application/json')) {
        const number = ++creates;
        res.once('finish', () => console.log(`创建 POST #${number}：HTTP ${res.statusCode}`));
        return next();
      }
      return res.sendStatus(403);
    });
    app.useStaticAssets(web);
    app.use((req, res, next) => pages.test(req.path)
      ? res.sendFile('index.html', { root: web }) : next());
    await app.init();
    const db = app.get(PrismaService);
    const task = await db.task.create({ data: { id: 'mouse-demo', title: 'Mouse comparison fixture', prompt: 'Name a color.' } });
    await db.taskRun.createMany({ data: [
      { id: 'amber', modelId: 'Amber', output: 'AMBER', score: 8, createdAt: new Date('2026-01-02T00:00:00Z') },
      { id: 'blue', modelId: 'Blue', output: 'BLUE', score: 3, createdAt: new Date('2026-01-01T00:00:00Z') },
    ].map(row => ({ ...row, taskId: task.id, status: 'completed' })) });
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    console.log(`本机入口：${base}`);
    console.log(`请在正式版 Safari 的前台窗口操作，只输入合成文字。\n1. ${base}/tasks/new ：标题 Mouse check，提示词 Name a color.，用鼠标点击创建，核对详情标题。\n2. ${base}/tasks/mouse-demo ：点击比较，核对 Amber 对应 AMBER、Blue 对应 BLUE。\n3. ${base}/history ：点击评分表头，核对行序从 Amber、Blue 变为 Blue、Amber。\n记录 Safari 版本和三步实际结果后按 Ctrl+C。HTTP 日志不是鼠标验收结论。`);
    await done;
    await app.getHttpAdapter().close();
    console.log(`创建 POST：${creates} 次；新增任务：${await db.task.count({ where: { id: { not: task.id } } })} 条`);
  } finally {
    try { await app?.close(); } finally { process.chdir(root); rmSync(dir, { recursive: true, force: true }); }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
