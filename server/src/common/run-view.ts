import { InternalServerErrorException } from '@nestjs/common';
import { runDurationMs } from './run-duration';
import { parseRunInputSnapshot } from './run-input-snapshot';

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function parseAiScoreList(raw: string): unknown[] | null {
  const decoded = parseJson(raw);
  return decoded === null ? null : Array.isArray(decoded) ? decoded : [decoded];
}

export function parseRunData(run: any) {
  const { executionOwner: _owner, leaseExpiresAt: _lease, ...result } = run;
  if ('startedAt' in run)
    result.totalMs = runDurationMs(run.startedAt, run.completedAt);
  if ('inputSnapshot' in run) {
    try {
      result.inputSnapshot = parseRunInputSnapshot(run.inputSnapshot);
    } catch (error) {
      if (!(error instanceof InternalServerErrorException)) throw error;
      result.inputSnapshot = null;
      result.inputSnapshotError = 'unreadable';
    }
  }
  if (typeof run.aiScores === 'string')
    result.aiScores = parseAiScoreList(run.aiScores);
  for (const field of ['agentTrace', 'agentStats']) {
    if (typeof run[field] === 'string') result[field] = parseJson(run[field]);
  }
  return result;
}
