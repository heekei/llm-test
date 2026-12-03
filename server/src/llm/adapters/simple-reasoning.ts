import type { ReasoningEffort } from '../../common/reasoning-effort';
import type { StreamChatParams } from './adapter.interface';

export async function* streamSimpleReasoning(
  adapterType: string,
  params: StreamChatParams,
  effort: ReasoningEffort,
): AsyncGenerator<string> {
  const { signal, modelId, apiKey } = params;
  signal?.throwIfAborted();
  const { streamText, APICallError } = await import('ai');
  const base = params.apiBaseUrl.replace(/\/+$/, '');
  const settings = {
    system: params.systemPrompt,
    prompt: params.userPrompt,
    maxOutputTokens: params.maxTokens,
    abortSignal: signal,
    maxRetries: 0,
    // 错误从流返回，不让 SDK 打印完整请求上下文。
    onError: () => {},
  };

  const result = await (async () => {
    if (adapterType === 'openai') {
      const { createOpenAICompatible } =
        await import('@ai-sdk/openai-compatible');
      const provider = createOpenAICompatible({
        name: 'openai-compatible',
        baseURL: base.endsWith('/v1') ? base : `${base}/v1`,
        apiKey,
        transformRequestBody: ({ max_tokens, ...body }) => ({
          ...body,
          max_completion_tokens: max_tokens,
        }),
      });
      signal?.throwIfAborted();
      return streamText({
        ...settings,
        model: provider.chatModel(modelId),
        reasoning: effort,
      });
    }
    if (adapterType === 'anthropic') {
      const { createAnthropic } = await import('@ai-sdk/anthropic');
      const provider = createAnthropic({ baseURL: `${base}/v1`, apiKey });
      signal?.throwIfAborted();
      return streamText({
        ...settings,
        model: provider(modelId),
        providerOptions: {
          anthropic: { thinking: { type: 'adaptive' }, effort },
        },
      });
    }
    throw new Error('该供应商协议不支持目标思考强度');
  })();

  let finished = false;
  for await (const part of result.stream) {
    signal?.throwIfAborted();
    switch (part.type) {
      case 'text-delta':
      case 'reasoning-delta':
        yield JSON.stringify({
          kind: part.type === 'text-delta' ? 'text' : 'thinking',
          content: part.text,
        });
        break;
      case 'error': {
        const status = APICallError.isInstance(part.error)
          ? part.error.statusCode
          : undefined;
        if (status === 400 || status === 422) {
          throw new Error(
            `供应商拒绝请求（HTTP ${status}），请确认模型支持所选思考强度`,
          );
        }
        throw new Error(
          status ? `供应商请求失败（HTTP ${status}）` : '供应商流返回错误',
        );
      }
      case 'abort':
        throw new DOMException('供应商流已中止', 'AbortError');
      case 'finish':
        // 兼容网关的异常结束原因可能被 SDK 归类为 other。
        if (
          [part.finishReason, part.rawFinishReason].some(
            (reason) => reason === 'error' || reason === 'interrupted',
          )
        ) {
          throw new Error('供应商流未正常结束');
        }
        finished = true;
        break;
    }
  }
  signal?.throwIfAborted();
  if (!finished) throw new Error('供应商流未正常结束');
}
