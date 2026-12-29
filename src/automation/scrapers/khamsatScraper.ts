import { insertNewJobsOnly } from './persistJobs';
import { ensureSession } from '../sessionManager';
import { createStealthBrowser, humanDelay } from '../browserConfig';
import { scrapingEngine, logFetchRows, enrichCacheHit, enrichCacheStore } from '../scrapingLayer';
import { notifyTelegram } from '../../telegram/notifier';
import { checkBan } from '../../monitoring/banDetector';
import { agentConfig } from '../../config/agentConfig';

export interface KhamsatRequest {
  external_id: string;
  title: string;
  description: string;
  budget: string;
  budget_currency: string;
  category: string;
  subcategory: string;
  url: string;
  posted_at: string;
  client_name: string;
  status: string;
  proposals_count: number;
  client_notes: string;
}

const TARGET_SECTIONS = [
  'الطلبات غير الموجودة',
  'ui/ux',
  'ui ux',
  'web development',
  'mobile development',
  'تطوير مواقع',
  'تطوير تطبيقات',
  'تصميم',
];

export async function scrapeKhamsat(): Promise<KhamsatRequest[]> {
  const requests: KhamsatRequest[] = [];

  // Khamsat only (Ahmed, 29 Dec 2026): restore the stored session —
  // guest /requests redirects to /login. Mostaql stays guest-only.
  let cookies: any[];
  try {
    cookies = await ensureSession('khamsat');
  } catch (err) {
    console.error('Session fetch failed for khamsat:', err);
    cookies = [];
  }
  console.log(`[khamsat] stored session cookies: ${cookies.length}`);

  const { browser, page } = await createStealthBrowser(true);

  try {
    if (cookies.length > 0) {
      await page.context().addCookies(cookies);
    }
    const platform = agentConfig.scrapers.platforms.khamsat;
    const listingFetch = await scrapingEngine.fetchListing(page, platform.baseUrl + platform.projectsPath, agentConfig.scrapers.navTimeout);
    if (listingFetch.blockSignal !== 'none') {
      console.error(`[khamsat] listing blocked: ${listingFetch.blockSignal} (HTTP ${listingFetch.status ?? 'n/a'}, final ${listingFetch.finalUrl}, session cookies ${cookies.length}) — stopping this cycle for the host${listingFetch.blockSignal === 'login_wall' ? '; stored session missing/expired, Ahmed login needed' : ''}`);
      return [];
    }
    await humanDelay(1000, 2000);

    const banResult = await checkBan(page);
    if (banResult.banned) {
      await notifyTelegram(`🚨 *Ban Detected on Khamsat*\n${banResult.reason}`);
      return [];
    }

    const listing = await page.evaluate((sections) => {
      // A null body means the page never committed a document (blocked /
      // failed navigation) — say so plainly instead of crashing on a
      // cryptic "Cannot read properties of null (reading 'innerText')".
      if (!document.body) throw new Error('Khamsat: page loaded without a document body');
      const items: any[] = [];
      const allText = document.body.innerText.toLowerCase();
      const isTargetSection = sections.some((s) => allText.includes(s.toLowerCase()));
      const rows = document.querySelectorAll('li.row-item');
      const sampleHrefs: string[] = [];

      rows.forEach((row) => {
        const titleLink = row.querySelector('h3.topic-title a');
        const clientEl = row.querySelector('a.user-link');

        const href = titleLink?.getAttribute('href') ?? '';
        if (sampleHrefs.length < 3 && href) sampleHrefs.push(href);

        // Khamsat moved requests /community/requests/<id> -> /requests/<id>
        // (22 Dec 2026); the old prefix filter silently dropped every row.
        if (!/^\/(community\/)?requests\/\d+/.test(href)) return;

        const title = titleLink?.textContent?.trim() ?? '';
        const clientName = clientEl?.textContent?.trim() ?? '';

        const matchesTarget = !isTargetSection || sections.some(
          (s) => title.toLowerCase().includes(s.toLowerCase()) || clientName.toLowerCase().includes(s.toLowerCase())
        );

        if (!title || title.length < 3) return;

        items.push({
          title,
          description: '',
          budget: '',
          url: href,
          client_name: clientName,
          html: matchesTarget ? row.outerHTML.slice(0, 300) : '',
        });
      });

      return { items, rowsSeen: rows.length, sampleHrefs };
    }, TARGET_SECTIONS);

    const rawRequests = listing.items;
    // Never let a layout/URL change fail silently as "0 items" again:
    // log what the listing actually contained (22 Dec 2026 zero-scrape).
    logFetchRows('khamsat.com', listing.rowsSeen, rawRequests.length, listing.sampleHrefs);
    if (listing.rowsSeen > 0 && rawRequests.length === 0) {
      console.error(`  [khamsat] WARNING: ${listing.rowsSeen} rows seen but 0 kept — href filter/selector drift? sample hrefs: ${listing.sampleHrefs.join(' | ')}`);
    }

    for (const raw of rawRequests) {
      const fullUrl = raw.url
        ? (raw.url.startsWith('http') ? raw.url : `https://khamsat.com${raw.url}`)
        : '';

      const idMatch = fullUrl.match(/\/request[s]?\/(\d+)/);
      const externalId = idMatch ? idMatch[1] : `khamsat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const title = raw.title || raw.description.slice(0, 80);
      if (!title || title.length < 5) continue;

      const detectedSection = TARGET_SECTIONS.find(
        (s) => title.toLowerCase().includes(s.toLowerCase())
      );

      const request: KhamsatRequest = {
        external_id: externalId,
        title,
        description: raw.description,
        budget: raw.budget,
        budget_currency: 'USD',
        category: detectedSection ?? 'General',
        subcategory: '',
        url: fullUrl,
        posted_at: new Date().toISOString(),
        client_name: raw.client_name,
        status: 'new',
        proposals_count: 0,
        client_notes: '',
      };

      requests.push(request);
    }

    // Enrich top requests with detail-page metadata (comments count, author notes)
    const enrichLimit = Math.min(requests.length, agentConfig.scrapers.maxEnrichPages ?? 10);
    for (let i = 0; i < enrichLimit; i++) {
      const r = requests[i];
      if (!r.url) continue;
      try {
        if (enrichCacheHit(r.url)) continue;
        await scrapingEngine.fetchDetail(page, r.url, agentConfig.scrapers.navTimeout);
        enrichCacheStore(r.url);
        await humanDelay(1000, 2000);
        const enriched = await page.evaluate(() => {
          // Extract proposals count from header text like "العروض (X)"
          // (was "التعليقات (X)" before the Dec 2026 requests redesign).
          const headerText = document.body?.innerText ?? '';
          const commentsMatch = headerText.match(/(?:العروض|التعليقات)\s*\((\d+)\)/);
          const count = commentsMatch ? parseInt(commentsMatch[1], 10) : 0;

          // Check first 2-3 comments for author's own notes
          const postTitleEl = document.querySelector('h3.topic-title a, h1') as HTMLElement | null;
          const authorName = postTitleEl?.textContent?.trim() ?? '';
          const commentEls = document.querySelectorAll('.comment-content, .comment_body, .post-comment');
          let authorNote = '';
          let checked = 0;
          for (const el of commentEls) {
            if (checked >= 3) break;
            checked++;
            const commentAuthor = el.querySelector('.user, .author, .comment-author');
            const commentText = el.querySelector('.text, .comment-text, p');
            if (commentAuthor && commentText && commentAuthor.textContent?.trim().includes(authorName.split(' ')[0] || '')) {
              authorNote = commentText.textContent?.trim() || '';
              break;
            }
          }

          return { proposals_count: count, client_notes: authorNote.replace(/\s+/g, ' ').trim().slice(0, 200) };
        });
        r.proposals_count = enriched.proposals_count;
        r.client_notes = enriched.client_notes;
        console.log(`  [khamsat] Enriched #${r.external_id}: comments=${enriched.proposals_count} notes=${enriched.client_notes.slice(0, 80)}`);
      } catch (err: any) {
        console.error(`  [khamsat] Enrich failed for ${r.external_id}: ${err.message}`);
      }
    }

    if (requests.length > 0) {
      // insertNewJobsOnly: never reset already-seen jobs to 'new' (that
      // re-analyzed + re-alerted them every cycle — project 1298006, 9 Dec 2026).
      await insertNewJobsOnly(
        requests.map((r) => ({
          platform: 'khamsat',
          external_id: r.external_id,
          title: r.title,
          description: r.description,
          budget: r.budget,
          budget_currency: r.budget_currency,
          skills: [],
          category: r.category,
          url: r.url,
          posted_at: r.posted_at,
          client_name: r.client_name,
          client_country: '',
          proposals_count: r.proposals_count,
          client_notes: r.client_notes || null,
          raw_data: r,
          status: r.status,
        })),
        'khamsat'
      );
    }

    return requests;
  } finally {
    await browser.close();
  }
}
