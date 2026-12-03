import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request = require('supertest');
import { App } from 'supertest/types';
import { AgentService } from '../agent/agent.service';
import { EncryptionService } from '../common/encryption.service';
import { AdapterFactory } from '../llm/factories/adapter.factory';
import { PrismaService } from '../prisma/prisma.service';
import { RunLifecycleService } from '../common/run-lifecycle.service';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

describe('任务验收清单', () => {
  const prisma = {
    task: {
      create: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
  };
  const task = { id: 'task-1', title: '任务', prompt: '回答', criteria: null };
  let app: INestApplication<App>;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TasksController],
      providers: [
        TasksService,
        { provide: PrismaService, useValue: prisma },
        { provide: EncryptionService, useValue: {} },
        { provide: AdapterFactory, useValue: {} },
        { provide: AgentService, useValue: {} },
        { provide: RunLifecycleService, useValue: {} },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(() => {
    jest.resetAllMocks();
    prisma.task.findUnique.mockResolvedValue(task);
    prisma.task.findMany.mockResolvedValue([task]);
    prisma.task.create.mockImplementation(({ data }) => ({ ...task, ...data }));
    prisma.task.update.mockImplementation(({ data }) => ({ ...task, ...data }));
  });
  afterAll(async () => {
    await app.close();
  });

  it('创建时修剪并保存标准，响应返回数组', async () => {
    const criteria = [{ kind: 'required', text: '包含结论' }];
    await request(app.getHttpServer())
      .post('/tasks')
      .send({
        title: task.title,
        prompt: task.prompt,
        criteria: [{ ...criteria[0], text: ' 包含结论 ' }],
      })
      .expect(201)
      .expect(({ body }) => expect(body.criteria).toEqual(criteria));
    expect(prisma.task.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ criteria: JSON.stringify(criteria) }),
      }),
    );
  });

  it.each(
    [
      [
        [
          {
            filename: 'data.csv',
            originalName: '数据.csv',
            mimeType: 'text/csv',
          },
        ],
      ],
      [
        {
          filename: 'folder/data.csv',
          originalName: '数据.csv',
          mimeType: 'text/csv',
        },
      ],
      [
        {
          filename: 'data.csv',
          originalName: 'folder/数据.csv',
          mimeType: 'text/csv',
        },
      ],
    ].map((attachmentFiles) => ({ attachmentFiles })),
  )('拒绝不是单层文件清单的附件元数据', async (patch) => {
    await request(app.getHttpServer())
      .post('/tasks')
      .send({ title: '附件', prompt: '读取数据', ...patch })
      .expect(400);
    expect(prisma.task.create).not.toHaveBeenCalled();
  });

  it('已有任务可以清除不兼容的旧附件清单，不必删除运行历史', async () => {
    await request(app.getHttpServer())
      .patch('/tasks/task-1')
      .send({ attachmentFiles: [] })
      .expect(200);
    expect(prisma.task.update).toHaveBeenCalledWith({
      where: { id: 'task-1' },
      data: { attachmentFiles: null },
    });
  });

  it('任务详情按与运行历史相同的数组格式返回早期单裁判记录', async () => {
    const entry = { judgeModelId: 'judge-v1', scores: [] };
    prisma.task.findUnique.mockResolvedValue({
      ...task,
      runs: [{ aiScores: JSON.stringify(entry), inputSnapshot: null }],
    });
    await request(app.getHttpServer())
      .get('/tasks/task-1')
      .expect(200)
      .expect(({ body }) => expect(body.runs[0].aiScores).toEqual([entry]));
  });

  it('旧任务返回空清单，更新可清空清单', async () => {
    await request(app.getHttpServer())
      .get('/tasks/task-1')
      .expect(200)
      .expect(({ body }) => expect(body.criteria).toEqual([]));
    await request(app.getHttpServer())
      .get('/tasks')
      .expect(200)
      .expect(({ body }) => expect(body[0].criteria).toEqual([]));
    await request(app.getHttpServer())
      .patch('/tasks/task-1')
      .send({ criteria: [] })
      .expect(200)
      .expect(({ body }) => expect(body.criteria).toEqual([]));
  });

  it('更新时拒绝重复文本和 null，不修改任务', async () => {
    for (const criteria of [
      null,
      [
        { kind: 'quality', text: '同一项' },
        { kind: 'required', text: ' 同一项 ' },
      ],
    ]) {
      await request(app.getHttpServer())
        .patch('/tasks/task-1')
        .send({ criteria })
        .expect(400);
    }
    expect(prisma.task.update).not.toHaveBeenCalled();
  });

  it.each([
    [
      '重复文本',
      [
        { kind: 'required', text: '相同' },
        { kind: 'quality', text: ' 相同 ' },
      ],
    ],
    ['空文本', [{ kind: 'required', text: '  ' }]],
    ['超长文本', [{ kind: 'required', text: '长'.repeat(201) }]],
    ['非法类型', [{ kind: 'other', text: '标准' }]],
    [
      '超过八项',
      Array.from({ length: 9 }, (_, i) => ({
        kind: 'quality',
        text: String(i),
      })),
    ],
    ['嵌套空数组', [[]]],
    ['嵌套合法对象数组', [[{ kind: 'required', text: '标准' }]]],
    ['空对象', [{}]],
    ['空值', [null]],
    ['字符串元素', ['标准']],
    ['非数组', null],
  ])('拒绝%s', async (_, criteria) => {
    await request(app.getHttpServer())
      .post('/tasks')
      .send({ title: task.title, prompt: task.prompt, criteria })
      .expect(400);
    expect(prisma.task.create).not.toHaveBeenCalled();
  });
});
