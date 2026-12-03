const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { test } = require('node:test');

async function upstream(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      url: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    });
    respond(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return { requests, base: `http://127.0.0.1:${server.address().port}` };
}

function sse(res, ...events) {
  for (const event of events) {
    res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`);
  }
}

function openAiChunk(delta, finishReason = null) {
  return {
    id: 'chatcmpl-local', object: 'chat.completion.chunk', created: 0,
    model: 'gateway-alias', choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function anthropicStart(res) {
  sse(res, {
    type: 'message_start',
    message: {
      id: 'msg_local', type: 'message', role: 'assistant', model: 'gateway-alias',
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 7, output_tokens: 0 },
    },
  });
}

function run(protocol, base, effort = 'low', signal) {
  const { streamSimpleReasoning } = require('../dist/src/llm/adapters/simple-reasoning.js');
  return streamSimpleReasoning(protocol, {
    apiBaseUrl: base, apiKey: 'loopback-only', modelId: 'gateway-alias',
    systemPrompt: 'System', userPrompt: 'Question', maxTokens: 4096, temperature: 0.7,
    reasoningEffort: 'high', thinkingBudgetTokens: 2048, signal,
  }, effort);
}

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(JSON.parse(chunk));
  return chunks;
}

const expectedChunks = [
  { kind: 'thinking', content: 'reason' },
  { kind: 'text', content: 'answer' },
];

test('OpenAI 兼容网关收到选定档位并保持 Chat Completions 协议', { timeout: 5000 }, async (t) => {
  const { requests, base } = await upstream(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    sse(res, openAiChunk({ role: 'assistant', reasoning_content: 'reason' }),
      openAiChunk({ content: 'answer' }), openAiChunk({}, 'stop'), '[DONE]');
    res.end();
  });
  assert.deepEqual(await collect(run('openai', `${base}/proxy/v1/`)), expectedChunks);
  assert.equal(requests.length, 1);
  const [{ url, headers, body }] = requests;
  assert.equal(url, '/proxy/v1/chat/completions');
  assert.equal(headers.authorization, 'Bearer loopback-only');
  assert.deepEqual(body, {
    model: 'gateway-alias', stream: true, max_completion_tokens: 4096, reasoning_effort: 'low',
    messages: [{ role: 'system', content: 'System' }, { role: 'user', content: 'Question' }],
  });
});

test('Anthropic 网关收到自适应思考档位，不发送旧预算或温度', { timeout: 5000 }, async (t) => {
  const { requests, base } = await upstream(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    anthropicStart(res);
    sse(res,
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reason' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' });
    res.end();
  });
  assert.deepEqual(await collect(run('anthropic', `${base}/gateway/`, 'medium')), expectedChunks);
  assert.equal(requests.length, 1);
  const [{ url, headers, body }] = requests;
  assert.equal(url, '/gateway/v1/messages');
  assert.equal(headers['x-api-key'], 'loopback-only');
  assert.equal(headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(body, {
    model: 'gateway-alias', stream: true, max_tokens: 4096,
    system: [{ type: 'text', text: 'System' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Question' }] }],
    thinking: { type: 'adaptive' }, output_config: { effort: 'medium' },
  });
});

for (const status of [400, 429]) {
  test(`HTTP ${status} 失败不会降档或重发`, { timeout: 5000 }, async (t) => {
    const { requests, base } = await upstream(t, (res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Reasoning effort rejected' } }));
    });
    await assert.rejects(collect(run('openai', base, 'high')), new RegExp(String(status)));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/v1/chat/completions');
    assert.equal(requests[0].body.reasoning_effort, 'high');
  });
}

test('Anthropic 流缺失终止事件时保留部分答案并报错', { timeout: 5000 }, async (t) => {
  const { requests, base } = await upstream(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    anthropicStart(res);
    sse(res,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } });
    res.end();
  });
  const chunks = [];
  await assert.rejects(async () => {
    for await (const chunk of run('anthropic', base)) chunks.push(JSON.parse(chunk));
  });
  assert.deepEqual(chunks, [{ kind: 'text', content: 'partial' }]);
  assert.equal(requests.length, 1);
});

for (const reason of ['error', 'interrupted']) {
  test(`OpenAI 兼容网关的异常结束帧 ${reason} 不算成功`, { timeout: 5000 }, async (t) => {
    const { requests, base } = await upstream(t, (res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse(res, openAiChunk({ content: 'partial' }), openAiChunk({}, reason), '[DONE]');
      res.end();
    });
    const chunks = [];
    await assert.rejects(async () => {
      for await (const chunk of run('openai', base)) chunks.push(JSON.parse(chunk));
    }, /未正常结束/);
    assert.deepEqual(chunks, [{ kind: 'text', content: 'partial' }]);
    assert.equal(requests.length, 1);
  });
}

test('取消关闭上游连接且不继续输出', { timeout: 5000 }, async (t) => {
  const controller = new AbortController();
  let markClosed;
  const closed = new Promise((resolve) => { markClosed = resolve; });
  const { requests, base } = await upstream(t, (res) => {
    res.once('close', markClosed);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    sse(res, openAiChunk({ content: 'partial' }));
  });
  const stream = run('openai', base, 'low', controller.signal);
  assert.deepEqual(JSON.parse((await stream.next()).value), { kind: 'text', content: 'partial' });
  controller.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
  await closed;
  assert.equal(requests.length, 1);
});
