import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { GenerateRequest, Model } from '../model.js';
import type { Report } from '../runner.js';
import { writeJson } from '../reporters.js';

const fixturesSchema = z.record(z.string(), z.union([z.string(), z.array(z.string()).min(1)]));
export type Fixtures = z.infer<typeof fixturesSchema>;

export async function loadFixtures(file = 'fixtures/outputs.json'): Promise<Fixtures> {
  try { return fixturesSchema.parse(JSON.parse(await readFile(file, 'utf8'))); }
  catch (error) { throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
}
export class FixtureModel implements Model {
  constructor(private readonly fixtures: Fixtures) { fixturesSchema.parse(fixtures); }
  async generate({ context, signal }: GenerateRequest): Promise<string> {
    signal?.throwIfAborted();
    if (!context) throw new Error('Fixture model requires suite/case context');
    const key = `${context.suite}/${context.caseId}`;
    if (!Object.hasOwn(this.fixtures, key)) throw new Error(`Missing fixture: ${key}`);
    const samples = this.fixtures[key]!;
    return typeof samples === 'string' ? samples : samples[context.attempt % samples.length]!;
  }
}
export async function recordFixtures(file: string, report: Report): Promise<void> {
  let fixtures: Fixtures = {};
  try { fixtures = await loadFixtures(file); }
  catch (error) {
    // Only a missing file may be replaced; malformed recordings must survive intact.
    const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
    if (cause?.code !== 'ENOENT') throw error;
  }
  for (const item of report.cases) {
    const samples = item.attempts.flatMap(attempt => attempt.output === undefined ? [] : [attempt.output]);
    if (samples.length) fixtures[`${item.suite}/${item.id}`] = samples;
  }
  await writeJson(file, fixtures);
}
