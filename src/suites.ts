import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { checkSchema } from './checks.js';
import { prompts, render, type PromptId } from './prompts/index.js';

// Slashes are excluded so suite/case fixture keys cannot collide.
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Use letters, numbers, hyphens, or underscores');
const promptIds = Object.keys(prompts) as [PromptId, ...PromptId[]];
if (!promptIds.length) throw new Error('At least one prompt must be registered');

export const suiteSchema = z.strictObject({
  name: id,
  prompt: z.enum(promptIds),
  cases: z.array(z.strictObject({
    id, input: z.record(z.string(), z.string()), checks: z.array(checkSchema).min(1),
  })).min(1),
}).superRefine((suite, ctx) => {
  const seen = new Set<string>();
  suite.cases.forEach((item, i) => {
    if (seen.has(item.id)) ctx.addIssue({ code: 'custom', path: ['cases', i, 'id'], message: `Duplicate case id: ${item.id}` });
    seen.add(item.id);
    try { render(prompts[suite.prompt].template, item.input); }
    catch (error) { ctx.addIssue({ code: 'custom', path: ['cases', i, 'input'], message: String(error) }); }
  });
});
export type Suite = z.infer<typeof suiteSchema>;

export function parseSuite(data: unknown, filename: string): Suite {
  const parsed = suiteSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error(`${filename}:\n${parsed.error.issues.map(issue => `  ${issue.path.join('.') || '<root>'}: ${issue.message}`).join('\n')}`);
  }
  return parsed.data;
}

export async function loadSuites(directory = 'evals'): Promise<Suite[]> {
  const files = (await readdir(directory)).filter(file => file.endsWith('.json')).sort();
  if (!files.length) throw new Error(`No suite JSON files in ${directory}`);
  const suites: Suite[] = [];
  for (const file of files) {
    const path = join(directory, file);
    let data: unknown;
    try { data = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
    const suite = parseSuite(data, path);
    if (suites.some(other => other.name === suite.name)) throw new Error(`${path}: Duplicate suite name: ${suite.name}`);
    suites.push(suite);
  }
  return suites;
}
