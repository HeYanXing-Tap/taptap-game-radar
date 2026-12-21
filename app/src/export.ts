import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT, GAME_BLOCK_NAMES, isAnnualFranchise } from './config.ts';

import { board } from './pipeline.ts';
import { buildFreshPicks, buildPools, normName, seriesRoots } from './pools.ts';
import type { FreshSteam, PooledEntry, Pools } from './pools.ts';
import { appDetails, type HypeHit } from './steam.ts';
import { growthMap, rising } from './snapshots.ts';
import { applyCachedCovers, fillMissingCovers } from './covers.ts';
import { thresholdFor } from './score.ts';
import { computeHeat } from './cluster.ts';
import { getDigest, listDigests } from './digest.ts';
import { allSources } from './sources.ts';
import { buildWeeklyArchive } from './archive.ts';
import { db, exec, gameFirstCapturedFor, q } from './db.ts';
import { displayScore, diversify } from './rank.ts';
import { TOPIC_DAYS } from './topic-board.ts';
import type { Radar } from './types.ts';

const OUT = join(APP_ROOT, 'public', 'data');

/** 预取阶段先给「近 3 日入选但缺图」的新闻补封面：限量、限并发。 */
const NEWS_COVER_MAX = 12;
const NEWS_COVER_CONCURRENCY = 3;

/**
 * 仓库地址：前端「共创反馈 / 提信源」链接要用它，脚本里不再写死个人域名。
 * CI 里由 workflow 传 RADAR_REPO，本地没传就留空（前端会自动隐藏入口）。
 */
function repoSlug(): string {
  return process.env.RADAR_REPO || process.env.GITHUB_REPOSITORY || '';
}

function stampAssets(): void {
  const build = String(Date.now());
  const file = join(APP_ROOT, 'public', 'index.html');
  const html = readFileSync(file, 'utf8');
  const next = html
    .replace(/href="style\.css(\?v=\d+)?"/, `href="style.css?v=${build}"`)
    .replace(/src="app\.js(\?v=\d+)?"/, `src="app.js?v=${build}"`);
  if (next !== html) writeFileSync(file, next);
}

function write(name: string, data: unknown): void {
  writeFileSync(join(OUT, name), JSON.stringify(data));
}

/**
 * 导出静态数据。给「没有常开机器」的用法：GitHub Actions 定时跑完，
 * 把结果写成 JSON 一起提交，看板就变成纯静态页，任何静态托管都能放。
 */
/** 编辑部在 Slack 里圈过的作品（appid）。这些标的不该因为分数低就从看板上消失。 */
function watchAppids(): Set<string> {
  try {
    const p = join(APP_ROOT, 'watch-appids.txt');
    return new Set(
      readFileSync(p, 'utf8')
        .split(/\n/)
        .map((x) => x.trim())
        .filter((x) => /^\d+$/.test(x))
    );
  } catch {
    return new Set();
  }
}

/**
 * 重点游戏的「今日焦点」：不看分数，按「今天新抓到」排。
 * 编辑部要的是「今天冒出来什么新标的」，而不是「历史上分最高的是谁」——
 * 后者已经由下面的榜单负责了。
 */
export function buildGameFocus(limit = 4, hype?: Map<string, HypeHit>, opts: { write?: boolean } = {}) {
  // 「今日焦点」= 三池里今天最该先看的那几条。
  // 以前它是另一套由头系统（今天抓到 / 几家在说 / B站播放），和榜单两套逻辑互相打架：
  // 同一个作品可能进焦点却不进池，或者反过来。现在只留一条路径。
  // 重点游戏池按「作品」建，不按「稿子」建：忽略时间窗，只要作品本身还没发售就值得看一眼。
  const all = board('game', { days: 14, limit: 5000, onlyPassing: false, ignoreWindow: true });
  const pools = buildPools(all, { growth: growthMap(), hype }, watchAppids());
  markNewPools(pools.all, { write: opts.write });
  // 今日焦点曾经永远等于「抢跑池前 4」——三池拼起来取前 4，而抢跑池排在最前面。
  // 改成按天轮转的三池轮流取：每天换一个池打头，各池内部仍按分排，非空的池都能被看到。
  const groups = [pools.upcoming, pools.launch, pools.surge].filter((g) => g.length > 0);
  const dayNo = Math.floor(Date.now() / 86_400_000);
  const picked = [];
  const used = new Set<number>();
  for (let round = 0; picked.length < limit && groups.length; round++) {
    let added = false;
    for (let k = 0; k < groups.length; k++) {
      const g = groups[(k + dayNo) % groups.length];
      const e = g[round];
      if (e && !used.has(e.item_id)) {
        used.add(e.item_id);
        picked.push(e);
        added = true;
        if (picked.length >= limit) break;
      }
    }
    if (!added) break;
  }
  return picked.map((e) => ({ ...e, why: e.pool_why, total: e.stage_score ?? e.total, pass: true }));
}

