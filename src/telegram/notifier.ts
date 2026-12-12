import { Bot, InlineKeyboard } from 'grammy';
import { env } from '../config/env';

// Use Node's global fetch (undici), NOT grammy's bundled node-fetch:
// node-fetch ignores proxy env vars entirely and connects direct, which on
// the self-hosted runner dies with EPROTO "wrong version number" (runs
// 48640572999 + 48645297800 lost 3 score-5 alerts this way). Global fetch
// honours the proxy when NODE_USE_ENV_PROXY=1 (set in scraper.yml step
// env). On GitHub-hosted runners there is no proxy env, so global fetch
// goes direct exactly like node-fetch did — no behaviour change there.
// grammy's fetch type is node-fetch's; global fetch is the same shape at
// runtime (grammy calls it with (url, init) and reads .json()), so cast.
//
// BUT grammy attaches an AbortSignal from its bundled abort-controller
// shim, and Node 24's undici fetch brand-checks the signal and throws
// 'RequestInit: Expected signal ("AbortSignal {}") to be an instance of
// AbortSignal' — every send fails. This bit on 12 Dec 2026 when the
// workflow dropped setup-node (Node 22 → system Node 24) to stop the
// approval-card drip: 3 high-score alerts were lost that day while runs
// reported success. Convert the shim signal to a native one, linked so
// grammy's timeout abort still cancels the request.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fetchWithNativeSignal = (url: any, init: any = {}) => {
  const { signal, ...rest } = init;
  if (!signal) return fetch(url, rest);
  const controller = new AbortController();
  if (signal.aborted) controller.abort();
  else signal.addEventListener?.('abort', () => controller.abort(), { once: true });
  return fetch(url, { ...rest, signal: controller.signal });
};

const bot = new Bot(env.TELEGRAM_BOT_TOKEN, {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: { fetch: fetchWithNativeSignal as any },
});

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const MAX_ATTEMPTS = 3;

function stripMarkdown(message: string): string {
  return message.replace(/[*_`]/g, '').replace(/\[(.+?)\]\(.+?\)/g, '$1');
}

/**
 * Send a Telegram message. Returns true only if Telegram accepted it.
 *
 * Retries transient failures (network ECONNRESET/ETIMEDOUT, 429/5xx) up to
 * MAX_ATTEMPTS with backoff — on 9 Dec 2026 (run 48334907793) all 4 sends
 * in a cycle failed with ECONNRESET/ETIMEDOUT while runs 1–3 delivered
 * fine, and the old fire-once-and-swallow version lost 3 high-score alerts
 * silently while the run still reported success. Non-retryable errors
 * (e.g. 403 bot blocked) fail fast. Never throws: callers that need to
 * know delivery use the boolean (see pipeline.sendHighScoreAlert).
 */
export async function notifyTelegram(
  message: string,
  jobId?: string,
  url?: string
): Promise<boolean> {
  const keyboard = new InlineKeyboard();

  if (jobId) {
    keyboard.row()
      .text('📁 أرشفة', `archive_job:${jobId}`);

    if (url) {
      keyboard.row().url('🟢 فتح الرابط مباشرة', url);
    }
  }

  let lastErr: any = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await bot.api.sendMessage(env.TELEGRAM_CHAT_ID, message, {
        parse_mode: 'Markdown',
        reply_markup: jobId ? keyboard : undefined,
      });
      return true;
    } catch (err: any) {
      lastErr = err;
      if (err?.error_code === 400 && err?.description?.includes('can\'t parse entities')) {
        console.warn('Telegram Markdown parse error, retrying without formatting...');
        try {
          await bot.api.sendMessage(env.TELEGRAM_CHAT_ID, stripMarkdown(message), {
            reply_markup: jobId ? keyboard : undefined,
          });
          return true;
        } catch (plainErr: any) {
          lastErr = plainErr;
        }
      }
      // Network errors surface as HttpError with no error_code; 429/5xx are
      // transient. Anything else (e.g. 403) will not fix itself — fail fast.
      const retryable = !err?.error_code || [429, 500, 502, 503, 504].includes(err.error_code);
      if (!retryable || attempt === MAX_ATTEMPTS) break;
      console.warn(`Telegram notify failed (attempt ${attempt}/${MAX_ATTEMPTS}), retrying in ${attempt * 2}s: ${err?.message || err}`);
      await sleep(attempt * 2000);
    }
  }
  console.error(`Telegram notify FAILED after ${MAX_ATTEMPTS} attempts — message NOT delivered:`, lastErr);
  return false;
}
