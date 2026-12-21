import cron from 'node-cron';
import { supabase } from '../config/db';
import { notifyTelegram } from '../telegram/notifier';
import { scrapeMostaql } from '../automation/scrapers/mostaqlScraper';
import { scrapeKhamsat } from '../automation/scrapers/khamsatScraper';
import { SessionExpiredError } from '../automation/sessionManager';
import { runAnalysisPipeline } from '../ai/pipeline';
import { runMaintenance } from './maintenance';
import { agentConfig } from '../config/agentConfig';

const { cronEvery15Min: CRON_EVERY_15_MIN, cronMidnight: CRON_MIDNIGHT, lockTimeoutMinutes: LOCK_TIMEOUT_MINUTES } = agentConfig.scheduler;

// Unique holder token so heartbeat/release only ever touch OUR lock row,
// and a dead holder is identifiable (run id) in the table.
const LOCK_TOKEN = `pid-${process.pid}-run-${process.env.GITHUB_RUN_ID ?? 'local'}-${Date.now()}`;
let heartbeatTimer: NodeJS.Timeout | null = null;

// While a cycle holds the lock, touch last_run_start every minute. The
// stale check reads last_run_start, so a LIVE cycle (analysis batches can
// exceed 15 min) never looks stale, while a holder killed mid-cycle (VM
// replacement, 21 Dec 2026 x3) stops touching and its lock is stolen
// after LOCK_TIMEOUT_MINUTES instead of blocking cycles for 45 min.
function startLockHeartbeat(): void {
  stopLockHeartbeat();
  heartbeatTimer = setInterval(() => {
    supabase
      .from('scheduler_lock')
      .update({ last_run_start: new Date().toISOString() })
      .eq('id', 'main')
      .eq('is_running', true)
      .eq('locked_by', LOCK_TOKEN)
      .then(({ error }) => {
        if (error) console.error(`[Scheduler] Lock heartbeat error: ${error.message}`);
      });
  }, 60_000);
  heartbeatTimer.unref?.();
}

function stopLockHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function acquireLock(): Promise<boolean> {
  const staleCutoff = new Date(Date.now() - LOCK_TIMEOUT_MINUTES * 60 * 1000).toISOString();

  // Force-release stale locks first
  const { error: staleError } = await supabase
    .from('scheduler_lock')
    .update({
      is_running: false,
      last_run_status: 'stale',
      last_run_end: new Date().toISOString(),
    })
    .eq('id', 'main')
    .eq('is_running', true)
    .lt('last_run_start', staleCutoff);

  if (staleError) {
    console.error(`[Scheduler] Stale lock cleanup error: ${staleError.message}`);
  }

  // Try to acquire
  const { data, error } = await supabase
    .from('scheduler_lock')
    .update({
      is_running: true,
      last_run_start: new Date().toISOString(),
      last_run_status: 'running',
      locked_by: LOCK_TOKEN,
    })
    .eq('id', 'main')
    .eq('is_running', false)
    .select()
    .single();

  if (error) {
    // PGRST116 = update matched 0 rows = lock held by another (possibly dead)
    // run and not yet stale. That is a skip, not a failure: throwing here
    // turned every held-lock pull red and emailed the owner (13 Dec 2026).
    if (error.code === 'PGRST116') return false;
    // Any other DB error is NOT "another run holds the lock" — returning
    // false there skipped the whole cycle and exited green (silent failure).
    throw new Error(`Lock acquire DB error: ${error.message}`);
  }

  return data !== null;
}

// Releases the lock. By default only OUR lock (locked_by = LOCK_TOKEN),
// so a slow cycle can never release a lock another run stole. force=true
// is the verified-dead-holder escape hatch (force_unlock dispatch).
export async function releaseLock(status: string, force = false): Promise<void> {
  stopLockHeartbeat();
  let query = supabase
    .from('scheduler_lock')
    .update({
      is_running: false,
      last_run_end: new Date().toISOString(),
      last_run_status: status,
    })
    .eq('id', 'main');
  if (!force) query = query.eq('locked_by', LOCK_TOKEN);
  await query;
}

async function logSystemEvent(type: string, summary: string, details?: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.from('system_log').insert({
    event_type: type,
    summary,
    details: details ?? {},
  });
  if (error) console.error(`[SystemLog] insert error: ${error.message}`);
}

// One error_log row per failed platform, awaited before any rethrow: the
// fire-and-forget system_log insert above is lost when the process exits
// fast after a failure (run 48430159389 wrote no system_log row at all),
// so the cause must be persisted while the process is still alive.
async function logScraperErrors(platformErrors: Record<string, { type: string; message: string }>): Promise<void> {
  const entries = Object.entries(platformErrors);
  if (entries.length === 0) return;
  const { error } = await supabase.from('error_log').insert(
    entries.map(([platform, { type, message }]) => ({
      platform,
      error_type: type,
      error_message: message,
      created_at: new Date().toISOString(),
    })),
  );
  if (error) console.error(`[Scheduler] error_log insert error: ${error.message}`);
}

