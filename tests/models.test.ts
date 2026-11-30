import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { AnthropicModel } from '../src/models/anthropic.js';
import { OpenAIModel } from '../src/models/openai.js';
import { runSuites } from '../src/runner.js';
import type { Suite } from '../src/suites.js';

const suite: Suite = {
  name: 'support',
  prompt: 'support-ticket',
  cases: [
    {
      id: 'billing',
      input: { ticket: 'Charged twice for one order.' },
      checks: [
        { type: 'jsonSchema', schema: 'supportTicket' },
        { type: 'jsonPath', path: 'category', value: 'billing' },
        { type: 'llmJudge', rubric: 'Category matches a duplicate billing charge.' },
      ],
    },
  ],
};

test('AnthropicModel sends native fetch request, parses text + usage, and runs multi-provider evals', async () => {
  const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requests.push({ url, headers, body });

    const isJudge = typeof body.system === 'string' && body.system.includes('rubric');
    const text = isJudge
      ? '```json\n{"pass": true, "reason": "Correct billing classification"}\n```'
      : '{"category":"billing"}';

    return new Response(JSON.stringify({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }],
      usage: isJudge
        ? { input_tokens: 90, output_tokens: 18 }
        : { input_tokens: 42, output_tokens: 9 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const model = new AnthropicModel({ apiKey: 'test-key', fetch: mockFetch });
  const judge = new AnthropicModel({ apiKey: 'test-key', model: 'claude-opus-4-5', fetch: mockFetch });
  const report = await runSuites([suite], model, { judge });

  assert.equal(report.pass, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(requests[0]!.headers['x-api-key'], 'test-key');
  assert.equal(requests[0]!.headers['anthropic-version'], '2023-06-01');
  assert.equal(requests[0]!.body.model, 'claude-sonnet-4-5');
  assert.equal(requests[1]!.body.model, 'claude-opus-4-5');
  assert.match(String(requests[1]!.body.system), /valid JSON/i);
  assert.deepEqual(report.cases[0]!.attempts[0]!.usage, { inputTokens: 132, outputTokens: 27 });
  assert.deepEqual(report.summary.tokens, { inputTokens: 132, outputTokens: 27, totalTokens: 159 });
});

test('AnthropicModel reports missing key, HTTP failures, and incomplete stop reasons', async () => {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const missing = new AnthropicModel();
    await assert.rejects(missing.generate({ prompt: 'hi', temperature: 0 }), /ANTHROPIC_API_KEY/);
  } finally {
    if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
  }

  const httpFail = new AnthropicModel({
    apiKey: 'test-key',
    fetch: async () => new Response('rate limit exceeded', { status: 429 }),
  });
  await assert.rejects(httpFail.generate({ prompt: 'hi', temperature: 0 }), /429.*rate limit/);

  const truncated = new AnthropicModel({
    apiKey: 'test-key',
    fetch: async () => new Response(JSON.stringify({
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: 'partial' }],
    }), { status: 200 }),
  });
  await assert.rejects(truncated.generate({ prompt: 'hi', temperature: 0 }), /max_tokens/);
});

test('OpenAIModel defaults to gpt-4.1-mini, sets json response_format, and returns usage', async () => {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      bodies.push(body);
      const isJson = typeof body.response_format === 'object' && body.response_format !== null;
      const content = isJson
        ? '{"pass":true,"reason":"Looks accurate"}'
        : '{"category":"billing"}';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl_test',
        object: 'chat.completion',
        created: 1732924800,
        model: String(body.model),
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
      }));
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseURL = `http://127.0.0.1:${port}/v1`;
  const prevModel = process.env.OPENAI_MODEL;
  delete process.env.OPENAI_MODEL;

  try {
    const model = new OpenAIModel({ apiKey: 'test-key', baseURL });
    const judge = new OpenAIModel({ apiKey: 'test-key', baseURL, model: 'gpt-4.1' });
    const report = await runSuites([suite], model, { judge });

    assert.equal(report.pass, true);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0]!.model, 'gpt-4.1-mini');
    assert.equal(bodies[0]!.response_format, undefined);
    assert.equal(bodies[1]!.model, 'gpt-4.1');
    assert.deepEqual(bodies[1]!.response_format, { type: 'json_object' });
    assert.deepEqual(report.summary.tokens, { inputTokens: 60, outputTokens: 20, totalTokens: 80 });
  } finally {
    if (prevModel !== undefined) process.env.OPENAI_MODEL = prevModel;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
