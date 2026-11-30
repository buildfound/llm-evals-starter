import { z } from 'zod';
import { evaluateCheck, type CheckResult } from './checks.js';
import { normalizeModelOutput, type Model, type TokenUsage } from './model.js';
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
  usage?: TokenUsage;
}
export interface CaseResult {
  suite: string;
  id: string;
  attempts: AttemptResult[];
  passRate: number;
  passPowK: number;
  pass: boolean;
}
export interface ReportSummary {
  casesTotal: number;
  casesPassed: number;
  passPowK: number;
  latencyMs: { p50: number; p95: number };
  tokens: { inputTokens: number; outputTokens: number; totalTokens: number };
}
export interface Report {
  version: 1;
  createdAt: string;
  mode: 'offline' | 'live';
  repeat: number;
  threshold: number;
  temperature: number;
  cases: CaseResult[];
  summary: ReportSummary;
  pass: boolean;
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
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
    let inputTokens = 0;
    let outputTokens = 0;
    let hasUsage = false;
    const checks: AttemptResult['checks'] = [];
    const addUsage = (usage: TokenUsage | undefined): void => {
      if (!usage) return;
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      hasUsage = true;
    };
    const work = async () => {
      const template = prompts[suite.prompt];
      const generated = normalizeModelOutput(await model.generate({
        system: template.system, prompt: render(template.template, item.input),
        temperature: config.temperature, signal: controller.signal,
        context: { suite: suite.name, caseId: item.id, attempt: index },
      }));
      controller.signal.throwIfAborted();
      addUsage(generated.usage);
      output = generated.text;
      for (const check of item.checks) {
        controller.signal.throwIfAborted();
        const verdict = await evaluateCheck(check, generated.text, {
          offline: config.offline, judge: options.judge ?? model, signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        addUsage(verdict.usage);
        checks.push({ type: check.type, ...verdict });
      }
      const evaluated = checks.filter(check => !check.skipped);
      return evaluated.length > 0 && evaluated.every(check => check.pass);
    };
    // Attach a no-op handler so losing branches never surface unhandled rejections after timeout.
    const workPromise = work();
    workPromise.catch(() => {});
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Timeout after ${config.timeoutMs}ms`));
      }, config.timeoutMs);
    });
    timeoutPromise.catch(() => {});
    try {
      const pass = await Promise.race([workPromise, timeoutPromise]);
      return {
        attempt: index, output, checks, pass, durationMs: performance.now() - started,
        ...(hasUsage ? { usage: { inputTokens, outputTokens } } : {}),
      };
    } catch (error) {
      return {
        attempt: index, output, checks: [...checks], pass: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: performance.now() - started,
        ...(hasUsage ? { usage: { inputTokens, outputTokens } } : {}),
      };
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
      const passedCount = attempts.filter(entry => entry.pass).length;
      const passRate = passedCount / config.repeat;
      const passPowK = passedCount === config.repeat ? 1 : 0;
      results[position] = {
        suite: suite.name,
        id: item.id,
        attempts,
        passRate,
        passPowK,
        pass: passRate > 0 && passRate >= config.threshold,
      };
    }
  }
  await Promise.all(Array.from({ length: Math.min(config.concurrency, jobs.length) }, worker));

  const allAttempts = results.flatMap(item => item.attempts);
  const durations = allAttempts.map(entry => entry.durationMs);
  let totalInput = 0;
  let totalOutput = 0;
  for (const entry of allAttempts) {
    if (entry.usage) {
      totalInput += entry.usage.inputTokens;
      totalOutput += entry.usage.outputTokens;
    }
  }
  const casesPassed = results.filter(item => item.pass).length;
  const summary: ReportSummary = {
    casesTotal: results.length,
    casesPassed,
    passPowK: results.filter(item => item.passPowK === 1).length / results.length,
    latencyMs: { p50: percentile(durations, 50), p95: percentile(durations, 95) },
    tokens: { inputTokens: totalInput, outputTokens: totalOutput, totalTokens: totalInput + totalOutput },
  };

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    mode: config.offline ? 'offline' : 'live',
    repeat: config.repeat,
    threshold: config.threshold,
    temperature: config.temperature,
    cases: results,
    summary,
    pass: results.every(item => item.pass),
  };
}
