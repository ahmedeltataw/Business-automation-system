import { supabase } from '../../config/db';

/**
 * Insert only jobs King has never seen.
 *
 * BUG IT FIXES (found 9 Dec 2026): every scraper used to upsert with
 * status:'new' onConflict external_id, so each cycle reset already-analyzed
 * jobs back to 'new' — the pipeline re-analyzed them (burning AI calls) and
 * King re-alerted the same job. Mostaql project 1298006 was alerted in run
 * 48329559643 and again in run 48331778152, ~10 minutes apart.
 *
 * Rows keep their caller-built shape (including status:'new' — the DB
 * default for status is not verified, so fresh rows must carry it).
 * Already-seen external_ids are skipped entirely: their stored fields are
 * never re-read for analyzed jobs, so skipping the refresh loses nothing.
 *
 * If the seen-check itself fails, nothing is inserted: the jobs will be
 * re-scraped on the next cycle (listings stay up for days), which is safer
 * than falling back to the old upsert-all behaviour and re-alerting.
 */
export async function insertNewJobsOnly(
  rows: Array<Record<string, unknown>>,
  platform: string
): Promise<{ inserted: number; skipped: number }> {
  if (rows.length === 0) return { inserted: 0, skipped: 0 };

  const ids = rows.map((r) => r.external_id as string);
  const { data: existing, error: selErr } = await supabase
    .from('scraped_jobs')
    .select('external_id')
    .in('external_id', ids);

  if (selErr) {
    console.error(
      `[${platform}] Seen-check failed (${selErr.message}) — inserting nothing; jobs will be re-scraped next cycle`
    );
    return { inserted: 0, skipped: rows.length };
  }

  const seen = new Set((existing || []).map((r) => r.external_id as string));
  const fresh = rows.filter((r) => !seen.has(r.external_id as string));
  if (fresh.length === 0) {
    console.log(`[${platform}] All ${rows.length} jobs already seen — nothing to insert`);
    return { inserted: 0, skipped: rows.length };
  }

  const { error } = await supabase
    .from('scraped_jobs')
    .upsert(fresh, { onConflict: 'external_id' });
  if (error) {
    console.error(`Failed to persist ${platform} projects:`, error.message);
    return { inserted: 0, skipped: rows.length };
  }
  console.log(
    `Persisted ${fresh.length} new ${platform} projects (${rows.length - fresh.length} already seen, skipped)`
  );
  return { inserted: fresh.length, skipped: rows.length - fresh.length };
}
