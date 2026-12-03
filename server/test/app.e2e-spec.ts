import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { devNull, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { of } from 'rxjs';
import request = require('supertest');
import { DockerService } from '../src/agent/docker.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { AdapterFactory } from '../src/llm/factories/adapter.factory';
import { OpenAiAdapter } from '../src/llm/adapters/openai.adapter';

jest.setTimeout(30_000);

function pdfFixture(marker: string) {
  const stream = `BT /F1 12 Tf 8 30 Td (${marker}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 50] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const entries = objects.map((object, i) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return Buffer.from(
    `${pdf}xref\n0 6\n0000000000 65535 f \n${entries.join('')}` +
      `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${Buffer.byteLength(pdf)}\n%%EOF\n`,
  );
}

const pngFixture = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwm7PpPwAFFAKE7a/ZsQAAAABJRU5ErkJggg==',
  'base64',
);

function scoreReply(overall: string) {
  return {
    scores: [
      'accuracy',
      'completeness',
      'coherence',
      'creativity',
      'instructionFollowing',
    ].map((dimension) => ({
      dimension,
      score: 9,
      maxScore: 10,
      reasoning: '附有例证',
    })),
    overall,
  };
}

describe('空库部署、评测和盲评回看', () => {
  const originalDir = process.cwd();
  const originalUrl = process.env.DATABASE_URL;
  const originalKey = process.env.ENCRYPTION_KEY;
  let dir: string;
  let app: INestApplication | undefined;
  let nativeJudgeUrl: string | undefined;
  const openai = new OpenAiAdapter();
  const judge = jest.fn(async (_params: Parameters<OpenAiAdapter['chat']>[0]) =>
    JSON.stringify(scoreReply('符合要求')),
  );

  async function start() {
    if (app) return request(app.getHttpServer());
    const { AppModule } =
      require('../src/app.module') as typeof import('../src/app.module');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DockerService)
      .useValue({
        isAvailable: () => true,
        createContainer: async (_image: string, workspace: string) => workspace,
        destroyContainer: async (workspace: string) =>
          rmSync(workspace, { recursive: true, force: true }),
      })
      .overrideProvider(AdapterFactory)
      .useValue({
        get: () => ({
          chat: (params: Parameters<OpenAiAdapter['chat']>[0]) =>
            params.apiBaseUrl === nativeJudgeUrl
              ? openai.chat(params)
              : judge(params),
          agentTurn: async () => ({
            content: [{ type: 'text', text: '附件评测回答' }],
            stopReason: 'end_turn',
          }),
          streamChat: ({ modelId }: { modelId: string }) =>
            of(JSON.stringify({ kind: 'text', content: `answer-${modelId}` })),
        }),
      })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    await app.listen(0, '127.0.0.1');
    return request(app.getHttpServer());
  }

  async function waitForScore(
    api: Awaited<ReturnType<typeof start>>,
    runPath: string,
  ) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const { body } = await api.get(`${runPath}/ai-score-status`).expect(200);
      if (!body.processing || Date.now() >= deadline) return body;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'llm-release-e2e-'));
    const config = resolve(__dirname, '../prisma.config.ts');
    const cli = join(
      dirname(require.resolve('prisma/package.json')),
      'build/index.js',
    );
    process.chdir(dir);
    const dbFile = join(dir, 'test.db').split(sep).join('/');
    if (/[%?#\\\x00-\x1f]/u.test(dbFile))
      throw new Error('临时库路径含有歧义字符');
    process.env.DATABASE_URL = `file:${dbFile.startsWith('/') ? dbFile : `/${dbFile}`}`;
    process.env.ENCRYPTION_KEY = 'synthetic-e2e-only';
    const migrate = (...args: string[]) =>
      execFileSync(
        process.execPath,
        [cli, 'migrate', ...args, '--config', config],
        {
          cwd: dir,
          env: {
            ...process.env,
            DOTENV_CONFIG_PATH: devNull,
            CHECKPOINT_DISABLE: '1',
          },
        },
      );
    migrate('deploy');
    migrate(
      'diff',
      '--from-config-datasource',
      '--to-schema',
      resolve(__dirname, '../prisma/schema.prisma'),
      '--exit-code',
    );
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      process.chdir(originalDir);
      if (originalUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalUrl;
      if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = originalKey;
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('任务 requestId 并发创建只成功一次，重启和后续修改后仍可回查', async () => {
    let api = await start();
    const requestId = 'ab'.repeat(16);
    const path = `/api/tasks/${requestId}`;
    const input = {
      requestId,
      title: '请求编号并发夹具',
      prompt: '原题面',
      criteria: [{ kind: 'required', text: '给出示例' }],
    };
    const responses = await Promise.all([
      api.post('/api/tasks').send(input),
      api.post('/api/tasks').send(input),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const saved = responses.find(({ status }) => status === 201)!.body;
    const conflict = responses.find(({ status }) => status === 409)!.body;
    expect(conflict.message).toContain('requestId');
    expect(saved).toMatchObject({
      id: requestId,
      title: input.title,
      prompt: input.prompt,
      criteria: input.criteria,
    });
    expect(saved).not.toHaveProperty('requestId');
    expect(saved).not.toHaveProperty('runs');

    await app!.close();
    app = undefined;
    api = await start();
    await api
      .get(path)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject(saved);
      });
    const { body: tasks } = await api.get('/api/tasks').expect(200);
    expect(tasks.filter(({ title }) => title === input.title)).toHaveLength(1);

    await api
      .patch(path)
      .send({
        id: 'cd'.repeat(16),
        requestId: 'ef'.repeat(16),
        prompt: '后来修改',
      })
      .expect(200)
      .expect(({ body }) => {
        expect(body.id).toBe(requestId);
        expect(body.prompt).toBe('后来修改');
        expect(body).not.toHaveProperty('requestId');
      });
    const { body: edited } = await api.get(path).expect(200);
    await api
      .post('/api/tasks')
      .send({ ...input, title: '重试时不同的标题' })
      .expect(409);
    await api.get(path).expect(200, edited);
  });

  it('任务 requestId 省略时相同请求独立创建', async () => {
    const api = await start();
    const input = { title: '旧客户端创建夹具', prompt: '题面' };
    const [{ body: first }, { body: second }] = await Promise.all([
      api.post('/api/tasks').send(input).expect(201),
      api.post('/api/tasks').send(input).expect(201),
    ]);
    expect(first.id).not.toBe(second.id);
    await api.get(`/api/tasks/${first.id}`).expect(200);
    await api.get(`/api/tasks/${second.id}`).expect(200);
  });

  it.each([
    null,
    '',
    'a'.repeat(31),
    'a'.repeat(33),
    'A'.repeat(32),
    'g'.repeat(32),
    123,
  ])('任务 requestId 格式非法时拒绝创建：%p', async (requestId) => {
    const api = await start();
    await api
      .post('/api/tasks')
      .send({ title: '不应创建的夹具', prompt: '题面', requestId })
      .expect(400)
      .expect(({ body }) => {
        expect(body.message.join(' ')).toContain('requestId');
      });
  });

  it('任务 requestId 不会把其他唯一约束错误转换成 409', async () => {
    const api = await start();
    const db = app!.get(PrismaService);
    const input = { title: 'synthetic-unique-title', prompt: '题面' };
    const requestId = 'ba'.repeat(16);
    await db.$executeRaw`
      CREATE UNIQUE INDEX test_task_title ON Task(title)
      WHERE title = 'synthetic-unique-title'
    `;
    try {
      await api.post('/api/tasks').send(input).expect(201);
      await api
        .post('/api/tasks')
        .send({ ...input, requestId })
        .expect(500);
      await api.get(`/api/tasks/${requestId}`).expect(404);
    } finally {
      await db.$executeRaw`DROP INDEX test_task_title`;
    }
  });

  it('对已完成运行重复取消只返回已有终态，不改写原回答', async () => {
    const api = await start();
    const db = app!.get(PrismaService);
    const task = await db.task.create({
      data: { title: '已完成', prompt: '测试' },
    });
    const run = await db.taskRun.create({
      data: {
        taskId: task.id,
        modelId: 'local',
        status: 'completed',
        output: '已经保存',
      },
    });
    for (let i = 0; i < 2; i++) {
      await api
        .post(`/api/runs/${run.id}/cancel`)
        .expect(200, { id: run.id, status: 'completed' });
    }
    await api.post('/api/runs/missing-fixture/cancel').expect(404);
    expect(
      (await db.taskRun.findUniqueOrThrow({ where: { id: run.id } })).output,
    ).toBe('已经保存');
  });

  it('精简历史保留筛选、耗时和快照状态，不传回答和痕迹；默认列表仍完整', async () => {
    const api = await start();
    const db = app!.get(PrismaService);
    const task = await db.task.create({
      data: { title: '历史响应', prompt: '今天的题面' },
    });
    const startTime = new Date('2026-11-29T10:00:00Z');
    const run = await db.taskRun.create({
      data: {
        taskId: task.id,
        modelId: 'fixture',
        status: 'completed',
        score: 0,
        startedAt: startTime,
        completedAt: new Date(+startTime + 1250),
        inputSnapshot: '{',
        output: 'A'.repeat(8192),
        thinkingOutput: 'B'.repeat(8192),
        agentTrace: JSON.stringify([
          { kind: 'tool_result', content: 'C'.repeat(8192) },
        ]),
      },
    });
    await db.taskRun.create({
      data: { taskId: task.id, modelId: 'not-completed', status: 'error' },
    });
    const path = '/api/runs';
    const filter = { taskId: task.id, status: 'completed' };
    const full = await api.get(path).query(filter).expect(200);
    expect(full.body).toHaveLength(1);
    expect(full.body[0]).toMatchObject({
      id: run.id,
      output: run.output,
      thinkingOutput: run.thinkingOutput,
      agentTrace: JSON.parse(run.agentTrace!),
    });
    const summary = await api
      .get(path)
      .query({ ...filter, view: 'history' })
      .expect(200);
    expect(summary.body).toHaveLength(1);
    expect(summary.body[0]).toMatchObject({
      id: run.id,
      task: { id: task.id, title: task.title },
      provider: null,
      score: 0,
      totalMs: 1250,
      inputSnapshot: null,
      inputSnapshotError: 'unreadable',
    });
    const fields = Object.keys(summary.body[0]);
    for (const name of [
      'output',
      'thinkingOutput',
      'agentTrace',
      'agentStats',
      'aiScores',
      'scoreNote',
      'error',
      'sandboxId',
    ]) {
      expect(fields).not.toContain(name);
    }
    expect(Buffer.byteLength(summary.text)).toBeLessThan(
      Buffer.byteLength(full.text) / 8,
    );
    await api
      .get(path)
      .query({ ...filter, view: 'unknown' })
      .expect(400);
    await api
      .get(path)
      .query({ ...filter, view: 'history', page: 1 })
      .expect(200, {
        items: summary.body,
        page: 1,
        pageSize: 25,
        hasNext: false,
      });
  });

  describe('历史列表分页', () => {
    const path = '/api/runs';
    const taskId = 'history-page-zulu';
    const providerId = 'history-page-provider';
    const filter = { view: 'history', providerId, status: 'completed' };
    const ties = Array.from(
      { length: 26 },
      (_, i) => `history-tie-${String(i).padStart(2, '0')}`,
    );
    const zero = ties[25];
    const old = 'history-old';
    const newer = 'history-newer';
    const newest = 'history-newest';
    const epoch = new Date('2026-11-29T10:00:00.000Z');
    const snapshot = {
      version: 1,
      prompt: '运行时题面',
      systemPrompt: null,
      temperature: 0.7,
      maxTokens: 4096,
      thinkingBudgetTokens: null,
      reasoningEffort: null,
      mode: 'simple',
      tools: null,
      maxIterations: null,
      agentTimeoutSec: null,
      dockerImage: null,
      attachmentFiles: null,
    };

    beforeAll(async () => {
      await start();
      const db = app!.get(PrismaService);
      await db.task.createMany({
        data: [
          { id: taskId, title: 'Zulu' },
          { id: 'history-page-alpha-old', title: 'Alpha' },
          { id: 'history-page-alpha-new', title: 'alpha' },
        ].map((task) => ({ ...task, prompt: '现在的题面' })),
      });
      const provider = {
        apiBaseUrl: 'http://unused.invalid',
        apiKey: 'unused',
        adapterType: 'openai',
      };
      await db.provider.createMany({
        data: [
          { ...provider, id: providerId, name: '历史供应商' },
          { ...provider, id: 'history-page-other', name: '另一供应商' },
        ],
      });
      const completed = {
        taskId,
        providerId,
        createdAt: epoch,
        modelId: 'fixture',
        status: 'completed',
      };
      await db.taskRun.createMany({
        data: [
          ...[...ties].reverse().map((id) => ({ ...completed, id })),
          {
            ...completed,
            id: old,
            taskId: 'history-page-alpha-old',
            score: 10,
          },
          {
            ...completed,
            id: newer,
            score: 2,
            latencyMs: 50_000,
            inputSnapshot: JSON.stringify(snapshot),
          },
          {
            ...completed,
            id: newest,
            taskId: 'history-page-alpha-new',
            inputSnapshot: '{',
          },
          {
            ...completed,
            id: 'other-provider',
            providerId: 'history-page-other',
          },
          { ...completed, id: 'other-status', status: 'error' },
        ],
      });
      await db.$executeRaw`
        UPDATE TaskRun SET createdAt = ${BigInt(+epoch)} WHERE id = ${ties[0]}
      `;
      await db.$executeRaw`
        UPDATE TaskRun SET createdAt = ${'2026-11-29T12:59:59.999+03:00'},
          startedAt = ${'2026-11-29T08:00:00.001-02:00'},
          completedAt = ${BigInt(+epoch + 1001)} WHERE id = ${old}
      `;
      await db.$executeRaw`
        UPDATE TaskRun SET createdAt = ${BigInt(+epoch + 1)},
          startedAt = ${BigInt(+epoch)},
          completedAt = ${'2026-11-29T11:00:00.002+01:00'} WHERE id = ${newer}
      `;
      await db.$executeRaw`
        UPDATE TaskRun SET createdAt = ${'2026-11-29T08:00:00.002-02:00'},
          startedAt = ${BigInt(+epoch)},
          completedAt = ${'2026-11-29T12:59:59.999+03:00'} WHERE id = ${newest}
      `;
      await db.$executeRaw`
        UPDATE TaskRun SET startedAt = ${BigInt(+epoch)} WHERE id = ${ties[1]}
      `;
      await db.$executeRaw`
        UPDATE TaskRun SET startedAt = ${'not-a-date'},
          completedAt = ${BigInt(+epoch)} WHERE id = ${ties[2]}
      `;
      await db.$executeRaw`
        UPDATE TaskRun SET startedAt = ${BigInt(+epoch)},
          completedAt = ${'2026-11-29T10:00:00Z'} WHERE id = ${zero}
      `;
    });

    const nullDurations = [newest, ...ties.slice(0, -1)];
    const createdDesc = [newest, newer, ...ties, old];
    const orders: [string | undefined, string[]][] = [
      [undefined, createdDesc],
      ['-created', createdDesc],
      ['created', [old, ...ties, newer, newest]],
      ['task', [newest, old, newer, ...ties]],
      ['-task', [newer, ...ties, newest, old]],
      ['score', [newest, ...ties, newer, old]],
      ['-score', [old, newer, newest, ...ties]],
      ['duration', [...nullDurations, zero, newer, old]],
      ['-duration', [old, newer, zero, ...nullDurations]],
    ];
    it.each(orders)('按 %s 全局排序，跨页同值顺序稳定', async (sort, ids) => {
      const api = await start();
      for (const page of [1, 2]) {
        const { body } = await api
          .get(path)
          .query({ ...filter, page, ...(sort === undefined ? {} : { sort }) })
          .expect(200);
        expect(body).toEqual({
          items: ids
            .slice(25 * (page - 1), 25 * page)
            .map((id) => expect.objectContaining({ id })),
          page,
          pageSize: 25,
          hasNext: page === 1,
        });
      }
    });

    it('保留显示名、原始快照和实际耗时', async () => {
      const api = await start();
      const { body } = await api
        .get(path)
        .query({ ...filter, page: 1, sort: '-duration' })
        .expect(200);
      expect(body.items.slice(0, 6)).toMatchObject([
        { id: old, totalMs: 1000 },
        {
          id: newer,
          task: { id: taskId, title: 'Zulu' },
          provider: { id: providerId, name: '历史供应商' },
          inputSnapshot: snapshot,
          createdAt: '2026-11-29T10:00:00.001Z',
          startedAt: '2026-11-29T10:00:00.000Z',
          completedAt: '2026-11-29T10:00:00.002Z',
          totalMs: 2,
        },
        { id: zero, totalMs: 0 },
        {
          id: newest,
          totalMs: null,
          inputSnapshot: null,
          inputSnapshotError: 'unreadable',
        },
        { id: ties[0], totalMs: null },
        { id: ties[1], totalMs: null },
      ]);
      expect(body.items[6]).toMatchObject({ id: ties[2], totalMs: null });
    });

    it('分页前组合过滤，越界仍返回请求页号', async () => {
      const api = await start();
      const { body } = await api
        .get(path)
        .query({ ...filter, taskId, page: 2 })
        .expect(200);
      expect(body).toEqual({
        items: ties.slice(24).map((id) => expect.objectContaining({ id })),
        page: 2,
        pageSize: 25,
        hasNext: false,
      });
      for (const page of [3, 2147483647]) {
        await api
          .get(path)
          .query({ ...filter, taskId, page })
          .expect(200, { items: [], page, pageSize: 25, hasNext: false });
      }
      await api
        .get(path)
        .query({ ...filter, providerId: `missing ' " provider`, page: 1 })
        .expect(200, { items: [], page: 1, pageSize: 25, hasNext: false });
    });

    it.each([
      'view=history&page=',
      'view=history&page=0',
      'view=history&page=-1',
      'view=history&page=01',
      'view=history&page=1.0',
      'view=history&page=1e0',
      'view=history&page=%2B1',
      'view=history&page=%201',
      'view=history&page=1%0A',
      'view=history&page=2147483648',
      'view=history&page=1&page=1',
      'page=1',
      'view=other&page=1',
      'sort=created',
      'view=history&sort=created',
      'view=history&page=1&sort=',
      'view=history&page=1&sort=constructor',
      'view=history&page=1&sort=created&sort=created',
    ])('拒绝非法查询：%s', async (query) => {
      const api = await start();
      await api.get(`${path}?${query}`).expect(400);
    });

    it('仅执行一条绑定参数的有界 SELECT，不选取大列', async () => {
      const api = await start();
      const db = app!.get(PrismaService);
      const raw = jest.spyOn(db, '$queryRaw');
      const findMany = jest.spyOn(db.taskRun, 'findMany');
      try {
        await api
          .get(path)
          .query({ ...filter, taskId, page: 2 })
          .expect(200);
        expect(findMany).not.toHaveBeenCalled();
        expect(raw).toHaveBeenCalledTimes(1);
        const { sql, values } = raw.mock.calls[0][0] as {
          sql: string;
          values: unknown[];
        };
        expect(sql).toMatch(/LIMIT\s+\?\s+OFFSET\s+\?/i);
        expect(values).toEqual(
          expect.arrayContaining([taskId, providerId, 'completed', 26, 25]),
        );
        expect(sql).not.toMatch(
          /\b(output|thinkingOutput|aiScores|scoreNote|agentTrace|agentStats|count)\b|SELECT\s+\*|\.\*/i,
        );
      } finally {
        findMany.mockRestore();
        raw.mockRestore();
      }
    });
  });

  it('旧运行可以回看，不能用今天的题面重新评分', async () => {
    const api = await start();
    const db = app!.get(PrismaService);
    const task = await db.task.create({
      data: { title: '迁移前的题目', prompt: '现在的题面' },
    });
    const run = await db.taskRun.create({
      data: {
        taskId: task.id,
        modelId: 'legacy',
        status: 'completed',
        output: '旧回答',
      },
    });
    const path = `/api/runs/${run.id}`;
    await api
      .get(path)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          inputSnapshot: null,
          totalMs: null,
          output: '旧回答',
        });
      });
    const count = judge.mock.calls.length;
    await api
      .post(`${path}/ai-score`)
      .send({ judgeProviderId: 'unused', judgeModelId: 'local-judge' })
      .expect(409);
    expect(judge).toHaveBeenCalledTimes(count);
  });

  it('损坏或新版快照只影响本条输入的读取，不阻断历史回答、比较和改题', async () => {
    const api = await start();
    const db = app!.get(PrismaService);
    const task = await db.task.create({
      data: { title: '快照兼容', prompt: '当前题面' },
    });
    const run = await db.taskRun.create({
      data: {
        taskId: task.id,
        modelId: 'fixture',
        status: 'completed',
        output: '原回答',
        inputSnapshot: '{"version":99}',
      },
    });
    const base = `/api/tasks/${task.id}`;
    const expected = {
      id: run.id,
      output: '原回答',
      inputSnapshot: null,
      inputSnapshotError: 'unreadable',
    };
    for (const path of ['/api/runs', base, `${base}/compare`]) {
      const { body } = await api.get(path).expect(200);
      expect(
        (body.runs ?? body).find((row) => row.id === run.id),
      ).toMatchObject(expected);
    }
    await api.patch(base).send({ prompt: '可编辑' }).expect(200);
    const before = judge.mock.calls.length;
    await api
      .post(`/api/runs/${run.id}/ai-score`)
      .send({ judgeProviderId: 'unused', judgeModelId: 'fixture' })
      .expect(500);
    expect(judge).toHaveBeenCalledTimes(before);
    expect(
      (await db.taskRun.findUniqueOrThrow({ where: { id: run.id } }))
        .inputSnapshot,
    ).toBe('{"version":99}');
  });

  it('失效目标与有效目标混用不会遗留永远运行中的记录', async () => {
    const api = await start();
    const { body: provider } = await api
      .post('/api/providers')
      .send({
        name: '无效配对对照',
        adapterType: 'openai',
        apiBaseUrl: 'https://fixture.invalid',
        apiKey: 'synthetic',
      })
      .expect(201);
    const { body: task } = await api
      .post('/api/tasks')
      .send({ title: '整批建行', prompt: '测试' })
      .expect(201);
    const base = `/api/tasks/${task.id}`;
    const { text } = await api
      .post(`${base}/run`)
      .send({
        targets: [provider.id, 'removed-provider'].map((providerId) => ({
          providerId,
          modelId: 'local',
        })),
      })
      .buffer(true)
      .expect(201);
    expect(text).toContain('"type":"error"');
    const { body } = await api.get(base).expect(200);
    expect(body.runs).toEqual([]);
  });

  it('两个目标经 SSE 完成，清单变更和服务重启都不改变原判定', async () => {
    let api = await start();
    const { body: provider } = await api
      .post('/api/providers')
      .send({
        name: 'Local fixture',
        adapterType: 'openai',
        apiBaseUrl: 'https://model.invalid',
        apiKey: 'test-only',
      })
      .expect(201);
    const criterion = { kind: 'required', text: '空数组返回 -1' };
    const { body: task } = await api
      .post('/api/tasks')
      .send({
        title: '二分查找',
        prompt: '实现查找',
        systemPrompt: '用递归说明',
        temperature: 0,
        maxTokens: 150,
        criteria: [criterion],
      })
      .expect(201);
    const base = `/api/tasks/${task.id}`;
    const { text } = await api
      .post(`${base}/run`)
      .send({
        targets: ['first', 'second'].map((modelId) => ({
          providerId: provider.id,
          modelId,
        })),
      })
      .buffer(true)
      .expect(201)
      .expect('Content-Type', /text\/event-stream/);
    const events = text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
    expect(events.filter((e) => e.type === 'complete')).toHaveLength(2);
    expect(events.at(-1)?.type).toBe('done');

    const { body: comparison } = await api.get(`${base}/compare`).expect(200);
    expect(comparison.task.criteria).toEqual([criterion]);
    expect(comparison.runs.map((r) => r.output).sort()).toEqual([
      'answer-first',
      'answer-second',
    ]);
    const assessment = [{ ...criterion, a: 'pass', b: 'unclear' }];
    const input = {
      requestId: 'a'.repeat(32),
      runAId: comparison.runs[0].id,
      runBId: comparison.runs[1].id,
      verdict: 'a',
      reason: 'A 给出了边界示例',
      assessment,
    };
    const [{ body: saved }, retry] = await Promise.all([
      api.post(`${base}/blind-reviews`).send(input).expect(201),
      api.post(`${base}/blind-reviews`).send(input).expect(201),
    ]);
    expect(retry.body).toEqual(saved);
    await api
      .patch(base)
      .send({
        prompt: '新问题：改为排序',
        systemPrompt: '禁止递归',
        temperature: 1.2,
        maxTokens: 300,
        criteria: [{ kind: 'quality', text: '说明复杂度' }],
      })
      .expect(200);
    await app!.close();
    app = undefined;
    api = await start();
    await api.post(`${base}/blind-reviews`).send(input).expect(201, saved);
    const runPath = `/api/runs/${input.runAId}`;
    const { body: historical } = await api.get(runPath).expect(200);
    expect(historical.inputSnapshot).toMatchObject({
      version: 1,
      prompt: '实现查找',
      systemPrompt: '用递归说明',
      temperature: 0,
      maxTokens: 150,
    });
    expect(historical.totalMs).toBe(
      events.find((e) => e.type === 'complete' && e.runId === input.runAId)
        .totalMs,
    );
    await api
      .post(`${runPath}/ai-score`)
      .send({ judgeProviderId: provider.id, judgeModelId: 'local-judge' })
      .expect(201);
    const status = await waitForScore(api, runPath);
    expect(status.aiScores).toHaveLength(1);
    expect(judge).toHaveBeenCalledTimes(1);
    const [{ userPrompt }] = judge.mock.calls[0];
    expect(userPrompt).toContain('实现查找');
    expect(userPrompt).toContain('用递归说明');
    expect(userPrompt).not.toMatch(/新问题|禁止递归/);
    await api
      .get(`${base}/compare`)
      .expect(200)
      .expect(({ body }) => {
        expect(body.task.criteria[0].text).toBe('说明复杂度');
        expect(body.blindReviews).toHaveLength(1);
        expect(body.blindReviews[0]).toMatchObject({
          id: saved.id,
          reason: input.reason,
          assessment,
        });
      });
  });

  describe('历史附件评分', () => {
    const original = Buffer.from('合成原文：候鸟飞越阿尔卑斯山。');
    const replacement = Buffer.from('合成替换内容：文件已更新。');
    const originalName = 'original-evidence.txt';
    const replacementName = 'replacement-evidence.txt';
    const judgeUrl = 'http://127.0.0.1/judge';
    let api: Awaited<ReturnType<typeof start>>;
    let runnerId: string;
    let judgeRequest: { judgeProviderId: string; judgeModelId: string };

    async function createProvider(name: string, apiBaseUrl: string) {
      const { body } = await api
        .post('/api/providers')
        .send({
          name,
          adapterType: 'openai',
          apiBaseUrl,
          apiKey: 'synthetic-only',
        })
        .expect(201);
      return body.id;
    }

    beforeAll(async () => {
      api = await start();
      runnerId = await createProvider(
        '附件运行夹具',
        'http://127.0.0.1/runner',
      );
      judgeRequest = {
        judgeProviderId: await createProvider('附件裁判夹具', judgeUrl),
        judgeModelId: 'attachment-judge',
      };
    });

    async function upload(
      bytes: Buffer,
      filename: string,
      contentType = 'text/plain',
    ) {
      const { body } = await api
        .post('/api/tasks/upload-attachment')
        .attach('file', bytes, { filename, contentType })
        .expect(201);
      const { filename: storedName, originalName, mimeType } = body;
      return { filename: storedName, originalName, mimeType };
    }

    async function runWithAttachment({
      bytes = original,
      filename = originalName,
      contentType = 'text/plain',
      mode = 'agentic',
    } = {}) {
      const file = await upload(bytes, filename, contentType);
      return { ...(await runWithFiles([file], mode)), file };
    }

    async function runWithFiles(
      attachmentFiles: Awaited<ReturnType<typeof upload>>[],
      mode = 'agentic',
    ) {
      const { body: task } = await api
        .post('/api/tasks')
        .send({
          title: '附件夹具',
          prompt: '参考附件回答。',
          mode,
          attachmentFiles,
        })
        .expect(201);
      const taskPath = `/api/tasks/${task.id}`;
      const { text } = await api
        .post(`${taskPath}/run`)
        .send({
          targets: [{ providerId: runnerId, modelId: 'attachment-agent' }],
        })
        .buffer(true)
        .expect(201);
      expect(text).toContain('"type":"complete"');
      const db = app!.get(PrismaService);
      const run = await db.taskRun.findFirstOrThrow({
        where: { taskId: task.id, status: 'completed' },
      });
      return { db, run, taskPath, runPath: `/api/runs/${run.id}` };
    }

    it('持久化运行时的 SHA-256，但只在同意后把原文交给所选裁判', async () => {
      const { db, run, file, taskPath, runPath } = await runWithAttachment();
      expect(JSON.parse(run.inputSnapshot!).attachmentFiles).toEqual([
        expect.objectContaining({
          ...file,
          sha256: createHash('sha256').update(original).digest('hex'),
        }),
      ]);
      expect(JSON.stringify(run)).not.toContain(original.toString('utf8'));
      expect(JSON.stringify(run)).not.toContain(original.toString('base64'));

      await api
        .patch(taskPath)
        .send({ attachmentFiles: [await upload(replacement, replacementName)] })
        .expect(200);
      const count = judge.mock.calls.length;
      await api
        .post(`${runPath}/ai-score`)
        .send({ ...judgeRequest, includeAttachmentContents: true })
        .expect(201);
      const status = await waitForScore(api, runPath);
      expect(status).toMatchObject({ processing: false });
      expect(judge).toHaveBeenCalledTimes(count + 1);
      const [call] = judge.mock.calls[count];
      expect(call).toMatchObject({
        apiBaseUrl: judgeUrl,
        modelId: judgeRequest.judgeModelId,
      });
      expect(call.userPrompt).toContain(originalName);
      expect(call.userPrompt).toContain(original.toString('utf8'));
      expect(call.userPrompt).not.toContain(replacementName);
      expect(call.userPrompt).not.toContain(replacement.toString('utf8'));
      const scored = await db.taskRun.findUniqueOrThrow({
        where: { id: run.id },
      });
      expect(JSON.parse(scored.aiScores!)).toMatchObject([judgeRequest]);
      expect(JSON.stringify(scored)).not.toContain(original.toString('utf8'));
      expect(JSON.stringify(scored)).not.toContain(original.toString('base64'));
    });

    it.each([
      ['未同意', {}, /同意/],
      ['旧快照缺摘要', {}, /指纹/],
      ['原文件被篡改', {}, /变更/],
      ['原文件已删除', {}, /无法读取/],
      [
        '无效文本编码',
        { bytes: Buffer.from([0xff, 0xfe, 0x41, 0x42]) },
        /UTF-8/,
      ],
      [
        'PDF 扩展名与实际字节不符',
        {
          bytes: original,
          filename: 'source.pdf',
          contentType: 'application/pdf',
        },
        /附件实际格式不符/,
      ],
      [
        'PNG 扩展名与实际字节不符',
        { bytes: original, filename: 'diagram.png', contentType: 'image/png' },
        /附件实际格式不符/,
      ],
      ['普通模式未提供的附件', { mode: 'simple' }, /普通模式未向模型提供/],
    ] as const)(
      '%s：拒绝 AI 评分后仍能保存并回读人工意见',
      async (scenario, options, reason) => {
        const { db, run, file, runPath } = await runWithAttachment(options);
        const filePath = join(dir, 'uploads', file.filename);
        if (scenario === '旧快照缺摘要') {
          await db.taskRun.update({
            where: { id: run.id },
            data: {
              inputSnapshot: JSON.stringify({
                ...JSON.parse(run.inputSnapshot!),
                attachmentFiles: [file],
              }),
            },
          });
        }
        if (scenario === '原文件被篡改') writeFileSync(filePath, replacement);
        if (scenario === '原文件已删除') rmSync(filePath);
        const count = judge.mock.calls.length;
        await api
          .post(`${runPath}/ai-score`)
          .send({
            ...judgeRequest,
            ...(scenario === '未同意'
              ? {}
              : { includeAttachmentContents: true, includeNativeFiles: true }),
          })
          .expect(409)
          .expect(({ body }) => expect(body.message).toMatch(reason));
        const unscored = await db.taskRun.findUniqueOrThrow({
          where: { id: run.id },
        });
        expect(unscored.aiScores).toBeNull();
        const manual = {
          score: 3,
          scoreNote: '人工意见：附件事实未核实，只评价回答结构。',
        };
        await api.patch(`${runPath}/score`).send(manual).expect(200);
        await api
          .get(runPath)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({
              ...manual,
              output: run.output,
              aiScores: null,
            });
          });
        expect(judge).toHaveBeenCalledTimes(count);
      },
    );

    describe('原生附件裁判', () => {
      const originalPdf = pdfFixture('ORIGINAL EVIDENCE: 42');
      const pdfName = 'original-witness.pdf';
      const pngName = 'original-chart.png';
      const modelId = 'native-judge';
      const unsupported = 'native-not-supported';
      const unreadable = 'native-unreadable';
      let judgeProviderId: string;
      let files: Awaited<ReturnType<typeof upload>>[];
      type Part = {
        type: string;
        file?: { filename: string; file_data: string };
        image_url?: { url: string };
      };
      const calls: Array<{
        url?: string;
        authorization?: string;
        model: string;
        pdfName?: string;
        pdf: Buffer;
        png: Buffer;
      }> = [];

      function decodeDataUrl(data: string | undefined, mediaType: string) {
        const prefix = `data:${mediaType};base64,`;
        return data?.startsWith(prefix)
          ? Buffer.from(data.slice(prefix.length), 'base64')
          : Buffer.alloc(0);
      }

      const loopback = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          const body: {
            model: string;
            messages: { role: string; content: string | Part[] }[];
          } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const user = body.messages.find((message) => message.role === 'user');
          const parts = Array.isArray(user?.content) ? user.content : [];
          const pdfPart = parts.find((part) => part.type === 'file')?.file;
          const image = parts.find(
            (part) => part.type === 'image_url',
          )?.image_url;
          const pdf = decodeDataUrl(pdfPart?.file_data, 'application/pdf');
          const png = decodeDataUrl(image?.url, 'image/png');
          calls.push({
            url: req.url,
            authorization: req.headers.authorization,
            model: body.model,
            pdfName: pdfPart?.filename,
            pdf,
            png,
          });

          const hasFiles = !!pdfPart || !!image;
          if (body.model === unsupported && hasFiles) {
            res.writeHead(415).end('fixture model cannot read native files');
            return;
          }
          const matches =
            pdfPart?.filename === pdfName &&
            pdf.equals(originalPdf) &&
            png.equals(pngFixture);
          let reply:
            | ReturnType<typeof scoreReply>
            | { unreadableReference: true } = { unreadableReference: true };
          if (body.model === unsupported || body.model === unreadable) {
            if (!hasFiles) reply = scoreReply('意外降级');
          } else if (matches) {
            reply = scoreReply(`原件合计 ${pdf.length + png.length} 字节`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              choices: [{ message: { content: JSON.stringify(reply) } }],
            }),
          );
        } catch {
          res.writeHead(400).end();
        }
      });

      beforeAll(async () => {
        loopback.listen(0, '127.0.0.1');
        await once(loopback, 'listening');
        nativeJudgeUrl = `http://127.0.0.1:${(loopback.address() as AddressInfo).port}`;
        judgeProviderId = await createProvider(
          '原生附件回环裁判',
          nativeJudgeUrl,
        );
        files = [
          await upload(originalPdf, pdfName, 'application/pdf'),
          await upload(pngFixture, pngName, 'image/png'),
        ];
      });

      afterAll(async () => {
        nativeJudgeUrl = undefined;
        if (!loopback.listening) return;
        const closed = once(loopback, 'close');
        loopback.close();
        loopback.closeAllConnections();
        await closed;
      });

      async function requestScore(runPath: string, judgeModelId: string) {
        await api
          .post(`${runPath}/ai-score`)
          .send({
            judgeProviderId,
            judgeModelId,
            includeAttachmentContents: true,
            includeNativeFiles: true,
          })
          .expect(201);
        return waitForScore(api, runPath);
      }

      function expectNativeCall(startIndex: number, model: string) {
        expect(calls.slice(startIndex)).toEqual([
          {
            url: '/v1/chat/completions',
            authorization: 'Bearer synthetic-only',
            model,
            pdfName,
            pdf: originalPdf,
            png: pngFixture,
          },
        ]);
      }

      it('经同意只向所选 OpenAI 裁判发送历史 PDF 和 PNG 的原始字节', async () => {
        const { db, run, taskPath, runPath } = await runWithFiles(files);
        expect(JSON.parse(run.inputSnapshot!).attachmentFiles).toEqual(
          files.map((file, index) =>
            expect.objectContaining({
              ...file,
              sha256: createHash('sha256')
                .update([originalPdf, pngFixture][index])
                .digest('hex'),
            }),
          ),
        );
        await api
          .patch(taskPath)
          .send({
            attachmentFiles: [
              await upload(
                pdfFixture('REPLACEMENT EVIDENCE'),
                'replacement.pdf',
                'application/pdf',
              ),
            ],
          })
          .expect(200);

        const before = calls.length;
        const stubCount = judge.mock.calls.length;
        for (const consent of [
          {},
          { includeAttachmentContents: true },
          { includeNativeFiles: true },
        ]) {
          await api
            .post(`${runPath}/ai-score`)
            .send({ judgeProviderId, judgeModelId: modelId, ...consent })
            .expect(409)
            .expect(({ body }) => expect(body.message).toMatch(/同意/));
        }
        expect(calls).toHaveLength(before);
        expect(judge).toHaveBeenCalledTimes(stubCount);

        const status = await requestScore(runPath, modelId);
        const expectedScore = {
          judgeProviderId,
          judgeModelId: modelId,
          overall: `原件合计 ${originalPdf.length + pngFixture.length} 字节`,
        };
        expect(status).toMatchObject({
          processing: false,
          aiScores: [expectedScore],
        });
        expectNativeCall(before, modelId);
        expect(judge).toHaveBeenCalledTimes(stubCount);
        const stored = await db.taskRun.findUniqueOrThrow({
          where: { id: run.id },
        });
        expect(JSON.parse(stored.aiScores!)).toMatchObject([expectedScore]);
        for (const bytes of [originalPdf, pngFixture]) {
          expect(JSON.stringify(run)).not.toContain(bytes.toString('base64'));
          expect(JSON.stringify(stored)).not.toContain(
            bytes.toString('base64'),
          );
        }
      });

      it.each([
        ['供应商拒收原生附件', unsupported, /裁判请求失败.*未保存评分/],
        [
          '裁判声明原生附件无法读取',
          unreadable,
          /裁判未能判读完整参考附件.*未保存评分/,
        ],
      ] as const)(
        '%s：报告后台错误而不降级或写分',
        async (_, model, reason) => {
          const { db, run, runPath } = await runWithFiles(files);
          const before = calls.length;
          const stubCount = judge.mock.calls.length;
          const status = await requestScore(runPath, model);
          expect(status).toMatchObject({
            processing: false,
            error: expect.stringMatching(reason),
            aiScores: null,
          });
          expectNativeCall(before, model);
          expect(judge).toHaveBeenCalledTimes(stubCount);
          expect(
            (await db.taskRun.findUniqueOrThrow({ where: { id: run.id } }))
              .aiScores,
          ).toBeNull();
        },
      );
    });
  });
});
