import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { test } from 'node:test';

const cli = resolve('src/cli.ts');
const env = { ...process.env, OPENAI_API_KEY: '', OPENAI_MODEL: '' };
function run(args: string[], cwd = process.cwd()) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], { cwd, env, encoding: 'utf8', timeout: 15000 });
}
test('CLI defaults are green offline and write a machine-readable report', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evals-cli-'));
  try {
    const file = join(dir, 'report.json');
    const good = run(['--offline', '--repeat', '2', '--json', file]);
    assert.equal(good.status, 0, good.stderr);
    const report = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(report.pass, true);
    assert.ok(report.cases.length >= 2);
    assert.equal(report.cases[0].attempts.length, 2);
    const baseline = run(['--offline', '--baseline', file, '--suite', 'support']);
    assert.equal(baseline.status, 0, baseline.stderr);
    assert.match(baseline.stdout, /Regressed: none/);
    assert.equal(run(['--help']).status, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('CLI returns 1 for invalid flags, filters, missing key and conflicting modes', () => {
  for (const args of [ ['--unknown'], ['--repeat', '0'], ['--repeat', '1.5'], ['--threshold', 'NaN'], ['--threshold', '1.1'], ['--offline', '--suite', 'missing'], ['--offline', '--record'], ['--offline', '--baseline', 'missing-report.json'], [] ]) {
    const result = run(args);
    assert.equal(result.status, 1, `${args}: ${result.stderr}`);
    assert.ok(result.stderr.trim());
  }
});
test('CLI returns 1 for a failing fixture, then reports a regression against its baseline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evals-cli-fail-'));
  try {
    // CLI paths are relative to the caller, so a fork can keep its own suites and fixtures.
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(dir, 'evals'));
    await mkdir(join(dir, 'fixtures'));
    await writeFile(join(dir, 'evals', 'demo.json'), JSON.stringify({ name: 'demo', prompt: 'support-ticket', cases: [{ id: 'one', input: { ticket: 'test' }, checks: [{ type: 'equals', value: 'ok' }] }] }));
    const fixture = join(dir, 'fixtures', 'outputs.json');
    await writeFile(fixture, JSON.stringify({ 'demo/one': 'ok' }));
    const baseline = join(dir, 'before.json');
    assert.equal(run(['--offline', '--json', baseline], dir).status, 0);
    await writeFile(fixture, JSON.stringify({ 'demo/one': 'bad' }));
    const failed = run(['--offline', '--baseline', baseline], dir);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stdout, /Regressed: demo\/one/);
    assert.match(failed.stdout, /Expected exact text/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
