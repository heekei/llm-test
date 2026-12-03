import { createClient } from '@libsql/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';
import { PrismaClient } from '@prisma/client';
import Docker from 'dockerode';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunLifecycleService } from '../common/run-lifecycle.service';
import type { PrismaService } from '../prisma/prisma.service';
import { DockerService } from './docker.service';

jest.mock('dockerode', () => ({
  __esModule: true,
  default: jest.requireActual<typeof Docker>('dockerode'),
}));

it('回收工作进程在 Docker 创建成功、尚未收到响应时留下的沙箱', async () => {
  const id = 'a'.repeat(64);
  const healthyId = 'b'.repeat(64);
  const foreignId = 'c'.repeat(64);
  const unmarkedId = 'd'.repeat(64);
  const lateId = 'e'.repeat(64);
  const changedId = 'f'.repeat(64);
  const nowRunningId = '1'.repeat(64);
  const legacyId = '2'.repeat(64);
  const runLabel = 'io.llm-test.sandbox.run-id';
  const dir = await mkdtemp(join(tmpdir(), 'llm-sandbox-recovery-'));
  const url = `file:${join(dir, 'fixture.db')}`;
  const raw = createClient({ url });
  const db = new PrismaClient({ adapter: new PrismaLibSql({ url }) });
  const lifecycle = new RunLifecycleService(db as PrismaService);
  const removed: string[] = [];
  const attempted: { id: string; force: string | null }[] = [];
  const started: string[] = [];
  const containers = new Map<
    string,
    { name: string; labels?: Record<string, string> }
  >();
  let failDelete = true;
  let created!: () => void;
  const reachedCreate = new Promise<void>((resolve) => (created = resolve));
  const daemon = createServer((req, res) => {
    const request = new URL(req.url!, 'http://127.0.0.1');
    const { pathname } = request;
    const candidateId = pathname.split('/')[2];
    const candidate = containers.get(candidateId);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && pathname === '/containers/create') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const options = JSON.parse(body) as Docker.ContainerCreateOptions;
        containers.set(id, {
          name: `/${request.searchParams.get('name')}`,
          labels: options.Labels,
        });
        created();
      });
    } else if (pathname === '/containers/json') {
      res.end(
        JSON.stringify(
          [...containers].map(([Id, value]) => ({
            Id,
            Names: [value.name],
            Labels: value.labels,
            State: 'created',
          })),
        ),
      );
    } else if (
      req.method === 'GET' &&
      candidate &&
      pathname.endsWith('/json')
    ) {
      res.end(
        JSON.stringify({
          Id: candidateId,
          Name: candidate.name,
          Config: { Labels: candidateId === changedId ? {} : candidate.labels },
          State:
            candidateId === nowRunningId
              ? { Status: 'running', Running: true }
              : { Status: 'created', Running: false },
        }),
      );
    } else if (
      req.method === 'DELETE' &&
      candidate &&
      pathname === `/containers/${candidateId}`
    ) {
      attempted.push({
        id: candidateId,
        force: request.searchParams.get('force'),
      });
      if (candidateId === id && failDelete) {
        failDelete = false;
        res.writeHead(500).end('{}');
        return;
      }
      removed.push(candidateId);
      containers.delete(candidateId);
      res.writeHead(204).end();
    } else if (pathname.endsWith('/start')) {
      started.push(pathname);
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end('{}');
    }
  });

  let worker: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown[]> | undefined;
  try {
    const root = join(__dirname, '../..');
    const migrations = join(root, 'prisma/migrations');
    for (const entry of (await readdir(migrations, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))) {
      await raw.executeMultiple(
        await readFile(join(migrations, entry.name, 'migration.sql'), 'utf8'),
      );
    }
    const task = await db.task.create({
      data: { title: '测试', prompt: '测试' },
    });
    const run = await db.taskRun.create({
      data: {
        taskId: task.id,
        modelId: 'fixture',
        status: 'running',
        output: '已有片段',
      },
    });
    const healthyRun = await db.taskRun.create({
      data: {
        taskId: task.id,
        modelId: 'fixture',
        status: 'running',
        ...lifecycle.claimFields(),
      },
    });
    const { name: healthyName } = await db.sandboxReservation.create({
      data: { runId: healthyRun.id, name: 'healthy-sandbox' },
    });
    const lateRun = await db.taskRun.create({
      data: { taskId: task.id, modelId: 'fixture', status: 'interrupted' },
    });
    const late = await db.sandboxReservation.create({
      data: { runId: lateRun.id, name: 'late-sandbox' },
    });
    const changedRun = await db.taskRun.create({
      data: { taskId: task.id, modelId: 'fixture', status: 'interrupted' },
    });
    const changed = await db.sandboxReservation.create({
      data: { runId: changedRun.id, name: 'changed-sandbox' },
    });
    const nowRunning = await db.sandboxReservation.create({
      data: { runId: 'started-after-list', name: 'now-running-sandbox' },
    });
    containers.set(nowRunningId, {
      name: `/${nowRunning.name}`,
      labels: { [runLabel]: nowRunning.runId },
    });
    containers.set(healthyId, {
      name: `/${healthyName}`,
      labels: { [runLabel]: healthyRun.id },
    });
    containers.set(foreignId, {
      name: '/from-another-deployment',
      labels: { [runLabel]: run.id },
    });
    containers.set(unmarkedId, { name: '/unmarked' });
    const legacy = await db.taskRun.create({
      data: { taskId: task.id, modelId: 'legacy', status: 'interrupted' },
    });
    containers.set(legacyId, {
      name: `/llm-test-sandbox-${legacy.id}`,
      labels: { [runLabel]: legacy.id },
    });
    containers.set(changedId, {
      name: `/${changed.name}`,
      labels: { [runLabel]: changedRun.id },
    });
    daemon.listen(0, '127.0.0.1');
    await once(daemon, 'listening');
    const port = (daemon.address() as AddressInfo).port;
    const recovery = new DockerService(db as PrismaService);
    Object.assign(recovery, {
      docker: new Docker({ host: '127.0.0.1', port }),
    });
    const reclaim = () => recovery.reclaimOrphanedContainers();

    worker = spawn(
      process.execPath,
      [
        '-r',
        require.resolve('ts-node/register/transpile-only'),
        '-e',
        `const Docker = require('dockerode');
       const { PrismaClient } = require('@prisma/client');
       const { PrismaLibSql } = require('@prisma/adapter-libsql');
       const { DockerService } = require('./src/agent/docker.service');
       const { RunLifecycleService } = require('./src/common/run-lifecycle.service');
       const { FIXTURE_DB, FIXTURE_RUN, FIXTURE_PORT, FIXTURE_DIR } = process.env;
       const db = new PrismaClient({ adapter: new PrismaLibSql({ url: FIXTURE_DB }) });
       const lifecycle = new RunLifecycleService(db);
       const service = new DockerService(db);
       Object.assign(service, { docker: new Docker({ host: '127.0.0.1', port: Number(FIXTURE_PORT) }) });
       (async () => {
         await db.taskRun.update({ where: { id: FIXTURE_RUN }, data: lifecycle.claimFields() });
         const signal = await lifecycle.track(FIXTURE_RUN);
         await service.createContainer('fixture', FIXTURE_DIR, 300, { id: FIXTURE_RUN, checkpoint: () => lifecycle.checkpoint(FIXTURE_RUN) }, signal);
       })().catch((error) => { console.error(error); process.exitCode = 1; });`,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          TS_NODE_COMPILER_OPTIONS: JSON.stringify({ esModuleInterop: true }),
          FIXTURE_DB: url,
          FIXTURE_RUN: run.id,
          FIXTURE_PORT: String(port),
          FIXTURE_DIR: dir,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let stderr = '';
    worker.stderr?.on('data', (chunk) => (stderr += String(chunk)));
    exited = once(worker, 'exit');
    await Promise.race([
      reachedCreate,
      exited.then(() => {
        throw new Error(`工作进程在创建前退出：${stderr}`);
      }),
    ]);
    expect(containers.has(id)).toBe(true);
    worker.kill('SIGKILL');
    await expect(exited).resolves.toEqual([null, 'SIGKILL']);
    const reservation = await db.sandboxReservation.findUniqueOrThrow({
      where: { runId: run.id },
    });
    expect(containers.get(id)).toEqual({
      name: `/${reservation.name}`,
      labels: { [runLabel]: run.id },
    });

    await reclaim();
    expect(attempted).toEqual([]);
    await db.taskRun.update({
      where: { id: run.id },
      data: { leaseExpiresAt: new Date(0) },
    });
    await lifecycle.onModuleInit();
    await reclaim();
    expect(removed).toEqual([]);
    await expect(
      db.sandboxReservation.findUnique({ where: { runId: run.id } }),
    ).resolves.toEqual(reservation);
    await db.taskRun.delete({ where: { id: lateRun.id } });
    await expect(
      db.sandboxReservation.findUnique({ where: { runId: lateRun.id } }),
    ).resolves.toEqual(late);
    containers.set(lateId, {
      name: `/${late.name}`,
      labels: { [runLabel]: lateRun.id },
    });
    await reclaim();

    expect(started).toEqual([]);
    expect(attempted).toEqual([
      { id, force: 'false' },
      { id, force: 'false' },
      { id: lateId, force: 'false' },
    ]);
    expect(removed).toEqual([id, lateId]);
    expect([...containers.keys()]).toEqual([
      nowRunningId,
      healthyId,
      foreignId,
      unmarkedId,
      legacyId,
      changedId,
    ]);
    await expect(
      db.sandboxReservation.findUnique({ where: { runId: run.id } }),
    ).resolves.toBeNull();
    await expect(
      db.sandboxReservation.findUnique({ where: { runId: lateRun.id } }),
    ).resolves.toBeNull();
    await expect(
      db.taskRun.findUnique({ where: { id: run.id } }),
    ).resolves.toMatchObject({
      status: 'interrupted',
      output: '已有片段',
      completedAt: null,
    });
  } finally {
    if (worker?.pid && worker.exitCode === null && worker.signalCode === null)
      worker.kill('SIGKILL');
    await exited?.catch(() => {});
    lifecycle.onModuleDestroy();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    await db.$disconnect();
    raw.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
