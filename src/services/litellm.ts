import { env } from '../config/env';

export interface AIResponse {
  text: string;
  tokensUsed: number;
  modelUsed: string;
}

export interface ModelAlias {
  name: string;
  models: string[];
}

// Fallback chains, ordered cheapest-first. Last entry in every chain is
// 'codex/gpt-6.1-sol' — the Xingchi relay (Responses API), kept as the
// LAST resort only: it is slow (6-45s), intermittently fails upstream
// (400 upstream_error / 120s hangs, seen 9 Dec 2026), and needs the
// XINGCHI_API_KEY secret. It never runs while any free provider works.
//
// Deliberately NOT in the chains (dormant, not forgotten):
// - ':key2' variants (gemini-2.0-flash:key2, groq/...:key2) — GEMINI_API_KEY_2
//   and GROQ_API_KEY_2 are not configured (no GitHub secrets). Re-add a
//   '<model>:key2' entry next to its primary when the secret exists.
// - OpenRouter entries — OPENROUTER_API_KEY exists as a GitHub secret
//   (verified 9 Dec 2026), but no chain entry is wired in: the workflow
//   never sets it and no alias references an openrouter/ model. Verified
//   live 9 Dec 2026 against the OpenRouter free catalogue:
//   'openrouter/google/gemma-4-26b-a4b-it:free' and
//   'openrouter/google/gemma-4-31b-it:free' are real free IDs and can be
//   re-added once the key is passed to the workflow. The old entries
//   'openrouter/meta-llama/llama-3.3-70b-instruct:free' and
//   'openrouter/deepseek/deepseek-v4-flash:free' are NOT in the current free
//   catalogue — do not re-add them without re-verifying.
//
// Model IDs verified 9 Dec 2026: gemini-3.6-flash (Stable, documented
// replacement for Gemini 2.0 Flash), gemini-3.5-flash-lite (what
// gemini-2.5-flash auto-routes to), gemini-3.8-flash (what gemini-2.5-pro
// routes to), groq openai/gpt-oss-20b + openai/gpt-oss-120b (named Groq
// replacements for the retired llama-3.1-8b-instant / llama-3.3-70b-versatile),
// @cf/meta/llama-3.3-70b-instruct-fp8-fast (current Cloudflare 70B entry;
// the plain llama-3.3-70b-instruct is gone from the catalogue).
const ALIASES: Record<string, ModelAlias> = {
  'free-lead-scorer': {
    name: 'free-lead-scorer',
    models: [
      'gemini-3.6-flash',
      'groq/openai/gpt-oss-20b',
      'cloudflare/@cf/meta/llama-3.1-8b-instruct',
      'codex/gpt-6.1-sol',
    ],
  },
  'free-backup-agent': {
    name: 'free-backup-agent',
    models: [
      'gemini-3.6-flash',
      'groq/openai/gpt-oss-20b',
      'hf/meta-llama/Llama-3.3-70B-Instruct',
      'codex/gpt-6.1-sol',
    ],
  },
  'lead-scorer': {
    name: 'lead-scorer',
    models: [
      'cloudflare/@cf/meta/llama-3.1-8b-instruct',
      'gemini-3.5-flash-lite',
      'groq/openai/gpt-oss-20b',
      'codex/gpt-6.1-sol',
    ],
  },
  'backup-agent': {
    name: 'backup-agent',
    models: [
      'gemini-3.5-flash-lite',
      'groq/openai/gpt-oss-120b',
      'hf/meta-llama/Llama-3.3-70B-Instruct',
      'codex/gpt-6.1-sol',
    ],
  },
};

const COOLDOWN_MS: Record<string, number> = {};
const COOLDOWN_DURATION = 60_000;

// Strict client timeout for the Codex (Xingchi) last-resort adapter. The
// relay has hung for the full 120s server-side before; 60s bounds any
// single Codex attempt so a stalled relay can never stall the job cycle.
const CODEX_TIMEOUT_MS = 60_000;

