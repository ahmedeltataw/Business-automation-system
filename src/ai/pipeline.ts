import { supabase } from '../config/db';
import { aiRouter, AllModelsExhaustedError, JobMetadata } from './router';
import { notifyTelegram } from '../telegram/notifier';
import { agentConfig } from '../config/agentConfig';
import { isTitleDuplicate } from '../automation/scrapers/persistJobs';

const PLATFORM_ICONS: Record<string, string> = {
  mostaql: '🟢 مستقل',
  khamsat: '🟠 خمسات',
  kafil: '🔵 كافل',
  bahar: '🌊 بحر',
  ureed: '💜 أوريد',
};

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

export async function runAnalysisPipeline(): Promise<{ analyzed: number; highScore: number }> {
  console.log('\n=== AI Analysis Pipeline ===\n');

  const { data: jobs, error } = await supabase
    .from('scraped_jobs')
    .select('id, title, description, platform, budget, url, external_id, proposals_count, client_hiring_rate, client_notes, execution_time, client_name')
    .eq('status', 'new')
    .order('created_at', { ascending: false })
    .limit(agentConfig.pipeline.batchSize);

  if (error) {
    console.error('Pipeline fetch error:', error.message);
    await notifyTelegram(`🚨 *King pipeline broken*\nCould not fetch new jobs: ${error.message}`).catch(() => {});
    return { analyzed: 0, highScore: 0 };
  }

  if (!jobs || jobs.length === 0) {
    console.log('No new jobs to analyze.');
    const recovered = await recoverLostAlerts();
    return { analyzed: 0, highScore: recovered };
  }

  console.log(`Processing ${jobs.length} new jobs...\n`);

  let analyzed = 0;
  let highScore = 0;
  let analysisFailures = 0;

  for (const job of jobs) {
    // NOTE: no per-job dedup query here — external_id has a unique
    // constraint (the scrapers upsert onConflict external_id), so a second
    // row with the same external_id cannot exist; and insertNewJobsOnly
    // never resets an analyzed job to 'new', so status='new' alone means
    // "never analyzed". A re-check here would be dead code.
    const description = (job.description || '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 2000);
    const title = (job.title || '').trim().slice(0, 150);
    const displayTitle = title.slice(0, 80);

    if (!description) {
      // Thin-description job: the router scores from the title, never
      // auto-0 (owner rule, 9 Dec 2026) — log it so title-only scorings
      // stay visible in the run log.
      console.log(`  [${job.platform}] No description — scoring from title only | ${displayTitle}`);
    }

    try {
      const metadata: JobMetadata = {
        platform: job.platform,
        proposals_count: (job as any).proposals_count ?? undefined,
        client_hiring_rate: (job as any).client_hiring_rate ?? undefined,
        client_notes: (job as any).client_notes ?? undefined,
        execution_time: (job as any).execution_time ?? undefined,
      };
      const result = await aiRouter.analyzeJob(title, description, metadata);

      const { error: updateError } = await supabase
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
          status: 'analyzed',
          updated_at: new Date().toISOString(),
        })
        .eq('id', job.id);

      if (updateError) {
        console.error(`[${job.platform}] DB update failed:`, updateError.message);
        continue;
      }

      analyzed++;
      console.log(`  [${job.platform}] Score ${result.score}/5 | ${displayTitle}`);

      if (result.score >= agentConfig.scoring.highScoreThreshold) {
        // Platform re-ID guard (22 Dec 2026): a duplicate row inserted
        // before the title dedupe existed must not re-alert a job King
        // already alerted (archived) under its old id.
        const dupOf = await findAlertedTitleDuplicate(job as any);
        if (dupOf) {
          console.log(`  [${job.platform}] Duplicate-by-title alert suppressed: ${job.external_id} already alerted as ${dupOf}`);
          await markAlerted(job.id);
          await sleep(3000);
          continue;
        }
        // Count only DELIVERED alerts: on 9 Dec 2026 (run 48334907793) all
        // Telegram sends in a cycle failed with ECONNRESET/ETIMEDOUT and
        // the old code counted 3 alerts that never arrived. A failed send
        // is logged loudly here; the job stays 'analyzed' (no re-alert
        // will fire — see the report for the recovery note).
        const delivered = await sendHighScoreAlert(job, result);
        if (delivered) {
          highScore++;
          await markAlerted(job.id);
        } else {
          console.error(`  [${job.platform}] ALERT FAILED for job #${job.id} (score ${result.score}) — alert lost, job stays 'analyzed'`);
        }
      }
      
      // Sequential throttle: wait 3s before next job to avoid burst rate limiting
      await sleep(3000);

    } catch (err: any) {
      if (err instanceof AllModelsExhaustedError) {
        analysisFailures++;
        console.error(`  [AI] All models rate-limited, skipping this project.`);
        continue;
      }
      if (String(err.message).includes('empty title and empty description')) {
        // Nothing to judge — close it out instead of retrying every cycle
        // forever (it stayed 'new' and burned a batch slot each pull).
        await supabase.from('scraped_jobs').update({
          ai_score: 0, ai_is_relevant: false, status: 'analyzed',
          ai_analyzed_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        }).eq('id', job.id);
        console.log(`  [${job.platform}] Empty title+description — closed as irrelevant`);
        continue;
      }
      analysisFailures++;
      console.error(`  [${job.platform}] Analysis failed: ${displayTitle} — ${err.message}`);
    }
  }

  if (analysisFailures > 0 && analyzed === 0) {
    await notifyTelegram(`🚨 *King analysis broken*\n${analysisFailures} job(s) failed analysis, 0 analyzed this cycle. No new cards until this is fixed.`).catch(() => {});
  } else if (analysisFailures >= 10) {
    await notifyTelegram(`⚠️ *King analysis degraded*\n${analysisFailures} failures vs ${analyzed} analyzed this cycle.`).catch(() => {});
  }

  const recovered = await recoverLostAlerts();
  console.log(`\n✅ Analyzed: ${analyzed} | High-score alerts: ${highScore + recovered}`);
  return { analyzed, highScore: highScore + recovered };
}

