/**
 * 给 games 表补发行商。
 *
 * 分池的「大厂降权 / 国内巨头硬拦」要靠 `meta_json.publishers`，
 * 但那是后加的字段：老的 games 行里没有，而 lookupGame 有 14 天缓存，
 * 光靠日常打分短期内补不齐（大量条目根本没再被打分）。
 *
 * 这里主动捞一遍「有 appid、但 meta 里没有 publishers」的行，按 appid 强制重查商店页：
 *   - forced appid 这条路不走名字搜索、不花模型调用；
 *   - 只写 games.meta_json，不动 scores.facts（事实刷新是 refresh-game-facts.mjs 的事）。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/backfill-publishers.mjs
 *   node ... --limit=200 --gap=700 --dry
 */
import { q } from '../src/db.ts';
import { lookupGame } from '../src/steam.ts';

const arg = (k, d) => {
  const hit = process.argv.find((x) => x.startsWith(`--${k}=`));
  return hit ? hit.split('=')[1] : d;
};

const dry = process.argv.includes('--dry');
const limit = Number(arg('limit', '400'));
const gapMs = Number(arg('gap', '700'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 空数组 `"publishers":[]` 也要算「没有」——老代码写进去过空数组，
// 只判断 key 是否存在会把它当成已有数据，于是永远补不上。
const hasPublishers = (metaJson) => /"publishers"\s*:\s*\[\s*"/.test(String(metaJson ?? ''));

// 注意：筛选必须写进 SQL。先按 last_at 取最近 N 行再过滤，会漏掉「很久没被碰过」的老记录——
// 那些恰恰是最缺 publishers 的，以前就是因为这个才只捞出 30 款。
const rows = q(
  `SELECT name, steam_appid, meta_json FROM games
   WHERE steam_appid IS NOT NULL AND steam_appid != ''
     AND (meta_json IS NULL OR meta_json NOT LIKE '%"publishers":["%')
   ORDER BY last_at DESC`,
  ...[]
).filter((r) => /^\d+$/.test(String(r.steam_appid)) && !hasPublishers(r.meta_json));

const todo = rows.slice(0, limit);
console.log(`待补发行商 ${rows.length} 款，本轮处理 ${todo.length} 款`);
if (dry) {
  for (const r of todo.slice(0, 20)) console.log(`  ${r.name}（${r.steam_appid}）`);
  console.log('--dry：未联网、未写库。');
  process.exit(0);
}

let ok = 0;
let miss = 0;
for (const r of todo) {
  try {
    const f = await lookupGame(r.name, { appid: String(r.steam_appid), fresh: true });
    if (f?.publishers?.length) ok++;
    else miss++;
  } catch (e) {
    miss++;
    console.log(`[steam] ${r.name}：${e instanceof Error ? e.message : String(e)}`);
  }
  await sleep(gapMs);
}
console.log(`补完：${ok} 款拿到发行商，${miss} 款没有（商店页未写发行商或请求失败）`);
