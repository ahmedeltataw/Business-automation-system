// Thin scraping layer for King (Phase 0+1, approved 28 Dec 2026).
//
// One engine interface, Chromium/Playwright as the only production
// engine, and a shared lawful fetch policy: per-host concurrency 1 with
// jittered pacing, exponential backoff on transient failures only, a
// per-host circuit breaker, and strict respect for 429 / Retry-After.
// Block signals (403, captcha/challenge markers, empty document) are
// classified and logged, never retried into a deeper ban and never
// circumvented: no proxy rotation, no captcha solving, guest pages only.
//
// Phase 0 diagnostics: every fetch emits one structured JSON log line
// ([fetch] {...}) with host, status, block-signal type and attempt, and
// scrapers add rows-found vs rows-kept + sample hrefs via logFetchRows,
// so a zero-rows cycle names its layer (network / rate / selector)
// instead of failing silently.

import type { Page } from 'playwright';

export type BlockSignal =
  | 'none'
  | 'http_403'
  | 'http_429'
  | 'http_5xx'
  | 'captcha_or_challenge'
  | 'login_wall'
  | 'empty_document'
  | 'network_error'
  | 'circuit_open';

export interface FetchResult {
  url: string;
  finalUrl: string;
  status: number | null;
  blockSignal: BlockSignal;
  attempts: number;
  durationMs: number;
  retryAfterMs: number | null;
  etag: string | null;
  lastModified: string | null;
}

export interface ScrapingEngine {
  readonly name: string;
  /** Navigate a listing page under the shared policy. Throws only on
   *  exhausted transient failures or an open circuit; block responses
   *  (403/429/challenge) return with blockSignal set so the caller can
   *  stop cleanly instead of hammering the host. */
  fetchListing(page: Page, url: string, timeoutMs: number): Promise<FetchResult>;
  /** Navigate a detail page: paced like listings, no retries. */
  fetchDetail(page: Page, url: string, timeoutMs: number): Promise<FetchResult>;
}

const CHALLENGE_MARKERS = [
  'cf-challenge',
  'checking your browser',
  'verifying you are human',
  'are you a robot',
  '/captcha',
  '/challenge',
  '/verify-human',
];

/** Pure classifier so the policy is unit-testable without a browser. */
export function classifyBlock(status: number | null, finalUrl: string, hasBody: boolean): BlockSignal {
  if (status === 429) return 'http_429';
  if (status === 403) return 'http_403';
  if (status !== null && status >= 500) return 'http_5xx';
  const u = finalUrl.toLowerCase();
  // Login wall: guest request redirected to a login page (Khamsat
  // /requests -> /login?back=%2Frequests since Phase 1 removed stored
  // session cookies, 28 Dec 2026). Site-side access control, not a
  // transient failure: classify it, stop the cycle for the host, and
  // never retry/circumvent — restoring a session is owner's decision.
  try { if (new URL(u).pathname === '/login') return 'login_wall'; } catch {}
  if (CHALLENGE_MARKERS.some((m) => u.includes(m))) return 'captcha_or_challenge';
  if (!hasBody) return 'empty_document';
  return 'none';
}

/** Retry-After may be delta-seconds or an HTTP date. Cap at 1h so a
 *  hostile/absurd header cannot park the pipeline forever. */
export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 3_600_000);
  const when = Date.parse(value);
  if (!Number.isNaN(when)) return Math.min(Math.max(when - now, 0), 3_600_000);
  return null;
}

export function backoffMs(attempt: number, baseMs = 5_000, capMs = 60_000, rand = Math.random): number {
  const exp = Math.min(baseMs * 2 ** (attempt - 1), capMs);
  return Math.round(exp * (0.5 + rand() * 0.5)); // jitter: 50-100% of the step
}

interface HostState {
  queue: Promise<unknown>;
  lastFetchAt: number;
  consecutiveFailures: number;
  circuitOpenUntil: number;
  validators: Map<string, { etag: string | null; lastModified: string | null }>;
}

const POLICY = {
  minIntervalMs: 1_500, // per-host pacing floor between navigations
  jitterMs: 1_500,
  failureThreshold: 3, // consecutive failures that open the circuit
  circuitCooldownMs: 30 * 60_000,
  maxAttempts: 3,
};

const hosts = new Map<string, HostState>();

function hostState(host: string): HostState {
  let s = hosts.get(host);
  if (!s) {
    s = { queue: Promise.resolve(), lastFetchAt: 0, consecutiveFailures: 0, circuitOpenUntil: 0, validators: new Map() };
    hosts.set(host, s);
  }
  return s;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Serialize work per host (concurrency 1) and enforce pacing. */
async function withHostSlot<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const s = hostState(host);
  const run = s.queue.then(async () => {
    const wait = s.lastFetchAt + POLICY.minIntervalMs + Math.random() * POLICY.jitterMs - Date.now();
    if (s.lastFetchAt > 0 && wait > 0) await sleep(wait);
    try {
      return await fn();
    } finally {
      s.lastFetchAt = Date.now();
    }
  });
  s.queue = run.catch(() => undefined);
  return run;
}

function tripCircuit(host: string, cooldownMs: number, why: string): void {
  const s = hostState(host);
  s.circuitOpenUntil = Math.max(s.circuitOpenUntil, Date.now() + cooldownMs);
  console.error(`[fetch] circuit OPEN for ${host} (${why}); cooling down ${Math.round(cooldownMs / 1000)}s`);
}

