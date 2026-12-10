/**
 * 一次性数据修复：Steam 身份断链。
 *
 * 做两件事，都不调模型：
 *   1. 条目 URL 里本来就写着 store.steampowered.com/app/<appid>，
 *      但 games.steam_appid 还是空的那批——直接按 appid 查商店页补齐。
 *   2. 把 Baby Steps / Usagi Shima / Sol Cesto / Prší 四款的历史 facts 重新刷一遍
 *      （它们残留了「B 站歌曲播放」「PR 剪辑教程」这类脏事实，会把池内分算错）。
 *
 * 用法：
 *   node scripts/fix-steam-identity.mjs --dry     # 只报告会改什么，不联网不写库
 *   node scripts/fix-steam-identity.mjs           # 真跑
 */
import { q } from '../src/db.ts';
import { factsLine, lookupGame } from '../src/steam.ts';
import { biliHeatFor, biliLine } from '../src/heat.ts';

const dry = process.argv.includes('--dry');
const APP_RE = /store\.steampowered\.com\/app\/(\d+)/i;

/** 从 URL（实在没有就看标题）里抠 appid。 */
function appidOf(...texts) {
  for (const t of texts) {
    if (!t) continue;
    const m = APP_RE.exec(t);
    if (m) return m[1];
  }
  return null;
}

// ---- 1. URL 里有 appid、games 里却没有 ----
// 默认只补「已经打过 game 分」的条目：池子只由这些条目构成，
// 没打分的条目补了也不影响今天的名单，却要多跑几千次请求。
// 想全库扫一遍加 --all。
const scoredOnly = !process.argv.includes('--all');
const rows = q(
  `SELECT i.title, i.url, p.game_name, g.steam_appid
   FROM items i
   LEFT JOIN prescreen p ON p.item_id = i.id AND p.radar = 'game'
   LEFT JOIN games g ON g.name = p.game_name
   WHERE i.url LIKE '%store.steampowered.com/app/%'
     ${scoredOnly ? `AND EXISTS (SELECT 1 FROM scores s WHERE s.item_id = i.id AND s.radar = 'game')` : ''}`
);

/** name → appid（同一款取到哪个算哪个，appid 是唯一的）。 */
const want = new Map();
for (const r of rows) {
  const name = (r.game_name || r.title || '').trim();
  const appid = appidOf(r.url, r.title);
  if (!name || !appid) continue;
  if (r.steam_appid) continue; // 已经补过了
  if (want.has(name)) continue;
  want.set(name, appid);
}

console.log(`[链接补全] 有 URL 可依、games.steam_appid 仍为空的：${want.size} 款`);
for (const [name, appid] of want) console.log(`  ${name} → ${appid}`);

// ---- 2. 四款脏 facts 重刷 ----
const DIRTY = ['Baby Steps', 'Usagi Shima', 'Sol Cesto', 'Prší'];
const targets = [];
for (const name of DIRTY) {
  const items = q(
    `SELECT DISTINCT p.item_id, p.game_name
     FROM prescreen p
     JOIN scores s ON s.item_id = p.item_id AND s.radar = 'game'
     WHERE p.radar = 'game' AND (p.game_name = ? OR p.game_name_alt = ?)`,
    name,
    name
  );
  if (!items.length) console.log(`[脏 facts] ${name}：库里没有 game 分，跳过`);
  else targets.push({ name, ids: items.map((x) => x.item_id) });
}
console.log(`[脏 facts] 待重刷 ${targets.length} 款：${targets.map((t) => `${t.name}(${t.ids.length} 条)`).join('、')}`);

if (dry) {
  console.log('\n--dry：以上只是预览，未联网、未写库。');
  process.exit(0);
}

let filled = 0;
for (const [name, appid] of want) {
  try {
    const f = await lookupGame(name, { appid, fresh: true });
    if (f.appid) filled++;
    console.log(`  ✓ ${name} → appid ${f.appid ?? '失败'}${f.matched ? `（${f.matched}）` : ''}`);
  } catch (e) {
    console.log(`  ✗ ${name}：${e instanceof Error ? e.message : String(e)}`);
  }
}
console.log(`[链接补全] 成功 ${filled}/${want.size}`);

for (const t of targets) {
  // 这四款里 Usagi Shima 的 URL 自带 appid（3144010），其余靠名字查。
  const fromDb = q(
    `SELECT i.url FROM items i JOIN prescreen p ON p.item_id = i.id
     WHERE p.radar = 'game' AND (p.game_name = ? OR p.game_name_alt = ?) LIMIT 5`,
    t.name,
    t.name
  ).map((r) => appidOf(r.url)).find(Boolean);
  const appid = want.get(t.name) ?? fromDb ?? null;
  const f = await lookupGame(t.name, { appid, fresh: true });
  let bili = '';
  try {
    const h = await biliHeatFor(t.name, { fresh: true });
    if (h && h.top.length) bili = biliLine(h, t.name);
  } catch (e) {
    console.log(`  [bili] ${t.name}：${e instanceof Error ? e.message : String(e)}`);
  }
  const facts = [factsLine(f), bili].filter(Boolean).join('｜');
  for (const id of t.ids) q('UPDATE scores SET facts = ? WHERE item_id = ? AND radar = ?', facts, id, 'game');
  console.log(`[脏 facts] ${t.name} 重刷 ${t.ids.length} 条 → ${facts.slice(0, 90)}…`);
}
console.log('完成。接着跑：node src/cli.ts export');
