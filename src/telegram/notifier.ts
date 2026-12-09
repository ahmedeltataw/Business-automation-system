import { Bot, InlineKeyboard } from 'grammy';
import { env } from '../config/env';

const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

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
