import OpenAI from 'openai';
import type { GenerateRequest, GenerateResult, Model } from '../model.js';

export interface OpenAIModelOptions {
  model?: string;
  apiKey?: string;
  baseURL?: string;
}

/** No client or key is needed until the first live generation. */
export class OpenAIModel implements Model {
  private client?: OpenAI;

  constructor(private readonly options: OpenAIModelOptions = {}) {}

  async generate({ system, prompt, temperature, responseFormat, signal }: GenerateRequest): Promise<GenerateResult> {
    const apiKey = this.options.apiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('Set OPENAI_API_KEY in .env or use --offline');
    this.client ??= new OpenAI({ apiKey, baseURL: this.options.baseURL, maxRetries: 0 });
    const response = await this.client.chat.completions.create({
      model: this.options.model ?? (process.env.OPENAI_MODEL || 'gpt-4.1-mini'),
      temperature,
      ...(responseFormat === 'json' ? { response_format: { type: 'json_object' as const } } : {}),
      messages: [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        { role: 'user', content: prompt },
      ],
    }, { signal });
    const choice = response.choices[0];
    if (choice?.finish_reason !== 'stop' || choice.message.content === null) {
      throw new Error(`No complete text response (finish reason: ${choice?.finish_reason ?? 'missing'})`);
    }
    const usage = response.usage
      ? { inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens }
      : undefined;
    return usage ? { text: choice.message.content, usage } : { text: choice.message.content };
  }
}
