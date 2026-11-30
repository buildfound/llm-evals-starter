import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluateCheck, stripJsonFences, type Check } from '../src/checks.js';
import { loadSuites, parseSuite } from '../src/suites.js';
import { prompts, render } from '../src/prompts/index.js';

const pairs: [Check, string, string][] = [
  [{ type: 'equals', value: 'ok' }, 'ok', 'OK'],
  [{ type: 'contains', value: 'paid' }, 'invoice paid', 'invoice open'],
  [{ type: 'contains', value: 'PAID', caseInsensitive: true }, 'paid', 'open'],
  [{ type: 'notContains', value: 'secret' }, 'public', 'a secret'],
  [{ type: 'notContains', value: 'SECRET', caseInsensitive: true }, 'public', 'Secret'],
  [{ type: 'regex', pattern: '^INV-\\d+$' }, 'INV-42', 'INV-x'],
  [{ type: 'regex', pattern: '^paid$', flags: 'i' }, 'PAID', 'unpaid'],
  [{ type: 'jsonSchema', schema: 'supportTicket' }, '{"category":"billing"}', '{"category":"unknown"}'],
  [{ type: 'jsonPath', path: 'invoice.items.0.total', value: 42 }, '{"invoice":{"items":[{"total":42}]}}', '{"invoice":{"items":[{"total":"42"}]}}'],
  [{ type: 'jsonPath', path: 'items', value: { a: 1, b: 2 } }, '{"items":{"b":2,"a":1}}', '{"items":{"a":1}}'],
  [{ type: 'maxLength', value: 3 }, 'abc', 'abcd'],
];
for (const [check, good, bad] of pairs) {
  test(`${check.type}: ${JSON.stringify(check)} passes and fails`, async () => {
    assert.equal((await evaluateCheck(check, good)).pass, true);
    const failure = await evaluateCheck(check, bad);
    assert.equal(failure.pass, false);
    assert.ok(failure.reason.length);
  });
}
test('JSON checks explain invalid JSON and missing paths', async () => {
  for (const check of [{ type: 'jsonSchema', schema: 'supportTicket' }, { type: 'jsonPath', path: 'a.b', value: 1 }] satisfies Check[]) {
    assert.equal((await evaluateCheck(check, 'not json')).pass, false);
    assert.equal((await evaluateCheck(check, '{}')).pass, false);
  }
  assert.equal((await evaluateCheck({ type: 'jsonPath', path: 'toString', value: 'x' }, '{}')).pass, false);
});
test('llmJudge requests JSON mode, strips fenced JSON, forwards usage, and skips offline', async () => {
  const check: Check = { type: 'llmJudge', rubric: 'Be helpful.' };
  let requestedFormat: string | undefined;
  for (const pass of [true, false]) {
    const verdict = await evaluateCheck(check, 'answer', {
      judge: {
        generate: async request => {
          requestedFormat = request.responseFormat;
          return {
            text: `\`\`\`json\n${JSON.stringify({ pass, reason: 'rubric result' })}\n\`\`\``,
            usage: { inputTokens: 15, outputTokens: 5 },
          };
        },
      },
    });
    assert.equal(requestedFormat, 'json');
    assert.equal(verdict.pass, pass);
    assert.equal(verdict.nonDeterministic, true);
    assert.deepEqual(verdict.usage, { inputTokens: 15, outputTokens: 5 });
  }
  assert.equal(stripJsonFences('```\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripJsonFences('{"a":1}'), '{"a":1}');
  const skipped = await evaluateCheck(check, 'answer', { offline: true, judge: { generate: async () => { throw Error('must not call'); } } });
  assert.equal(skipped.skipped, true);
  assert.match(skipped.reason, /offline/i);
  assert.equal((await evaluateCheck(check, 'answer', { judge: { generate: async () => 'yes' } })).pass, false);
  assert.equal((await evaluateCheck(check, 'answer')).pass, false);
});

test('suite schema derives prompt keys from the prompts registry', () => {
  for (const key of Object.keys(prompts)) {
    const template = prompts[key as keyof typeof prompts].template;
    const vars = Object.fromEntries(Array.from(template.matchAll(/{{\s*(\w+)\s*}}/g), match => [match[1]!, 'sample']));
    const parsed = parseSuite({
      name: `suite-${key}`,
      prompt: key,
      cases: [{ id: 'c1', input: vars, checks: [{ type: 'equals', value: 'ok' }] }],
    }, `${key}.json`);
    assert.equal(parsed.prompt, key);
  }
});

const valid = { name: 'support', prompt: 'support-ticket', cases: [{ id: 'billing', input: { ticket: 'Charged twice' }, checks: [{ type: 'equals', value: 'ok' }] }] };
test('suite validation rejects bad inputs with filename and field paths', () => {
  assert.equal(parseSuite(valid, 'good.json').name, 'support');
  const invalid = [
    { ...valid, name: '' }, { ...valid, prompt: 'missing' }, { ...valid, cases: [] },
    { ...valid, cases: [{ ...valid.cases[0], checks: [{ type: 'regex', pattern: '[' }] }] },
    { ...valid, cases: [{ ...valid.cases[0], checks: [{ type: 'jsonSchema', schema: 'missing' }] }] },
    { ...valid, cases: [{ ...valid.cases[0], input: {} }] },
    { ...valid, cases: [valid.cases[0], valid.cases[0]] },
    { ...valid, cases: [{ ...valid.cases[0], checks: [{ type: 'maxLength', value: -1 }] }] },
    { ...valid, unexpected: true },
  ];
  for (const data of invalid) assert.throws(() => parseSuite(data, 'bad.json'), /bad.json:/);
  assert.throws(() => parseSuite({ ...valid, cases: [{ ...valid.cases[0], checks: [{ type: 'equals', value: 42 }] }] }, 'bad.json'), /cases.0.checks.0.value/);
});
test('suite loader catches bad JSON, duplicate suite names, and empty directories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evals-suites-'));
  try {
    await assert.rejects(loadSuites(dir), /no.*suite/i);
    await writeFile(join(dir, 'bad.json'), '{');
    await assert.rejects(loadSuites(dir), /bad.json/);
    await rm(join(dir, 'bad.json'));
    await writeFile(join(dir, 'one.json'), JSON.stringify(valid));
    assert.equal((await loadSuites(dir)).length, 1);
    await writeFile(join(dir, 'two.json'), JSON.stringify(valid));
    await assert.rejects(loadSuites(dir), /duplicate.*support/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('template rendering rejects missing variables and preserves inserted placeholders', () => {
  assert.equal(render('Hi {{name}} {{name}}', { name: '$& {{other}}' }), 'Hi $& {{other}} $& {{other}}');
  assert.throws(() => render('Hi {{name}}', {}), /name/);
  assert.throws(() => render('{{toString}}', {}), /toString/);
});
