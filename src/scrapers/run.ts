import 'dotenv/config';
import { releaseLock, runFullCycle } from '../cron/scheduler';

async function main() {
  console.log('=== GH Actions — Full Scraper Cycle ===\n');
  // A run killed mid-cycle (VM replacement 21 Dec 2026, run 50758721894)
  // never releases the scheduler_lock, and the 45-min stale timeout then
  // makes every re-dispatch skip green ("Previous run still active")
  // without scraping anything. The watchdog verifies on GitHub that the
  // lock-holding run is dead (completed, nothing in progress), then
  // re-dispatches with force_unlock=true to clear the dead lock first.
  // Never set this on a scheduled run.
  if (process.env.FORCE_UNLOCK === 'true') {
    console.log('[Scheduler] FORCE_UNLOCK=true — releasing lock held by a verified-dead run.');
    await releaseLock('force_released_dead_run', true);
  }
  await runFullCycle();
  console.log('\n=== Cycle complete. Exiting. ===');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
}).finally(() => {
  process.exit(0);
});
