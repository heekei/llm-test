import axios from 'axios';

export class ApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

const apiClient = axios.create({
  baseURL: '/api',
  headers: { 'Content-Type': 'application/json' },
});

apiClient.interceptors.response.use(
  (res) => res,
  (err: unknown) => {
    const response = axios.isAxiosError<{ message?: unknown }>(err) ? err.response : undefined;
    const message = response?.data?.message;
    const detail = typeof message === 'string'
      ? message
      : Array.isArray(message) ? message.filter(part => typeof part === 'string').join(', ') : '';
    return Promise.reject(new ApiError(detail || (err instanceof Error && err.message) || 'Unknown error', response?.status));
  }
);

export default apiClient;
