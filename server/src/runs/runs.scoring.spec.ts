import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import supertest = require('supertest');
import type { App } from 'supertest/types';
import { RunsController } from './runs.controller';
import { RunsService } from './runs.service';
import type { EncryptionService } from '../common/encryption.service';
import type { AdapterFactory } from '../llm/factories/adapter.factory';
import type { PrismaService } from '../prisma/prisma.service';

const snapshot = {
  version: 1,
  prompt: '运行时题目',
  systemPrompt: '运行时约束',
  mode: 'simple',
  temperature: 0.7,
  maxTokens: 4096,
  thinkingBudgetTokens: null,
  reasoningEffort: null,
  tools: [],
  maxIterations: null,
  agentTimeoutSec: null,
  dockerImage: null,
  attachmentFiles: [],
};
const run = {
  id: 'run-1',
  taskId: 'task-1',
  status: 'completed',
  output: '模型真实回答',
  thinkingOutput: null,
  agentTrace: null,
  aiScores: null,
  inputSnapshot: JSON.stringify(snapshot),
  task: { prompt: '后来修改的题目', systemPrompt: '后来修改的约束' },
};
const request = { judgeProviderId: 'judge', judgeModelId: 'judge-model' };
const judgeReply = {
  scores: [
    'accuracy',
    'completeness',
    'coherence',
    'creativity',
    'instructionFollowing',
  ].map((dimension) => ({
    dimension,
    score: 8,
    maxScore: 10,
    reasoning: '理由',
  })),
  overall: '裁判总结',
};
const trace = [
  { kind: 'tool_call', content: '测试退出码为零', toolName: 'run_tests' },
];

function setup(aiScores: string | null = null) {
  let stored = { ...run, aiScores };
  const taskRun = {
    findUnique: jest.fn().mockImplementation(() => stored),
    findMany: jest.fn().mockResolvedValue([run]),
    update: jest.fn().mockImplementation(({ data }) => {
      stored = { ...stored, ...data };
      return stored;
    }),
  };
  const transactionRun = {
    ...taskRun,
    findUnique: jest.fn().mockImplementation(() => stored),
  };
  const prisma = {
    $transaction: jest.fn(
      (
        operation: (tx: { taskRun: typeof transactionRun }) => Promise<unknown>,
      ) => operation({ taskRun: transactionRun }),
    ),
    taskRun,
    task: { findUnique: jest.fn().mockResolvedValue({ id: run.taskId }) },
    provider: {
      findUnique: jest.fn().mockResolvedValue({
        adapterType: 'openai',
        apiKey: 'encrypted-key',
        apiBaseUrl: 'https://judge.example.invalid',
      }),
    },
    blindReview: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const chat = jest.fn().mockResolvedValue(JSON.stringify(judgeReply));
  const service = new RunsService(
    prisma as unknown as PrismaService,
    { decrypt: () => 'key' } as unknown as EncryptionService,
    { get: () => ({ chat }) } as unknown as AdapterFactory,
  );
  return { chat, prisma, service, taskRun };
}

describe('裁判对原始附件的取证', () => {
  const text = '库存台账：蓝色零件 37 个。';
  const allow = { ...request, includeAttachmentContents: true };
  const allowOriginal = { ...allow, includeNativeFiles: true };
  const file = {
    originalName: '台账.csv',
    filename: 'ledger-fixture.csv',
    mimeType: 'text/csv',
    sha256: createHash('sha256').update(text).digest('hex'),
  };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'judge-files-'));
    mkdirSync(join(dir, 'uploads'));
    writeFileSync(join(dir, 'uploads', file.filename), text);
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  function withFile(files: object[], mode = 'agentic') {
    const deps = setup();
    deps.taskRun.findUnique.mockResolvedValue({
      ...run,
      inputSnapshot: JSON.stringify({
        ...snapshot,
        mode,
        attachmentFiles: files,
      }),
    });
    return deps;
  }
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQFNcCAACPAFPusXB2AAAAAElFTkSuQmCC';
  function withImage() {
    const bytes = Buffer.from(png, 'base64');
    const image = {
      filename: 'stored-fixture.png',
      originalName: '参考图.png',
      mimeType: 'image/png',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    writeFileSync(join(dir, 'uploads', image.filename), bytes);
    return withFile([file, image]);
  }

  it('旧客户端的文本授权不能用于上传整张原图', async () => {
    const { service, chat, taskRun } = withImage();
    await expect(service.aiScore(run.id, allow)).rejects.toMatchObject({
      status: 409,
    });
    expect(chat).not.toHaveBeenCalled();
    expect(taskRun.update).not.toHaveBeenCalled();
  });

  it('一起交付参考文本和原生图片，不把图片编码拼入提示词或保存为评分', async () => {
    const { service, chat, taskRun } = withImage();
    await service.aiScore(run.id, allowOriginal);
    expect(chat).toHaveBeenCalledTimes(1);
    const params = chat.mock.calls[0][0];
    expect(params.referenceFiles).toEqual([
      { name: '参考图.png', mediaType: 'image/png', data: png },
    ]);
    expect(params.userPrompt).toContain(text);
    expect(params.userPrompt).not.toContain(png);
    expect(params.userPrompt).not.toContain('stored-fixture.png');
    expect(JSON.stringify(taskRun.update.mock.calls)).not.toContain(png);
  });

  it.each(['供应商拒收', '裁判无法读取'] as const)(
    '%s：不重试纯文本，不接受附带的分数',
    async (failure) => {
      const { service, chat, taskRun } = withImage();
      if (failure === '供应商拒收')
        chat.mockRejectedValueOnce(new Error('模拟供应商回显：' + png));
      else
        chat.mockResolvedValueOnce(
          JSON.stringify({ ...judgeReply, unreadableReference: true }),
        );
      await expect(
        service.aiScore(run.id, allowOriginal),
      ).rejects.toMatchObject({
        status: 502,
        message: expect.stringMatching(/附件/),
      });
      expect(chat).toHaveBeenCalledTimes(1);
      expect(taskRun.update).not.toHaveBeenCalled();
    },
  );

  it('经同意才把原始参考文件的全体文本及显示名送给裁判，不发送本机路径', async () => {
    const { service, chat } = withFile([file]);
    await service.aiScore(run.id, allow);
    const prompt = chat.mock.calls[0][0].userPrompt;
    expect(prompt).toContain(text);
    expect(prompt).toContain(file.originalName);
    expect(prompt).not.toContain(dir);
    expect(prompt).not.toContain(file.filename);
  });
  it.each([
    '未同意',
    '旧快照',
    '内容不同',
    '简单模式',
    '非文本',
    '无效编码',
    '文本超限',
  ])('%s：不发送任何附件、不保存不完整的评分', async (reason) => {
    const ref = { ...file };
    if (reason === '旧快照') Reflect.deleteProperty(ref, 'sha256');
    if (reason === '内容不同')
      writeFileSync(join(dir, 'uploads', ref.filename), '另一个版本');
    if (reason === '非文本') ref.originalName = '扫描页.pdf';
    if (reason === '无效编码' || reason === '文本超限') {
      const bytes =
        reason === '无效编码'
          ? Buffer.from([0xc0, 0x80])
          : Buffer.alloc(64 * 1024 + 1, 'A');
      ref.sha256 = createHash('sha256').update(bytes).digest('hex');
      writeFileSync(join(dir, 'uploads', ref.filename), bytes);
    }
    const { service, chat, taskRun } = withFile(
      [ref],
      reason === '简单模式' ? 'simple' : 'agentic',
    );
    await expect(
      service.aiScore(run.id, reason === '未同意' ? request : allow),
    ).rejects.toMatchObject({ status: 409 });
    expect(chat).not.toHaveBeenCalled();
    expect(taskRun.update).not.toHaveBeenCalled();
  });
});