function noteOutcome(host: string, signal: BlockSignal, retryAfterMs: number | null): void {
  const s = hostState(host);
  if (signal === 'none') {
    s.consecutiveFailures = 0;
    return;
  }
  s.consecutiveFailures += 1;
  if (signal === 'http_429') {
    tripCircuit(host, retryAfterMs ?? POLICY.circuitCooldownMs, '429 rate-limited');
  } else if (signal === 'http_403' || signal === 'captcha_or_challenge') {
    tripCircuit(host, POLICY.circuitCooldownMs, signal);
  } else if (s.consecutiveFailures >= POLICY.failureThreshold) {
    tripCircuit(host, POLICY.circuitCooldownMs, `${s.consecutiveFailures} consecutive ${signal}`);
  }
}

export function logFetch(result: FetchResult & { host: string }): void {
  console.log(`[fetch] ${JSON.stringify({ ...result, ts: new Date().toISOString() })}`);
}

/** Phase 0 row accounting: rows the selector found vs rows kept after
 *  filters, with sample hrefs so selector drift is visible at a glance. */
export function logFetchRows(host: string, rowsFound: number, rowsKept: number, sampleHrefs: string[]): void {
  console.log(
    `[fetch-rows] ${JSON.stringify({ host, rowsFound, rowsKept, sampleHrefs: sampleHrefs.slice(0, 3), ts: new Date().toISOString() })}`
  );
}

async function navigate(page: Page, url: string, timeoutMs: number): Promise<Omit<FetchResult, 'attempts' | 'durationMs'>> {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  const status = response?.status() ?? null;
  const headers = response?.headers() ?? {};
  const hasBody = await page.evaluate(() => !!document.body).catch(() => false);
  return {
    url,
    finalUrl: page.url(),
    status,
    blockSignal: classifyBlock(status, page.url(), hasBody),
    retryAfterMs: parseRetryAfterMs(headers['retry-after']),
    etag: headers['etag'] ?? null,
    lastModified: headers['last-modified'] ?? null,
  };
}

const TRANSIENT: BlockSignal[] = ['http_5xx', 'empty_document', 'network_error'];

export class ChromiumEngine implements ScrapingEngine {
  readonly name = 'chromium';

  async fetchListing(page: Page, url: string, timeoutMs: number): Promise<FetchResult> {
    const host = new URL(url).host;
    const s = hostState(host);
    if (Date.now() < s.circuitOpenUntil) {
      const result: FetchResult = {
        url, finalUrl: url, status: null, blockSignal: 'circuit_open',
        attempts: 0, durationMs: 0, retryAfterMs: s.circuitOpenUntil - Date.now(),
        etag: null, lastModified: null,
      };
      logFetch({ ...result, host });
      return result;
    }

    const started = Date.now();
    let last: Omit<FetchResult, 'attempts' | 'durationMs'> | null = null;
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= POLICY.maxAttempts; attempt++) {
      try {
        last = await withHostSlot(host, () => navigate(page, url, timeoutMs));
        lastError = null;
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err));
        last = {
          url, finalUrl: page.url(), status: null, blockSignal: 'network_error',
          retryAfterMs: null, etag: null, lastModified: null,
        };
      }

      // Record validators for observability. Conditional requests are
      // deliberately NOT sent for browser listings: a 304 would leave
      // the page with no document to extract rows from.
      if (last.etag || last.lastModified) {
        s.validators.set(url, { etag: last.etag, lastModified: last.lastModified });
      }

      if (!TRANSIENT.includes(last.blockSignal) || attempt === POLICY.maxAttempts) {
        noteOutcome(host, last.blockSignal, last.retryAfterMs);
        const result: FetchResult = { ...last, attempts: attempt, durationMs: Date.now() - started };
        logFetch({ ...result, host });
        if (last.blockSignal === 'network_error' || last.blockSignal === 'empty_document') {
          throw new Error(
            `Listing navigation failed after ${attempt} attempt(s): ${url} — ${lastError?.message ?? last.blockSignal}`
          );
        }
        return result;
      }

      const wait = backoffMs(attempt);
      console.error(`[fetch] attempt ${attempt}/${POLICY.maxAttempts} ${last.blockSignal} for ${url}; backing off ${wait}ms`);
      await sleep(wait);
    }
    // Unreachable: the loop always returns or throws on the last attempt.
    throw new Error(`Listing navigation failed: ${url}`);
  }

  async fetchDetail(page: Page, url: string, timeoutMs: number): Promise<FetchResult> {
    const host = new URL(url).host;
    const started = Date.now();
    const nav = await withHostSlot(host, () => navigate(page, url, timeoutMs));
    noteOutcome(host, nav.blockSignal, nav.retryAfterMs);
    const result: FetchResult = { ...nav, attempts: 1, durationMs: Date.now() - started };
    logFetch({ ...result, host });
    return result;
  }
}

/** The one production engine. A second engine would slot in here behind
 *  the same interface; none is approved today. */
export const scrapingEngine: ScrapingEngine = new ChromiumEngine();

// Detail-page enrichment cache: a job already enriched this process
// lifetime is not re-fetched within the TTL, cutting repeat load on the
// host across 2h cycles. In-memory only; a restart simply refetches.
const enrichCache = new Map<string, number>();
const ENRICH_TTL_MS = 6 * 60 * 60_000;

export function enrichCacheHit(url: string): boolean {
  const at = enrichCache.get(url);
  return at !== undefined && Date.now() - at < ENRICH_TTL_MS;
}

export function enrichCacheStore(url: string): void {
  enrichCache.set(url, Date.now());
}
