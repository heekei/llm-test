import apiClient from './client';
import type { Task, CreateTaskInput, UploadAttachmentResponse } from '../types';

export async function listTasks(): Promise<Task[]> {
  const res = await apiClient.get<Task[]>('/tasks');
  return res.data;
}

export async function getTask(id: string, signal?: AbortSignal): Promise<Task> {
  const res = await apiClient.get<Task>(`/tasks/${id}`, signal ? { signal, timeout: 10_000 } : undefined);
  return res.data;
}

export async function createTask(input: CreateTaskInput): Promise<Task> {
  const res = await apiClient.post<Task>('/tasks', input, { timeout: 30_000 });
  return res.data;
}

export async function updateTaskCriteria(id: string, criteria: NonNullable<Task['criteria']>): Promise<Task> {
  const res = await apiClient.patch<Task>(`/tasks/${id}`, { criteria });
  return res.data;
}

export async function deleteTask(id: string): Promise<void> {
  await apiClient.delete(`/tasks/${id}`);
}

export async function uploadAttachment(file: File): Promise<UploadAttachmentResponse> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await apiClient.post<UploadAttachmentResponse>('/tasks/upload-attachment', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return res.data;
}

// SSE endpoint URL (consumed by useSse composable)
export function getRunStreamUrl(taskId: string): string {
  return `/api/tasks/${taskId}/run`;
}