class LiteLLMGateway {
  async call(
    alias: string,
    prompt: string,
    systemPrompt?: string,
    schema?: object
  ): Promise<AIResponse> {
    const models = this.resolveModels(alias);
    if (models.length === 0) {
      throw new Error(`LiteLLM: unknown alias "${alias}"`);
    }

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    let lastError: Error | null = null;

    for (const model of models) {
      if (this.isInCooldown(model)) {
        console.log(`[LiteLLM] ${model} in cooldown, skipping`);
        continue;
      }

      try {
        const result = await this.dispatch(model, messages, schema);
        // Empty/whitespace completion is a provider failure, not a
        // result: returning it made JSON.parse throw 'Unexpected end of
        // JSON input' and the job retry forever (mostaql-1301474,
        // 29 Dec 2026). Fall through to the next model in the chain.
        if (!result.text || !result.text.trim()) {
          throw new Error(`${model} returned empty response`);
        }
        return result;
      } catch (err: any) {
        lastError = err;
        const isRateLimit = err.message?.includes('429') ||
          err.message?.includes('rate limit') ||
          err.message?.includes('RESOURCE_EXHAUSTED') ||
          err.message?.includes('quota');
        const isMissingKey = err.message?.includes('not set') || err.message?.includes('missing');

        if (isRateLimit) {
          console.log(`[LiteLLM] ${model} rate limited, entering cooldown`);
          COOLDOWN_MS[model] = Date.now() + COOLDOWN_DURATION;
          continue;
        }
        if (isMissingKey) {
          console.log(`[LiteLLM] ${model} skipped (key not configured), trying next`);
          continue;
        }

        console.log(`[LiteLLM] ${model} failed: ${err.message}`);
        continue;
      }
    }

    throw new Error(`LiteLLM: all models failed for alias "${alias}": ${lastError?.message}`);
  }

  async callWithSchema(
    alias: string,
    prompt: string,
    systemPrompt: string,
    schema: object
  ): Promise<AIResponse> {
    const schemaPrompt = `\nRespond with valid JSON matching this schema:\n${JSON.stringify(schema, null, 2)}`;
    return this.call(alias, prompt + schemaPrompt, systemPrompt, schema);
  }

  async callRaw(
    model: string,
    prompt: string,
    systemPrompt?: string,
    schema?: object
  ): Promise<AIResponse> {
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    return this.dispatch(model, messages, schema);
  }

  getAliasModels(alias: string): string[] {
    return this.resolveModels(alias);
  }

  private resolveModels(alias: string): string[] {
    if (ALIASES[alias]) {
      return ALIASES[alias].models;
    }
    return [alias];
  }

  private isInCooldown(model: string): boolean {
    const until = COOLDOWN_MS[model];
    if (until && Date.now() < until) return true;
    if (until && Date.now() >= until) {
      delete COOLDOWN_MS[model];
    }
    return false;
  }

  private async dispatch(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    schema?: object
  ): Promise<AIResponse> {
    const startTime = Date.now();

    if (model.startsWith('cloudflare/')) {
      return this.callCloudflare(model, messages, startTime);
    }
    if (model.startsWith('gemini') || model.startsWith('gemma')) {
      return this.callGemini(model, messages, schema, startTime);
    }
    if (model.startsWith('groq/')) {
      return this.callGroq(model, messages, startTime);
    }
    if (model.startsWith('deepseek/')) {
      return this.callDeepSeek(model, messages, startTime);
    }
    if (model.startsWith('hf/')) {
      return this.callHuggingFace(model, messages, startTime);
    }
    if (model.startsWith('openrouter/')) {
      return this.callOpenRouter(model, messages, startTime);
    }
    if (model.startsWith('codex/')) {
      return this.callCodex(model, messages, startTime);
    }

    throw new Error(`LiteLLM: unsupported provider prefix for model "${model}"`);
  }

