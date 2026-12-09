import 'dotenv/config';
import { supabase } from '../config/db';
import { aiRouter, AllModelsExhaustedError, JobMetadata } from '../ai/router';
import { agentConfig } from '../config/agentConfig';

/**
 * Re-analyze already-analyzed rows whose AI summary is broken.
 *
 * WHY IT EXISTS (9 Dec 2026): 19 rows scraped that day were stored as
 * successfully analyzed with ai_summary_ar = 'تحليل آلي' — a placeholder
 * the old validator wrote when the model returned no summary. Their
 * scores stand on a broken analysis. The normal pipeline only touches
 * status='new', so these rows would never be fixed on their own.
 *
 * The re-analysis uses the CURRENT scorer (tightened 9 Dec 2026: UI/UX,
 * Frontend, Backend, Mobile only; logo/identity rejected; thin
 * descriptions scored from the title), so re-scored rows get a real
 * summary and a criteria-correct score.
 *
 * NO Telegram alerts are sent from here — the daily pipeline owns
 * alerting. Jobs that newly score >= 4 are printed in the final report
 * so Rifai can post them as cards himself.
 *
 * Usage (run in CI with secrets — see .github/workflows/reanalyze.yml):
 *   node dist/scripts/reanalyze.js --placeholder [--limit N]
 *     Re-analyze every row whose ai_summary_ar is the placeholder.
 *   node dist/scripts/reanalyze.js --ids <uuid,uuid,...>
 *     Re-analyze specific rows by id.
 */

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

function parseArgs(): { mode: 'placeholder' | 'ids'; ids: string[]; limit: number } {
  const args = process.argv.slice(2);
  let mode: 'placeholder' | 'ids' = 'placeholder';
  let ids: string[] = [];
  let limit = agentConfig.pipeline.batchSize;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--placeholder') mode = 'placeholder';
    else if (args[i] === '--ids' && args[i + 1]) {
      mode = 'ids';
      ids = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (args[i] === '--limit' && args[i + 1]) {
      limit = parseInt(args[++i], 10) || limit;
    }
  }
  return { mode, ids, limit };
}

async function main() {
  const { mode, ids, limit } = parseArgs();
  console.log('=== Re-analyze broken summaries ===\n');

  let query = supabase
    .from('scraped_jobs')
    .select(
      'id, title, description, platform, budget, url, external_id, proposals_count, client_hiring_rate, client_notes, execution_time, ai_score, ai_summary_ar'
    )
    .limit(limit);

  if (mode === 'placeholder') {
    query = query.eq('ai_summary_ar', 'تحليل آلي');
    console.log(`Mode: placeholder rows (ai_summary_ar = 'تحليل آلي'), limit ${limit}\n`);
  } else {
    if (ids.length === 0) {
      console.error('No ids given for --ids mode.');
      process.exit(1);
    }
    query = query.in('id', ids);
    console.log(`Mode: ${ids.length} explicit id(s)\n`);
  }

  const { data: jobs, error } = await query;
  if (error) {
    console.error('Fetch error:', error.message);
    process.exit(1);
  }
  if (!jobs || jobs.length === 0) {
    console.log('No rows to re-analyze.');
    return;
  }
  console.log(`Found ${jobs.length} row(s) to re-analyze\n`);

  let done = 0;
  let scoreChanged = 0;
  let newlyHigh: Array<{ title: string; url: string; oldScore: number; newScore: number }> = [];
  let failed = 0;

  for (const job of jobs) {
    const oldScore = (job as any).ai_score ?? null;
    const description = ((job.description || '') as string)
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 2000);
    const title = ((job.title || '') as string).trim().slice(0, 150);
    try {
      const metadata: JobMetadata = {
        platform: job.platform,
        proposals_count: (job as any).proposals_count ?? undefined,
        client_hiring_rate: (job as any).client_hiring_rate ?? undefined,
        client_notes: (job as any).client_notes ?? undefined,
        execution_time: (job as any).execution_time ?? undefined,
      };
      const result = await aiRouter.analyzeJob(title, description, metadata);

      const { error: upErr } = await supabase
        .from('scraped_jobs')
        .update({
          ai_score: result.score,
          ai_is_relevant: result.is_relevant,
          ai_project_type: result.project_type,
          ai_tech_stack: JSON.stringify(result.tech_stack),
          ai_client_pain_points: JSON.stringify(result.client_pain_points),
          ai_budget_suitability: result.budget_suitability,
          ai_estimated_effort: result.estimated_effort,
          ai_summary_ar: result.summary_ar,
          ai_recommended_sales_angle: result.recommended_sales_angle,
          ai_lead_score_warning: result.lead_score_warning || null,
          ai_analyzed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id);

      if (upErr) {
        console.error(`  [${job.platform}] DB update failed: ${upErr.message}`);
        failed++;
        continue;
      }

      done++;
      const changed = oldScore !== result.score;
      if (changed) scoreChanged++;
      if (result.score >= agentConfig.scoring.highScoreThreshold && (oldScore ?? 0) < agentConfig.scoring.highScoreThreshold) {
        newlyHigh.push({ title, url: (job.url as string) || '', oldScore: oldScore ?? -1, newScore: result.score });
      }
      console.log(
        `  [${job.platform}] ${oldScore} → ${result.score}/5${changed ? ' (CHANGED)' : ''} | ${title.slice(0, 60)}`
      );

      await sleep(3000);
    } catch (err: any) {
      if (err instanceof AllModelsExhaustedError) {
        console.error('  [AI] All models rate-limited — stopping.');
        break;
      }
      console.error(`  [${job.platform}] Re-analysis failed: ${title.slice(0, 60)} — ${err.message}`);
      failed++;
    }
  }

  console.log(`\n=== Re-analysis report ===`);
  console.log(`Re-analyzed: ${done} | Score changed: ${scoreChanged} | Failed: ${failed}`);
  if (newlyHigh.length > 0) {
    console.log(`\n⚠️ NEWLY HIGH-SCORE (were < 4, now >= 4) — post as cards, do NOT auto-alert:`);
    for (const j of newlyHigh) {
      console.log(`  - [${j.oldScore} → ${j.newScore}] ${j.title} — ${j.url}`);
    }
  } else {
    console.log('No newly high-score jobs.');
  }
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
