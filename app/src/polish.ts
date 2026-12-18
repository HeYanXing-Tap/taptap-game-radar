import { exec } from './db.ts';
import { board } from './pipeline.ts';
import { topicWindow } from './export.ts';
import { auditTopicVoice } from './topic-board.ts';
import { fixGameVoice, fixVoice, gameVoiceNeedsFix, voiceNeedsFix } from './score.ts';
import { llmConfig } from './config.ts';

/**
 * 存量文字「去 AI 味」：只改展示层的 verdict / angle，不动分数、不动排序、不动时间。
 * 选题覆盖看板所有窗口，跨窗口只改一次。没改到的下次跑再看。
 */
export async function polishVoice(opts: { radar: 'topic' | 'game'; limit?: number; dry?: boolean }): Promise<{
  checked: number;
  tried: number;
  fixed: number;
  failed: number;
}> {
  const cfg = llmConfig();
  const limit = opts.limit ?? 200;
  let checked = 0;
  let tried = 0;
  let fixed = 0;
  let failed = 0;

  if (opts.radar === 'topic') {
    const audit = auditTopicVoice(topicWindow);
    checked = audit.checked;
    for (const r of audit.pending) {
      if (tried >= limit) break;
      const v0 = r.verdict ?? '';
      const a0 = r.angle ?? '';
      tried++;
      const out = await fixVoice(v0, a0, cfg);
      const v = String(out?.verdict ?? '').trim();
      const a = String(out?.angle ?? '').trim();
      if (!v || !a || voiceNeedsFix(v, a)) {
        failed++;
        continue;
      }
      if (!opts.dry) exec(`UPDATE scores SET verdict = ?, angle = ? WHERE item_id = ? AND radar = 'topic'`, v, a, r.item_id);
      fixed++;
      console.log(`[polish/topic] ${r.item_id} ${r.title.slice(0, 28)} → ${v.slice(0, 40)}…`);
    }
  } else {
    const rows = board('game', { days: 14, limit: 5000, onlyPassing: false, ignoreWindow: true });
    checked = rows.length;
    for (const r of rows) {
      if (tried >= limit) break;
      const v0 = r.verdict ?? '';
      if (!gameVoiceNeedsFix(v0)) continue;
      tried++;
      const out = await fixGameVoice(v0, r.facts ?? '', cfg);
      const v = String(out?.verdict ?? '').trim();
      if (!v || gameVoiceNeedsFix(v)) {
        failed++;
        continue;
      }
      if (!opts.dry) exec(`UPDATE scores SET verdict = ? WHERE item_id = ? AND radar = 'game'`, v, r.item_id);
      fixed++;
      console.log(`[polish/game] ${r.item_id} ${r.title.slice(0, 28)} → ${v.slice(0, 40)}…`);
    }
  }
  return { checked, tried, fixed, failed };
}
