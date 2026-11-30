import { z } from 'zod';
import type { GenerateRequest, GenerateResult, Model } from '../model.js';

export interface AnthropicModelOptions {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  fetch?: typeof globalThis.fetch;
}

const anthropicResponseSchema = z.object({
  content: z.array(z.object({
    type: z.string(),
    text: z.string().optional(),
  })),
  stop_reason: z.string().nullable().optional(),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
  }).optional(),
});

/** Lightweight native-fetch Anthropic Messages adapter with zero extra dependencies. */
export class AnthropicModel implements Model {
  constructor(private readonly options: AnthropicModelOptions = {}) {}

  async generate({ system, prompt, temperature, responseFormat, signal }: GenerateRequest): Promise<GenerateResult> {
    const apiKey = this.options.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('Set ANTHROPIC_API_KEY in .env or use --offline');

    const model = this.options.model ?? (process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5');
    const baseUrl = (this.options.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
    const maxTokens = this.options.maxTokens ?? 4096;
    const fetchFn = this.options.fetch ?? globalThis.fetch;

    const systemPrompt = responseFormat === 'json'
      ? [system, 'Return raw valid JSON only without markdown code fences.'].filter(Boolean).join(' ')
      : system;

    const response = await fetchFn(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        temperature,
        ...(systemPrompt ? { system: systemPrompt } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
      signal,
    });

    if (!response.ok) {
      const details = (await response.text()).trim();
      throw new Error(`Anthropic API error (${response.status}): ${details || response.statusText}`);
    }

    const parsed = anthropicResponseSchema.parse(await response.json());
    if (parsed.stop_reason !== 'end_turn' && parsed.stop_reason !== 'stop_sequence') {
      throw new Error(`No complete text response (stop reason: ${parsed.stop_reason ?? 'missing'})`);
    }

    const text = parsed.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('');
    if (!text) {
      throw new Error('Anthropic response contained no text content');
    }

    const usage = parsed.usage
      ? { inputTokens: parsed.usage.input_tokens, outputTokens: parsed.usage.output_tokens }
      : undefined;
    return usage ? { text, usage } : { text };
  }
}
