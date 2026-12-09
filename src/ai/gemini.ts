import { env } from '../config/env';
import { agentConfig } from '../config/agentConfig';

export interface AIResponse {
  text: string;
  tokensUsed: number;
  modelUsed: string;
}

const G = agentConfig.ai.gemini;

class GeminiClient {
  private client: any = null;

  async init(): Promise<void> {
    if (this.client) return;
    const { GoogleGenAI } = await import('@google/genai') as any;
    this.client = new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  }

  async call(
    modelName: string,
    prompt: string,
    systemPrompt?: string
  ): Promise<AIResponse> {
    await this.init();
    const startTime = Date.now();

    const config: any = {};
    if (systemPrompt) {
      config.systemInstruction = systemPrompt;
    }

    let lastError: Error | null = null;

    for (const attempt of G.retryAttempts) {
      try {
        // NOTE: @google/genai's generateContent takes no abort signal, so
        // the timeout is enforced by racing the call instead of an
        // AbortController (the old controller was created but never wired
        // to anything, so the timeout silently did nothing).
        const response: any = await withTimeout(
          this.client.models.generateContent({
            model: modelName,
            contents: prompt,
            config,
          }),
          G.timeoutMs
        );

        const text = response.text?.trim() ?? '';
        const tokens = response.usageMetadata?.totalTokenCount ?? 0;

        const duration = Date.now() - startTime;
        console.log(`[Gemini] ${modelName} | ${tokens} tokens | ${duration}ms`);

        return { text, tokensUsed: tokens, modelUsed: modelName };
      } catch (err: any) {
        lastError = err;

        if (err.message?.includes('429') || err.message?.includes('RESOURCE_EXHAUSTED')) {
          const idx = G.retryAttempts.indexOf(attempt);
          if (idx < G.retryWaits429.length) {
            console.log(`[Gemini] Rate limited, waiting ${G.retryWaits429[idx]}ms (attempt ${attempt})`);
            await new Promise(r => setTimeout(r, G.retryWaits429[idx]));
            continue;
          }
          throw new Error(`RateLimitError: ${err.message}`);
        }

        if (err.message?.includes('503') || err.message?.includes('UNAVAILABLE')) {
          throw new Error(`ModelUnavailableError: ${err.message}`);
        }

        throw new Error(`GeminiError: ${err.message}`);
      }
    }

    throw lastError || new Error('Unknown Gemini error');
  }

  async callWithSchema(
    modelName: string,
    prompt: string,
    systemInstruction: string,
    schema: object
  ): Promise<AIResponse> {
    await this.init();
    const startTime = Date.now();

    const config: any = {
      systemInstruction,
      responseMimeType: 'application/json',
      responseSchema: schema,
    };

    let lastError: Error | null = null;

    for (const attempt of G.retryAttempts) {
      try {
        const response: any = await withTimeout(
          this.client.models.generateContent({
            model: modelName,
            contents: prompt,
            config,
          }),
          G.timeoutMs
        );

        const text = response.text?.trim() ?? '';
        const tokens = response.usageMetadata?.totalTokenCount ?? 0;
        const duration = Date.now() - startTime;
        console.log(`[Gemini] ${modelName} (schema) | ${tokens} tokens | ${duration}ms`);

        return { text, tokensUsed: tokens, modelUsed: modelName };
      } catch (err: any) {
        lastError = err;
        if (err.message?.includes('429') || err.message?.includes('RESOURCE_EXHAUSTED')) {
          const idx = G.retryAttempts.indexOf(attempt);
          if (idx < G.retryWaits429.length) {
            console.log(`[Gemini] Rate limited, waiting ${G.retryWaits429[idx]}ms (attempt ${attempt})`);
            await new Promise(r => setTimeout(r, G.retryWaits429[idx]));
            continue;
          }
          throw new Error(`RateLimitError: ${err.message}`);
        }
        if (err.message?.includes('503') || err.message?.includes('UNAVAILABLE')) {
          throw new Error(`ModelUnavailableError: ${err.message}`);
        }
        throw new Error(`GeminiError: ${err.message}`);
      }
    }

    throw lastError || new Error('Unknown Gemini error');
  }
}

/**
 * Rejects after `ms` if `promise` has not settled. The underlying request
 * keeps running in the background (the SDK exposes no cancel signal), but
 * the caller fails fast instead of hanging forever.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Gemini: timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const gemini = new GeminiClient();