/**
 * Returns the external_id of an already-alerted (archived) same-platform
 * row with a matching normalized title, or null. Covers duplicate rows
 * created by a platform re-ID (Khamsat /requests/<612xxx>, 22 Dec 2026)
 * before persist-time title dedupe existed. On query error returns null
 * (alert proceeds — a possible duplicate beats a lost alert here, and
 * card triage dedupes by title as the last line).
 */
async function findAlertedTitleDuplicate(job: {
  platform: string; title?: string; client_name?: string; external_id?: string;
}): Promise<string | null> {
  if (!job.title) return null;
  const { data, error } = await supabase
    .from('scraped_jobs')
    .select('external_id, title, client_name')
    .eq('platform', job.platform)
    .eq('status', 'archived')
    .order('created_at', { ascending: false })
    .limit(1000);
  if (error) {
    console.error(`Title-duplicate alert check failed: ${error.message}`);
    return null;
  }
  let candidates: any[] = data || [];
  // Exact-title rows regardless of age (recent-1000 window above only
  // catches normalized variants).
  const { data: exact, error: exactErr } = await supabase
    .from('scraped_jobs')
    .select('external_id, title, client_name')
    .eq('platform', job.platform)
    .eq('status', 'archived')
    .eq('title', job.title);
  if (!exactErr && exact) candidates = candidates.concat(exact);
  const match = candidates.find(
    (c: any) => c.external_id !== job.external_id && isTitleDuplicate(job.title, job.client_name, c)
  );
  return match ? String((match as any).external_id) : null;
}

async function markAlerted(jobId: string): Promise<void> {
  const { error } = await supabase
    .from('scraped_jobs')
    // 'archived', not 'alerted': the scraped_jobs_status_check constraint
    // rejects 'alerted' (proven 12 Dec 2026 run 49018865236 — every mark
    // failed and the sweep re-alerted the same 20 jobs each cycle).
    // 'archived' is the constraint-safe terminal status maintenance uses.
    .update({ status: 'archived', updated_at: new Date().toISOString() })
    .eq('id', jobId);
  if (error) console.error(`markAlerted failed for ${jobId}:`, error.message);
}

/**
 * Re-alert sweep: a high-score job whose Telegram send failed stays
 * 'analyzed' and was never retried — alerts were lost this way on
 * 10 Dec 2026 (EPROTO) and again 12 Dec 2026 (Node 24 AbortSignal),
 * 3 jobs each time, while runs reported success. Delivered alerts now
 * move the job to 'archived' (constraint-safe terminal status); anything still 'analyzed' with a high
 * score from the last 24h gets its alert (re)sent here. Jobs delivered
 * before this marker existed may re-alert once; card triage dedupes
 * by topic registry, so no duplicate cards.
 */
