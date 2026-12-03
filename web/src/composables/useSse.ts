import { ref } from 'vue';

export interface SseDeltaPayload {
  type: 'delta';
  runId: string;
  content: string;
}
export interface SseThinkingPayload {
  type: 'thinking';
  runId: string;
  content: string;
}
export interface SseCreatedPayload {
  type: 'created';
  runId: string;
  providerId: string;
  modelId: string;
}
export interface SseCompletePayload {
  type: 'complete';
  runId: string;
  output: string;
  thinkingOutput?: string | null;
  latencyMs: number | null;
  totalMs?: number | null;
}
export interface SseErrorPayload {
  type: 'error';
  runId?: string;
  error: string;
}
export interface SseTerminatedPayload {
  type: 'cancelled' | 'interrupted';
  runId: string;
  error?: string | null;
  output?: string | null;
  thinkingOutput?: string | null;
}
export interface SseStatusUnconfirmedPayload {
  type: 'status_unconfirmed';
  runId: string;
  error: string;
}
export interface SseDonePayload {
  type: 'done';
}

// ---- NEW: Agentic evaluation event types ----
export interface SseAgentIterationPayload {
  type: 'agent_iteration';
  runId: string;
  iteration: number;
}
export interface SseToolCallPayload {
  type: 'tool_call';
  runId: string;
  toolCallId: string;
  toolName: string;
  input: object;
}
export interface SseToolResultPayload {
  type: 'tool_result';
  runId: string;
  toolCallId: string;
  result: string;
  isError: boolean;
  latencyMs: number;
}

export type SseEvent =
  | SseDeltaPayload
  | SseThinkingPayload
  | SseCreatedPayload
  | SseCompletePayload
  | SseErrorPayload
  | SseTerminatedPayload
  | SseStatusUnconfirmedPayload
  | SseDonePayload
  | SseAgentIterationPayload
  | SseToolCallPayload
  | SseToolResultPayload;

export interface UseSseOptions {
  onCreated?: (runId: string, providerId: string, modelId: string) => void;
  onThinking?: (runId: string, content: string) => void;
  onDelta?: (runId: string, content: string) => void;
  onComplete?: (runId: string, data: SseCompletePayload) => void;
  onError?: (runId: string | undefined, error: string) => void;
  onTerminated?: (data: SseTerminatedPayload) => void;
  onStatusUnconfirmed?: (runId: string) => void;
  onAgentIteration?: (runId: string, iteration: number) => void;
  onToolCall?: (runId: string, data: SseToolCallPayload) => void;
  onToolResult?: (runId: string, data: SseToolResultPayload) => void;
}

export function useSse(opts: UseSseOptions = {}) {
  const isStreaming = ref(false);
  let controller: AbortController | null = null;

  async function startStream(url: string, body: unknown): Promise<void> {
    stopStream();
    const stream = new AbortController();
    controller = stream;
    isStreaming.value = true;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal: stream.signal,
      });
      if (stream.signal.aborted) return;
      if (!res.ok || !res.body) {
        const message = await res.text().catch(() => '');
        if (!stream.signal.aborted) {
          opts.onError?.(undefined, message || `HTTP ${res.status}`);
        }
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (stream.signal.aborted) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE messages are separated by \n\n
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          handleRawEvent(rawEvent);
        }
      }
    } catch {
      // 传输失败无法确定服务端运行的结果。
    } finally {
      if (controller === stream) {
        controller = null;
        isStreaming.value = false;
      }
    }
  }

  function handleRawEvent(raw: string) {
    // Each event may have multiple "data:" lines; collect their JSON payloads
    const lines = raw.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const jsonStr = trimmed.slice(5).trim();
      if (!jsonStr) continue;
      if (jsonStr === '[DONE]') continue;
      let evt: SseEvent;
      try {
        evt = JSON.parse(jsonStr) as SseEvent;
      } catch (e) {
        console.warn('[SSE] Failed to parse JSON:', jsonStr, e);
        continue;
      }
      dispatch(evt);
    }
  }

  function dispatch(evt: SseEvent) {
    switch (evt.type) {
      case 'created':
        opts.onCreated?.(evt.runId, evt.providerId, evt.modelId);
        break;
      case 'thinking':
        opts.onThinking?.(evt.runId, evt.content);
        break;
      case 'delta':
        opts.onDelta?.(evt.runId, evt.content);
        break;
      case 'complete':
        opts.onComplete?.(evt.runId, evt);
        break;
      case 'error':
        opts.onError?.(evt.runId, evt.error);
        break;
      case 'cancelled':
      case 'interrupted':
        opts.onTerminated?.(evt);
        break;
      case 'status_unconfirmed':
        opts.onStatusUnconfirmed?.(evt.runId);
        break;
      case 'done':
        break;
      case 'agent_iteration':
        opts.onAgentIteration?.(evt.runId, evt.iteration);
        break;
      case 'tool_call':
        opts.onToolCall?.(evt.runId, evt);
        break;
      case 'tool_result':
        opts.onToolResult?.(evt.runId, evt);
        break;
    }
  }

  function stopStream() {
    if (controller) {
      controller.abort();
      controller = null;
    }
    isStreaming.value = false;
  }

  return { startStream, stopStream, isStreaming };
}