async function runFullCycle(): Promise<void> {
  const acquired = await acquireLock();
  if (!acquired) {
    console.log(`[Scheduler] ${new Date().toISOString()} — Previous run still active, skipping.`);
    logSystemEvent('scheduler_skip', 'Previous run still active');
    return;
  }

  startLockHeartbeat();
  const startTime = Date.now();
  console.log(`\n${'='.repeat(50)}`);
  console.log(`[Scheduler] Cycle started at ${new Date().toISOString()}`);
  console.log('='.repeat(50));

  let status = 'success';
  const platformResults: Record<string, number> = {};
  // Per-platform failure causes, kept so the loud-fail error and the
  // persisted error_log rows can name them (10 Dec 2026: the old message
  // pointed at console lines that vanish with the runner).
  const platformErrors: Record<string, { type: string; message: string }> = {};

  try {
    // Step 1: Scrape all platforms
    const scrapers = [
      ['mostaql', scrapeMostaql],
      ['khamsat', scrapeKhamsat],
    ] as const;

    let totalScraped = 0;
    for (const [name, fn] of scrapers) {
      try {
        console.log(`\n[${name}] Starting scrape...`);
        const results = await fn();
        platformResults[name] = results.length;
        totalScraped += results.length;
        console.log(`[${name}] Done: ${results.length} items`);
      } catch (err: any) {
        const message = err?.message ?? String(err);
        if (err instanceof SessionExpiredError) {
          console.error(`[${name}] Session expired — skipped`);
          platformResults[name] = -1;
          platformErrors[name] = { type: 'session_expired', message };
        } else {
          console.error(`[${name}] Error: ${message}`);
          platformResults[name] = -2;
          platformErrors[name] = { type: 'scraper_failure', message };
        }
      }
    }

    console.log(`\nTotal scraped: ${totalScraped}`);

    // A platform returning 0 with no error is a silent block/session issue
    // (Mostaql guest 0 rows, Khamsat null body) — warn the feed so a
    // shrinking pipeline is visible the same cycle, not days later.
    const zeroPlatforms = Object.entries(platformResults)
      .filter(([, v]) => v === 0)
      .map(([name]) => name);
    if (zeroPlatforms.length > 0) {
      await notifyTelegram(
        `⚠️ *King scrape returned 0*\n${zeroPlatforms.join(', ')} scraped nothing this cycle (possible block/session issue).`
      ).catch((err) => console.error('[Scheduler] Zero-scrape notification failed:', err));
    }

    // A cycle that scraped NOTHING because a platform errored must fail
    // loudly — a green run with 0 jobs is how the pipeline silently died
    // for months (9 Dec 2026, run 48336547714: Khamsat crashed, Mostaql
    // returned 0 rows, run still reported success). Zero rows with NO
    // error (a genuinely empty listing page) is still a success.
    const failedPlatforms = Object.entries(platformResults)
      .filter(([, v]) => v < 0)
      .map(([name]) => name);
    if (totalScraped === 0 && failedPlatforms.length > 0) {
      const causes = failedPlatforms
        .map((name) => `${name}: ${platformErrors[name]?.message ?? 'unknown error'}`)
        .join('; ');
      throw new Error(`All scrapers failed: ${causes}`);
    }

    // Step 2: Run AI pipeline
    const { analyzed, highScore } = await runAnalysisPipeline();

    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    const summary = `Scraped ${totalScraped}, analyzed ${analyzed}, ${highScore} high-score`;
    console.log(`\n[Scheduler] Cycle complete in ${duration}s — ${summary}`);

    logSystemEvent('scheduler_cycle', summary, {
      duration_seconds: parseFloat(duration),
      scraped: totalScraped,
      analyzed,
      high_score: highScore,
      platform_results: platformResults,
    });

  } catch (err: any) {
    status = 'error';
    console.error(`[Scheduler] Cycle failed: ${err.message}`);
    // Await both writes before rethrowing: a fast process exit after the
    // throw loses fire-and-forget rows (run 48430159389 left no trace).
    await logSystemEvent('scheduler_error', err.message, { platform_errors: platformErrors });
    await logScraperErrors(platformErrors);
    // Re-throw so the GH Actions entry (scrapers/run.ts) exits non-zero —
    // swallowing the error here is what made broken cycles look green.
    // startAutopilot and cron/index.ts already handle the rejection.
    throw err;
  } finally {
    await releaseLock(status);
  }
}

export function startAutopilot(): void {
  console.log('[Scheduler] Starting autopilot...\n');

  cron.schedule(CRON_EVERY_15_MIN, () => {
    runFullCycle().catch(err => {
      console.error('[Scheduler] Unhandled error:', err.message);
    });
  });

  cron.schedule(CRON_MIDNIGHT, () => {
    runMaintenance().catch(err => {
      console.error('[Maintenance] Unhandled error:', err.message);
    });
  });

  console.log(`  ✓ Scrape cycle: every 15 min (${CRON_EVERY_15_MIN})`);
  console.log(`  ✓ Maintenance: daily midnight (${CRON_MIDNIGHT})`);
  console.log(`  ✓ Lock timeout: ${LOCK_TIMEOUT_MINUTES} min\n`);

  const now = new Date().toLocaleString('en-EG', { timeZone: 'Africa/Cairo' });
  console.log(`[Scheduler] Autopilot live at ${now} (Cairo time)`);

  notifyTelegram(`🤖 *Autopilot Activated*
  • Scrape + AI analysis every 15 min
  • Maintenance daily at midnight
  • Lock timeout: ${LOCK_TIMEOUT_MINUTES} min`);

  logSystemEvent('autopilot_start', 'Autopilot scheduler started', {
    cron_scrape: CRON_EVERY_15_MIN,
    cron_maintenance: CRON_MIDNIGHT,
    lock_timeout_minutes: LOCK_TIMEOUT_MINUTES,
  });

  // Keep process alive if this is the main entry
  if (process.env.AUTOPILOT_KEEP_ALIVE === 'true') {
    console.log('[Scheduler] Running in keep-alive mode. Press Ctrl+C to stop.');
  }
}

export { runFullCycle };
