import { defineStore } from 'pinia';
import { reactive } from 'vue';
import type { AgentTraceStep, TaskRun } from '../types';
import type { SseTerminatedPayload } from '../composables/useSse';

export interface RunPanel {
  key: string;
  runId?: string;
  providerId: string;
  providerName: string;
  modelId: string;
  status: TaskRun['status'];
  content: string;
  thinkingContent: string;
  totalMs?: number | null;
  error?: string | null;
  score?: number | null;
  scoreNote?: string;
  aiScores?: TaskRun['aiScores'];
  savingScore?: boolean;
  scoreError?: string;
  // Agentic fields
  agentTrace: AgentTraceStep[];
  currentIteration: number;
}

export interface ActiveRun {
  taskId: string;
  panels: Record<string, RunPanel>;
}

export function isUnfinishedRun(status: TaskRun['status']) {
  return status === 'pending' || status === 'running' || status === 'cancelling';
}

export const useRunStore = defineStore('run', () => {
  const activeRuns = reactive<Record<string, ActiveRun>>({});

  function getRun(taskId: string): ActiveRun | undefined {
    return activeRuns[taskId];
  }

  function startRun(taskId: string, targets: { providerId: string; providerName: string; modelId: string }[]) {
    const panels: Record<string, RunPanel> = {};
    for (const t of targets) {
      const key = `${t.providerId}:${t.modelId}`;
      panels[key] = {
        key,
        providerId: t.providerId,
        providerName: t.providerName,
        modelId: t.modelId,
        status: 'pending',
        content: '',
        thinkingContent: '',
        agentTrace: [],
        currentIteration: 0,
      };
    }
    activeRuns[taskId] = { taskId, panels };
  }

  function setRunId(taskId: string, providerId: string, modelId: string, runId: string) {
    const run = activeRuns[taskId];
    if (!run) return;
    const key = `${providerId}:${modelId}`;
    const panel = run.panels[key];
    if (panel) {
      panel.runId = runId;
      panel.status = 'running';
    }
  }

  function appendDelta(taskId: string, runId: string, content: string) {
    const run = activeRuns[taskId];
    if (!run) return;
    for (const key in run.panels) {
      const panel = run.panels[key];
      if (panel.runId === runId) {
        panel.content += content;
        break;
      }
    }
  }

  function appendThinking(taskId: string, runId: string, content: string) {
    const run = activeRuns[taskId];
    if (!run) return;
    for (const key in run.panels) {
      const panel = run.panels[key];
      if (panel.runId === runId) {
        panel.thinkingContent += content;
        break;
      }
    }
  }

  function completeRun(taskId: string, runId: string, output: string, totalMs?: number | null, thinkingOutput?: string | null) {
    const run = activeRuns[taskId];
    if (!run) return;
    for (const key in run.panels) {
      const panel = run.panels[key];
      if (panel.runId === runId) {
        panel.status = 'completed';
        panel.content = output || panel.content;
        panel.thinkingContent = thinkingOutput || panel.thinkingContent;
        panel.totalMs = totalMs ?? panel.totalMs;
        break;
      }
    }
  }

  function setRunAiScores(taskId: string, runId: string, aiScores: NonNullable<TaskRun['aiScores']>) {
    const run = activeRuns[taskId];
    if (!run) return;
    for (const key in run.panels) {
      const panel = run.panels[key];
      if (panel.runId === runId) {
        panel.aiScores = aiScores;
        break;
      }
    }
  }

  function errorRun(taskId: string, runId: string | undefined, error: string) {
    const run = activeRuns[taskId];
    if (!run) return;
    if (runId) {
      for (const key in run.panels) {
        const panel = run.panels[key];
        if (panel.runId === runId) {
          panel.status = 'error';
          panel.error = error;
          break;
        }
      }
    } else {
      for (const key in run.panels) {
        if (run.panels[key].status === 'pending' && !run.panels[key].runId) {
          run.panels[key].status = 'error';
          run.panels[key].error = error;
        }
      }
    }
  }

  function markCancelling(taskId: string, runId: string) {
    const panel = getPanelByRunId(taskId, runId);
    if (panel && isUnfinishedRun(panel.status)) panel.status = 'cancelling';
  }

  function terminateRun(taskId: string, data: SseTerminatedPayload) {
    const panel = getPanelByRunId(taskId, data.runId);
    if (!panel || !isUnfinishedRun(panel.status)) return;
    panel.status = data.type;
    panel.error = data.error;
    panel.content = data.output ?? panel.content;
    panel.thinkingContent = data.thinkingOutput ?? panel.thinkingContent;
  }

  function restoreRun(data: TaskRun) {
    const { taskId, id, modelId, status } = data;
    const knownPanel = getPanelByRunId(taskId, id);
    const unfinished = isUnfinishedRun(status);
    if ((!knownPanel && !unfinished) || (knownPanel && unfinished && status !== 'cancelling')) return;
    if (knownPanel && !isUnfinishedRun(knownPanel.status) && unfinished) return;

    const run = activeRuns[taskId] ?? (activeRuns[taskId] = { taskId, panels: {} });
    const panel = knownPanel ?? (run.panels[id] = {
      key: id, providerId: data.providerId ?? '', modelId, providerName: data.provider?.name ?? 'Unknown',
      status, content: '', thinkingContent: '', agentTrace: [], currentIteration: 0,
    });
    Object.assign(panel, {
      runId: id,
      status,
      content: data.output ?? (status === 'completed' ? '' : panel.content),
      thinkingContent: data.thinkingOutput ?? panel.thinkingContent,
      error: data.error,
      totalMs: data.totalMs,
      score: data.score,
      scoreNote: data.scoreNote ?? undefined,
      aiScores: data.aiScores,
      agentTrace: data.agentTrace ?? panel.agentTrace,
      currentIteration: data.agentStats?.iterations ?? panel.currentIteration,
    });
  }

  function getPanelByRunId(taskId: string, runId: string): RunPanel | undefined {
    const run = activeRuns[taskId];
    if (!run) return undefined;
    for (const key in run.panels) {
      if (run.panels[key].runId === runId) {
        return run.panels[key];
      }
    }
    return undefined;
  }

  // ---- Agentic evaluation methods ----

  function appendAgentTrace(taskId: string, runId: string, step: AgentTraceStep) {
    const run = activeRuns[taskId];
    if (!run) return;
    for (const key in run.panels) {
      const panel = run.panels[key];
      if (panel.runId === runId) {
        panel.agentTrace.push(step);
        break;
      }
    }
  }

  function setAgentIteration(taskId: string, runId: string, iteration: number) {
    const run = activeRuns[taskId];
    if (!run) return;
    for (const key in run.panels) {
      const panel = run.panels[key];
      if (panel.runId === runId) {
        panel.currentIteration = iteration;
        break;
      }
    }
  }

  return {
    activeRuns,
    getRun,
    startRun,
    setRunId,
    appendDelta,
    appendThinking,
    completeRun,
    setRunAiScores,
    errorRun,
    markCancelling,
    terminateRun,
    restoreRun,
    appendAgentTrace,
    setAgentIteration,
    getPanelByRunId,
  };
});
