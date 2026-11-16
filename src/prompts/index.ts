import { supportTicket } from './support-ticket.js';
import { invoice } from './invoice.js';

export const prompts = { 'support-ticket': supportTicket, invoice };
export type PromptId = keyof typeof prompts;

/** Replacement callbacks keep dollar signs literal and never re-expand inserted data. */
export function render(template: string, input: Record<string, string>): string {
  return template.replace(/{{\s*(\w+)\s*}}/g, (_match, name: string) => {
    if (!Object.hasOwn(input, name)) throw new Error(`Missing template variable: ${name}`);
    return input[name]!;
  });
}