// 涨速助手统一放在 snapshots.ts（pipeline 细评也要用，避免 export ↔ pipeline 循环依赖）。
export { growthFromRising, growthMap } from './snapshots.ts';

export interface RisingOut {
  appid: number;
  name: string;
  dayFrom: string;
  dayTo: string;
  spanDays: number;
  reviewsFrom: number;
  reviewsTo: number;
  reviewsDelta: number;
  ratio: number;
  score: number;
  playsFrom: number | null;
  playsTo: number | null;
  first_captured_at?: string | null;
}

/**
 * 「上升最快」的筛选与排序（纯函数，方便自检）。
 *
 * 线上旧口径只按 ratio 排，导致 311→312（+0.3%）也能上榜，而 3000→3600（+20%）
 * 反而排后面。这里改成两件事：
 *   1) 硬门槛：净增 ≥15 条且涨幅 ≥5%，把噪声直接删掉；
 *   2) 排序用平滑涨幅 `delta / (from + 50)`：50 条的基数加 15 条 = 0.18，
 *      3000 条加 600 条 = 0.38，小基数不会被放大成假爆款。
 */
export function rankRising(
  rows: RisingOut[],
  opts: { minDelta?: number; minRatio?: number; limit?: number } = {}
): RisingOut[] {
  const minDelta = opts.minDelta ?? 15;
  const minRatio = opts.minRatio ?? 0.05;
  const limit = opts.limit ?? 12;
  return rows
    .filter((r) => r.reviewsDelta >= minDelta && r.ratio >= minRatio)
    .map((r) => ({ ...r, score: r.reviewsDelta / (r.reviewsFrom + 50) }))
    .sort((a, b) => b.score - a.score || b.reviewsDelta - a.reviewsDelta || b.ratio - a.ratio)
    .slice(0, limit);
}

/** 作品的上线天数（从 games.meta_json 的 releaseDate 推）。拿不到就返回 null。 */
function ageOfAppids(appids: number[]): Map<number, number | null> {
  const out = new Map<number, number | null>();
  if (!appids.length) return out;
  const now = Date.now();
  for (let i = 0; i < appids.length; i += 400) {
    const chunk = appids.slice(i, i + 400);
    const rows = q<{ steam_appid: string | null; meta_json: string | null }>(
      `SELECT steam_appid, meta_json FROM games WHERE steam_appid IN (${chunk.map(() => '?').join(',')})`,
      ...chunk.map(String)
    );
    for (const row of rows) {
      const id = Number(row.steam_appid);
      if (!id) continue;
      let meta: { releaseDate?: string | null; comingSoon?: boolean } = {};
      try {
        meta = JSON.parse(row.meta_json || '{}');
      } catch {
        /* 坏 JSON 当没有日期 */
      }
      const rel = meta.releaseDate ? Date.parse(meta.releaseDate) : NaN;
      out.set(id, Number.isFinite(rel) ? Math.floor((now - rel) / 86_400_000) : null);
    }
  }
  return out;
}

/** 已上线 ≤180 天、起始评价 ≤2 万、不是黑名单/年货——「上升最快」只该收这类作品。 */
function risingEligible(row: RisingOut, age: number | null): boolean {
  if (age === null || age < 0 || age > 180) return false;
  if (row.reviewsFrom > 20_000) return false;
  const name = row.name || '';
  if (isAnnualFranchise(name)) return false;
  const lower = name.toLowerCase();
  if (GAME_BLOCK_NAMES.some((b) => b && lower.includes(b.toLowerCase()))) return false;
  return true;
}

/**
 * 产出 rising.json：主榜（7 天口径）+ 新游短窗兜底（2–6 天）+ 硬门槛 + 平滑排序。
 *
 * 兜底只补主榜没有的 appid：刚发售一周内的作品没有 7 天前基线，若不放进来，
 * 《酒鬼女神》这类「发售三天涨 40%」的爆款会在最该看到的时候缺席。
 */
export function risingForExport(limit = 12): RisingOut[] {
  const main = rising({ days: 7, minReviews: 1, limit: 5000 });
  const seen = new Set(main.map((r) => r.appid));
  const shortWindow = rising({ days: 7, minReviews: 1, limit: 5000, baseline: 'earliest' }).filter(
    (r) => !seen.has(r.appid) && r.spanDays >= 2 && r.spanDays <= 6
  );
  const all: RisingOut[] = [...main, ...shortWindow].map((r) => ({ ...r, score: 0 }));
  const ages = ageOfAppids(all.map((r) => r.appid));
  const eligible = all.filter((r) => risingEligible(r, ages.get(r.appid) ?? null));
  const ranked = rankRising(eligible, { limit });
  const captures = gameFirstCapturedFor(ranked.map((r) => ({ appid: r.appid })));
  return ranked.map((r, i) => ({ ...r, first_captured_at: captures[i] ?? null }));
}

