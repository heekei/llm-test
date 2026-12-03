import { preview } from 'vite';

await preview({
  // 用例漏拦截的 API 请求不能转发到本机开发后端。
  configFile: false,
  preview: { host: '127.0.0.1', port: 4188, strictPort: true },
});
