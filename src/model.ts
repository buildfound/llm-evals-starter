export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface GenerateResult {
  text: string;
  usage?: TokenUsage;
}

export type ModelOutput = string | GenerateResult;

/** Metadata identifies fixture samples; providers can ignore it. Attempts are zero-based. */
export interface GenerateRequest {
  system?: string;
  prompt: string;
  temperature: number;
  responseFormat?: 'text' | 'json';
  signal?: AbortSignal;
  context?: { suite: string; caseId: string; attempt: number };
}

export interface Model {
  generate(request: GenerateRequest): Promise<ModelOutput>;
}

export function normalizeModelOutput(output: ModelOutput): GenerateResult {
  return typeof output === 'string' ? { text: output } : output;
}
