import { supabase } from '../config/db';

// Daily per-model call limits. Limits for the Gemini 3.x models are carried
// over from the retired predecessors they replace (2.0-flash -> 3.6-flash,
// 2.5-pro -> 3.8-flash). 'codex/gpt-6.1-sol' is capped at 100 calls/day as a
// guardrail: it is a paid third-party relay, last resort only.
const MODEL_LIMITS: Record<string, number> = {
  'gemini-3.6-flash': 1500,
  'gemini-3.5-flash-lite': 1500,
  'gemini-3.8-flash': 25,
  'groq/openai/gpt-oss-20b': 999999,
  'groq/openai/gpt-oss-120b': 999999,
  'hf/meta-llama/Llama-3.3-70B-Instruct': 500,
  'hf/deepseek-ai/DeepSeek-V3': 500,
  'hf/facebook/opt-125m': 500,
  'cloudflare/@cf/meta/llama-3.1-8b-instruct': 10000,
  'cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast': 10000,
  'deepseek/deepseek-chat': 500,
  'openrouter/google/gemma-4-26b-a4b-it:free': 999999,
  'openrouter/google/gemma-4-31b-it:free': 999999,
  'codex/gpt-6.1-sol': 100,
};



function todayDate(): string {
  const cairo = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  return cairo;
}

export async function getUsageToday(modelName: string): Promise<number> {
  const date = todayDate();
  const { count, error } = await supabase
    .from('ai_usage_log')
    .select('id', { count: 'exact', head: true })
    .eq('model_name', modelName)
    .eq('date', date);

  if (error) {
    console.error(`[UsageTracker] getUsageToday error:`, error.message);
    return 0;
  }

  return count ?? 0;
}

export async function isModelAvailable(modelName: string): Promise<boolean> {
  const limit = MODEL_LIMITS[modelName];
  if (limit === undefined) return false;
  const used = await getUsageToday(modelName);
  return used < limit;
}

export async function logUsage(
  modelName: string,
  tokensUsed: number,
  endpoint: string
): Promise<void> {
  const { error } = await supabase.from('ai_usage_log').insert({
    model_name: modelName,
    tokens_used: tokensUsed,
    endpoint,
    date: todayDate(),
  });

  if (error) {
    console.error(`[UsageTracker] logUsage error:`, error.message);
  }
}

export async function getTotalUsageToday(): Promise<Record<string, { used: number; limit: number; percentage: number }>> {
  const date = todayDate();
  const { data, error } = await supabase
    .from('ai_usage_log')
    .select('model_name')
    .eq('date', date);

  if (error) {
    console.error('[UsageTracker] getTotalUsageToday error:', error.message);
    return {};
  }

  const counts: Record<string, number> = {};
  for (const row of data || []) {
    counts[row.model_name] = (counts[row.model_name] || 0) + 1;
  }

  const result: Record<string, { used: number; limit: number; percentage: number }> = {};
  for (const [model, limit] of Object.entries(MODEL_LIMITS)) {
    const used = counts[model] || 0;
    result[model] = {
      used,
      limit,
      percentage: limit === 999999 ? 0 : Math.round((used / limit) * 100 * 10) / 10,
    };
  }

  return result;
}

export async function getUsageSummaryMessage(): Promise<string> {
  const usage = await getTotalUsageToday();

  const labels: Record<string, string> = {
    'gemini-3.6-flash': 'Gemini 3.6 Flash (Free)',
    'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite (Free)',
    'gemini-3.8-flash': 'Gemini 3.8 Flash (Free)',
    'groq/openai/gpt-oss-20b': 'Groq GPT-OSS 20B (Free)',
    'groq/openai/gpt-oss-120b': 'Groq GPT-OSS 120B (Free)',
    'hf/meta-llama/Llama-3.3-70B-Instruct': 'HF Llama-3.3',
    'hf/deepseek-ai/DeepSeek-V3': 'HF DeepSeek V3',
    'cloudflare/@cf/meta/llama-3.1-8b-instruct': 'CF Llama-3.1 8B (Free)',
    'cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast': 'CF Llama-3.3 70B (Free)',
    'deepseek/deepseek-chat': 'DeepSeek Chat',
    'openrouter/google/gemma-4-26b-a4b-it:free': 'OR Gemma 4 26B (Free)',
    'openrouter/google/gemma-4-31b-it:free': 'OR Gemma 4 31B (Free)',
    'codex/gpt-6.1-sol': 'Codex gpt-6.1-sol (Xingchi, last resort)',
  };

  const lines = ['📊 *تقرير استهلاك AI اليوم:*', ''];
  for (const [model, info] of Object.entries(usage)) {
    const label = labels[model] || model;
    const limitStr = info.limit === 999999 ? '∞' : String(info.limit);
    const percentStr = info.limit === 999999 ? '' : ` (${info.percentage}%)`;
    lines.push(`• ${label}: ${info.used}/${limitStr}${percentStr}`);
  }

  return lines.join('\n');
}
