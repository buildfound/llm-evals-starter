import OpenAI from 'openai';
import type { GenerateRequest, Model } from '../model.js';

/** No client or key is needed until the first live generation. */
export class OpenAIModel implements Model {
  private client?: OpenAI;
  async generate({ system, prompt, temperature, signal }: GenerateRequest): Promise<string> {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('Set OPENAI_API_KEY in .env or use --offline');
    this.client ??= new OpenAI({ apiKey, maxRetries: 0 });
    const response = await this.client.chat.completions.create({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      temperature,
      messages: [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        { role: 'user', content: prompt },
      ],
    }, { signal });
    const choice = response.choices[0];
    if (choice?.finish_reason !== 'stop' || choice.message.content === null) {
      throw new Error(`No complete text response (finish reason: ${choice?.finish_reason ?? 'missing'})`);
    }
    return choice.message.content;
  }
}
