/** Metadata identifies fixture samples; providers can ignore it. Attempts are zero-based. */
export interface GenerateRequest {
  system?: string;
  prompt: string;
  temperature: number;
  signal?: AbortSignal;
  context?: { suite: string; caseId: string; attempt: number };
}

export interface Model {
  generate(request: GenerateRequest): Promise<string>;
}