/** 当前三池 + watch 的 appid（给「每日快照名单」用；不写文件、不花钱）。 */
export async function currentPoolAppids(hype?: Map<string, HypeHit>): Promise<number[]> {
  const all = board('game', { days: 14, limit: 5000, onlyPassing: false, ignoreWindow: true });
  const pools = buildPools(all, { growth: growthMap(), hype }, watchAppids());
  const ids = new Set<number>();
  for (const e of [...pools.upcoming, ...pools.launch, ...pools.surge, ...pools.watch]) {
    const id = Number(e.appid);
    if (Number.isInteger(id) && id > 0) ids.add(id);
  }
  return [...ids];
}

/** 这款游戏我们最早什么时候见过的（用于冷启动时把「老面孔」的首次进池时间回填）。 */
function firstSeenOf(e: PooledEntry): string | null {
  const name = (e.game_key || e.games?.[0] || '').trim();
  if (name) {
    const r = q<{ t: string | null }>(
      'SELECT MIN(first_at) AS t FROM games WHERE name = ? OR name_cn = ?',
      name,
      name
    )[0];
    if (r?.t) return r.t;
  }
  if (e.appid) {
    const r = q<{ t: string | null }>('SELECT MIN(first_at) AS t FROM games WHERE steam_appid = ?', String(e.appid))[0];
    if (r?.t) return r.t;
  }
  return null;
}

/**
 * 给池内条目打「今日新增」。
 *
 * 只记「某款游戏第一次出现在某个池子」的时间：
 *   - 某条 key 第一次出现时：先看这款游戏在库里最早什么时候入库的，
 *     超过 24 小时的老面孔用旧时间回填（换库/新加池子时不至于整池亮 NEW）；
 *     刚跨阶段晋级（抢跑→首发→黑马）的照常算新。
 *   - 真正新进池（新冒头 / 新达标）的写当前时间。
 */
/**
 * is_new 的唯一判据：首次进池时间在 24 小时内。
 * 抽成纯函数是为了 selftest 能直接断言边界，不被 sqlite 依赖绑架。
 */
export function isNewWithin(firstAt: string | null | undefined, nowMs = Date.now()): boolean {
  const t = firstAt ? Date.parse(firstAt) : NaN;
  const HOURS24 = 24 * 60 * 60 * 1000;
  return Number.isFinite(t) && nowMs - t <= HOURS24;
}

/**
 * 「今日新增」的纯计算部分：给定条目、已有的 pool_seen 行、以及「这款游戏最早入库时间」的查询函数，
 * 算出每条 key 的首次进池时间。抽出来是为了 selftest 能不碰真实数据库就断言回填规则。
 */
export function computeNewFlags(
  entries: PooledEntry[],
  seen: Map<string, string>,
  firstSeen: (e: PooledEntry) => string | null,
  nowMs = Date.now(),
  knownGame: Set<string> = new Set([...seen.keys()].map((k) => k.slice(k.indexOf('|') + 1))),
): Map<string, string> {
  const out = new Map<string, string>();
  const DAY = 86_400_000;
  for (const e of entries) {
    if (!e.stage) continue;
    const id = e.appid ? `appid:${e.appid}` : `name:${normName(e)}`;
    const key = `${e.stage}|${id}`;
    const known = seen.get(key);
    if (known) {
      out.set(key, known);
      continue;
    }
    const seenAt = firstSeen(e);
    // 老面孔（>24h）回填旧时间；新面孔或跨阶段晋级（同款已在本表别的池）算今天。
    const oldFace = seenAt != null && nowMs - Date.parse(seenAt) > DAY;
    out.set(key, oldFace && !knownGame.has(id) ? new Date(String(seenAt)).toISOString() : new Date(nowMs).toISOString());
  }
  return out;
}

export function markNewPools(
  entries: PooledEntry[],
  opts: { write?: boolean } = {},
): void {
  const write = opts.write !== false;
  const now = Date.now();
  const rows = q<{ key: string; first_at: string }>('SELECT key, first_at FROM pool_seen');
  const known = new Map(rows.map((r) => [r.key, r.first_at]));
  const flags = computeNewFlags(entries, known, firstSeenOf, now);
  const pending: Array<[string, string]> = [];

  for (const e of entries) {
    if (!e.stage) continue;
    const id = e.appid ? `appid:${e.appid}` : `name:${normName(e)}`;
    const key = `${e.stage}|${id}`;
    const firstAt = flags.get(key)!;
    if (!known.has(key)) pending.push([key, firstAt]);
    e.is_new = isNewWithin(firstAt, now);
    e.first_seen_at = firstAt;
  }
  if (write && pending.length) {
    const ins = db.prepare('INSERT OR IGNORE INTO pool_seen (key, first_at) VALUES (?, ?)');
    for (const [k, v] of pending) ins.run(k, v);
  }
}

