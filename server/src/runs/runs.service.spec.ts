import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request = require('supertest');
import { App } from 'supertest/types';
import { EncryptionService } from '../common/encryption.service';
import { AdapterFactory } from '../llm/factories/adapter.factory';
import { PrismaService } from '../prisma/prisma.service';
import { RunsController } from './runs.controller';
import { RunsService } from './runs.service';

describe('盲评', () => {
  const task = { id: 'task-1', title: '测试任务', prompt: '请作答' };
  const runA = {
    id: 'run-a',
    taskId: task.id,
    status: 'completed',
    output: '回答 A',
  };
  const runB = { ...runA, id: 'run-b', output: '回答 B' };
  const input = {
    runAId: runA.id,
    runBId: runB.id,
    verdict: 'b',
    reason: '回答 B 更完整',
  };
  const saved = {
    id: 'review-1',
    ...input,
    assessment: [],
    createdAt: '2026-11-27T00:00:00.000Z',
  };
  const route = `/api/tasks/${task.id}`;
  const prisma = {
    $transaction: jest.fn(),
    task: { findUnique: jest.fn() },
    taskRun: { findMany: jest.fn() },
    blindReview: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
    },
  };
  let app: INestApplication<App>;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [RunsController],
      providers: [
        RunsService,
        { provide: PrismaService, useValue: prisma },
        { provide: EncryptionService, useValue: {} },
        { provide: AdapterFactory, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation(async (operation) =>
      operation(prisma),
    );
    prisma.task.findUnique.mockResolvedValue(task);
    prisma.taskRun.findMany.mockResolvedValue([runB, runA]);
    prisma.blindReview.create.mockResolvedValue({
      ...saved,
      assessment: null,
      createdAt: new Date(saved.createdAt),
    });
    prisma.blindReview.findMany.mockResolvedValue([
      { ...saved, assessment: null },
    ]);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('逐项盲评', () => {
    const criteria = [
      { kind: 'required', text: '包含结论' },
      { kind: 'quality', text: '表达清晰' },
    ];
    const assessment = [
      { ...criteria[0], a: 'pass', b: 'fail' },
      { ...criteria[1], a: 'unclear', b: 'pass' },
    ];

    beforeEach(() => {
      prisma.task.findUnique.mockResolvedValue({
        ...task,
        criteria: JSON.stringify(criteria),
      });
    });

    it('写入事务看到已变更的清单时拒绝旧评项', async () => {
      const tx = {
        ...prisma,
        task: {
          findUnique: jest.fn().mockResolvedValue({ ...task, criteria: '[]' }),
        },
      };
      prisma.$transaction.mockImplementationOnce(async (operation) =>
        operation(tx),
      );
      await request(app.getHttpServer())
        .post(`${route}/blind-reviews`)
        .send({ ...input, assessment })
        .expect(409);
      expect(prisma.blindReview.create).not.toHaveBeenCalled();
    });

    it('保存服务端标准快照，并在提交和比较时返回解析后的评项', async () => {
      prisma.blindReview.create.mockResolvedValue({
        ...saved,
        assessment: JSON.stringify(assessment),
      });
      prisma.blindReview.findMany.mockResolvedValue([
        { ...saved, assessment: JSON.stringify(assessment) },
      ]);
      await request(app.getHttpServer())
        .post(`${route}/blind-reviews`)
        .send({ ...input, assessment })
        .expect(201, { ...saved, assessment });
      expect(prisma.blindReview.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { ...input, assessment: JSON.stringify(assessment) },
        }),
      );
      await request(app.getHttpServer())
        .get(`${route}/compare`)
        .expect(200)
        .expect(({ body }) => {
          expect(body.task.criteria).toEqual(criteria);
          expect(body.blindReviews[0].assessment).toEqual(assessment);
        });
    });

    it.each([
      ['缺少评项', undefined, 409],
      ['跳过评项', assessment.slice(0, 1), 409],
      ['过期标准', [{ ...assessment[0], text: '旧标准' }, assessment[1]], 409],
      ['额外标准', [...assessment, assessment[0]], 409],
      ['颠倒标准', [...assessment].reverse(), 409],
      ['非法评定', [{ ...assessment[0], a: 'yes' }, assessment[1]], 400],
    ])('拒绝%s', async (_, value, status) => {
      await request(app.getHttpServer())
        .post(`${route}/blind-reviews`)
        .send({ ...input, assessment: value })
        .expect(status);
      expect(prisma.blindReview.create).not.toHaveBeenCalled();
    });

    it('相同 requestId 的重试按历史快照匹配，标准变更后仍可返回', async () => {
      const requestId = '0123456789abcdef0123456789abcdef';
      const findUnique = jest.fn().mockResolvedValue({
        ...saved,
        id: requestId,
        assessment: JSON.stringify(assessment),
        runA: { taskId: task.id },
      });
      prisma.$transaction.mockImplementation(async (operation) =>
        operation({
          ...prisma,
          blindReview: { ...prisma.blindReview, findUnique },
        }),
      );
      prisma.task.findUnique.mockResolvedValue({ ...task, criteria: '[]' });
      await request(app.getHttpServer())
        .post(`${route}/blind-reviews`)
        .send({ ...input, requestId, assessment })
        .expect(201, { ...saved, id: requestId, assessment });
      await request(app.getHttpServer())
        .post(`${route}/blind-reviews`)
        .send({
          ...input,
          requestId,
          assessment: [{ ...assessment[0], a: 'fail' }, assessment[1]],
        })
        .expect(409);
      expect(prisma.blindReview.create).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['嵌套空数组', [[]]],
    [
      '嵌套合法对象数组',
      [[{ kind: 'required', text: '标准', a: 'pass', b: 'fail' }]],
    ],
    ['空对象', [{}]],
    ['空值', [null]],
    ['字符串元素', ['标准']],
    [
      '超过八项',
      Array.from({ length: 9 }, (_, i) => ({
        kind: 'required',
        text: String(i),
        a: 'pass',
        b: 'fail',
      })),
    ],
  ])('拒绝非法评项：%s', async (_, assessment) => {
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send({ ...input, assessment })
      .expect(400);
    expect(prisma.blindReview.create).not.toHaveBeenCalled();
  });

  it.each([
    '{',
    '{}',
    '[[]]',
    '[{}]',
    '[null]',
    '[{"kind":"required","text":""}]',
  ])('损坏的已存标准 %s 不得作为空清单评分', async (criteria) => {
    prisma.task.findUnique.mockResolvedValue({ ...task, criteria });
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send(input)
      .expect(500);
    expect(prisma.blindReview.create).not.toHaveBeenCalled();
  });

  it('损坏的已存评项不得作为空评项返回幂等重试', async () => {
    const requestId = '0123456789abcdef0123456789abcdef';
    prisma.blindReview.findUnique.mockResolvedValue({
      ...saved,
      id: requestId,
      assessment: '[[]]',
      runA: { taskId: task.id },
    });
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send({ ...input, requestId })
      .expect(500);
  });

  it('无标准时拒绝客户端自加评项', async () => {
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send({
        ...input,
        assessment: [
          { kind: 'required', text: '额外项', a: 'pass', b: 'fail' },
        ],
      })
      .expect(409);
    expect(prisma.blindReview.create).not.toHaveBeenCalled();
  });

  it('按提交顺序保存 A/B 和修剪后的理由', async () => {
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send({ ...input, reason: `  ${input.reason}\n` })
      .expect(201, saved);

    expect(prisma.blindReview.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: input }),
    );
  });

  describe('requestId', () => {
    const requestId = '0123456789abcdef0123456789abcdef';
    const body = { ...input, requestId };
    const review = { ...saved, id: requestId };
    const persisted = {
      ...review,
      assessment: null,
      runA: { taskId: task.id },
    };
    const submit = (payload: object, taskId = task.id) =>
      request(app.getHttpServer())
        .post(`/api/tasks/${taskId}/blind-reviews`)
        .send(payload);

    beforeEach(() => {
      prisma.blindReview.findUnique.mockResolvedValue(null);
      prisma.blindReview.create.mockResolvedValue({
        ...review,
        assessment: null,
      });
    });

    it('重试时返回相同记录，不再写入', async () => {
      await submit(body).expect(201, review);
      prisma.blindReview.findUnique.mockResolvedValue(persisted);
      await submit({ ...body, reason: `  ${input.reason}  ` }).expect(
        201,
        review,
      );
      expect(prisma.blindReview.create).toHaveBeenCalledTimes(1);
      expect(prisma.blindReview.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: { ...input, id: requestId } }),
      );
    });

    it('并发请求都未读到记录时，用主键冲突返回已存记录', async () => {
      prisma.blindReview.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValue(persisted);
      prisma.blindReview.create
        .mockResolvedValueOnce({ ...review, assessment: null })
        .mockRejectedValueOnce(
          new Prisma.PrismaClientKnownRequestError('主键冲突', {
            code: 'P2002',
            clientVersion: Prisma.prismaVersion.client,
          }),
        );

      await Promise.all([
        submit(body).expect(201, review),
        submit(body).expect(201, review),
      ]);
      expect(prisma.blindReview.create).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['理由', { reason: '不同理由' }, task.id],
      ['结论', { verdict: 'a' }, task.id],
      ['配对顺序', { runAId: runB.id, runBId: runA.id }, task.id],
      ['任务', {}, 'task-2'],
    ])('同一个 requestId 不能用于不同的%s', async (_, patch, taskId) => {
      prisma.blindReview.findUnique.mockResolvedValue(persisted);
      await submit({ ...body, ...patch }, taskId).expect(409, {
        message: '该 requestId 已用于其他盲评',
        error: 'Conflict',
        statusCode: 409,
      });
      expect(prisma.blindReview.create).not.toHaveBeenCalled();
    });

    it('使用新 requestId 可以再次保存同一配对的盲评', async () => {
      const otherId = 'fedcba9876543210fedcba9876543210';
      prisma.blindReview.create
        .mockResolvedValueOnce({ ...review, assessment: null })
        .mockResolvedValueOnce({ ...review, id: otherId, assessment: null });
      await submit(body).expect(201, review);
      await submit({ ...body, requestId: otherId }).expect(201, {
        ...review,
        id: otherId,
      });
      expect(
        prisma.blindReview.create.mock.calls.map(([args]) => args.data.id),
      ).toEqual([requestId, otherId]);
    });

    it.each(['1'.repeat(31), requestId.toUpperCase(), null, 123])(
      '拒绝非法 requestId %p',
      async (invalidId) => {
        await submit({ ...body, requestId: invalidId }).expect(400);
        expect(prisma.blindReview.create).not.toHaveBeenCalled();
      },
    );
  });

  it('在保留任务与运行结果的同时按任务读取盲评', async () => {
    await request(app.getHttpServer())
      .get(`${route}/compare`)
      .expect(200, {
        task: { ...task, criteria: [] },
        runs: [runB, runA],
        blindReviews: [saved],
      });

    expect(prisma.blindReview.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { runA: { taskId: task.id } } }),
    );
  });

  it.each([
    ['相同运行', { runBId: runA.id }],
    ['非法判断', { verdict: 'other' }],
    ['空理由', { reason: ' \n\t ' }],
    ['超长理由', { reason: '长'.repeat(1001) }],
    ['缺少有效运行 ID', { runBId: ' ' }],
  ])('拒绝%s，不保存盲评', async (_, patch) => {
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send({ ...input, ...patch })
      .expect(400);
    expect(prisma.blindReview.create).not.toHaveBeenCalled();
  });

  it.each([
    ['跨任务运行', { ...runB, taskId: 'task-2' }],
    ['尚未完成的运行', { ...runB, status: 'running' }],
    ['正文为空的运行', { ...runB, output: ' \n ' }],
  ])('拒绝%s，不保存盲评', async (_, ineligibleRun) => {
    prisma.taskRun.findMany.mockResolvedValue([runA, ineligibleRun]);
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send(input)
      .expect(400);
    expect(prisma.blindReview.create).not.toHaveBeenCalled();
  });

  it('任务不存在时返回 404，不保存盲评', async () => {
    prisma.task.findUnique.mockResolvedValue(null);
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send(input)
      .expect(404)
      .expect(({ body }) => {
        expect(body.message).toBe(`任务 ${task.id} 未找到`);
      });
    expect(prisma.blindReview.create).not.toHaveBeenCalled();
  });

  it('运行不存在时返回 404，不保存盲评', async () => {
    prisma.taskRun.findMany.mockResolvedValue([runA]);
    await request(app.getHttpServer())
      .post(`${route}/blind-reviews`)
      .send(input)
      .expect(404)
      .expect(({ body }) => {
        expect(body.message).toBe(`运行 ${runB.id} 未找到`);
      });
    expect(prisma.blindReview.create).not.toHaveBeenCalled();
  });
});
