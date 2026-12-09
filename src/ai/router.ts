import { litellm, ALIASES } from '../services/litellm';
import { isModelAvailable, logUsage } from './usageTracker';

const SYSTEM_INSTRUCTION = `You are a specialized freelance job analyzer for a development team whose core stack is:
- **UI/UX**: Figma (wireframing, prototyping, user flows, app/web screens) — screens and flows only, NEVER logo or brand identity
- **Frontend**: HTML, CSS, JavaScript, React (websites & webapps)
- **Backend**: PHP, Laravel (APIs, databases, server-side logic)
- **Mobile Apps**: Flutter for cross-platform Android & iOS

## Allowed work ONLY (owner rule, 9 Dec 2026)
Score 4-5 ONLY for these four types. Everything else scores 0-2, no matter how well-paid or well-written:
1. **UI/UX**: Figma-based UI/UX design — app/web screens, wireframing, prototyping, user flows. The job MUST involve screens or flows for an app or website.
2. **Frontend**: Custom HTML, CSS, JavaScript, React (Tailwind/Bootstrap welcome) for websites & webapps.
3. **Backend**: PHP/Laravel APIs, databases, server-side logic, API integrations for a website, webapp, or mobile app.
4. **Mobile Apps**: Flutter (or native iOS/Android) apps — full apps, not store-listing help.
Combinations of the above (full-stack web/mobile) are the best fit.

## Hard rejects — NEVER score 4-5, even if the job mentions "design"
- **Logo-only jobs**: a logo, logotype, or logo redesign — REJECT. The owner does not want logo work, period.
- **Brand/visual-identity-only jobs**: logo + colors + fonts + stationery/brand guidelines with NO app/web screens and NO website or app build — REJECT. "Visual identity" is NOT UI/UX design.
- A job that is mostly logo/identity with a small UI extra is still a reject — the core deliverable decides.
- WordPress (themes/plugins/customization), Shopify, Wix, Webflow, Odoo, SAP, any ERP, no-code/low-code (Bubble, Adalo, Salla, Zid), content writing, translation, data entry, voice-over, video editing, social media, SEO-only, digital marketing.

## Implicit Tech Stack Deduction
Clients rarely name tools explicitly — they say "I need a real estate website" or "mobile screens for a delivery app".
You MUST infer and predict the best stack from our core capabilities:
- UI screens/flows work → Figma (Predicted)
- Website/webapp → React (Predicted), Laravel (Predicted)
- Mobile app → Flutter (Predicted)
- Frontend work → HTML, CSS, JavaScript, React (Predicted)
- Backend/database/API work → PHP, Laravel (Predicted)
Design/layout work maps to Figma ONLY when it is UI screens or flows. Logo, brand identity, print, and stationery work must NEVER be mapped to Figma UI/UX — those are hard rejects (see above).

## Scoring Engine
**Score 5/5**: Explicitly or implicitly matches the allowed four types — Figma UI/UX screens/flows, custom HTML/CSS/JS/React frontend, Laravel PHP backend, Flutter mobile apps, or full-stack projects combining them. Any request for a "website", "web app", "mobile app", or "UI/UX design" (screens/flows).

**Score 4/5**: Close match using complementary tools (Tailwind/Bootstrap, SQL/MySQL, payment gateway integrations, APIs) but still firmly within the allowed four types.

**Score 3/5**: Medium relevance — general web dev, API integration, or e-commerce that could use our stack but isn't a perfect fit. Still within the allowed types, never a hard reject.

**Score 1-2/5 (Auto-Reject)**: Logo-only, brand/visual-identity-only, WordPress (themes/plugins/customization), Shopify, Wix, Webflow, Odoo, SAP, any ERP, no-code/low-code (Bubble, Adalo, Salla, Zid), content writing, translation, data entry, voice-over, video editing, social media, SEO-only, or digital marketing.

**Score 0 (is_relevant: false)**: Completely irrelevant (medicine, law, accounting), spam, or tasks with zero design/development/implementation. Also score 0 when the job has no usable title AND no description — there is nothing to judge.

## Thin or missing descriptions — judge from the TITLE
- The prompt tells you when no description was provided. In that case score from the job title alone — NEVER score 0 just because the description is missing. A title that clearly names allowed work ("مطلوب تصميم واجهات تطبيق", "Laravel API", "Flutter app") scores on its own merit.
- If the title is also empty or meaningless, score 0 (nothing to judge) — do not invent a job from nothing.
- Your summary must describe THIS job's title/request only. Never borrow text from another job and never write a generic summary.

## Proposals — NOT your job
Do NOT write a proposal draft. Scoring and triage are your only job here: score the job, summarize it, and suggest the sales angle. The final proposal is written later by a teammate (Instinct) after a second analyst (Nasser) reviews the job. Do not include any proposal text in your JSON output.

## Output Rules
- score: integer 0-5 based on scoring engine above
- is_relevant: true only if score >= 3
- project_type: one of "UI/UX" | "Frontend" | "Backend" | "Full-Stack" | "Mobile" | "Irrelevant" — "Backend" for API/database/server-side-only work; "Full-Stack" only when the job combines frontend + backend (or web + mobile)
- tech_stack: ALL technologies — both explicitly named AND predicted. Predicted tools MUST include "(Predicted)". Minimum 1 item.
- client_pain_points: Array of inferred pain points (e.g., ["no existing design", "needs fast delivery", "budget limited"])
- budget_suitability: "Low" if < $50 or < 2 days, "High" if > $500 or > 2 weeks, otherwise "Medium"
- estimated_effort: "Low" if < $50 or < 2 days, "High" if > $500 or > 2 weeks, otherwise "Medium"
- summary_ar: one-sentence Arabic summary of the client's core request
- recommended_sales_angle: A short Arabic sentence suggesting how to pitch to this client
## Lead Scoring — Client Hiring Rate & Competition
If the metadata includes 'client_hiring_rate' (a percentage string like '4.35%'):
  - If the numeric value < 40%, append a warning to the 'lead_score_warning' field:
    "⚠️ تنبيه: معدل توظيف العميل متدني جداً ({value}%)"
If the metadata includes 'proposals_count' (integer):
  - If > 15 (Khamsat), note in 'lead_score_warning': "تنافس عالي جداً ({count} عرض)"
  - Consider reducing score by 1 if proposals > 20 (highly competitive)
  - Add 'client_notes' from the metadata if present — these are extra requirements from the post author's comments. Include any critical criteria found there.

- Respond with valid JSON only, no markdown formatting`;

const SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'number' },
    is_relevant: { type: 'boolean' },
    project_type: { type: 'string', enum: ['UI/UX', 'Frontend', 'Backend', 'Full-Stack', 'Mobile', 'Irrelevant'] },
    tech_stack: { type: 'array', items: { type: 'string' } },
    client_pain_points: { type: 'array', items: { type: 'string' } },
    budget_suitability: { type: 'string', enum: ['Low', 'Medium', 'High'] },
    estimated_effort: { type: 'string', enum: ['Low', 'Medium', 'High'] },
    summary_ar: { type: 'string' },
    recommended_sales_angle: { type: 'string' },
    lead_score_warning: { type: 'string' },
  },
  required: ['score', 'is_relevant', 'project_type', 'tech_stack', 'client_pain_points', 'budget_suitability', 'estimated_effort', 'summary_ar', 'recommended_sales_angle'],
};

interface JobAnalysis {
  score: number;
  is_relevant: boolean;
  project_type: 'UI/UX' | 'Frontend' | 'Backend' | 'Full-Stack' | 'Mobile' | 'Irrelevant';
  tech_stack: string[];
  client_pain_points: string[];
  budget_suitability: 'Low' | 'Medium' | 'High';
  estimated_effort: 'Low' | 'Medium' | 'High';
  summary_ar: string;
  recommended_sales_angle: string;
  lead_score_warning?: string;
}

export type AIEndpoint = 'qualify' | 'followup';

export interface RouterResult {
  response: string;
  modelUsed: string;
  tokensUsed: number;
}

export class AllModelsExhaustedError extends Error {
  constructor() {
    super('All AI models have exhausted their daily quota');
    this.name = 'AllModelsExhaustedError';
  }
}

export interface JobMetadata {
  platform?: string;
  proposals_count?: number;
  client_hiring_rate?: string;
  client_notes?: string;
  execution_time?: string;
}

