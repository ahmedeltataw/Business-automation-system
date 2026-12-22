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
 * SECOND BUG (found 9 Dec 2026): Khamsat request 801996 was stored TWICE
 * with different titles and scores (1 and 0). Two rows can share one URL
 * while their external_ids differ — e.g. a fallback `khamsat-<ts>-<rand>`
 * id from a scrape where the numeric id could not be parsed, or a legacy
 * id format from before the current derivation. An external_id-only
 * seen-check is blind to that, and an upsert payload carrying a duplicate
 * external_id fails the whole batch in Postgres. So a job's identity here
 * is BOTH keys: a row is "seen" when its external_id OR its normalized
 * URL was seen before, and each batch is deduplicated on both keys before
 * anything is inserted.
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

// Same job, same identity: scheme + lowercase host + path without a
// trailing slash. Query strings and fragments are dropped — the listing
// slug can change when a client edits the title, and the numeric id in
// the path is what identifies the job (the external_id check covers the
// cases where even the slug differs).
/**
 * Title identity for platform re-IDs (22 Dec 2026): Khamsat moved requests
 * to /requests/<612xxx>-<slug>, so already-carded jobs (802628, 802612)
 * re-alerted under brand-new external_ids and URLs — both identity keys
 * above missed them. A normalized-title match on the same platform is the
 * third key. Guarded against suppressing genuinely new jobs: the title
 * must be reasonably specific (>= 15 normalized chars, so generic titles
 * like "مصمم واجهة موقع" never match) and, when both sides name a client,
 * the clients must agree.
 */
export function normalizeJobTitle(raw: unknown): string {
  const s = typeof raw === 'string' ? raw : '';
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '') // Arabic diacritics + tatweel
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function isTitleDuplicate(
  title: unknown,
  clientName: unknown,
  candidate: { title?: unknown; client_name?: unknown }
): boolean {
  const norm = normalizeJobTitle(title);
  if (norm.length < 15) return false;
  if (norm !== normalizeJobTitle(candidate.title)) return false;
  const client = normalizeJobTitle(clientName);
  const candClient = normalizeJobTitle(candidate.client_name);
  return !client || !candClient || client === candClient;
}

