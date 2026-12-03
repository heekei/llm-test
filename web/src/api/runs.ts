import apiClient from './client';
import type { CriterionAssessment, TaskCriterion, TaskRun } from '../types';

export interface ListRunsParams {
  view?: 'history';
  taskId?: string;
  status?: TaskRun['status'];
}

export async function listRuns(params: ListRunsParams = {}): Promise<TaskRun[]> {
  const res = await apiClient.get<TaskRun[]>('/runs', { params });
  return res.data;
}

export type HistorySortKey = 'task' | 'duration' | 'score' | 'created';
export type HistorySort = HistorySortKey | `-${HistorySortKey}`;

interface HistoryPage {
  items: TaskRun[];
  page: number;
  pageSize: number;
  hasNext: boolean;
}

export async function getHistoryPage(params: { page: number; sort?: HistorySort; status?: TaskRun['status'] }, signal: AbortSignal) {
  const res = await apiClient.get<HistoryPage>('/runs', { params: { view: 'history', ...params }, signal, timeout: 10_000 });
  return res.data;
}

export async function getRun(id: string, signal?: AbortSignal): Promise<TaskRun> {
  const res = await apiClient.get<TaskRun>(`/runs/${id}`, { signal, timeout: 10_000 });
  return res.data;
}

export async function cancelRun(id: string, signal?: AbortSignal): Promise<Pick<TaskRun, 'id' | 'status'>> {
  const res = await apiClient.post<Pick<TaskRun, 'id' | 'status'>>(`/runs/${id}/cancel`, undefined, { signal, timeout: 10_000 });
  return res.data;
}

export async function scoreRun(
  id: string,
  score: number,
  scoreNote?: string
): Promise<TaskRun> {
  const res = await apiClient.patch<TaskRun>(`/runs/${id}/score`, {
    score,
    scoreNote,
  });
  return res.data;
}

export interface BlindReviewInput {
  assessment?: CriterionAssessment[];
  runAId: string;
  runBId: string;
  verdict: 'a' | 'b' | 'tie' | 'neither';
  reason: string;
}

export interface BlindReview extends BlindReviewInput {
  id: string;
  createdAt: string;
}

export async function saveBlindReview(taskId: string, input: BlindReviewInput & { requestId: string }): Promise<BlindReview> {
  const res = await apiClient.post<BlindReview>(`/tasks/${taskId}/blind-reviews`, input);
  return res.data;
}

export interface CompareResult {
  task: { id: string; title: string; prompt: string; criteria: TaskCriterion[] };
  runs: TaskRun[];
  blindReviews: BlindReview[];
}

export interface AiScoreResponse {
  runId: string;
  processing: boolean;
  error?: string;
  aiScores?: any;
}

export async function aiScoreRun(
  id: string,
  judgeProviderId: string,
  judgeModelId: string,
  attachmentConsent?: { includeAttachmentContents: true; includeNativeFiles?: true },
): Promise<AiScoreResponse> {
  const res = await apiClient.post<AiScoreResponse>(`/runs/${id}/ai-score`, {
    judgeProviderId,
    judgeModelId,
    ...attachmentConsent,
  });
  return res.data;
}

export async function getAiScoreStatus(id: string): Promise<AiScoreResponse> {
  const res = await apiClient.get<AiScoreResponse>(`/runs/${id}/ai-score-status`);
  return res.data;
}

export async function deleteAiScore(id: string, index: number): Promise<any> {
  const res = await apiClient.delete(`/runs/${id}/ai-score/${index}`);
  return res.data;
}

export async function compareRuns(taskId: string): Promise<CompareResult> {
  const res = await apiClient.get<CompareResult>(`/tasks/${taskId}/compare`);
  return res.data;
}
