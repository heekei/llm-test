import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Subject } from 'rxjs';
import { AdapterFactory } from '../llm/factories/adapter.factory';
import { DockerService, SandboxCleanupError } from './docker.service';
import { runDurationMs } from '../common/run-duration';
import { parseRunInputSnapshot } from '../common/run-input-snapshot';
import { stageRunAttachments } from '../common/attachment-evidence';
import { ToolRegistryService } from './tools/tool-registry.service';
import {
  ContentBlockToolUse,
  ContentBlockToolResult,
  ConversationMessage,
} from '../llm/adapters/adapter.interface';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';

/** Strip ANSI escape codes and control characters from tool output */
function sanitizeOutput(raw: string): string {
  // Use String.fromCharCode to avoid no-control-regex ESLint rule
  const ESC = String.fromCharCode(0x1b);
  const ansiPattern = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');
  // Match control chars \x00-\x08, \x0b, \x0c, \x0e-\x1f (keep \n=\x0a, \t=\x09)
  const ranges: string[] = [];
  // \x00-\x08
  ranges.push(`${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}`);
  // \x0b (alone)
  ranges.push(String.fromCharCode(0x0b));
  // \x0c (alone)
  ranges.push(String.fromCharCode(0x0c));
  // \x0e-\x1f
  ranges.push(`${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}`);
  const controlCharPattern = new RegExp(`[${ranges.join('')}]`, 'g');
  return raw.replace(ansiPattern, '').replace(controlCharPattern, '').trim();
}

interface AgentTraceStep {
  iteration: number;
  kind: 'llm_text' | 'thinking' | 'tool_call' | 'tool_result';
  content: string;
  toolName?: string;
  toolCallId?: string;
  toolInput?: object;
  isError?: boolean;
  timestamp: string;
}

interface SseEvent {
  data: string;
}

@Injectable()
export class AgentService {
  constructor(
    private readonly adapterFactory: AdapterFactory,
    private readonly dockerService: DockerService,
    private readonly toolRegistry: ToolRegistryService,
  ) {}

