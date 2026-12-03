import { Logger } from '@nestjs/common';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AnthropicAdapter } from './anthropic.adapter';
import { OpenAiAdapter } from './openai.adapter';

const prompt = '原始任务与模型回答';
const systemPrompt = '裁判指令';
const apiKey = 'local-judge-key';
const fileBytes = [
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
  Buffer.from('%PDF-1.7\n\x00\xff', 'latin1'),
  Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]),
  Buffer.from('GIF89a\x00\xff', 'latin1'),
];
const files = [
  { name: '图一.png', mediaType: 'image/png' as const },
  { name: '原始.pdf', mediaType: 'application/pdf' as const },
  { name: '图二.jpg', mediaType: 'image/jpeg' as const },
  { name: '图三.gif', mediaType: 'image/gif' as const },
].map((file, i) => ({ ...file, data: fileBytes[i].toString('base64') }));

type WireBlock = {
  type: string;
  text?: string;
  title?: string;
  file?: { filename: string; file_data: string };
  image_url?: { url: string };
  source?: { type: string; media_type: string; data: string };
};
type WireRequest = {
  url: string | undefined;
  body: string;
  auth: string | string[] | undefined;
};

describe.each([
  {
    name: 'OpenAI',
    adapter: new OpenAiAdapter(),
    path: '/v1/chat/completions',
    authHeader: 'authorization',
    auth: `Bearer ${apiKey}`,
    plainBody: {
      max_completion_tokens: 64,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt },
      ],
    },
    success: { choices: [{ message: { content: '评分结果' } }] },
  },
  {
    name: 'Anthropic',
    adapter: new AnthropicAdapter(),
    path: '/v1/messages',
    authHeader: 'x-api-key',
    auth: apiKey,
    plainBody: {
      max_tokens: 64,
      system: systemPrompt,
      messages: [{ role: 'user', content: prompt }],
    },
    success: { content: [{ type: 'text', text: '评分结果' }] },
  },
])(
  '$name judge files',
  ({ name, adapter, path, authHeader, auth, plainBody, success }) => {
    let server: Server;
    let apiBaseUrl: string;
    let requests: WireRequest[];
    let mode: 'ok' | 'reject' | 'redirect' | 'malformed' | 'missing-text';

    beforeEach(async () => {
      requests = [];
      mode = 'ok';
      server = createServer((request, response) => {
        request.setEncoding('utf8');
        let body = '';
        request.on('data', (chunk: string) => (body += chunk));
        request.on('end', () => {
          const requestAuth = request.headers[authHeader];
          requests.push({ url: request.url, body, auth: requestAuth });
          if (mode === 'reject') {
            response.writeHead(422).end(`上游拒绝：${requestAuth} ${body}`);
          } else if (mode === 'redirect' && request.url === path) {
            response.writeHead(307, { Location: '/redirected' }).end();
          } else if (mode === 'malformed') {
            response.end(`上游回显：${requestAuth} ${body}`);
          } else if (mode === 'missing-text') {
            response.end(JSON.stringify({ echo: `${requestAuth} ${body}` }));
          } else {
            response.end(JSON.stringify(success));
          }
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      apiBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
      jest.restoreAllMocks();
    });

    function params() {
      return {
        apiBaseUrl,
        apiKey,
        modelId: 'judge',
        systemPrompt,
        userPrompt: prompt,
        temperature: 0.2,
        maxTokens: 64,
      };
    }

    test('sends files in order with their display names and original bytes', async () => {
      const request = { ...params(), referenceFiles: files };
      await expect(adapter.chat(request)).resolves.toBe('评分结果');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ url: path, auth });
      const { messages } = JSON.parse(requests[0].body);
      const [text, ...blocks]: WireBlock[] = messages.find(
        ({ role }) => role === 'user',
      ).content;
      expect(text).toEqual({ type: 'text', text: prompt });
      for (const [i, file] of files.entries()) {
        const pdf = file.mediaType === 'application/pdf';
        if (!pdf) {
          expect(blocks.shift()).toEqual({
            type: 'text',
            text: `参考附件：${JSON.stringify(file.name)}`,
          });
        }
        const block = blocks.shift();
        if (name === 'OpenAI') {
          expect(block?.type).toBe(pdf ? 'file' : 'image_url');
          if (pdf) expect(block?.file?.filename).toBe(file.name);
          const url = pdf ? block?.file?.file_data : block?.image_url?.url;
          const prefix = `data:${file.mediaType};base64,`;
          expect(url?.startsWith(prefix)).toBe(true);
          expect(Buffer.from(url!.slice(prefix.length), 'base64')).toEqual(
            fileBytes[i],
          );
        } else {
          expect(block?.type).toBe(pdf ? 'document' : 'image');
          if (pdf) expect(block?.title).toBe(file.name);
          expect(block?.source).toMatchObject({
            type: 'base64',
            media_type: file.mediaType,
          });
          expect(Buffer.from(block!.source!.data, 'base64')).toEqual(
            fileBytes[i],
          );
        }
      }
      expect(blocks).toEqual([]);
    });

    test('keeps the text-only request shape for absent or empty files', async () => {
      await expect(adapter.chat(params())).resolves.toBe('评分结果');
      const request = { ...params(), referenceFiles: [] };
      await expect(adapter.chat(request)).resolves.toBe('评分结果');
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        expect(request).toMatchObject({ url: path, auth });
        expect(JSON.parse(request.body)).toEqual({
          model: 'judge',
          temperature: 0.2,
          stream: false,
          ...plainBody,
        });
      }
    });

    describe.each([
      { kind: 'with native files', referenceFiles: files },
      { kind: 'text only', referenceFiles: undefined },
    ])('$kind', ({ referenceFiles }) => {
      test('does not expose a rejection body or retry', async () => {
        mode = 'reject';
        const request = { ...params(), referenceFiles };
        await expect(adapter.chat(request)).rejects.toMatchObject({
          message: 'API error: 422',
        });
        expect(requests).toHaveLength(1);
      });

      test('does not forward judge data or credentials to a redirect target', async () => {
        mode = 'redirect';
        const request = { ...params(), referenceFiles };
        await expect(adapter.chat(request)).rejects.toMatchObject({
          message: 'API error: 307',
        });
        expect(requests.map(({ url }) => url)).toEqual([path]);
      });

      test('does not expose credentials when the HTTP client rejects a header', async () => {
        const request = {
          ...params(),
          apiKey: `${apiKey}\r\ninvalid`,
          referenceFiles,
        };
        await expect(adapter.chat(request)).rejects.toMatchObject({
          message: 'API request failed',
        });
        expect(requests).toHaveLength(0);
      });

      test('does not expose a malformed response containing echoed request data', async () => {
        mode = 'malformed';
        const request = { ...params(), referenceFiles };
        await expect(adapter.chat(request)).rejects.toMatchObject({
          message: 'API response is not valid JSON',
        });
      });

      test('does not log a judge response without text', async () => {
        mode = 'missing-text';
        const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => {});
        const request = { ...params(), referenceFiles };
        await expect(adapter.chat(request)).resolves.toBe('');
        expect(warn).not.toHaveBeenCalled();
      });
    });
  },
);
