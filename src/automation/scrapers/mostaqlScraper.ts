import { insertNewJobsOnly } from './persistJobs';
import { createStealthBrowser, humanDelay } from '../browserConfig';
import { scrapingEngine, logFetchRows, enrichCacheHit, enrichCacheStore } from '../scrapingLayer';
import { notifyTelegram } from '../../telegram/notifier';
import { checkBan } from '../../monitoring/banDetector';
import { agentConfig } from '../../config/agentConfig';

export interface MostaqlProject {
  external_id: string;
  title: string;
  description: string;
  budget: string;
  budget_currency: string;
  skills: string[];
  category: string;
  url: string;
  posted_at: string;
  client_name: string;
  client_country: string;
  proposals_count: number;
  execution_time: string;
  client_hiring_rate: string;
}

export async function scrapeMostaql(): Promise<MostaqlProject[]> {
  const projects: MostaqlProject[] = [];

  // Guest scraping only (Phase 1): never Ahmed's logged-in session.
  const { browser, page } = await createStealthBrowser(true);

  try {
    const platform = agentConfig.scrapers.platforms.mostaql;
    const listingFetch = await scrapingEngine.fetchListing(page, platform.baseUrl + platform.projectsPath, agentConfig.scrapers.navTimeout);
    if (listingFetch.blockSignal !== 'none') {
      console.error(`[mostaql] listing blocked: ${listingFetch.blockSignal} (HTTP ${listingFetch.status ?? 'n/a'}) — stopping this cycle for the host`);
      return [];
    }
    await humanDelay(1000, 2000);

    const banResult = await checkBan(page);
    if (banResult.banned) {
      await notifyTelegram(`🚨 *Ban Detected on Mostaql*\n${banResult.reason}`);
      return [];
    }

    const rawProjects = await page.evaluate(() => {
      const items: any[] = [];
      const rows = document.querySelectorAll('tr.project-row');

      rows.forEach((row) => {
        const titleLink = row.querySelector('h2.mrg--bt-reset a');
        const descLink = row.querySelector('p.project__brief a.details-url, p.project__brief');
        const clientEl = row.querySelector('ul.project__meta li bdi');
        const proposalsEl = row.querySelector('ul.project__meta li:last-child');
        const budgetEl = row.querySelector('[class*="budget"], [class*="Budget"], [class*="price"], [class*="Price"]');

        const href = titleLink?.getAttribute('href') ?? '';

        items.push({
          title: (titleLink?.textContent ?? '').replace(/\s+/g, ' ').trim(),
          description: (descLink?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
          budget: budgetEl?.textContent?.trim() ?? '',
          url: href,
          client_name: clientEl?.textContent?.trim() ?? '',
          proposals_count: parseInt(proposalsEl?.textContent?.trim()?.match(/\d+/)?.[0] ?? '0', 10),
        });
      });

      return items;
    });

    if (rawProjects.length === 0) {
      // Diagnostic only (10 Dec 2026): the runner sometimes gets an empty
      // render while the same URL serves rows elsewhere — record what the
      // page actually was so the next failure is diagnosable. Still
      // returns [] below, as before.
      const diag = await page.evaluate(() => ({
        title: document.title,
        url: location.href,
        bodyLength: document.body?.innerText.length ?? 0,
      })).catch(() => null);
      console.error(`[mostaql] 0 rows parsed — title=${diag?.title ?? 'n/a'} url=${diag?.url ?? 'n/a'} bodyLength=${diag?.bodyLength ?? 'n/a'}`);
    }

    for (const raw of rawProjects) {
      const fullUrl = raw.url
        ? (raw.url.startsWith('http') ? raw.url : `${agentConfig.scrapers.platforms.mostaql.baseUrl}${raw.url}`)
        : '';

      // Junk-row guard (9 Dec 2026): a listing row with no project link
      // is not a project at all, and a row with neither title nor
      // description gives the analyzer nothing to judge — the router
      // throws on those, and without the guard the model would invent a
      // summary for an empty job (two 9 Dec rows carried summaries that
      // did not match their titles). Skip both here, like the Khamsat
      // scraper already skips bad rows.
      if (!raw.url || !raw.url.includes('/project/')) continue;
      const title = (raw.title || '').trim();
      if (!title && !(raw.description || '').trim()) continue;

      const idMatch = fullUrl.match(/\/project[s]?\/(\d+)/);
      const externalId = idMatch ? idMatch[1] : `mostaql-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const project: MostaqlProject = {
        external_id: externalId,
        title,
        description: raw.description,
        budget: raw.budget,
        budget_currency: 'USD',
        skills: [],
        category: 'Freelance',
        url: fullUrl,
        posted_at: new Date().toISOString(),
        client_name: raw.client_name,
        client_country: '',
        proposals_count: raw.proposals_count,
        execution_time: '',
        client_hiring_rate: '',
      };

      projects.push(project);
    }

    logFetchRows('mostaql.com', rawProjects.length, projects.length, rawProjects.map((r: any) => r.url).filter(Boolean));

    // Enrich ALL projects with detail-page metadata. Budget/duration are
    // NOT in the listing rows (30 Dec 2026: cards 2125/2126 said budget
    // unconfirmed while listings stated $250/10d and $5,000/5d) — they
    // only exist on the detail page, so every project needs enrichment
    // or its card falsely claims the budget is unstated.
    const enrichLimit = projects.length;
    for (let i = 0; i < enrichLimit; i++) {
      const p = projects[i];
      if (!p.url) continue;
      try {
        if (enrichCacheHit(p.url)) continue;
        await scrapingEngine.fetchDetail(page, p.url, agentConfig.scrapers.navTimeout);
        enrichCacheStore(p.url);
        await humanDelay(1000, 2000);
        const enriched = await page.evaluate(() => {
          // Label-based extraction from the detail sidebar text:
          // "الميزانية $250.00" / "مدة التنفيذ 10 أيام". Class selectors
          // missed these entirely (budget was never extracted at all).
          const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ');
          const budgetMatch = text.match(/الميزانية\s*[:\-]?\s*(\$?\s*[\d,]+(?:\.\d+)?(?:\s*[-–]\s*\$?\s*[\d,]+(?:\.\d+)?)?\s*(?:دولار|USD)?)/);
          const durationMatch = text.match(/مدة التنفيذ\s*[:\-]?\s*([\d٠-٩]+\s*(?:يوم|أيام|ايام|أسبوع|اسبوع|أسابيع|شهر|أشهر|اشهر))/);
          const rateEl = document.querySelector('[class*="client"] [class*="rate"], [class*="client_rate"], [class*="rating"]');
          return {
            budget: budgetMatch ? budgetMatch[1].replace(/\s+/g, ' ').trim() : '',
            execution_time: durationMatch ? durationMatch[1].trim() : '',
            client_hiring_rate: rateEl?.textContent?.trim() ?? '',
          };
        });
        if (enriched.budget) p.budget = enriched.budget.startsWith('$') ? enriched.budget : `$${enriched.budget}`;
        p.execution_time = enriched.execution_time;
        p.client_hiring_rate = enriched.client_hiring_rate;
        console.log(`  [mostaql] Enriched #${p.external_id}: budget=${p.budget} exec=${enriched.execution_time} rate=${enriched.client_hiring_rate}`);
      } catch (err: any) {
        console.error(`  [mostaql] Enrich failed for ${p.external_id}: ${err.message}`);
      }
    }

    if (projects.length > 0) {
      // insertNewJobsOnly: never reset already-seen jobs to 'new' (that
      // re-analyzed + re-alerted them every cycle — project 1298006, 9 Dec 2026).
      await insertNewJobsOnly(
        projects.map((p) => ({
          platform: 'mostaql',
          external_id: p.external_id,
          title: p.title,
          description: p.description,
          budget: p.budget,
          budget_currency: p.budget_currency,
          skills: p.skills,
          category: p.category,
          url: p.url,
          posted_at: p.posted_at,
          client_name: p.client_name,
          client_country: p.client_country,
          proposals_count: p.proposals_count,
          execution_time: p.execution_time || null,
          client_hiring_rate: p.client_hiring_rate || null,
          raw_data: p,
          status: 'new',
        })),
        'mostaql'
      );
    }

    return projects;
  } finally {
    await browser.close();
  }
}
