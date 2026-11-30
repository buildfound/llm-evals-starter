import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Model } from '../src/model.js';
import { FixtureModel, loadFixtures, recordFixtures } from '../src/models/fixture.js';
import { percentile, runSuites } from '../src/runner.js';
import { compareBaseline, readReport, writeReport } from '../src/reporters.js';
import type { Suite } from '../src/suites.js';

const suite: Suite = { name: 'demo', prompt: 'support-ticket', cases: [
  { id: 'one', input: { ticket: 'Hello' }, checks: [{ type: 'equals', value: 'ok' }] },
] };
const fixtures = { 'demo/one': ['ok', 'bad', 'ok'] };
test('fixture runner reports pass, failure, repeats and per-case threshold', async () => {
  const model = new FixtureModel(fixtures);
  const good = await runSuites([suite], model, { offline: true });
  assert.equal(good.pass, true);
  const repeated = await runSuites([suite], model, { repeat: 3, threshold: 0.7, offline: true });
  assert.equal(repeated.cases[0]!.passRate, 2 / 3);
  assert.equal(repeated.cases[0]!.attempts[1]!.checks[0]!.pass, false);
  assert.equal(repeated.pass, false);
  assert.equal((await runSuites([suite], model, { repeat: 3, threshold: 2 / 3 })).pass, true);
  assert.equal((await runSuites([suite], new FixtureModel({ 'demo/one': 'bad' }), { threshold: 0 })).pass, false);
  const missing = await runSuites([suite], new FixtureModel({}));
  assert.equal(missing.pass, false);
  assert.match(missing.cases[0]!.attempts[0]!.error!, /demo\/one/);
});
test('runner rejects invalid settings and empty runs', async () => {
  for (const options of [{ repeat: 0 }, { repeat: 1.5 }, { concurrency: 0 }, { timeoutMs: -1 }, { threshold: 1.1 }, { temperature: NaN }]) {
    await assert.rejects(runSuites([suite], new FixtureModel(fixtures), options));
  }
  await assert.rejects(runSuites([], new FixtureModel(fixtures)), /suite/i);
});
test('timeout aborts generation and bounds a case attempt', async () => {
  let signal: AbortSignal | undefined;
  const model: Model = { generate: async request => {
    signal = request.signal;
    await delay(2000, undefined, { signal });
    return 'late';
  } };
  const report = await runSuites([suite], model, { timeoutMs: 20 });
  assert.equal(report.pass, false);
  assert.match(report.cases[0]!.attempts[0]!.error!, /timeout/i);
  assert.equal(signal!.aborted, true);
  assert.equal(report.cases[0]!.attempts[0]!.output, undefined);
});
test('timeout includes judge calls; offline skipped checks cannot pass a judge-only case', async () => {
  const judged: Suite = { ...suite, cases: [{ ...suite.cases[0]!, checks: [{ type: 'llmJudge', rubric: 'Helpful' }] }] };
  const model = new FixtureModel(fixtures);
  const judge: Model = { generate: async ({ signal }) => { await delay(2000, undefined, { signal }); return '{}'; } };
  const timed = await runSuites([judged], model, { judge, timeoutMs: 20 });
  assert.equal(timed.pass, false);
  assert.match(timed.cases[0]!.attempts[0]!.error!, /timeout/i);
  const skipped = await runSuites([judged], model, { offline: true });
  assert.equal(skipped.pass, false);
  assert.equal(skipped.cases[0]!.attempts[0]!.checks[0]!.skipped, true);
  const mixed = { ...judged, cases: [{ ...judged.cases[0]!, checks: [...suite.cases[0]!.checks, ...judged.cases[0]!.checks] }] };
  assert.equal((await runSuites([mixed], model, { offline: true })).pass, true);
});
test('bounded workers retain suite order and never exceed concurrency', async () => {
  let active = 0;
  let peak = 0;
  const model: Model = { generate: async () => {
    peak = Math.max(peak, ++active);
    await delay(10);
    active--;
    return 'ok';
  } };
  const many: Suite = { ...suite, cases: Array.from({ length: 7 }, (_, i) => ({ ...suite.cases[0]!, id: String(i) })) };
  const report = await runSuites([many], model, { concurrency: 2 });
  assert.equal(report.pass, true);
  assert.equal(peak, 2);
  assert.deepEqual(report.cases.map(item => item.id), ['0', '1', '2', '3', '4', '5', '6']);
});
test('recording preserves other cases and every generated sample, including failing outputs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evals-record-'));
  const file = join(dir, 'fixtures.json');
  try {
    await writeFile(file, JSON.stringify({ 'other/case': 'keep' }));
    const report = await runSuites([suite], new FixtureModel(fixtures), { repeat: 3 });
    await recordFixtures(file, report);
    const data = await loadFixtures(file);
    assert.deepEqual(data, { 'other/case': 'keep', ...fixtures });
    assert.equal((await runSuites([suite], new FixtureModel(data), { repeat: 3 })).cases[0]!.passRate, 2 / 3);
    await writeFile(file, '{broken');
    await assert.rejects(recordFixtures(file, report), /fixtures.json/);
    assert.equal(await readFile(file, 'utf8'), '{broken');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('fixture files reject empty samples and invalid values with a filename', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evals-invalid-'));
  try {
    for (const value of [[], 1, null]) {
      const file = join(dir, 'bad.json');
      await writeFile(file, JSON.stringify({ 'demo/one': value }));
      await assert.rejects(loadFixtures(file), /bad.json/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('baseline compares shared suite/case identities; JSON reports round-trip and validate', async () => {
  const before = await runSuites([suite], new FixtureModel({ 'demo/one': 'ok' }));
  const after = await runSuites([suite], new FixtureModel({ 'demo/one': 'bad' }));
  assert.deepEqual(compareBaseline(before, after), { regressed: ['demo/one'], newlyPassing: [] });
  assert.deepEqual(compareBaseline(after, before), { regressed: [], newlyPassing: ['demo/one'] });
  const unrelated = { ...after, cases: after.cases.map(item => ({ ...item, suite: 'another' })) };
  assert.deepEqual(compareBaseline(before, unrelated), { regressed: [], newlyPassing: [] });
  const dir = await mkdtemp(join(tmpdir(), 'evals-report-'));
  try {
    const file = join(dir, 'nested', 'report.json');
    await writeReport(file, before);
    assert.deepEqual(await readReport(file), before);
    await writeFile(file, '{}');
    await assert.rejects(readReport(file), /report.json/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runner computes pass^k consistency, latency percentiles, and token totals', async () => {
  const multi: Suite = {
    name: 'metrics',
    prompt: 'support-ticket',
    cases: [
      { id: 'stable', input: { ticket: 'A' }, checks: [{ type: 'equals', value: 'ok' }] },
      { id: 'flaky', input: { ticket: 'B' }, checks: [{ type: 'equals', value: 'ok' }] },
    ],
  };
  let calls = 0;
  const model: Model = {
    generate: async ({ context }) => {
      calls++;
      const text = context?.caseId === 'flaky' && context.attempt === 1 ? 'bad' : 'ok';
      return { text, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  const report = await runSuites([multi], model, { repeat: 3, threshold: 0.6 });
  assert.equal(calls, 6);
  assert.equal(report.pass, true);
  assert.equal(report.cases[0]!.passPowK, 1);
  assert.equal(report.cases[1]!.passPowK, 0);
  assert.equal(report.summary.casesTotal, 2);
  assert.equal(report.summary.casesPassed, 2);
  assert.equal(report.summary.passPowK, 0.5);
  assert.deepEqual(report.summary.tokens, { inputTokens: 60, outputTokens: 30, totalTokens: 90 });
  assert.ok(report.summary.latencyMs.p50 >= 0);
  assert.ok(report.summary.latencyMs.p95 >= report.summary.latencyMs.p50);
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
});

test('timeout leaves no unhandled rejection when the losing model promise rejects late', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const model: Model = {
      generate: async () => {
        await delay(30);
        throw new Error('late provider failure');
      },
    };
    const report = await runSuites([suite], model, { timeoutMs: 10 });
    assert.equal(report.pass, false);
    assert.match(report.cases[0]!.attempts[0]!.error!, /timeout/i);
    await delay(50);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