  private async callCloudflare(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    startTime: number
  ): Promise<AIResponse> {
    const accountId = env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = env.CLOUDFLARE_API_TOKEN;
    if (!accountId || !apiToken) {
      throw new Error('Cloudflare: missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN');
    }

    const modelName = model.replace('cloudflare/', '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${modelName}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messages }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${errBody.slice(0, 200)}`);
      }

      const data: any = await response.json();
      // Workers AI usually returns { result: { response: "<text>" } }, but
      // the shape is not guaranteed — on 9 Dec 2026 runs it sometimes came
      // back non-string, and `.trim()` on it threw on nearly every call,
      // killing the whole Cloudflare step. Normalize any shape to text.
      const raw: unknown = data.result?.response ?? data.result;
      let text = '';
      if (typeof raw === 'string') text = raw.trim();
      else if (raw != null) text = JSON.stringify(raw).trim();
      if (!text || text === '{}') throw new Error('Cloudflare: empty response');

      const duration = Date.now() - startTime;
      const estimatedTokens = Math.ceil(text.length / 4);
      console.log(`[LiteLLM] cloudflare/${modelName} | ~${estimatedTokens} tokens | ${duration}ms`);

      return { text, tokensUsed: estimatedTokens, modelUsed: `cloudflare/${modelName}` };
    } catch (err: any) {
      clearTimeout(timeout);
      throw err;
    }
  }

  private async callGemini(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    schema: object | undefined,
    startTime: number
  ): Promise<AIResponse> {
    const { GoogleGenAI } = await import('@google/genai');
    const useKey2 = model.endsWith(':key2');
    const apiKey = useKey2 ? env.GEMINI_API_KEY_2 : env.GEMINI_API_KEY;
    if (!apiKey) {
      console.log(`[LiteLLM] ${model} skipped — ${useKey2 ? 'GEMINI_API_KEY_2' : 'GEMINI_API_KEY'} not set`);
      throw new Error(`Gemini: missing ${useKey2 ? 'GEMINI_API_KEY_2' : 'GEMINI_API_KEY'}`);
    }

    const modelName = model.replace(':key2', '');
    const client = new GoogleGenAI({ apiKey });

    const userContent = messages.find(m => m.role === 'user')?.content ?? '';
    const systemContent = messages.find(m => m.role === 'system')?.content;

    const config: any = {};
    if (systemContent) config.systemInstruction = systemContent;
    if (schema) {
      config.responseMimeType = 'application/json';
      config.responseSchema = schema;
    }

    try {
      // NOTE: @google/genai's generateContent takes no abort signal, so
      // the old AbortController timeout was decorative — a stalled SDK call
      // hung the chain for ~5 min in a 9 Dec 2026 smoke test. The timeout
      // is enforced by racing the call instead.
      const response: any = await withTimeout(
        client.models.generateContent({
          model: modelName,
          contents: userContent,
          config,
        }),
        30000
      );

      const text = response.text?.trim() ?? '';
      const tokens = response.usageMetadata?.totalTokenCount ?? 0;
      const duration = Date.now() - startTime;
      console.log(`[LiteLLM] ${modelName} | ${tokens} tokens | ${duration}ms`);

      return { text, tokensUsed: tokens, modelUsed: modelName };
    } catch (err: any) {
      throw err;
    }
  }

  private async callGroq(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    startTime: number
  ): Promise<AIResponse> {
    const { Groq } = await import('groq-sdk');
    const useKey2 = model.endsWith(':key2');
    const apiKey = useKey2 ? env.GROQ_API_KEY_2 : env.GROQ_API_KEY;
    if (!apiKey) {
      console.log(`[LiteLLM] ${model} skipped — ${useKey2 ? 'GROQ_API_KEY_2' : 'GROQ_API_KEY'} not set`);
      throw new Error(`Groq: missing ${useKey2 ? 'GROQ_API_KEY_2' : 'GROQ_API_KEY'}`);
    }

    const modelName = model.replace(':key2', '').replace('groq/', '');
    const client = new Groq({ apiKey });

    try {
      // NOTE: the Groq SDK call takes no abort signal, so the old
      // AbortController timeout was decorative (same class of bug as the
      // Gemini one). Enforce the 20s bound by racing the call instead.
      const response: any = await withTimeout(
        client.chat.completions.create({
          model: modelName,
          messages,
          temperature: 0.7,
          max_tokens: 1500,
        }),
        20000
      );

      const text = response.choices?.[0]?.message?.content?.trim() ?? '';
      const tokens = response.usage?.total_tokens ?? 0;
      const duration = Date.now() - startTime;
      console.log(`[LiteLLM] groq/${modelName} | ${tokens} tokens | ${duration}ms`);

      return { text, tokensUsed: tokens, modelUsed: `groq/${modelName}` };
    } catch (err: any) {
      throw err;
    }
  }

  private async callDeepSeek(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    startTime: number
  ): Promise<AIResponse> {
    const apiKey = process.env.DEEPSEEK_API_KEY || env.GROQ_API_KEY;
    if (!apiKey) throw new Error('DeepSeek: missing DEEPSEEK_API_KEY');

    const modelName = model.replace('deepseek/', '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const response = await fetch('https://api.deepseek.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelName,
          messages,
          max_tokens: 2000,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${errBody.slice(0, 200)}`);
      }

      const data: any = await response.json();
      const text = data.choices?.[0]?.message?.content?.trim() ?? '';
      const tokens = data.usage?.total_tokens ?? 0;
      const duration = Date.now() - startTime;
      console.log(`[LiteLLM] deepseek/${modelName} | ${tokens} tokens | ${duration}ms`);

      return { text, tokensUsed: tokens, modelUsed: `deepseek/${modelName}` };
    } catch (err: any) {
      clearTimeout(timeout);
      throw err;
    }
  }

  private async callHuggingFace(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    startTime: number
  ): Promise<AIResponse> {
    const hfToken = env.HF_TOKEN;
    if (!hfToken) throw new Error('HuggingFace: missing HF_TOKEN');

    const modelName = model.replace('hf/', '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const response = await fetch('https://router.huggingface.co/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hfToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelName,
          messages,
          max_tokens: 2000,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMsg = errorData.error?.message || errorData.error || response.statusText;
        throw new Error(`HF ${response.status}: ${errorMsg}`);
      }

      const data: any = await response.json();
      const text = data.choices?.[0]?.message?.content ?? JSON.stringify(data);
      const tokens = data.usage?.total_tokens ?? Math.round(text.split(/\s+/).length * 1.3);
      const duration = Date.now() - startTime;
      console.log(`[LiteLLM] hf/${modelName} | ${tokens} tokens | ${duration}ms`);

      return { text, tokensUsed: tokens, modelUsed: `hf/${modelName}` };
    } catch (err: any) {
      clearTimeout(timeout);
      throw err;
    }
  }

  private async callOpenRouter(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    startTime: number
  ): Promise<AIResponse> {
    const apiKey = env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error('OpenRouter: missing OPENROUTER_API_KEY');

    const modelName = model.replace('openrouter/', '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://github.com/ahmedeltataw/Business-automation-system',
          'X-Title': 'Freelance Sales Automation',
        },
        body: JSON.stringify({
          model: modelName,
          messages,
          max_tokens: 2000,
        }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${errBody.slice(0, 200)}`);
      }

      const data: any = await response.json();
      const text = data.choices?.[0]?.message?.content?.trim() ?? '';
      const tokens = data.usage?.total_tokens ?? 0;
      const duration = Date.now() - startTime;
      console.log(`[LiteLLM] openrouter/${modelName} | ${tokens} tokens | ${duration}ms`);

      return { text, tokensUsed: tokens, modelUsed: `openrouter/${modelName}` };
    } catch (err: any) {
      clearTimeout(timeout);
      throw err;
    }
  }

  /**
   * Last-resort fallback via the Xingchi relay (Codex).
   *
   * NOT a chat-completions provider: Xingchi serves the OpenAI-compatible
   * Responses API (POST /v1/responses), so this is a dedicated adapter.
   * The relay is third-party and intermittently fails upstream (HTTP 400
   * `upstream_error` "Upstream request failed", 502/503, and 120s hangs —
   * all seen 9 Dec 2026), so it sits last in every chain and is bounded by
   * a strict 60s client timeout: any failure throws, the gateway moves on
   * (nothing is left after Codex), and the job cycle is never stalled.
   *
   * JSON output: the relay does not advertise structured-output support, so
   * no text.format is sent. The caller (callWithSchema) already appends a
   * "Respond with valid JSON matching this schema" instruction to the user
   * prompt, and router.extractJson pulls the JSON object out of the raw
   * text — same as every other provider here.
   *
   * Relay requirements, mirrored from the working Xingchi helper:
   * User-Agent: OpenCode/1.0 (requests without it are rejected) and
   * redirects disabled. Key comes from XINGCHI_API_KEY (GitHub secret;
   * missing key throws a "missing" error, which the gateway skips).
   */
  private async callCodex(
    model: string,
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    startTime: number
  ): Promise<AIResponse> {
    const apiKey = env.XINGCHI_API_KEY;
    if (!apiKey) throw new Error('Codex: missing XINGCHI_API_KEY');

    const modelName = model.replace('codex/', '');
    const instructions = messages.find(m => m.role === 'system')?.content ?? '';
    const input = messages
      .filter(m => m.role !== 'system')
      .map(m => m.content)
      .join('\n\n');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CODEX_TIMEOUT_MS);

    try {
      const response = await fetch('https://api.xingchiapi.com/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'User-Agent': 'OpenCode/1.0',
        },
        body: JSON.stringify({
          model: modelName,
          instructions,
          input,
          reasoning: { effort: 'low' },
        }),
        signal: controller.signal,
        redirect: 'manual',
      });

      clearTimeout(timeout);

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${errBody.slice(0, 200)}`);
      }

      const data: any = await response.json();
      const text = (data.output ?? [])
        .flatMap((item: any) => item.content ?? [])
        .filter((c: any) => c.type === 'output_text')
        .map((c: any) => c.text ?? '')
        .join('')
        .trim();
      if (!text) throw new Error('Codex: empty response');

      const tokens = data.usage?.total_tokens ?? Math.round(text.length / 4);
      const duration = Date.now() - startTime;
      console.log(`[LiteLLM] codex/${modelName} | ${tokens} tokens | ${duration}ms`);

      return { text, tokensUsed: tokens, modelUsed: `codex/${modelName}` };
    } catch (err: any) {
      clearTimeout(timeout);
      throw err;
    }
  }
}

/**
 * Rejects after `ms` if `promise` has not settled. Used to bound SDK
 * calls (@google/genai, groq-sdk) that take no abort signal. The
 * underlying request keeps running in the background, but the caller
 * fails fast instead of hanging the chain.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`LiteLLM: timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const litellm = new LiteLLMGateway();
export { ALIASES };