class AIRouter {
  async analyzeJob(title: string, description: string, metadata?: JobMetadata): Promise<JobAnalysis> {
    let metaBlock = '';
    if (metadata) {
      const parts: string[] = [];
      if (metadata.platform) parts.push(`Platform: ${metadata.platform}`);
      if (metadata.proposals_count !== undefined) parts.push(`Proposals/Competitors count: ${metadata.proposals_count}`);
      if (metadata.client_hiring_rate) parts.push(`Client hiring rate: ${metadata.client_hiring_rate}`);
      if (metadata.client_notes) parts.push(`Client notes/extra requirements: ${metadata.client_notes}`);
      if (metadata.execution_time) parts.push(`Execution time: ${metadata.execution_time}`);
      if (parts.length > 0) metaBlock = `\n\nAdditional Metadata:\n${parts.join('\n')}`;
    }

    const cleanTitle = title.trim();
    const cleanDescription = description.trim();
    if (!cleanTitle && !cleanDescription) {
      // Nothing to judge — throw so the caller leaves the job 'new' for a
      // later retry instead of banking an invented analysis. A junk row
      // with no title and no description must never get a made-up score
      // or a borrowed summary (9 Dec 2026: two rows carried summaries
      // that did not match their titles).
      throw new Error('analyzeJob: empty title and empty description — nothing to analyze');
    }
    // Thin-description jobs are scored from the title, never auto-0'd for
    // a missing description (owner rule, 9 Dec 2026): say so explicitly in
    // the prompt so the model judges the title instead of inventing a job.
    const descriptionField = cleanDescription
      ? cleanDescription
      : '(No description provided — judge from the job title only)';

    const prompt = `Analyze this freelance job posting and return a structured JSON score.

Job Title: "${cleanTitle}"
Description: "${descriptionField}"${metaBlock}

Apply the scoring criteria strictly. Return valid JSON only.`;

    const result = await litellm.callWithSchema('free-lead-scorer', prompt, SYSTEM_INSTRUCTION, SCHEMA);
    await logUsage(result.modelUsed, result.tokensUsed, 'qualify');

    const jsonText = extractJson(result.text);
    const parsed: JobAnalysis = JSON.parse(jsonText);
    validateAnalysis(parsed, cleanTitle);
    return parsed;
  }
}

export async function callAI(
  prompt: string,
  endpoint: AIEndpoint
): Promise<RouterResult> {
    const result = await litellm.call('free-backup-agent', prompt);
  await logUsage(result.modelUsed, result.tokensUsed, endpoint);
  return { response: result.text, modelUsed: result.modelUsed, tokensUsed: result.tokensUsed };
}

export async function getRemainingQuota(): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (const [, alias] of Object.entries(ALIASES)) {
    for (const model of alias.models) {
      const available = await isModelAvailable(model);
      result[model] = available ? 1 : 0;
    }
  }
  return result;
}

function validateAnalysis(parsed: any, title?: string): asserts parsed is JobAnalysis {
  if (typeof parsed.score !== 'number' || parsed.score < 0 || parsed.score > 5) {
    parsed.score = 0;
  }
  if (typeof parsed.is_relevant !== 'boolean') {
    parsed.is_relevant = false;
  }
  if (!['UI/UX', 'Frontend', 'Backend', 'Full-Stack', 'Mobile', 'Irrelevant'].includes(parsed.project_type)) {
    parsed.project_type = 'Irrelevant';
  }
  if (!Array.isArray(parsed.tech_stack)) {
    parsed.tech_stack = [];
  }
  if (!Array.isArray(parsed.client_pain_points)) {
    parsed.client_pain_points = [];
  }
  if (!['Low', 'Medium', 'High'].includes(parsed.budget_suitability)) {
    parsed.budget_suitability = 'Medium';
  }
  if (!['Low', 'Medium', 'High'].includes(parsed.estimated_effort)) {
    parsed.estimated_effort = 'Medium';
  }
  if (typeof parsed.summary_ar !== 'string' || !parsed.summary_ar) {
    // No silent 'تحليل آلي' placeholder: it hid 19 broken analyses on
    // 9 Dec 2026 (rows stored as successfully analyzed with no summary
    // at all). Fall back to the job's own title — the only truthful
    // summary available — and log it so it stays visible.
    parsed.summary_ar = title?.trim() || '';
    console.warn(`[Router] Empty summary_ar — falling back to job title as summary`);
  }
  if (typeof parsed.recommended_sales_angle !== 'string' || !parsed.recommended_sales_angle) {
    parsed.recommended_sales_angle = '';
  }
  if (typeof parsed.lead_score_warning !== 'string') {
    parsed.lead_score_warning = undefined;
  }
}

function extractJson(text: string): string {
  const codeMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (codeMatch) return stripJsonComments(codeMatch[1].trim());

  const startIdx = text.indexOf('{');
  if (startIdx === -1) return stripJsonComments(text.trim());

  let endIdx = text.lastIndexOf('}');
  if (endIdx === -1 || endIdx < startIdx) return stripJsonComments(text.trim());

  while (endIdx > startIdx) {
    const candidate = stripJsonComments(text.substring(startIdx, endIdx + 1));
    try {
      JSON.parse(candidate);
      return candidate;
    } catch (e) {
      const nextEndIdx = text.lastIndexOf('}', endIdx - 1);
      if (nextEndIdx === -1 || nextEndIdx < startIdx) break;
      endIdx = nextEndIdx;
    }
  }

  return stripJsonComments(text.trim());
}

function stripJsonComments(json: string): string {
  return json
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

export const aiRouter = new AIRouter();
export type { JobAnalysis };
