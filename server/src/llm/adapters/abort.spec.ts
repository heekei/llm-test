import { Logger } from '@nestjs/common';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { lastValueFrom, tap } from 'rxjs';
import { AnthropicAdapter } from './anthropic.adapter';
import { OpenAiAdapter } from './openai.adapter';

const adapters = [
  {
    name: 'OpenAI',
    adapter: new OpenAiAdapter(),
    textEvent: '{"choices":[{"delta":{"content":"partial"}}]}',
    stopEvent: '[DONE]',
  },
  {
    name: 'Anthropic',
    adapter: new AnthropicAdapter(),
    textEvent: '{"type":"content_block_delta","delta":{"text":"partial"}}',
    stopEvent: '{"type":"message_stop"}',
  },
];

describe.each(adapters)(
  '$name upstream cancellation',
  ({ adapter, textEvent, stopEvent }) => {
    let server: Server;
    let response: Promise<ServerResponse>;
    let apiBaseUrl: string;
    let controller: AbortController;
    let logError: jest.SpiedFunction<typeof Logger.error>;

    beforeEach(async () => {
      controller = new AbortController();
      logError = jest.spyOn(Logger, 'error').mockImplementation(() => {});
      response = new Promise((resolve) => {
        server = createServer((request, upstream) => {
          request.resume();
          resolve(upstream);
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
      logError.mockRestore();
    });

    function params() {
      return {
        apiBaseUrl,
        apiKey: 'test-only',
        modelId: 'test-model',
        userPrompt: 'test',
        messages: [],
        tools: [],
        temperature: 0,
        maxTokens: 16,
        signal: controller.signal,
      };
    }

    function expectAbort(
      result: Promise<unknown>,
      respond: (upstream: ServerResponse) => void,
    ) {
      const disconnected = response.then((upstream) => {
        const closed = once(upstream, 'close', {
          signal: AbortSignal.timeout(1_000),
        }).catch((cause) => {
          throw new Error('Client did not close the upstream response', {
            cause,
          });
        });
        respond(upstream);
        return closed;
      });
      return Promise.all([
        disconnected,
        expect(result).rejects.toMatchObject({ name: 'AbortError' }),
      ]);
    }

    test.each(['chat', 'agentTurn'] as const)(
      '%s aborts before response headers arrive',
      async (method) => {
        await expectAbort(adapter[method](params()), () => controller.abort());
      },
    );

    test.each([
      ['streamChat', false],
      ['streamAgentTurn', false],
      ['streamChat', true],
      ['streamAgentTurn', true],
    ] as const)(
      '%s aborts after emitting a delta (buffered stop: %s)',
      async (method, bufferedStop) => {
        const result = lastValueFrom(
          adapter[method](params()).pipe(
            tap((event) => {
              if (event !== '{"kind":"text","content":"partial"}') return;
              if (bufferedStop) controller.abort();
              else queueMicrotask(() => controller.abort());
            }),
          ),
        );

        await expectAbort(result, (upstream) => {
          upstream.setHeader('Content-Type', 'text/event-stream');
          upstream.write(
            `data: ${textEvent}\n\n${bufferedStop ? `data: ${stopEvent}\n\n` : ''}`,
          );
        });
        expect(logError).not.toHaveBeenCalled();
      },
    );

    if (adapter instanceof AnthropicAdapter) {
      test.each(['streamChat', 'streamAgentTurn'] as const)(
        '%s still logs an upstream error',
        async (method) => {
          const errorMessage = 'API error: 500 upstream failure';
          const rejected = expect(
            lastValueFrom(adapter[method](params())),
          ).rejects.toThrow(errorMessage);
          const upstream = await response;
          upstream.writeHead(500).end('upstream failure');
          await rejected;
          expect(logError).toHaveBeenCalledWith(
            `Anthropic ${method} error:`,
            new Error(errorMessage),
          );
        },
      );
    }
  },
);