/**
 * 创意新游：从选题雷达里捞「点子很炸但还在未发售」的独立新游。
 * 名字来自模型抽取的 games[0]，Steam 状态与发行商来自本地 games 表——
 * 导出阶段不联网、不调模型，库里没有这款就当作「刚曝光、还没有商店页」。
 */
/** 这一系列（去副标题/序号）在本条发布之前，有没有在雷达的 items 里出现过。 */
function seenBeforeInRadar(names: string[], publishedAt: string | null): boolean {
  const roots = seriesRoots(names);
  if (!roots.length) return false;
  const before = publishedAt || new Date().toISOString();
  for (const root of roots) {
    const hit = q<{ id: number }>(
      'SELECT id FROM items WHERE published_at < ? AND (title LIKE ? OR title_zh LIKE ?) LIMIT 1',
      before, `%${root}%`, `%${root}%`
    );
    if (hit.length) return true;
  }
  return false;
}

function pickFreshFromTopics(taken: { names: Set<string>; appids: Set<string> }) {
  const topics = board('topic', { days: 7, limit: 500, onlyPassing: false });
  const names = new Set<string>();
  for (const e of topics) for (const g of e.games ?? []) names.add(g.trim());

  const steamMap = new Map<string, FreshSteam>();
  if (names.size) {
    const rows = q<{ name: string; name_cn: string | null; steam_appid: string | null; meta_json: string | null }>(
      `SELECT name, name_cn, steam_appid, meta_json FROM games
        WHERE steam_appid IS NOT NULL AND (name IN (${[...names].map(() => '?').join(',')})
           OR name_cn IN (${[...names].map(() => '?').join(',')}))`,
      ...names,
      ...names
    );
    for (const r of rows) {
      let meta: { releaseDate?: string | null; publishers?: string[] } = {};
      try {
        meta = JSON.parse(r.meta_json || '{}');
      } catch {
        meta = {};
      }
      const rel = meta.releaseDate ? Date.parse(meta.releaseDate) : NaN;
      const releasedDays = Number.isFinite(rel) ? Math.floor((Date.now() - rel) / 86_400_000) : null;
      const info: FreshSteam = {
        appid: r.steam_appid,
        comingSoon: Number.isFinite(rel) ? rel > Date.now() : false,
        releasedDays: releasedDays != null && releasedDays >= 0 ? releasedDays : null,
        released: releasedDays != null && releasedDays >= 0,
        publishers: Array.isArray(meta.publishers) ? meta.publishers : [],
      };
      for (const key of [r.name, r.name_cn]) if (key) steamMap.set(key.trim().toLowerCase(), info);
    }
  }

  const picks = buildFreshPicks(topics, {
    steamOf: (name) => steamMap.get(name.trim().toLowerCase()) ?? null,
    takenNames: taken.names,
    takenAppids: taken.appids,
    seenBefore: seenBeforeInRadar,
  });

  return picks;
}

/** 创意新游的联网补图：appdetails 头图/截图 + 文章页 og:image 兜底。只在 prefetch-export 里调用。 */
async function enrichFreshFromNetwork(picks: ReturnType<typeof buildFreshPicks>) {
  for (const f of picks) {
    if (f.image || !f.appid) continue;
    try {
      const d = await appDetails(String(f.appid));
      if (!d) continue;
      if (d.headerImage) {
        f.image = d.headerImage;
        mediaCacheSet(`fresh:${f.appid}:image`, d.headerImage);
      }
      if (d.shots?.length) {
        f.shot = d.shots[0];
        mediaCacheSet(`fresh:${f.appid}:shot`, d.shots[0]);
      }
    } catch {
      /* 补图失败不影响入池 */
    }
  }
  await fillMissingCovers(picks, { max: 8 });
}

/** 导出时：把预取阶段抓到的图从缓存贴回条目（appdetails 头图在 media_cache，og:image 在 covers 表）。 */
function enrichFreshFromCache(picks: ReturnType<typeof buildFreshPicks>) {
  for (const f of picks) {
    if (f.image || !f.appid) continue;
    const img = mediaCacheGet(`fresh:${f.appid}:image`);
    if (img) f.image = img;
    const shot = mediaCacheGet(`fresh:${f.appid}:shot`);
    if (shot && !f.shot) f.shot = shot;
  }
  applyCachedCovers(picks);
}

