import 'dotenv/config';
import { supabase } from '../config/db';

/**
 * Daily database cleanup — delete jobs that are not our work.
 *
 * WHY IT EXISTS (Ahmed's order, 9 Dec 2026 ~22:30 EET): at the end of
 * every day, the jobs that don't fit Ahmed's work (lawyers, logos,
 * marketers, teachers, ...) are deleted from the Supabase database
 * itself, so the DB stays clean day by day instead of piling up
 * irrelevant rows.
 *
 * SAFETY — the delete touches ONLY rows where ai_is_relevant = false:
 *   - Rows with ai_is_relevant = true (our jobs) are NEVER deleted.
 *   - Rows with ai_is_relevant = NULL (not yet analyzed) are NEVER
 *     deleted — SQL `= false` does not match NULL, so unanalyzed rows
 *     survive even if the filter were written loosely.
 *   - No Telegram alerts are sent from here.
 *
 * The script logs total/irrelevant counts before and after, plus the
 * exact number of rows deleted, so the result is visible in the run log.
 *
 * Usage (run in CI with secrets — see .github/workflows/cleanup.yml):
 *   node dist/scripts/cleanup.js
 */

async function countRows(irrelevantOnly: boolean): Promise<number> {
  let query = supabase.from('scraped_jobs').select('id', { count: 'exact', head: true });
  if (irrelevantOnly) query = query.eq('ai_is_relevant', false);
  const { count, error } = await query;
  if (error) throw new Error(`Count query failed: ${error.message}`);
  return count ?? 0;
}

async function main() {
  console.log('=== Daily database cleanup ===\n');

  const totalBefore = await countRows(false);
  const irrelevantBefore = await countRows(true);
  console.log(`Before: total rows = ${totalBefore}, irrelevant (ai_is_relevant = false) = ${irrelevantBefore}`);

  if (irrelevantBefore === 0) {
    console.log('Nothing to delete — no irrelevant rows.');
    console.log(`\n=== Cleanup report ===\nDeleted: 0 | Total rows: ${totalBefore}`);
    return;
  }

  const { count: deleted, error } = await supabase
    .from('scraped_jobs')
    .delete({ count: 'exact' })
    .eq('ai_is_relevant', false);

  if (error) {
    console.error('Delete failed:', error.message);
    process.exit(1);
  }

  const totalAfter = await countRows(false);
  const irrelevantAfter = await countRows(true);
  console.log(`Deleted: ${deleted ?? '?'} row(s)`);
  console.log(`After:  total rows = ${totalAfter}, irrelevant remaining = ${irrelevantAfter}`);

  if (irrelevantAfter !== 0) {
    console.error(`WARNING: ${irrelevantAfter} irrelevant row(s) remain after delete — expected 0.`);
    process.exit(1);
  }

  console.log(`\n=== Cleanup report ===`);
  console.log(`Deleted: ${deleted ?? '?'} | Total rows: ${totalBefore} → ${totalAfter}`);
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
