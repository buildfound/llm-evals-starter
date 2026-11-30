import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { percentile, type Report } from './runner.js';

/** Shared atomic writer keeps a failed write from truncating reports or fixtures. */
export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n');
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}
export const writeReport = (file: string, report: Report): Promise<void> => writeJson(file, report);

// Baselines need identities and final verdicts only; reject wrong shapes/versions.
const baselineSchema = z.object({
  version: z.literal(1),
  cases: z.array(z.object({ suite: z.string(), id: z.string(), pass: z.boolean() })).min(1),
}).superRefine((report, ctx) => {
  const keys = report.cases.map(item => `${item.suite}/${item.id}`);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', message: 'Duplicate case identity in baseline' });
});
type Baseline = z.infer<typeof baselineSchema>;
export async function readReport(file: string): Promise<Baseline> {
  try {
    const data: unknown = JSON.parse(await readFile(file, 'utf8'));
    baselineSchema.parse(data);
    // Keep the complete document for callers while validating the comparison contract.
    return data as Baseline;
  } catch (error) { throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`); }
}
export function compareBaseline(before: Baseline, after: Baseline): { regressed: string[]; newlyPassing: string[] } {
  const old = new Map(before.cases.map(item => [`${item.suite}/${item.id}`, item.pass]));
  const regressed: string[] = [];
  const newlyPassing: string[] = [];
  for (const item of after.cases) {
    const key = `${item.suite}/${item.id}`;
    if (old.get(key) === true && !item.pass) regressed.push(key);
    if (old.get(key) === false && item.pass) newlyPassing.push(key);
  }
  return { regressed, newlyPassing };
}
export function printReport(report: Report): void {
  console.table(report.cases.map(item => ({
    case: `${item.suite}/${item.id}`,
    status: item.pass ? 'PASS' : 'FAIL',
    passed: `${item.attempts.filter(attempt => attempt.pass).length}/${item.attempts.length}`,
    'pass rate': `${(item.passRate * 100).toFixed(1)}%`,
    [`pass^${report.repeat}`]: `${(item.passPowK * 100).toFixed(0)}%`,
    'p50 ms': Number(percentile(item.attempts.map(attempt => attempt.durationMs), 50).toFixed(1)),
    skipped: item.attempts.reduce((n, attempt) => n + attempt.checks.filter(check => check.skipped).length, 0),
  })));
  for (const item of report.cases) {
    for (const attempt of item.attempts) {
      const prefix = `${item.suite}/${item.id} #${attempt.attempt + 1}`;
      if (attempt.error) console.error(`${prefix}: ${attempt.error}`);
      for (const check of attempt.checks) {
        if (!check.pass || check.nonDeterministic) console.log(`${prefix} ${check.skipped ? 'SKIP' : check.pass ? 'PASS' : 'FAIL'} ${check.type}${check.nonDeterministic ? ' (non-deterministic)' : ''}: ${check.reason}`);
      }
    }
  }
  const { summary } = report;
  const tokens = summary.tokens.totalTokens > 0
    ? `${summary.tokens.totalTokens} (${summary.tokens.inputTokens} in / ${summary.tokens.outputTokens} out)`
    : '0';
  console.log(
    `${report.pass ? 'PASS' : 'FAIL'} (${report.mode}); ${summary.casesPassed}/${summary.casesTotal} cases; ` +
    `pass^${report.repeat} ${(summary.passPowK * 100).toFixed(1)}%; ` +
    `latency p50 ${summary.latencyMs.p50.toFixed(1)}ms / p95 ${summary.latencyMs.p95.toFixed(1)}ms; ` +
    `tokens ${tokens}; per-case threshold ${report.threshold}`,
  );
}