function mediaCacheGet(key: string): string | null {
  exec('CREATE TABLE IF NOT EXISTS media_cache (key TEXT PRIMARY KEY, value TEXT, at TEXT)');
  return q<{ value: string }>('SELECT value FROM media_cache WHERE key = ?', key)[0]?.value ?? null;
}

function mediaCacheSet(key: string, value: string): void {
  exec('CREATE TABLE IF NOT EXISTS media_cache (key TEXT PRIMARY KEY, value TEXT, at TEXT)');
  exec('INSERT OR REPLACE INTO media_cache (key, value, at) VALUES (?, ?, ?)', key, value, new Date().toISOString());
}

/**
 * 导出前的联网预取：游戏池封面 + 创意新游头图/封面，结果写进 covers 表与 media_cache。
 * 导出本身（exportStatic）由此变成纯读：慢/抖动的外网请求都留在这条命令里。
 */
export async function prefetchExportMedia(hype?: Map<string, HypeHit>): Promise<number> {
  const growth = growthMap();
  const watch = watchAppids();
  // 新闻优先：只看近 3 日真正入选（pass）且仍缺图的选题；缓存命中的已由 topicWindow 贴好。
  // 这里不能先 slice：队列里可能全是负缓存/跳过站点，截断会让真正可抓的后排永远轮不上。
  // 名额只数真正发出去的请求——由 fillMissingCovers 跳过缓存与跳过站点后再取队首 12 条。
  const news = topicWindow(3).filter((e) => e.pass && !String(e.image || '').trim());
  const newsCovers = await fillMissingCovers(news, { max: NEWS_COVER_MAX, concurrency: NEWS_COVER_CONCURRENCY });
  const all = board('game', { days: 14, limit: 5000, onlyPassing: false, ignoreWindow: true });
  const pools = buildPools(all, { growth, hype }, watch);
  const covers = await fillMissingCovers(pools.all.concat(pools.watch), { max: 10 });
  const names = new Set<string>();
  const appids = new Set<string>();
  for (const e of pools.all) {
    const k = normName(e);
    if (k) names.add(k);
    if (e.appid) appids.add(String(e.appid));
  }
  const picks = pickFreshFromTopics({ names, appids });
  await enrichFreshFromNetwork(picks);
  return newsCovers + covers + picks.filter((f) => f.image).length;
}

/** 看板和存量清洗共用同一批选题。衰减只影响展示，过线仍看原始分。 */
export function topicWindow(days: number) {
  const all = board('topic', { days, limit: 400, onlyPassing: false });
  const now = Date.now();
  const scored = all
    .filter((e) => e.total >= 55)
    .map((e) => ({ ...e, display_score: displayScore(e, now) }));
  scored.sort((a, b) => b.display_score - a.display_score || b.total - a.total);
  // 同游戏前 15 名 ≤2、整榜 ≤5。限流后不再重排，免得把顺延的稿件推回前排。
  const rows = diversify(scored)
    .slice(0, 150)
    .map((e) => ({ ...e, pass: e.total >= thresholdFor('topic', e.tier) }));
  // 四个窗口导出时都走这里：封面只读预取阶段写好的 covers 缓存，绝不联网；已有图不覆盖。
  applyCachedCovers(rows);
  return rows;
}

/**
 * 重点游戏四池（upcoming / launch / surge / fresh）的完整结果。
 * 静态导出与本地 /api/game-doc 共用，避免本地今日页走 /api/board 的旧门槛、漏掉 fresh。
 * opts.write=false 只读：本地预览不更新 pool_seen（与 buildGameFocus 的 write 选项一致）。
 */
