import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadSuites } from './suites.js';
import type { Model } from './model.js';
import { AnthropicModel } from './models/anthropic.js';
import { FixtureModel, loadFixtures, recordFixtures } from './models/fixture.js';
import { OpenAIModel } from './models/openai.js';
import { runSuites } from './runner.js';
import { compareBaseline, printReport, readReport, writeReport } from './reporters.js';

type Provider = 'openai' | 'anthropic';

const help = `Usage: npm run evals -- [options]
  --offline             Replay fixtures/outputs.json without a key or network
  --provider NAME       Live model provider: openai or anthropic (default openai)
  --model ID            Override the provider's default model ID
  --judge-model ID      Use a dedicated model ID for llmJudge checks
  --suite NAME          Run one suite by its name
  --repeat N            Attempts per case (default 1)
  --threshold RATE      Minimum pass rate per case, 0..1 (default 1)
  --json FILE           Write a JSON report
  --baseline FILE       Compare case verdicts with a previous JSON report
  --record              Save live outputs to fixtures/outputs.json
  --concurrency N       Concurrent cases (default 4)
  --timeout MS          Timeout per attempt, including checks (default 30000)
  --temperature N       Sampling temperature, 0..2 (default 0)
  --help                Show this help
`;

function createLiveModel(provider: Provider, model?: string): Model {
  return provider === 'anthropic' ? new AnthropicModel({ model }) : new OpenAIModel({ model });
}

function parseProvider(value: string | undefined): Provider {
  if (value === undefined || value === 'openai') return 'openai';
  if (value === 'anthropic') return 'anthropic';
  throw new Error(`--provider must be "openai" or "anthropic" (got ${JSON.stringify(value)})`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      offline: { type: 'boolean' },
      provider: { type: 'string' },
      model: { type: 'string' },
      'judge-model': { type: 'string' },
      suite: { type: 'string' },
      repeat: { type: 'string' },
      threshold: { type: 'string' },
      json: { type: 'string' },
      baseline: { type: 'string' },
      record: { type: 'boolean' },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
      temperature: { type: 'string' },
      help: { type: 'boolean' },
    },
    strict: true, allowPositionals: false,
  });
  if (values.help) { console.log(help); return; }
  if (values.record && values.offline) throw new Error('--record requires live mode; remove --offline');
  const provider = parseProvider(values.provider);
  const modelId = values.model?.trim() || undefined;
  const judgeModelId = values['judge-model']?.trim() || undefined;
  if (values.model !== undefined && !modelId) throw new Error('--model must be a non-empty model ID');
  if (values['judge-model'] !== undefined && !judgeModelId) throw new Error('--judge-model must be a non-empty model ID');

  // Native dotenv support; exported environment variables take precedence.
  if (existsSync('.env')) process.loadEnvFile('.env');
  const number = (value: string | undefined, name: string): number | undefined => {
    if (value === undefined) return undefined;
    if (!value.trim() || !Number.isFinite(Number(value))) throw new Error(`--${name} must be a finite number`);
    return Number(value);
  };
  let suites = await loadSuites();
  if (values.suite !== undefined) {
    suites = suites.filter(suite => suite.name === values.suite);
    if (!suites.length) throw new Error(`Unknown suite: ${values.suite}`);
  }
  // Read first so a bad baseline never spends tokens or gets overwritten by --json.
  const baseline = values.baseline ? await readReport(values.baseline) : undefined;
  const model = values.offline
    ? new FixtureModel(await loadFixtures())
    : createLiveModel(provider, modelId);
  const judge = !values.offline && judgeModelId
    ? createLiveModel(provider, judgeModelId)
    : undefined;
  const report = await runSuites(suites, model, {
    offline: values.offline,
    judge,
    repeat: number(values.repeat, 'repeat'),
    threshold: number(values.threshold, 'threshold'),
    concurrency: number(values.concurrency, 'concurrency'),
    timeoutMs: number(values.timeout, 'timeout'),
    temperature: number(values.temperature, 'temperature'),
  });
  printReport(report);
  if (baseline) {
    const diff = compareBaseline(baseline, report);
    console.log(`Regressed: ${diff.regressed.join(', ') || 'none'}`);
    console.log(`Newly passing: ${diff.newlyPassing.join(', ') || 'none'}`);
  }
  if (values.json) await writeReport(values.json, report);
  if (values.record) await recordFixtures('fixtures/outputs.json', report);
  if (!report.pass) process.exitCode = 1;
}

main().catch((error: unknown) => {
  if (error instanceof z.ZodError) {
    console.error(error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n'));
  } else console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
