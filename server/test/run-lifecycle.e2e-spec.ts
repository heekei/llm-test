import { createClient } from '@libsql/client';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { devNull, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

jest.setTimeout(75_000);

async function until<T>(
  read: () => Promise<T>,
  check: (value: T) => boolean,
  ms: number,
) {
  const deadline = Date.now() + ms;
  let value: T;
  do {
    value = await read();
    if (check(value)) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(`等待状态超时：${JSON.stringify(value)}`);
}

const diagnosticsByUrl = new Map<string, () => string>();

async function api(base: string, path: string, body?: object) {
  const response = await fetch(base + '/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok)
    throw new Error(
      `${response.status} ${path}: ${await response.text()}\n${diagnosticsByUrl.get(base)?.() ?? ''}`,
    );
  return response.json();
}

describe('多实例运行的取消和进程退出恢复', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  const children: ChildProcess[] = [];
  const streams = new Map<string, ServerResponse>();
  const calls: string[] = [];
  const closed = new Set<string>();
  const upstream = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const { model } = JSON.parse(raw);
    calls.push(model);
    streams.set(model, response);
    response.on('close', () => closed.add(model));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: `part-${model}` } }] })}\n\n`,
    );
  });
  let owner: { url: string; process: ChildProcess };
  let peer: typeof owner;
  let taskPath: string;
  let providerId: string;

  async function launch() {
    const process = fork(join(__dirname, 'fixtures/lifecycle-worker.cjs'), [], {
      cwd: dir,
      env,
      execArgv: ['-r', require.resolve('ts-node/register/transpile-only')],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    children.push(process);
    let diagnostics = '';
    process.stderr?.on('data', (chunk) => {
      diagnostics = (diagnostics + chunk).slice(-2000);
    });
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('临时后端启动超时：' + diagnostics)),
        15_000,
      );
      process.once('message', (message) => {
        clearTimeout(timer);
        resolve(String(message));
      });
      process.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`临时后端已退出 (${code}): ${diagnostics}`));
      });
      process.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    diagnosticsByUrl.set(url, () => diagnostics);
    return { url, process };
  }
  async function stop(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  }
  async function begin(base: string, models: string[]) {
    const response = await fetch(base + '/api' + taskPath + '/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targets: models.map((modelId) => ({ providerId, modelId })),
      }),
      signal: AbortSignal.timeout(12_000),
    });
    expect(response.status).toBe(201);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const ids: Record<string, string> = {};
    let buffer = '';
    const emitted = new Set<string>();
    try {
      while (emitted.size < models.length) {
        const { done, value } = await reader.read();
        if (done) throw new Error('运行尚未产生内容，输出流已关闭');
        buffer += decoder.decode(value, { stream: true });
        const packets = buffer.split('\n\n');
        buffer = packets.pop()!;
        for (const packet of packets) {
          const event = JSON.parse(packet.replace(/^data: /, ''));
          if (event.type === 'created') ids[event.modelId] = event.runId;
          if (event.type === 'delta') emitted.add(event.runId);
          if (event.type === 'error') throw new Error(event.error);
        }
      }
    } finally {
      await reader.cancel();
    }
    return ids;
  }
  const result = (base: string, id: string) => api(base, `/runs/${id}`);
  const cancel = (base: string, id: string) =>
    api(base, `/runs/${id}/cancel`, {});

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'llm-worker-e2e-'));
    const db = join(dir, 'fixture.db').split(sep).join('/');
    if (/[%?#\\\x00-\x1f]/u.test(db)) throw new Error('临时数据库路径有歧义');
    env = {
      ...process.env,
      DATABASE_URL: `file:${db.startsWith('/') ? db : '/' + db}`,
      ENCRYPTION_KEY: 'fixture-only',
      DOTENV_CONFIG_PATH: devNull,
      CHECKPOINT_DISABLE: '1',
      TS_NODE_PROJECT: resolve(__dirname, '../tsconfig.json'),
    };
    execFileSync(
      process.execPath,
      [
        join(dirname(require.resolve('prisma/package.json')), 'build/index.js'),
        'migrate',
        'deploy',
        '--config',
        resolve(__dirname, '../prisma.config.ts'),
      ],
      { env, cwd: dir, stdio: 'pipe' },
    );
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    if (!address || typeof address === 'string')
      throw new Error('缺少测试端口');
    owner = await launch();
    peer = await launch();
    providerId = (
      await api(owner.url, '/providers', {
        name: 'loopback',
        adapterType: 'openai',
        apiBaseUrl: `http://127.0.0.1:${address.port}`,
        apiKey: 'local-only',
      })
    ).id;
    taskPath =
      '/tasks/' +
      (
        await api(owner.url, '/tasks', {
          title: '生命周期',
          prompt: '测试等待和取消',
        })
      ).id;
  });
  afterAll(async () => {
    await Promise.all(children.map(stop));
    if (upstream.listening) {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('只停止接收不会停止推理；明确取消可跨实例断开对应上游，不影响同批兄弟', async () => {
    const ids = await begin(owner.url, ['cancel-me', 'keep-me']);
    expect((await result(peer.url, ids['cancel-me'])).status).toBe('running');
    expect(closed.has('cancel-me')).toBe(false);
    const accepted = await cancel(peer.url, ids['cancel-me']);
    expect(['cancelling', 'cancelled']).toContain(accepted.status);
    const cancelled = await until(
      () => result(peer.url, ids['cancel-me']),
      (run) => run.status === 'cancelled' && closed.has('cancel-me'),
      10_000,
    );
    expect(cancelled.output).toBe('part-cancel-me');
    expect((await cancel(owner.url, cancelled.id)).status).toBe('cancelled');
    expect((await result(owner.url, ids['keep-me'])).status).toBe('running');
    expect(closed.has('keep-me')).toBe(false);
    streams.get('keep-me')!.end('data: [DONE]\n\n');
    await until(
      () => result(peer.url, ids['keep-me']),
      (r) => r.status === 'completed',
      3_000,
    );
  });

  it('历史读取保留旧视图时，新批次仍能提交，且每个目标只创建一条运行', async () => {
    const db = createClient({ url: env.DATABASE_URL! });
    const count = async () =>
      (
        await db.execute(
          "SELECT COUNT(*) AS n FROM TaskRun WHERE modelId IN ('reader-a', 'reader-b')",
        )
      ).rows[0].n;
    try {
      await db.execute('BEGIN');
      expect(await count()).toBe(0);
      const ids = await begin(owner.url, ['reader-a', 'reader-b']);
      expect(await count()).toBe(0);
      await db.execute('ROLLBACK');
      expect(await count()).toBe(2);
      for (const model of ['reader-a', 'reader-b']) {
        streams.get(model)!.end('data: [DONE]\n\n');
        await until(
          () => result(peer.url, ids[model]),
          (run) => run.status === 'completed',
          3_000,
        );
        expect(calls.filter((m) => m === model)).toHaveLength(1);
      }
    } finally {
      db.close();
    }
  });

  async function whileLocked<T>(
    mode: 'IMMEDIATE' | 'EXCLUSIVE',
    work: () => Promise<T>,
  ) {
    const db = createClient({ url: env.DATABASE_URL! });
    try {
      await db.execute('PRAGMA busy_timeout = 1000');
      await db.execute(`BEGIN ${mode}`);
      const [value, unlock] = await Promise.allSettled([
        work(),
        delay(120).then(() => db.execute('ROLLBACK')),
      ]);
      if (unlock.status === 'rejected') throw unlock.reason;
      if (value.status === 'rejected') throw value.reason;
      return value.value;
    } finally {
      db.close();
    }
  }

  it('另一进程短暂持锁时仍能启动、读取、取消和保存终态，不重发推理', async () => {
    const ids = await whileLocked('IMMEDIATE', () =>
      begin(owner.url, ['lock-cancel', 'lock-finish']),
    );
    await whileLocked('EXCLUSIVE', async () => {
      streams.get('lock-finish')!.end('data: [DONE]\n\n');
      await Promise.all([
        result(peer.url, ids['lock-finish']),
        cancel(peer.url, ids['lock-cancel']),
      ]);
    });
    for (const [model, expected] of [
      ['lock-cancel', 'cancelled'],
      ['lock-finish', 'completed'],
    ]) {
      const saved = await until(
        () => result(peer.url, ids[model]),
        (run) => run.status === expected,
        8_000,
      );
      expect(saved.output).toBe(`part-${model}`);
      expect(calls.filter((m) => m === model)).toHaveLength(1);
    }
  });

  it('真实杀死拥有者并重启，只回收失联运行且不重发供应商请求', async () => {
    const doomed = (await begin(owner.url, ['doomed'])).doomed;
    const survivor = (await begin(peer.url, ['survivor'])).survivor;
    await stop(owner.process);
    const restarted = await launch();
    const stale = await until(
      () => result(restarted.url, doomed),
      (r) => r.status === 'interrupted',
      50_000,
    );
    expect(stale).toMatchObject({ completedAt: null, totalMs: null });
    expect(stale).not.toHaveProperty('executionOwner');
    expect(stale).not.toHaveProperty('leaseExpiresAt');
    expect((await cancel(restarted.url, doomed)).status).toBe('interrupted');
    expect((await result(restarted.url, survivor)).status).toBe('running');
    expect(closed.has('survivor')).toBe(false);
    streams.get('survivor')!.end('data: [DONE]\n\n');
    await until(
      () => result(restarted.url, survivor),
      (r) => r.status === 'completed',
      3_000,
    );
    for (const model of ['doomed', 'survivor'])
      expect(calls.filter((call) => call === model)).toHaveLength(1);
  });
});