export function buildGameDoc(hype?: Map<string, HypeHit>, opts: { write?: boolean } = {}) {
  const growth = growthMap();
  const watch = watchAppids();
  const write = opts.write !== false;
  const takenNames = new Set<string>();
  const takenAppids = new Set<string>();
  const all = board('game', { days: 14, limit: 5000, onlyPassing: false, ignoreWindow: true });
  const pools = buildPools(all, { growth, hype }, watch);
  markNewPools(pools.all, { write });
  // 池子里的卡片也可能没图（Steam 没查到的独游、只有 B 站视频的），同样兜一层。
  // 封面在 prefetch-export 里抓好写进 covers 表；这里只做缓存读取，不联网。
  applyCachedCovers(pools.all.concat(pools.watch));
  for (const e of pools.all) {
    // 与 pools.ts 的创意新游去重同一把尺：normName 去掉副标题/空格/繁简后再比，
    // 否则「《X》」「X：副标题」两套写法会绕过 takenNames。
    const k = normName(e);
    if (k) takenNames.add(k);
    if (e.appid) takenAppids.add(String(e.appid));
  }
  const seen = new Set<number>();
  const entries: Array<Record<string, unknown>> = [...pools.all, ...pools.watch]
    .filter((e) => (seen.has(e.item_id) ? false : (seen.add(e.item_id), true)))
    .map((e) => ({
      ...e,
      watch: (!!e.appid && watch.has(String(e.appid))) || undefined,
      // 进池就是「今天该看的」；watch 里的是编辑部圈过但今天不进池的，标成未过。
      pass: !!e.stage,
    }));
  // 重点游戏按池顺序输出（抢跑 → 首发 → 黑马 → watch），这样前端不用再排一遍。
  const order: Record<string, number> = { upcoming: 0, launch: 1, surge: 2 };
  entries.sort(
    (a, b) =>
      (order[String(a.stage ?? '')] ?? 3) - (order[String(b.stage ?? '')] ?? 3) ||
      Number(b.stage_score ?? 0) - Number(a.stage_score ?? 0)
  );

  // 挑选用纯函数，图片在预取阶段抓好；这里只读缓存，不联网。
  const fresh = pickFreshFromTopics({ names: takenNames, appids: takenAppids });
  enrichFreshFromCache(fresh);
  // 游戏线的每一行都用游戏的可信首次采集（games.first_at），
  // 不沿用选题事件的最早成员，也不能拿发布时间/更新时间/首次入池冒充。
  const freshCaptures = gameFirstCapturedFor(
    fresh.map((f) => ({
      names: [f.game_key || f.games?.[0], ...(f.games ?? [])],
      appid: f.appid,
    }))
  );
  fresh.forEach((f, i) => {
    f.first_captured_at = freshCaptures[i] ?? null;
  });
  // 创意新游也要打「今日新增」：它从没进过 markNewPools 时，fresh 池永远没有 is_new。
  markNewPools(fresh, { write });
  return { entries, fresh };
}