function normalizeUrl(raw: unknown): string {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${path}`;
  } catch {
    return url.replace(/\/+$/, '').toLowerCase();
  }
}

export async function insertNewJobsOnly(
  rows: Array<Record<string, unknown>>,
  platform: string
): Promise<{ inserted: number; skipped: number }> {
  if (rows.length === 0) return { inserted: 0, skipped: 0 };

  // Deduplicate WITHIN the batch first: the same job can appear twice in
  // one scrape (listing overlap, a retry, or the same URL under two ids).
  // First occurrence wins; later copies are dropped and counted as skipped.
  const seenInBatchIds = new Set<string>();
  const seenInBatchUrls = new Set<string>();
  const deduped: Array<Record<string, unknown>> = [];
  let batchDupes = 0;
  for (const row of rows) {
    const id = typeof row.external_id === 'string' ? row.external_id : '';
    const url = normalizeUrl(row.url);
    if (id && seenInBatchIds.has(id)) {
      batchDupes++;
      continue;
    }
    if (url && seenInBatchUrls.has(url)) {
      batchDupes++;
      continue;
    }
    // Same job twice in one batch under two ids (re-ID transition overlap).
    if (deduped.some((kept) => isTitleDuplicate(row.title, row.client_name, kept as { title?: unknown; client_name?: unknown }))) {
      batchDupes++;
      console.log(`[${platform}] Duplicate-by-title suppressed inside batch: ${id} "${String(row.title ?? '').slice(0, 80)}"`);
      continue;
    }
    if (id) seenInBatchIds.add(id);
    if (url) seenInBatchUrls.add(url);
    deduped.push(row);
  }
  if (batchDupes > 0) {
    console.log(`[${platform}] Dropped ${batchDupes} duplicate(s) inside this batch (same external_id, URL, or title)`);
  }

  const ids = deduped
    .map((r) => (typeof r.external_id === 'string' ? r.external_id : ''))
    .filter(Boolean);
  const urls = deduped.map((r) => normalizeUrl(r.url)).filter(Boolean);

  // Seen-check on BOTH identity keys. Two plain selects instead of one
  // .or() — PostgREST .or() with two `in` lists is fragile; two selects
  // are explicit and cheap at this volume.
  const seenIds = new Set<string>();
  if (ids.length > 0) {
    const { data: existingById, error: selErr } = await supabase
      .from('scraped_jobs')
      .select('external_id')
      .in('external_id', ids);
    if (selErr) {
      console.error(
        `[${platform}] Seen-check failed (${selErr.message}) — inserting nothing; jobs will be re-scraped next cycle`
      );
      return { inserted: 0, skipped: rows.length };
    }
    (existingById || []).forEach((r) => seenIds.add(r.external_id as string));
  }

  const seenUrls = new Set<string>();
  if (urls.length > 0) {
    const { data: existingByUrl, error: urlErr } = await supabase
      .from('scraped_jobs')
      .select('url')
      .in('url', urls);
    if (urlErr) {
      console.error(
        `[${platform}] URL seen-check failed (${urlErr.message}) — inserting nothing; jobs will be re-scraped next cycle`
      );
      return { inserted: 0, skipped: rows.length };
    }
    (existingByUrl || []).forEach((r) => seenUrls.add(normalizeUrl(r.url)));
  }

  // Title seen-check (platform re-ID guard, 22 Dec 2026): candidates are
  // rows with an exactly-matching title plus the platform's 1000 most
  // recent rows (catches punctuation/diacritic variants via normalized
  // comparison). Any status counts — new/analyzed/archived all mean King
  // already has this job. On query failure insert nothing, same as above.
  const titles = [...new Set(deduped.map((r) => (typeof r.title === 'string' ? r.title : '')).filter(Boolean))];
  type TitleCandidate = { external_id?: unknown; title?: unknown; client_name?: unknown; status?: unknown };
  const titleCandidates: TitleCandidate[] = [];
  if (titles.length > 0) {
    // Chunked: one .in() with ~40 Arabic titles makes a huge GET URL and
    // the fetch fails outright (run 51164534254). A failed chunk is not
    // fatal — the recent-rows check below still guards normalized titles.
    for (let i = 0; i < titles.length; i += 5) {
      const { data: byTitle, error: titleErr } = await supabase
        .from('scraped_jobs')
        .select('external_id, title, client_name, status')
        .eq('platform', platform)
        .in('title', titles.slice(i, i + 5));
      if (titleErr) {
        console.error(`[${platform}] Exact-title chunk check failed (${titleErr.message}) — relying on recent-rows check`);
        continue;
      }
      titleCandidates.push(...((byTitle || []) as TitleCandidate[]));
    }

    const { data: recent, error: recentErr } = await supabase
      .from('scraped_jobs')
      .select('external_id, title, client_name, status')
      .eq('platform', platform)
      .order('created_at', { ascending: false })
      .limit(1000);
    if (recentErr) {
      console.error(
        `[${platform}] Recent-rows title check failed (${recentErr.message}) — inserting nothing; jobs will be re-scraped next cycle`
      );
      return { inserted: 0, skipped: rows.length };
    }
    titleCandidates.push(...((recent || []) as TitleCandidate[]));
  }

  const fresh = deduped.filter((r) => {
    if (seenIds.has(r.external_id as string)) return false;
    if (seenUrls.has(normalizeUrl(r.url))) return false;
    const match = titleCandidates.find(
      (c) =>
        c.external_id !== r.external_id &&
        isTitleDuplicate(r.title, r.client_name, c)
    );
    if (match) {
      console.log(
        `[${platform}] Duplicate-by-title suppressed: ${String(r.external_id)} "${String(r.title ?? '').slice(0, 80)}" matches existing ${String(match.external_id)} (status ${String(match.status ?? '?')}) — not re-alerting`
      );
      return false;
    }
    return true;
  });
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
