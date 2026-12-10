/**
 * 只重刷「外部事实」（Steam + B 站），不重新打分、不调模型。
 *
 * 为什么需要：facts 是打分那一刻写进库的字符串，池子（pools.ts）读的就是它。
 * 所以「Steam 当时没查到」这个结论会跟着这条分数一直走下去——
 * 后来 games 表补上了 appid，池子也不会自己变。要让它变，只能把 facts 重写一遍。
 *
 * 用法：
 *   node scripts/refresh-game-facts.mjs --dry            # 预览：改多少条
 *   node scripts/refresh-game-facts.mjs --min=40         # 只刷近 14 天、总分 >= 40 的
 *   node scripts/refresh-game-facts.mjs --days=30 --min=0
 */
import { q } from '../src/db.ts';
import { HYPE_SEG, factsLine, hypeRank, hypeSegments, lookupGame } from '../src/steam.ts';
import { biliHeatFor, biliLine } from '../src/heat.ts';

const arg = (k, d) => {
  const hit = process.argv.find((x) => x.startsWith(`--${k}=`));
  return hit ? hit.split('=')[1] : d;
};
const dry = process.argv.includes('--dry');
const days = Number(arg('days', '14'));
const min = Number(arg('min', '40'));
// --bili=fresh：连 B 站热度一起强制重查（绕过 games.bili_json 的 24 小时缓存）。
// 用在「匹配规则刚改过、缓存里全是旧口径脏数据」的时候；日常跑 auto 即可。
const biliMode = arg('bili', 'auto');
// B 站接口对连续请求很敏感：几百个名字不喘气地打过去，后半程会静默返回空，
// 于是「刷新」反而把本来查到的数据写成没有。默认每个名字之间停 700ms。
const gapMs = Number(arg('gap', '700'));
const freshBili = biliMode === 'fresh';
/** 早间全量轮才补发行商（每个游戏多 1 次商店页请求），午间轻量轮省掉。 */
const withPublishers = arg('publishers', '') === 'on';
const APP_RE = /store\.steampowered\.com\/app\/(\d+)/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rows = q(
  `SELECT s.item_id, s.total, s.facts, p.game_name, p.game_name_alt, i.url, i.summary, g.steam_appid
   FROM scores s
   JOIN items i ON i.id = s.item_id
   LEFT JOIN prescreen p ON p.item_id = s.item_id AND p.radar = 'game'
   LEFT JOIN games g ON g.name = p.game_name
   WHERE s.radar = 'game'
     AND COALESCE(i.published_at, i.fetched_at) >= datetime('now', ?)
     AND s.total >= ?`,
  `-${days} days`,
  min
);

/** 老口径的 B 站事实：`B站站内搜索：头部 5 条视频合计 X 万播放`（历史累积，会串台）。 */
const LEGACY_BILI = /B站站内搜索：头部/;

/**
 * 需要重刷的两类：
 *   1. 缺 Steam 事实（没查到 / 当时没写）——这是池子判「是否未发售」的依据；
 *   2. facts 里还是老口径 B 站串——那批数据是「头部 5 条合计播放」，既会被音乐/新闻撞词，
 *      又拿历史累积冒充当下热度，必须用新版 bili.ts 重查一遍。
 * 已经是好事实的不重复烧请求。
 */
const need = rows.filter((r) => {
  const f = r.facts || '';
  // --bili=fresh 时全量重刷：Steam 事实是好的，但 B 站那段的匹配规则变了，
  // 旧结果（用单关键词撞出来的播放量）必须整体作废。
  if (freshBili) return true;
  if (LEGACY_BILI.test(f)) return true;
  return !f.includes('Steam 页面为《') || /未检索到/.test(f);
});

/** 按游戏名归并：同一款有多条新闻时，一次查询写回多条。 */
const byName = new Map();
for (const r of need) {
  // 名字来源按可靠度降级：预筛给的 > facts 里已确认过的 Steam 页名 > 放弃。
  // 必须保留 facts 这一层：大量首发/黑马条目没被预筛给出 game_name，
  // 直接 continue 会让它们永远拿不到新版 B 站事实，池子里那串「头部 N 条合计」也永远洗不掉。
  const name = (
    r.game_name
    || r.game_name_alt
    || /Steam 页面为《(.+?)》/.exec(r.facts || '')?.[1]
    || ''
  ).trim();
  if (!name) continue;
  const legacy = LEGACY_BILI.test(r.facts || '');
  if (!byName.has(name)) byName.set(name, { appid: null, ids: [], legacy: false, oldSteam: '' });
  const g = byName.get(name);
  g.ids.push(r.item_id);
  if (legacy) g.legacy = true;
  if (!g.oldSteam) g.oldSteam = (r.facts || '').split('｜').find((p) => p.includes('Steam')) || '';
  if (!g.appid) g.appid = APP_RE.exec(`${r.url} ${r.summary ?? ''}`)?.[1] ?? (r.steam_appid || null);
  if (!g.appid) {
    // 预筛给的名字常比 games 表短（「世界虚幻管理联盟」vs「世界虚幻管理联盟：WPCA」，
    // 或者反过来带副标题），精确 join 因此漏掉。用前缀兜一层。
    const hit = q(
      `SELECT steam_appid FROM games
       WHERE steam_appid IS NOT NULL AND (name = ? OR ? LIKE name || '%' OR name LIKE ? || '%')
       ORDER BY length(name) DESC LIMIT 1`,
      name,
      name,
      name
    )[0];
    if (hit?.steam_appid) g.appid = hit.steam_appid;
  }
}

