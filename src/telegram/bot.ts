import { Bot } from 'grammy';
import { env } from '../config/env';
import { supabase } from '../config/db';
import { aiRouter } from '../ai/router';
import { notifyTelegram } from './notifier';

const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

// Admin user ID for button actions. Separate from TELEGRAM_CHAT_ID (the
// alert destination): when alerts go to a group, TELEGRAM_CHAT_ID is a
// negative group id and no real user would ever match it.
const ADMIN_ID = parseInt(env.TELEGRAM_ADMIN_ID);

bot.on('callback_query', async (ctx) => {
  if (ctx.from?.id !== ADMIN_ID) {
    await ctx.answerCallbackQuery('Unauthorized 🚫', { show_alert: true } as any);
    return;
  }

  const data = ctx.callbackQuery.data;
  if (!data) return;

  const [action, jobId] = data.split(':');

  if (action === 'archive_job') {
    const { error } = await supabase
      .from('scraped_jobs')
      .update({ status: 'archived' })
      .eq('id', jobId);

    if (error) {
      await ctx.answerCallbackQuery(`Error: ${error.message}`, { show_alert: true } as any);
    } else {
      await ctx.answerCallbackQuery('تمت الأرشفة بنجاح 📁');
      // Cleanly remove buttons by editing message text
      const currentText = ctx.callbackQuery.message?.text || '';
      await ctx.editMessageText(currentText + '\n\n✅ *تمت الأرشفة*');
    }
  } else if (action === 'regenerate_proposal') {
    await ctx.answerCallbackQuery('جاري إنشاء عرض جديد... ⏳');
    
    try {
      const { data: job } = await supabase
        .from('scraped_jobs')
        .select('*')
        .eq('id', jobId)
        .single();

      if (!job) throw new Error('Job not found');

      const result = await aiRouter.analyzeJob(job.title, job.description);
      
      if (result.tailoredArabicProposal) {
        await supabase
          .from('scraped_jobs')
          .update({
            ai_proposal_text: result.tailoredArabicProposal,
            ai_proposal_generated_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', jobId);

        // Notify the user that the update is ready for the next cycle/alert
        await notifyTelegram(`✅ *تم تجديد العرض بنجاح!*\n\nJob ID: ${jobId}\n\nالنسخة الجديدة ستظهر في التنبيه القادم.`);
      } else {
        await ctx.answerCallbackQuery('لم يتم إنشاء عرض جديد (لم يصل للحد الأدنى)', { show_alert: true } as any);
      }
    } catch (err: any) {
      console.error('[Bot] Regeneration error:', err);
      await ctx.answerCallbackQuery(`Error: ${err.message}`, { show_alert: true } as any);
    }
  }
});

export async function startBot(): Promise<void> {
  console.log('[Telegram Bot] Starting...');
  await bot.start();
}
