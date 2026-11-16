import { z } from 'zod';
import { evaluateCheck, type CheckResult } from './checks.js';
import type { Model } from './model.js';
import { prompts, render } from './prompts/index.js';
import type { Suite } from './suites.js';

const optionsSchema = z.object({
  repeat: z.number().int().positive().default(1),
  threshold: z.number().min(0).max(1).default(1),
  concurrency: z.number().int().positive().default(4),
  timeoutMs: z.number().int().positive().max(2_147_483_647).default(30_000),
  temperature: z.number().min(0).max(2).default(0),
  offline: z.boolean().default(false),
});
export type RunOptions = z.input<typeof optionsSchema> & { judge?: Model };
export interface AttemptResult {
  attempt: number;
  output?: string;
  checks: (CheckResult & { type: string })[];
  pass: boolean;
  error?: string;
  durationMs: number;
}
export interface CaseResult {
  suite: string;
  id: string;
  attempts: AttemptResult[];
  passRate: number;
  pass: boolean;
}
export interface Report {
  version: 1;
  createdAt: string;
  mode: 'offline' | 'live';
  repeat: number;
  threshold: number;
  temperature: number;
  cases: CaseResult[];
  pass: boolean;
}

export async function runSuites(suites: Suite[], model: Model, options: RunOptions = {}): Promise<Report> {
  const config = optionsSchema.parse(options);
  const jobs = suites.flatMap(suite => suite.cases.map(item => ({ suite, item })));
  if (!jobs.length) throw new Error('At least one suite case is required');
  const results: CaseResult[] = new Array(jobs.length);
  let next = 0;

  async function attempt(suite: Suite, item: Suite['cases'][number], index: number): Promise<AttemptResult> {
    const started = performance.now();
    const controller = new AbortController();
    let output: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const checks: AttemptResult['checks'] = [];
    const work = async () => {
      const template = prompts[suite.prompt];
      const text = await model.generate({
        system: template.system, prompt: render(template.template, item.input),
        temperature: config.temperature, signal: controller.signal,
        context: { suite: suite.name, caseId: item.id, attempt: index },
      });
      controller.signal.throwIfAborted();
      output = text;
      for (const check of item.checks) {
        controller.signal.throwIfAborted();
        const verdict = await evaluateCheck(check, text, {
          offline: config.offline, judge: options.judge ?? model, signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        checks.push({ type: check.type, ...verdict });
      }
      const evaluated = checks.filter(check => !check.skipped);
      return evaluated.length > 0 && evaluated.every(check => check.pass);
    };
    try {
      const pass = await Promise.race([
        work(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timeout after ${config.timeoutMs}ms`));
            controller.abort();
          }, config.timeoutMs);
        }),
      ]);
      return { attempt: index, output, checks, pass, durationMs: performance.now() - started };
    } catch (error) {
      return { attempt: index, output, checks: [...checks], pass: false, error: error instanceof Error ? error.message : String(error), durationMs: performance.now() - started };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async function worker() {
    while (next < jobs.length) {
      const position = next++;
      const { suite, item } = jobs[position]!;
      const attempts: AttemptResult[] = [];
      for (let i = 0; i < config.repeat; i++) attempts.push(await attempt(suite, item, i));
      const passRate = attempts.filter(item => item.pass).length / config.repeat;
      results[position] = { suite: suite.name, id: item.id, attempts, passRate, pass: passRate > 0 && passRate >= config.threshold };
    }
  }
  await Promise.all(Array.from({ length: Math.min(config.concurrency, jobs.length) }, worker));
  return { version: 1, createdAt: new Date().toISOString(), mode: config.offline ? 'offline' : 'live', repeat: config.repeat, threshold: config.threshold, temperature: config.temperature, cases: results, pass: results.every(item => item.pass) };
}