const legacyCount = need.filter((r) => LEGACY_BILI.test(r.facts || '')).length;
console.log(
  `候选 ${rows.length} 条（近 ${days} 天、总分 >= ${min}），需重刷 ${need.length} 条 / ${byName.size} 款（其中老口径 B 站 ${legacyCount} 条）`
);
if (dry) {
  for (const [name, g] of [...byName].slice(0, 25)) console.log(`  ${name} × ${g.ids.length}${g.appid ? `（appid ${g.appid}）` : ''}`);
  console.log('--dry：未联网、未写库。');
  process.exit(0);
}

/** games 表的 meta_json 里是否已经存过发行商。 */
function hasPublishers(name) {
  const row = q('SELECT meta_json FROM games WHERE name = ?', name)[0];
  if (!row?.meta_json) return false;
  return /"publishers"\s*:\s*\[\s*"/.test(String(row.meta_json));
}

let ok = 0;
let changed = 0;
let skipped = 0;
for (const [name, g] of byName) {
  // 没有 appid 的一律跳过：这类名字只能靠模型猜别名（GTA6 / 上古卷轴6 都没上架），
  // 本脚本按约定不产生任何 LLM 调用。
  // 例外：facts 里是**老口径 B 站串**的，Steam 部分原样保留，只把 B 站那段换成新口径。
  if (!g.appid && !g.legacy && !freshBili) {
    skipped++;
    continue;
  }
  let steam = '';
  if (g.appid) {
    // 老记录的 meta 里没有发行商（这个字段后加）。--publishers 时强制重查一次商店页，
    // 好让分池的大厂降权有数据可用；forced appid 这条路不走名字搜索、不花模型调用。
    const needPub = withPublishers && !hasPublishers(name);
    try {
      const f = await lookupGame(name, { appid: g.appid, fresh: needPub });
      steam = factsLine(f);
    } catch (e) {
      console.log(`[steam] ${name}：${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    // 旧 facts 里可能已经有上一次写进去的 Steam 榜单片段，先剥掉，等下面重新查
    steam = String(g.oldSteam || '')
      .split('｜')
      .filter((p) => !HYPE_SEG.test(p))
      .join('｜');
  }
  // Steam 官方榜单名次（愿望单 / 热门即将推出）：会变，所以每次重刷都重写一遍，
  // 不进 lookupGame 的 14 天缓存也无所谓——榜单自己有 6 小时缓存，这里只是查表。
  let hype = '';
  if (g.appid) {
    try {
      hype = hypeSegments(await hypeRank(g.appid)).join('｜');
    } catch {
      /* 榜单拿不到就不写这一段 */
    }
  }
  // 旧 facts 里的 B 站段：老口径（头部合计）是脏的，必须丢；新口径可以先留着兜底。
  const oldSegs = (g.ids.length ? String(q('SELECT facts FROM scores WHERE item_id = ? AND radar = ?', g.ids[0], 'game')[0]?.facts ?? '') : '').split('｜');
  const oldBili = oldSegs.find((p) => /B站/.test(p) && !LEGACY_BILI.test(p)) ?? '';
  let bili = '';
  try {
    const h = await biliHeatFor(name, { fresh: freshBili });
    if (h && h.top.length) bili = biliLine(h, name);
  } catch {
    /* B 站查不到就不写这一段 */
  }
  // 这次没查到（多半是被限流），别把上次查到的好数据覆盖成空。
  if (!bili && oldBili) bili = oldBili;
  await sleep(gapMs);
  const facts = [steam, hype, bili].filter(Boolean).join('｜');
  if (!facts) continue;
  ok++;
  for (const id of g.ids) {
    const old = q('SELECT facts FROM scores WHERE item_id = ? AND radar = ?', id, 'game')[0]?.facts;
    q('UPDATE scores SET facts = ? WHERE item_id = ? AND radar = ?', facts, id, 'game');
    if (old !== facts) changed++;
  }
}
console.log(`完成：${ok}/${byName.size} 款查到事实，改写 ${changed} 条分数，跳过无 appid ${skipped} 款。接着跑 node src/cli.ts export`);