export async function exportStatic(hype?: Map<string, HypeHit>): Promise<Record<string, number>> {
  mkdirSync(OUT, { recursive: true });

  // 清理历史遗留：重点游戏只发 game-14.json 了，旧的多窗口文件如果还在盘上就删掉，
  // 免得本地/发布目录里留着过期的 game-1/3/7。
  for (const stale of ['game-1.json', 'game-3.json', 'game-7.json']) {
    try {
      unlinkSync(join(OUT, stale));
    } catch {
      /* 没有就算了 */
    }
  }

  const counts: Record<string, number> = {};

  // 涨速：7 天评价数增幅。没有足够快照时是空 Map，池 C 会降级用 B 站补位。
  const growth = growthMap();
  const watch = watchAppids();

  // 创意新游：三池用掉的名字/appid 先攒起来，第四池不重复收录同一款。
  const takenNames = new Set<string>();
  const takenAppids = new Set<string>();
  let fresh: ReturnType<typeof buildFreshPicks> = [];

  for (const days of TOPIC_DAYS) {
    for (const radar of ['topic', 'game'] as Radar[]) {
      // 重点游戏按「作品」建池（ignoreWindow），四个窗口内容一模一样、以前白写 4 份（≈1MB）。
      // 只保留 game-14.json：前端、日报、订阅都只认这一份。选题的 4 个窗口保留。
      if (radar === 'game' && days !== 14) continue;
      // 导出时把「没过门槛」的也带上，并算好 pass，让网页自己决定收不收。
      // 否则作品队列常常只有两三条，看着像坏了。
      // 重点游戏按「作品」建池：忽略稿子时间窗，否则三个月前写过、但明年才发售的
      // 作品会被时间窗切掉，抢跑池就空了。选题仍然按发布时间看。
      let entries: Array<Record<string, unknown>>;
      if (radar === 'game') {
        // 与 /api/game-doc 同一函数：本地预览与静态导出共用一套四池结果（含 fresh）。
        const doc = buildGameDoc(hype);
        entries = doc.entries;
        fresh = doc.fresh;
        counts.fresh = fresh.length;
        write('game-fresh.json', fresh);
        write(`${radar}-${days}.json`, { radar, days, entries, fresh });
        counts[radar] = entries.filter((e) => e.pass).length;
        continue;
      }
      // 选题仍按发布时间窗口，排序在上面已经由 diversify() 定好。
      entries = topicWindow(days);
      write(`${radar}-${days}.json`, { radar, days, entries });
      if (days === 3) counts[radar] = entries.filter((e) => e.pass).length;
    }
  }

  const allHeat = computeHeat();
  const hot = allHeat.slice(0, 40);
  write('hot.json', hot);
  counts.hot = hot.length;

  // 今日必知：不看分数，也不按热度排——按「有几个人在说」排。
  // 热度会随 48 小时半衰掉下去，但「五家媒体都在写」这件事本身不会一夜蒸发。
  // 「今日必知」= 真有多家在说，而且至少有两家游戏垂类媒体在说。
  // 一道闸门（≥1 家）不够：游民星空/3DM 会转发娱乐社会新闻，一条皮草抵制也能凑 1 家；
  // 两道（≥2 家）才说明游戏圈内部真的在传，而不是热搜顺带被抄了一条。
  // 「今日必知」必须是今天还在被说的：computeHeat 的窗口有 7 天，
  // 只按 sources 排会把 5 天前的旧事件一直顶在必知里。这里加 36 小时新鲜度（按事件最后一条的发布时间）。
  const mustKnowCutoff = Date.now() - 36 * 3_600_000;
  const mustKnow = allHeat
    .filter((e) => e.sources >= 3 && e.media >= 2 && (!e.last_at || Date.parse(e.last_at) >= mustKnowCutoff))
    .sort((a, b) => b.sources - a.sources || b.heat - a.heat)
    .slice(0, 8);
  write('mustknow.json', mustKnow);
  counts.mustknow = mustKnow.length;

  // 涨幅榜：绝对值榜被 3A 占满，涨幅才是「刚起来」的信号。
  // 需要几天快照才有数据，所以空数组是正常状态，前端据此隐藏整块。
  const risingRows = risingForExport(12);
  write('rising.json', risingRows);
  counts.rising = risingRows.length;

  // 重点游戏的「今日焦点」：不看分数，按「今天新抓到」排。
  // 编辑部要的是「今天冒出来什么新标的」，而不是「历史上分最高的是谁」——
  // 后者已经由下面的榜单负责了。
    const gameFocus = buildGameFocus(4, hype);
  write('game-focus.json', gameFocus);
  counts.gameFocus = gameFocus.length;

  const digests = listDigests(60);
  write('digests.json', digests);
  counts.digests = digests.length;

  // 存档页的按周复盘：跨天同类项合并 + 三池去重，只读库里已有的分数。
  const weeks = buildWeeklyArchive();
  write('archive-weekly.json', weeks);
  counts.weeks = weeks.length;

  // 选题周报（近 7 天）：给编辑一份「这周最值得看」的精选清单。
  // 不靠 LLM 重新打分，只把近 7 天里质量分最高的选题、和各池最高分的游戏汇到一张纸上；
  // 分数仍按原始 total 排（不乘时效衰减），周报的意义是「这周发生过的好东西」。
  {
    const wrNow = Date.now();
    const wrTopics = board('topic', { days: 7, limit: 400, onlyPassing: false })
      .filter((e) => e.total >= thresholdFor('topic', e.tier))
      .sort((a, b) => b.total - a.total || String(b.published_at ?? '').localeCompare(String(a.published_at ?? '')))
      .slice(0, 12)
      .map((e) => ({
        title: e.title,
        total: e.total,
        source: e.source_name,
        published_at: e.published_at ?? null,
        first_captured_at: e.first_captured_at ?? null,
        url: e.url,
        angle: e.angle ?? null,
        game: e.game_key ?? (e.games?.[0] ?? null),
      }));
    const wrPools = buildPools(
      board('game', { days: 7, limit: 400, onlyPassing: false, ignoreWindow: true }),
      { growth, hype },
      watch
    );
    const wrGames = wrPools.all
      .filter((e) => !!e.stage)
      .sort((a, b) => Number(b.stage_score ?? 0) - Number(a.stage_score ?? 0))
      .slice(0, 8)
      .map((e) => ({
        name: e.games?.[0] ?? e.title,
        pool: e.stage,
        score: Number(e.stage_score ?? 0),
        verdict: e.verdict ?? '',
        first_captured_at: e.first_captured_at ?? null,
        url: e.url,
      }));
    write('weekly-picks.json', {
      generated_at: new Date(wrNow).toISOString(),
      days: 7,
      topics: wrTopics,
      games: wrGames,
    });
    counts.weeklyPicks = wrTopics.length;
  }

  stampAssets();

  if (digests.length) {
    const latest = digests[0];
    write('digest-latest.json', { date: latest.date, markdown: getDigest(latest.date) });
    // 日报历史，供静态页切换
    // 存档底部要能按天复制原始日报发群，所以带上库里全部日期的正文。
    const history = digests.map((d) => ({ date: d.date, markdown: getDigest(d.date) }));
    write('digest-history.json', history);
  }

  const stats = {
    items: q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0,
    events: q<{ n: number }>('SELECT COUNT(*) AS n FROM events')[0]?.n ?? 0,
    sources: q<{ n: number }>('SELECT COUNT(*) AS n FROM sources WHERE enabled = 1')[0]?.n ?? 0,
    scored: q<{ n: number }>('SELECT COUNT(*) AS n FROM scores')[0]?.n ?? 0,
    // 只认已经发生的时刻：Steam 未发售作品的发售日会混进来，让「最新」显示成未来
    latest_item:
      q<{ ts: string }>(
        `SELECT COALESCE(published_at, fetched_at) AS ts FROM items
         WHERE COALESCE(published_at, fetched_at) <= ?
         ORDER BY COALESCE(published_at, fetched_at) DESC LIMIT 1`,
        new Date().toISOString()
      )[0]?.ts ?? null,
    generated_at: new Date().toISOString(),
    repo: repoSlug() || null,
  };
  write('stats.json', stats);

  write('sources.json', allSources());

  // 给「npm start 一键拉数据」用：列出本目录有哪些 JSON，客户端不用硬编码清单。
  const files = readdirSync(OUT)
    .filter((f) => f.endsWith('.json') && f !== 'manifest.json')
    .sort();
  write('manifest.json', { generated_at: stats.generated_at, repo: stats.repo, files });

  return counts;
}

