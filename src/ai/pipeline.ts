import { supabase } from '../config/db';
import { aiRouter, AllModelsExhaustedError, JobMetadata } from './router';
import { notifyTelegram } from '../telegram/notifier';
import { agentConfig } from '../config/agentConfig';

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
    .select('id, title, description, platform, budget, url, external_id, proposals_count, client_hiring_rate, client_notes, execution_time')
    .eq('status', 'new')
    .limit(agentConfig.pipeline.batchSize);

  if (error) {
    console.error('Pipeline fetch error:', error.message);
    return { analyzed: 0, highScore: 0 };
  }

  if (!jobs || jobs.length === 0) {
    console.log('No new jobs to analyze.');
    return { analyzed: 0, highScore: 0 };
  }

  console.log(`Processing ${jobs.length} new jobs...\n`);

  let analyzed = 0;
  let highScore = 0;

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
        // Count only DELIVERED alerts: on 9 Dec 2026 (run 48334907793) all
        // Telegram sends in a cycle failed with ECONNRESET/ETIMEDOUT and
        // the old code counted 3 alerts that never arrived. A failed send
        // is logged loudly here; the job stays 'analyzed' (no re-alert
        // will fire — see the report for the recovery note).
        const delivered = await sendHighScoreAlert(job, result);
        if (delivered) {
          highScore++;
        } else {
          console.error(`  [${job.platform}] ALERT FAILED for job #${job.id} (score ${result.score}) — alert lost, job stays 'analyzed'`);
        }
      }
      
      // Sequential throttle: wait 3s before next job to avoid burst rate limiting
      await sleep(3000);

    } catch (err: any) {
      if (err instanceof AllModelsExhaustedError) {
        console.error(`  [AI] All models rate-limited, skipping this project.`);
        continue;
      }
      console.error(`  [${job.platform}] Analysis failed: ${displayTitle} — ${err.message}`);
    }
  }

  console.log(`\n✅ Analyzed: ${analyzed} | High-score alerts: ${highScore}`);
  return { analyzed, highScore };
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

  lines.push(``, `📌 *العرض النهائي:* يجهزه إنستنكت بعد تحليل ناصر`);

  if (job.client_notes) {
    lines.push(``, `📌 *ملاحظات العميل:* ${job.client_notes.slice(0, 200)}`);
  }

  lines.push(``, `[🔗 رابط المشروع](${url})`);

  return notifyTelegram(lines.join('\n'), job.id, url);
}