async function recoverLostAlerts(): Promise<number> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: lost, error } = await supabase
    .from('scraped_jobs')
    .select('id, title, description, platform, budget, url, external_id, proposals_count, client_hiring_rate, client_notes, execution_time, ai_score, ai_project_type, ai_tech_stack, ai_client_pain_points, ai_budget_suitability, ai_estimated_effort, ai_summary_ar, ai_recommended_sales_angle, ai_lead_score_warning, client_name')
    .eq('status', 'analyzed')
    .gte('ai_score', agentConfig.scoring.highScoreThreshold)
    .gte('ai_analyzed_at', since)
    .limit(20);

  if (error) {
    console.error('Lost-alert sweep fetch error:', error.message);
    return 0;
  }
  if (!lost || lost.length === 0) return 0;

  console.log(`\n♻️ Lost-alert sweep: ${lost.length} high-score job(s) without a delivered alert`);
  let recovered = 0;
  for (const job of lost) {
    // Same re-ID guard as the main alert path: never re-send an alert for
    // a title King already alerted under a different external_id.
    const dupOf = await findAlertedTitleDuplicate(job as any);
    if (dupOf) {
      console.log(`  ♻️ Duplicate-by-title sweep alert suppressed: ${job.external_id} already alerted as ${dupOf}`);
      await markAlerted(job.id);
      continue;
    }
    const parse = (v: any): string[] => {
      try { const p = JSON.parse(v || '[]'); return Array.isArray(p) ? p : []; } catch { return []; }
    };
    const delivered = await sendHighScoreAlert(job as any, {
      score: job.ai_score,
      project_type: job.ai_project_type || 'غير محدد',
      tech_stack: parse(job.ai_tech_stack),
      client_pain_points: parse(job.ai_client_pain_points),
      budget_suitability: job.ai_budget_suitability || '',
      estimated_effort: job.ai_estimated_effort || 'غير محدد',
      summary_ar: job.ai_summary_ar || '',
      recommended_sales_angle: job.ai_recommended_sales_angle || '',
      lead_score_warning: job.ai_lead_score_warning || undefined,
    });
    if (delivered) {
      recovered++;
      await markAlerted(job.id);
      console.log(`  ♻️ Recovered alert: ${job.title?.slice(0, 80)}`);
    } else {
      console.error(`  ♻️ Recovery send FAILED, will retry next cycle: ${job.title?.slice(0, 80)}`);
    }
    await sleep(2000);
  }
  return recovered;
}

async function sendHighScoreAlert(
  job: { id: string; title: string; description: string; platform: string; budget?: string; url?: string; external_id?: string; proposals_count?: number; client_hiring_rate?: string; execution_time?: string; client_notes?: string },
  analysis: { score: number; project_type: string; tech_stack: string[]; client_pain_points: string[]; budget_suitability: string; estimated_effort: string; summary_ar: string; recommended_sales_angle: string; lead_score_warning?: string }
) {
  const platformIcon = PLATFORM_ICONS[job.platform] || job.platform;
  const techStack = analysis.tech_stack.length > 0
    ? analysis.tech_stack.join(' • ')
    : 'غير محدد';
  const painPoints = analysis.client_pain_points.length > 0
    ? analysis.client_pain_points.join(' • ')
    : '';
  const budget = job.budget?.trim() || 'غير محدد';
  const url = job.url?.trim() || `https://${job.platform}.com`;

  const lines = [
    `🔥 *فرصة عمل ممتازة!*`,
    ``,
    `${platformIcon}`,
    `*العنوان:* ${job.title.trim().slice(0, 100)}`,
    `*النوع:* ${analysis.project_type}`,
    `*الميزانية:* ${budget}`,
    `*التقنيات:* ${techStack}`,
    `*الجهد:* ${analysis.estimated_effort}`,
    ``,
    `*الملخص:* ${analysis.summary_ar}`,
  ];

  // Metadata block
  const metaParts: string[] = [];
  if (job.execution_time) metaParts.push(`*المدة:* ${job.execution_time}`);
  if (job.proposals_count !== undefined && job.proposals_count > 0) metaParts.push(`*عدد العروض:* ${job.proposals_count}`);
  if (job.client_hiring_rate) metaParts.push(`*معدل التوظيف:* ${job.client_hiring_rate}`);
  if (metaParts.length > 0) lines.splice(5, 0, ...metaParts);

  if (analysis.lead_score_warning) {
    lines.push(``, `⚠️ *تنبيه:* ${analysis.lead_score_warning}`);
  }

  if (painPoints) {
    lines.push(`*نقاط الألم:* ${painPoints}`);
  }

  if (analysis.recommended_sales_angle) {
    lines.push(`*النهج المقترح:* ${analysis.recommended_sales_angle}`);
  }

  lines.push(``, `📌 *العرض النهائي:* يجهزه ناصر ويراجعه إنستنكت`);

  if (job.client_notes) {
    lines.push(``, `📌 *ملاحظات العميل:* ${job.client_notes.slice(0, 200)}`);
  }

  lines.push(``, `[🔗 رابط المشروع](${url})`);

  return notifyTelegram(lines.join('\n'), job.id, url);
}