/**
 * 只保留最近 N 天的条目。GitHub 上要靠这个把仓库体积压住。
 *
 * 除了条目本身，还有三张「只增不减」的表要顺手收一下：
 * - `snapshots` 是涨速的唯一数据源，留半年足够算 7 天/30 天涨幅；
 * - `runs` 只是运行日志，90 天前的没有回看价值；
 * - `alias_cache` 有 TTL（命中 30 天 / 确认查不到 7 天），过期行永远读不到，纯占地方。
 */
export function prune(days = 45): {
  items: number;
  events: number;
  snapshots: number;
  runs: number;
  alias: number;
} {
  const now = Date.now();
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const before = q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0;

  exec('DELETE FROM items WHERE COALESCE(published_at, fetched_at) < ?', cutoff);
  exec('DELETE FROM scores WHERE item_id NOT IN (SELECT id FROM items)');
  exec('DELETE FROM prescreen WHERE item_id NOT IN (SELECT id FROM items)');
  // 没有任何条目的事件也一起清掉
  exec('DELETE FROM events WHERE id NOT IN (SELECT DISTINCT event_id FROM items WHERE event_id IS NOT NULL)');

  // snapshots.day 是 'YYYY-MM-DD' 字符串，按字典序和日期边界比较
  const snapshotCutoff = new Date(now - 180 * 86_400_000).toISOString().slice(0, 10);
  const snaps = q<{ n: number }>('SELECT COUNT(*) AS n FROM snapshots')[0]?.n ?? 0;
  exec('DELETE FROM snapshots WHERE day < ?', snapshotCutoff);
  const snapsAfter = q<{ n: number }>('SELECT COUNT(*) AS n FROM snapshots')[0]?.n ?? 0;

  const runsCutoff = new Date(now - 90 * 86_400_000).toISOString();
  const runsBefore = q<{ n: number }>('SELECT COUNT(*) AS n FROM runs')[0]?.n ?? 0;
  exec('DELETE FROM runs WHERE started_at < ?', runsCutoff);
  const runsAfter = q<{ n: number }>('SELECT COUNT(*) AS n FROM runs')[0]?.n ?? 0;

  // 和 steam.ts 里 readAlias() 的 TTL 保持一致：命中 30 天、确认查不到 7 天
  const hitCutoff = new Date(now - 30 * 86_400_000).toISOString();
  const missCutoff = new Date(now - 7 * 86_400_000).toISOString();
  const aliasBefore = q<{ n: number }>('SELECT COUNT(*) AS n FROM alias_cache')[0]?.n ?? 0;
  exec(
    'DELETE FROM alias_cache WHERE (appid IS NOT NULL AND at < ?) OR (appid IS NULL AND at < ?)',
    hitCutoff,
    missCutoff
  );
  const aliasAfter = q<{ n: number }>('SELECT COUNT(*) AS n FROM alias_cache')[0]?.n ?? 0;

  // 推特素材与「今日新增」标记同样会无限增长：社交条目保留 7 天、池子首见图保留 90 天。
  // 以前 prune 不碰这两张表，136 条 social 和 pool_seen 会永远留在库里并随备份传播。
  try {
    const socialCutoff = new Date(now - 7 * 86_400_000).toISOString();
    exec('DELETE FROM social_items WHERE COALESCE(published_at, fetched_at) < ?', socialCutoff);
  } catch {
    /* 老库可能还没有 social_items 表 */
  }
  try {
    const poolCutoff = new Date(now - 90 * 86_400_000).toISOString();
    exec('DELETE FROM pool_seen WHERE first_at < ?', poolCutoff);
  } catch {
    /* pool_seen 是后加的表 */
  }

  const after = q<{ n: number }>('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0;
  const events = q<{ n: number }>('SELECT COUNT(*) AS n FROM events')[0]?.n ?? 0;
  return {
    items: before - after,
    events,
    snapshots: snaps - snapsAfter,
    runs: runsBefore - runsAfter,
    alias: aliasBefore - aliasAfter,
  };
}