  async runAgent(
    task: any,
    run: any,
    target: { providerId: string; modelId: string },
    provider: any,
    apiKey: string,
    out: Subject<SseEvent>,
    signal: AbortSignal,
    finish: (
      data: Prisma.TaskRunUpdateManyMutationInput,
    ) => Promise<{ status: string; error?: string | null } | null>,
    checkpoint: () => Promise<void>,
  ): Promise<void> {
    const maxIterations = task.maxIterations || 20;
    const timeoutSec = task.agentTimeoutSec || 300;
    const trace: AgentTraceStep[] = [];
    let accumulatedText = '';
    let accumulatedThinking = '';
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let containerId: string | null = null;
    let cleanup: Promise<void> | undefined;
    let failure: string | undefined;
    let completedAt: Date;
    const destroySandbox = () => {
      if (containerId) {
        cleanup ??= this.dockerService.destroyContainer(containerId, run.id);
      }
      return cleanup;
    };
    const onAbort = () => {
      // finally 会等待原始清理 Promise 并传播错误。
      void destroySandbox()?.catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      signal.throwIfAborted();
      if (!this.dockerService.isAvailable()) {
        throw new Error('Docker 沙箱不可用，未执行 Agent 任务');
      }
      // Parse enabled tools
      const toolIds: string[] = task.tools
        ? this.safeParseJson(task.tools) || []
        : [];
      const toolDefs = this.toolRegistry.getDefinitions(
        toolIds.length > 0 ? toolIds : null,
      );

      // Create workspace directory on host
      const workspaceDir = path.join(os.tmpdir(), `agent-workspace-${run.id}`);
      await fs.mkdir(workspaceDir, { recursive: true });
      signal.throwIfAborted();

      containerId = await this.dockerService.createContainer(
        task.dockerImage || undefined,
        workspaceDir,
        timeoutSec,
        { id: run.id, checkpoint },
        signal,
      );
      signal.throwIfAborted();
      Logger.log(
        `Agent sandbox created: ${containerId.slice(0, 12)} for run ${run.id}`,
      );

      const copyResult = await stageRunAttachments(
        parseRunInputSnapshot(run.inputSnapshot)?.attachmentFiles ?? [],
        workspaceDir,
        signal,
      );

      // Build the user message. If attachments were copied, tell the model
      // what files are available in the workspace and how to read them.
      let userMessage = task.prompt;
      if (copyResult && copyResult.length > 0) {
        const fileList = copyResult
          .map((f) => `- \`/workspace/${f}\``)
          .join('\n');
        userMessage =
          `\n\n---\n` +
          `[System: The following files are in the /workspace/ directory. ` +
          `Use the read_file tool to read them before answering.]\n\n` +
          `${fileList}\n` +
          `---\n\n` +
          userMessage;
      }

      // Initialize conversation
      const messages: ConversationMessage[] = [
        {
          role: 'user',
          content: [{ type: 'text', text: userMessage }],
        },
      ];

      // --- ReAct loop ---
      let stopped = false;
      for (let iter = 0; iter < maxIterations && !stopped; iter++) {
        await checkpoint();
        signal.throwIfAborted();
        // Emit iteration event
        out.next({
          data: JSON.stringify({
            type: 'agent_iteration',
            runId: run.id,
            iteration: iter + 1,
          }),
        });

        // Call LLM
        signal.throwIfAborted();
        const adapter = this.adapterFactory.get(provider.adapterType);
        const response = await adapter.agentTurn({
          signal,
          apiBaseUrl: provider.apiBaseUrl,
          apiKey,
          modelId: target.modelId,
          systemPrompt: task.systemPrompt ?? undefined,
          messages,
          tools: toolDefs,
          temperature: task.temperature,
          maxTokens: task.maxTokens,
          thinkingBudgetTokens: task.thinkingBudgetTokens ?? undefined,
          reasoningEffort: task.reasoningEffort ?? undefined,
        });
        signal.throwIfAborted();

        const blocks = response.content;
        if (response.usage) {
          totalInputTokens += response.usage.inputTokens;
          totalOutputTokens += response.usage.outputTokens;
        }

        // Append assistant response to conversation
        messages.push({ role: 'assistant', content: blocks });

        // Process blocks in order to preserve timing
        const toolUses: ContentBlockToolUse[] = [];
        for (const block of blocks) {
          signal.throwIfAborted();
          if (block.type === 'text') {
            accumulatedText += block.text;
            out.next({
              data: JSON.stringify({
                type: 'delta',
                runId: run.id,
                content: block.text,
              }),
            });
            trace.push({
              iteration: iter + 1,
              kind: 'llm_text',
              content: block.text,
              timestamp: new Date().toISOString(),
            });
          } else if (block.type === 'thinking') {
            accumulatedThinking += block.thinking;
            out.next({
              data: JSON.stringify({
                type: 'thinking',
                runId: run.id,
                content: block.thinking,
              }),
            });
            trace.push({
              iteration: iter + 1,
              kind: 'thinking',
              content: block.thinking,
              timestamp: new Date().toISOString(),
            });
          } else if (block.type === 'tool_use') {
            toolUses.push(block);
          }
        }

        if (toolUses.length === 0) {
          // No more tool calls — agent is done
          stopped = true;
          break;
        }

        // Execute tools sequentially
        const toolResults: ContentBlockToolResult[] = [];
        for (const tu of toolUses) {
          await checkpoint();
          signal.throwIfAborted();
          // Emit tool_call SSE
          out.next({
            data: JSON.stringify({
              type: 'tool_call',
              runId: run.id,
              toolCallId: tu.id,
              toolName: tu.name,
              input: tu.input,
            }),
          });

          signal.throwIfAborted();
          const t0 = Date.now();
          let result: { stdout: string; stderr: string; exitCode: number };
          let isError = false;
          let checkpointFailed = false;

          try {
            const handler = this.toolRegistry.getHandler(tu.name);
            const cmd = handler.toCommand(
              tu.input as Record<string, unknown>,
              '/workspace',
            );

            result = await this.dockerService.execInContainer(
              containerId,
              cmd,
              '/workspace',
              async () => {
                try {
                  await checkpoint();
                } catch (error) {
                  checkpointFailed = true;
                  throw error;
                }
              },
              undefined,
              signal,
            );

            isError = result.exitCode !== 0;
          } catch (err: any) {
            // 生命周期检查失败应结束运行，而不是作为工具结果交给模型。
            if (checkpointFailed) throw err;
            result = { stdout: '', stderr: err.message, exitCode: -1 };
            isError = true;
          }
          signal.throwIfAborted();

          // Combine stdout + stderr for the complete tool result, sanitize control chars
          const combined = [result.stdout, result.stderr]
            .filter(Boolean)
            .join('\n');
          const output = sanitizeOutput(
            isError ? combined || 'Unknown error' : combined || '(no output)',
          );
          const latencyMs = Date.now() - t0;

          // Emit tool_result SSE
          out.next({
            data: JSON.stringify({
              type: 'tool_result',
              runId: run.id,
              toolCallId: tu.id,
              result: output,
              isError,
              latencyMs,
            }),
          });

          // Add to trace
          trace.push({
            iteration: iter + 1,
            kind: 'tool_call',
            content: output,
            toolName: tu.name,
            toolCallId: tu.id,
            toolInput: tu.input,
            isError,
            timestamp: new Date().toISOString(),
          });

          toolResults.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: output,
            is_error: isError,
          });
        }

        // Add tool results as user message for next turn
        messages.push({ role: 'user', content: toolResults });
      }

      signal.throwIfAborted();
    } catch (err: unknown) {
      if (err instanceof SandboxCleanupError) throw err;
      failure = err instanceof Error ? err.message : String(err);
      if (!signal.aborted)
        Logger.error(`Agent run error for run ${run.id}:`, err);
    } finally {
      completedAt = new Date();
      signal.removeEventListener('abort', onAbort);
      await destroySandbox();
    }

    const totalMs = runDurationMs(run.startedAt, completedAt);
    const stats = {
      iterations: trace.at(-1)?.iteration ?? 0,
      toolCalls: trace.filter((step) => step.kind === 'tool_call').length,
    };
    const thinkingOutput = accumulatedThinking || null;
    const outcome = await finish({
      status: failure === undefined ? 'completed' : 'error',
      error: failure ?? null,
      output: failure === undefined ? accumulatedText : accumulatedText || null,
      thinkingOutput,
      tokensIn: totalInputTokens,
      tokensOut: totalOutputTokens,
      agentTrace: JSON.stringify(trace),
      agentStats: JSON.stringify(stats),
      sandboxId: containerId,
      completedAt,
      latencyMs: totalMs,
    });
    if (!outcome) throw new Error('无法确认运行终态');

    const error = outcome.error ?? undefined;
    const event =
      outcome.status === 'completed'
        ? {
            type: 'complete',
            output: accumulatedText,
            thinkingOutput,
            latencyMs: totalMs,
            totalMs,
          }
        : outcome.status === 'cancelled' || outcome.status === 'interrupted'
          ? {
              type: outcome.status,
              error,
              output: accumulatedText,
              thinkingOutput,
            }
          : { type: outcome.status, error };
    out.next({ data: JSON.stringify({ runId: run.id, ...event }) });
  }

  private safeParseJson(str: string): any {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
  }
}
