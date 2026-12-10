// 池子诊断：给定若干条目 id，打印它们为什么进池 / 为什么没进池。
// 用法：node scripts/diagnose-pools.mjs --ids=17,488,1249
//      node scripts/diagnose-pools.mjs --ids=17 --days=60   （--days 放大 board 窗口再看一次）
import { board } from '../src/pipeline.ts';
import { poolOf } from '../src/pools.ts';
import { rising } from '../src/snapshots.ts';
import { q } from '../src/db.ts';

const arg = (k, d = '') => {
  const hit = process.argv.find((x) => x.startsWith(`--${k}=`));
  return hit ? hit.slice(k.length + 3) : d;
};
const ids = arg('ids')
  .split(',')
  .map((x) => Number(x.trim()))
  .filter(Boolean);
const days = Number(arg('days', '14'));

const growth = new Map();
for (const r of rising({ days: 7, minReviews: 1, limit: 2000 })) {
  if (r.appid && Number.isFinite(r.ratio)) growth.set(Number(r.appid), Number(r.ratio));
}

const all = board('game', { days, limit: 5000, onlyPassing: false, ignoreWindow: true });
console.log(`board(${days} 天) 候选 ${all.length} 条`);
for (const id of ids) {
  const e = all.find((x) => x.item_id === id);
  if (!e) {
    // 掉出窗口时把判断依据一并打出来：board 对重点游戏有一条「作品本身还新鲜」的旁路，
    // 它要求 games.name 等于预筛记下的作品名、且 comingSoon 或发售日在 -400~45 天内。
    const info = q(
      `SELECT COALESCE(ps.game_name, i.title) AS key, i.published_at,
              g.name AS gname, json_extract(g.meta_json, '$.comingSoon') AS coming,
              json_extract(g.meta_json, '$.releaseDate') AS rel,
              ps.related AS related, i.topic_only AS topic_only, i.is_dup AS is_dup,
              (SELECT COUNT(*) FROM scores sc WHERE sc.item_id = i.id AND sc.radar = 'game') AS has_score,
              (SELECT COUNT(*) FROM games g2 WHERE g2.name = COALESCE(ps.game_name, i.title)
                 AND (json_extract(g2.meta_json, '$.comingSoon') = 1
                      OR julianday('now') - julianday(json_extract(g2.meta_json, '$.releaseDate')) BETWEEN -400 AND 45)) AS win_ok
         FROM items i
         LEFT JOIN prescreen ps ON ps.item_id = i.id AND ps.radar = 'game'
         LEFT JOIN games g ON g.name = COALESCE(ps.game_name, i.title)
        WHERE i.id = ?`,
      id
    )[0];
    if (info?.key) {
      const same = all.filter((x) => x.game_key === info.key || (x.games && x.games[0] === info.key));
      console.log(`   ↳ 同名作品在 board 里的行：${same.length ? same.map((x) => `${x.item_id}(total ${x.total})`).join(', ') : '无'}`);
    }
    console.log(
      `- ${id}: 不在 board 窗口内｜key=${info?.key} published=${info?.published_at} gname=${info?.gname} coming=${info?.coming} rel=${info?.rel} related=${info?.related} topic_only=${info?.topic_only} dup=${info?.is_dup} score=${info?.has_score} win_ok=${info?.win_ok}`
    );
    continue;
  }
  const pooled = poolOf(e, { growth });
  if (!pooled) console.log(`   ↳ 被拦｜facts=${String(e.facts ?? '').slice(0, 220)}`);
  const tag = pooled ? `→ ${pooled.stage} ${pooled.stage_score}` : '→ 被拦在池外';
  console.log(`- ${id} total=${e.total} ${e.stage_label ?? '-'} ${tag} | ${(e.facts ?? '').slice(0, 140)}`);
}