describe('裁判评分', () => {
  it.each(['running', 'cancelling', 'cancelled', 'interrupted', 'error'])(
    '不能将 %s 的部分输出当作已完成回答评分',
    async (status) => {
      const { service, chat, taskRun } = setup();
      taskRun.findUnique.mockResolvedValue({ ...run, status });
      await expect(service.aiScore(run.id, request)).rejects.toMatchObject({
        status: 409,
      });
      expect(chat).not.toHaveBeenCalled();
    },
  );

  it('使用运行的题目快照评分，不查询或发送修改后的任务', async () => {
    const { service, chat, taskRun } = setup();

    const result = await service.aiScore(run.id, request);

    expect(taskRun.findUnique).toHaveBeenCalledWith({ where: { id: run.id } });
    const { userPrompt } = chat.mock.calls[0][0];
    expect(userPrompt).toContain(snapshot.prompt);
    expect(userPrompt).toContain(snapshot.systemPrompt);
    expect(userPrompt).toContain(run.output);
    expect(userPrompt).not.toContain(run.task.prompt);
    expect(userPrompt).not.toContain(run.task.systemPrompt);
    expect(result.aiScores[0].scores).toEqual(
      judgeReply.scores.map((item, index) => ({
        ...item,
        weight: [0.25, 0.2, 0.2, 0.15, 0.2][index],
      })),
    );
    expect(result).toMatchObject({ inputSnapshot: snapshot });
  });

  it.each([
    [null, 409],
    ['{', 500],
    ['{"version":99}', 500],
    ['{"version":1,"prompt":12}', 500],
  ])('没有有效快照时拒绝评分（%p）', async (inputSnapshot, status) => {
    const { service, chat, taskRun } = setup();
    taskRun.findUnique.mockResolvedValue({ ...run, inputSnapshot });

    await expect(service.aiScore(run.id, request)).rejects.toMatchObject({
      status,
    });
    expect(chat).not.toHaveBeenCalled();
    expect(taskRun.update).not.toHaveBeenCalled();
  });

  it('裁判能区分工具成败，但不会收到工具参数或未知痕迹字段', async () => {
    const { service, chat, taskRun } = setup();
    const steps = [false, true].map((isError) => ({
      kind: 'tool_call',
      content: '工具输出相同',
      isError,
      toolInput: { headers: { 'X-Fixture': '仅供本地测试的请求头' } },
      futureField: '仅供本地测试的元数据',
    }));
    taskRun.findUnique.mockResolvedValue({
      ...run,
      agentTrace: JSON.stringify(steps),
    });

    await service.aiScore(run.id, request);

    const params = chat.mock.calls[0][0];
    expect(params.userPrompt).toContain(
      JSON.stringify(
        steps.map(({ kind, content, isError }) => ({ kind, content, isError })),
      ),
    );
    expect(JSON.stringify(params)).not.toContain('仅供本地测试');
  });

  it('只向裁判发送实际有效的痕迹，不重新加载运行或添加回答正文', async () => {
    const { service, chat, taskRun } = setup();
    taskRun.findUnique.mockReset().mockResolvedValueOnce({
      ...run,
      output: null,
      agentTrace: JSON.stringify([
        null,
        { kind: 'unknown', content: '损坏痕迹' },
        { kind: 'tool_result', content: '  ' },
        ...trace,
      ]),
    });

    await service.aiScore(run.id, request);

    expect(taskRun.findUnique).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(1);
    const { userPrompt } = chat.mock.calls[0][0];
    expect(userPrompt).toContain(trace[0].content);
    expect(userPrompt).not.toContain('## 模型回答');
    expect(userPrompt).not.toContain('损坏痕迹');
  });

  it.each([
    '',
    '[]',
    'not-json',
    '{}',
    '[null]',
    '[{"kind":"thinking","content":"只想未答"}]',
  ])('没有回答或有效痕迹时拒绝评分（%p）', async (agentTrace) => {
    const { service, chat, taskRun } = setup();
    taskRun.findUnique.mockResolvedValue({
      ...run,
      output: '  \n ',
      agentTrace,
    });

    await expect(service.aiScore(run.id, request)).rejects.toMatchObject({
      status: 409,
    });
    expect(chat).not.toHaveBeenCalled();
    expect(taskRun.update).not.toHaveBeenCalled();
  });

  it.each([
    ['空结果', ''],
    ['空分数', JSON.stringify({ ...judgeReply, scores: [] })],
    [
      '缺少维度',
      JSON.stringify({ ...judgeReply, scores: judgeReply.scores.slice(1) }),
    ],
    [
      '重复维度',
      JSON.stringify({
        ...judgeReply,
        scores: [judgeReply.scores[1], ...judgeReply.scores.slice(1)],
      }),
    ],
    [
      '额外维度',
      JSON.stringify({
        ...judgeReply,
        scores: [
          ...judgeReply.scores,
          { ...judgeReply.scores[0], dimension: 'other' },
        ],
      }),
    ],
    [
      '无效条目',
      JSON.stringify({
        ...judgeReply,
        scores: [null, ...judgeReply.scores.slice(1)],
      }),
    ],
    [
      '无效量表',
      JSON.stringify({
        ...judgeReply,
        scores: [
          { ...judgeReply.scores[0], maxScore: 5 },
          ...judgeReply.scores.slice(1),
        ],
      }),
    ],
    [
      '溢出分值',
      JSON.stringify(judgeReply).replace('"score":8', '"score":1e309'),
    ],
    ...[undefined, null, '', '7', 0, 11, true].map((score) => [
      `无效分值 ${JSON.stringify(score)}`,
      JSON.stringify({
        ...judgeReply,
        scores: [
          { ...judgeReply.scores[0], score },
          ...judgeReply.scores.slice(1),
        ],
      }),
    ]),
  ])('裁判返回%s时拒绝写入，不自动补分', async (_, reply) => {
    const { service, chat, taskRun } = setup();
    chat.mockResolvedValue(reply);

    await expect(service.aiScore(run.id, request)).rejects.toMatchObject({
      status: 502,
    });
    expect(taskRun.update).not.toHaveBeenCalled();
  });

  it('启动后台评分时立即报告旧运行没有快照', async () => {
    const { service, chat, taskRun } = setup();
    const controller = new RunsController(service);
    taskRun.findUnique.mockResolvedValue({ ...run, inputSnapshot: null });

    await expect(
      Promise.resolve().then(() => controller.aiScore(run.id, request)),
    ).rejects.toMatchObject({ status: 409 });
    expect(chat).not.toHaveBeenCalled();
  });

  it('轮询后台评分状态时可看到裁判返回内容无效', async () => {
    const { service, chat, taskRun } = setup();
    const controller = new RunsController(service);
    chat.mockResolvedValue('');

    expect(await controller.aiScore(run.id, request)).toMatchObject({
      processing: true,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await controller.aiScoreStatus(run.id)).toMatchObject({
      processing: false,
      error: expect.any(String),
    });
    expect(taskRun.update).not.toHaveBeenCalled();
  });
});

describe('评分写入', () => {
  const saved = {
    ...judgeReply,
    ...request,
    judgeModelId: 'earlier-judge',
    judgedAt: '2026-11-27T00:00:00.000Z',
  };

  it('保留等待裁判回复期间另一裁判写入的评分', async () => {
    const { chat, prisma, service } = setup(JSON.stringify([saved]));
    chat.mockImplementationOnce(async () => {
      expect(prisma.$transaction).not.toHaveBeenCalled();
      await service.aiScore(run.id, {
        ...request,
        judgeModelId: 'other-judge',
      });
      return JSON.stringify(judgeReply);
    });

    expect((await service.aiScore(run.id, request)).aiScores).toMatchObject([
      { judgeModelId: saved.judgeModelId },
      { judgeModelId: 'other-judge' },
      { judgeModelId: request.judgeModelId },
    ]);
  });

  it('不会恢复等待裁判回复期间已删除的评分', async () => {
    const { chat, prisma, service } = setup(JSON.stringify([saved]));
    chat.mockImplementationOnce(async () => {
      await service.deleteAiScore(run.id, 0);
      return JSON.stringify(judgeReply);
    });

    expect((await service.aiScore(run.id, request)).aiScores).toMatchObject([
      { judgeModelId: request.judgeModelId },
    ]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it.each(['bad', '1x', '1.0', '1e0', '0x1', '%20'])(
    '删除路由拒绝非法索引 %s，不写入',
    async (index) => {
      const { prisma, service, taskRun } = setup(
        JSON.stringify([saved, saved]),
      );
      const module = await Test.createTestingModule({
        controllers: [RunsController],
        providers: [{ provide: RunsService, useValue: service }],
      }).compile();
      const app = module.createNestApplication<INestApplication<App>>();
      app.useGlobalPipes(
        new ValidationPipe({ transform: true, whitelist: true }),
      );
      try {
        await app.listen(0, '127.0.0.1');
        await supertest(app.getHttpServer())
          .delete(`/runs/${run.id}/ai-score/${index}`)
          .expect(400);
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(taskRun.update).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it.each([NaN, 1.5, -1, 2, Number.MAX_SAFE_INTEGER + 1])(
    '直接调用删除服务也拒绝非法索引 %p，不写入',
    async (index) => {
      const { service, taskRun } = setup(JSON.stringify([saved, saved]));
      await expect(service.deleteAiScore(run.id, index)).rejects.toMatchObject({
        status: 400,
      });
      expect(taskRun.update).not.toHaveBeenCalled();
    },
  );

  it.each(['', '{', '{}', 'null', '[null]'])(
    '已存评分损坏时两种写入都不覆盖原值（%p）',
    async (aiScores) => {
      const { service, taskRun } = setup(aiScores);

      await expect(service.aiScore(run.id, request)).rejects.toMatchObject({
        status: 500,
      });
      await expect(service.deleteAiScore(run.id, 0)).rejects.toMatchObject({
        status: 500,
      });
      expect(taskRun.update).not.toHaveBeenCalled();
    },
  );
});

describe('运行返回格式', () => {
  it('单项、列表、比较和人工评分响应都返回已解析的运行快照', async () => {
    const { service } = setup();

    expect((await service.findOne(run.id)).inputSnapshot).toEqual(snapshot);
    expect((await service.findAll({}))[0].inputSnapshot).toEqual(snapshot);
    expect(
      (await service.compareByTask(run.taskId)).runs[0].inputSnapshot,
    ).toEqual(snapshot);
    expect(await service.score(run.id, { score: 4 })).toMatchObject({
      inputSnapshot: snapshot,
    });
  });

  it('列表和比较返回按起止时间计算的全程耗时，不用首响应延迟回填', async () => {
    const { service, taskRun } = setup();
    const completed = {
      ...run,
      startedAt: new Date(1000),
      completedAt: new Date(2200),
      latencyMs: 100,
    };
    taskRun.findMany.mockResolvedValue([
      completed,
      { ...completed, startedAt: null },
    ]);

    expect(await service.findAll({})).toMatchObject([
      { totalMs: 1200 },
      { totalMs: null },
    ]);
    expect((await service.compareByTask(run.taskId)).runs).toMatchObject([
      { totalMs: 1200 },
      { totalMs: null },
    ]);
  });
});
