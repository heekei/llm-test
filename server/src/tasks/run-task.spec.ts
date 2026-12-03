import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Subject } from 'rxjs';
import { RunTaskDto } from './dto/run-task.dto';
import { CreateTaskDto } from './dto/task.dto';
import { TasksService } from './tasks.service';

const target = { providerId: 'p', modelId: 'manual-model' };

describe('运行目标校验', () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  const validate = (targets: unknown) =>
    pipe.transform({ targets }, { type: 'body', metatype: RunTaskDto });
  const validateDefaultTarget = (value: Record<string, unknown>) =>
    pipe.transform({ title: 'test', prompt: 'question', defaultTargets: [value] }, {
      type: 'body', metatype: CreateTaskDto,
    });

  it.each(['low', 'medium', 'high'])('创建与运行都保留目标档位 %s', async (reasoningEffort) => {
    const specified = { ...target, reasoningEffort };
    const preset = { ...specified, providerName: 'Test provider' };
    await expect(validate([specified])).resolves.toEqual({ targets: [specified] });
    await expect(validateDefaultTarget(preset)).resolves.toMatchObject({ defaultTargets: [preset] });
  });

  it.each(['', 'xhigh', null, 1])('创建与运行都拒绝无效目标档位 %j', async (reasoningEffort) => {
    const specified = { ...target, reasoningEffort };
    await expect(validate([specified])).rejects.toBeInstanceOf(BadRequestException);
    await expect(validateDefaultTarget({ ...specified, providerName: 'Test provider' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['空列表', []],
    ['重复的供应商和模型组合', [target, { ...target }]],
    ['空供应商 ID', [{ ...target, providerId: '' }]],
    ['全空白模型 ID', [{ ...target, modelId: '  ' }]],
    ['嵌套数组', [[target]]],
    ['缺少模型 ID', [{ providerId: 'p' }]],
    ['空元素', [null]],
  ])('拒绝%s', async (_, targets) => {
    await expect(validate(targets)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('拒绝超过八个目标，即使每个目标都不同', async () => {
    const targets = Array.from({ length: 9 }, (_, index) => ({
      ...target,
      modelId: `model-${index}`,
    }));
    await expect(validate(targets)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('接受八个不同目标，包括同模型的不同供应商及同供应商的不同手填模型', async () => {
    const targets = [
      target,
      { ...target, providerId: 'other-provider' },
      ...Array.from({ length: 6 }, (_, index) => ({
        ...target,
        modelId: `model-${index}`,
      })),
    ];
    await expect(validate(targets)).resolves.toEqual({ targets });
  });
});

it.each([
  ['供应商不存在', null, 'Provider p not found'],
  ['凭据解密失败', { apiKey: 'synthetic' }, '无法解密测试凭据'],
])(
  'Agent 准备失败（%s）时发送错误事件并保存终态',
  async (_, provider, message) => {
    const update = jest.fn();
    const runAgent = jest.fn();
    const db = {
      provider: { findUnique: jest.fn().mockResolvedValue(provider) },
      taskRun: { update },
    };
    const service = new TasksService(
      db as never,
      {
        decrypt: () => {
          throw new Error(message);
        },
      } as never,
      {} as never,
      { runAgent } as never,
      {
        finish: async (
          id: string,
          data: { status: string; error?: string },
        ) => {
          await update({ where: { id }, data });
          return { status: data.status, error: data.error };
        },
      } as never,
    );
    const out = new Subject<{ data: string }>();
    const events: unknown[] = [];
    out.subscribe(({ data }) => events.push(JSON.parse(data)));

    await expect(
      service['executeRun'](
        { mode: 'agentic' },
        { id: 'run' },
        target,
        out,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();

    expect(runAgent).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'run' },
      data: expect.objectContaining({
        status: 'error',
        error: message,
        completedAt: expect.any(Date),
      }),
    });
    expect(events).toEqual([{ type: 'error', runId: 'run', error: message }]);
  },
);
