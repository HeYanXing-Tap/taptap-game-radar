/**
 * Steam 外部事实：给「重点游戏」雷达补上模型看不见的东西——这游戏到底上线多久了、有多少人在评。
 *
 * 为什么需要：模型只能读到文章正文。一篇文章说「PEAK 今日登陆 Xbox」和说「某新作首曝」，
 * 在它眼里长得一样。但对我们来说这两件事差着一整个时间窗：前者是二次事件，后者是抢窗口。
 * 所以要把「发售日 / 已上线天数 / 评价数」从 Steam 查出来，塞进打分输入。
 */
import { nowIso, q } from './db.ts';
import { politeFetch } from './fetch.ts';
import { log } from './db.ts';
import { llmConfig, STEAM_FALLBACK_MAX } from './config.ts';
import { chatJson } from './llm.ts';

export interface SteamFacts {
  query: string;
  matched: string | null;
  appid: string | null;
  releaseDate: string | null; // ISO
  comingSoon: boolean;
  reviews: number | null;
  priceYuan: number | null;
  /** 商店页里的实机截图（缩略图 600x338）。用来在看板上替代封面图。 */
  shots?: string[];
  /**
   * 商店页头图（`data.header_image`，460x215）。
   * 新版 Steam CDN 的头图路径带 hash，`/steam/apps/<appid>/header.jpg` 会 404，
   * 所以必须把 appdetails 里的这个地址存下来，别在前端拼。
   */
  headerImage?: string | null;
  /** 当前在线人数（Steam 官方接口，实时）。SteamDB 关了以后这是最省事的替代口径。 */
  players?: number | null;
  /** SteamSpy 估算的销量区间，如 "0 .. 20,000"。粗，但便宜且免 key。 */
  owners?: string | null;
  /** SteamSpy 的正负评价数，用来算好评率（appreviews 接口 302 之后只能这么拿）。 */
  positive?: number | null;
  negative?: number | null;
  /** 在 Steam 官方「最热游玩榜」里的排名（只覆盖 Top 100）。 */
  topRank?: { rank: number; peak: number } | null;
  /**
   * 商店页写的发行商（`data.publishers`）。appdetails 本来就在调，顺手存下来零成本，
   * 目的是让分池能按发行商做大厂降权——不用另发请求，也不用在池子里再猜。
   */
  publishers?: string[];
  fetchedAt: string;
}

const CACHE_DAYS = 14;

function norm(s: string): string {
  return s
    .toLowerCase()
    // 中文标点也要去掉，否则「勇者小队全灭了」和 Steam 上的「勇者小队全灭了。」对不上
    .replace(/[：:·・—\-–_/\\|'"“”‘’《》()（）[\]。！？，、；…·「」『』【】®™©]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 去掉虚词再比：中文游戏名常多一个「的/了」，「我带过最差的一届」和 Steam 上的「我带过的最差的一届」是同一个。 */
function stripParticles(s: string): string {
  return s.replace(/[的了个呀吧呢]/g, '');
}

/** 搜索结果可能跑到别的作品上去（查 Hypnos 会先给 Hypnospace Outlaw），这里做一道名字核对。 */
/** 资料片/Demo/原声带这类条目不是本体，它们的封面和发售日都不能拿来表示这款游戏。 */
const DERIVATIVE = /(demo|soundtrack|\bost\b|dlc|pack|upgrade|bundle|expansion|season pass|体验版|试玩|原声|配乐|典藏|扩展包|角色包|卡牌?包)/i;
function isDerivative(query: string, candidate: string): boolean {
  return DERIVATIVE.test(candidate) && !DERIVATIVE.test(query);
}

export function looksSame(query: string, candidate: string): boolean {
  const a = norm(query);
  const b = norm(candidate);
  if (!a || !b) return false;
  if (a === b) return true;
  const pa = stripParticles(a);
  const pb = stripParticles(b);
  if (pa && pa === pb) return true;

  // 中文名常带副标题：「深空当铺」对「深空当铺：可能是偷的」。
  // 只对含中文的一方才放宽包含判断——拉丁名靠包含会出事
  // （「The Expanse」是「The Expanse: Osiris Reborn」的前缀，但不是同一个作品）。
  const shorter = pa.length <= pb.length ? pa : pb;
  const longer = pa.length <= pb.length ? pb : pa;
  // 两字名在中文里很常见（「嬗变」「九王」），门槛放到 2 个字。
  if (/[\u4e00-\u9fa5]/.test(shorter) && shorter.length >= 2 && longer.includes(shorter) && !isDerivative(a, b)) return true;

  // 拉丁名按词比：共享词要占到六成。
  // 以前「有一个词相同就算同一款」，结果「黑神话：钟馗」配上了「黑神话：悟空」的封面、
  // 「战锤40K：黑暗异端」配上了「战锤40K：暗潮」——宁可没封面，不能给错图。
  const at = new Set(a.split(' ').filter((t) => t.length >= 2));
  const bt = new Set(b.split(' ').filter((t) => t.length >= 2));
  if (!at.size || !bt.size) return false;
  let inter = 0;
  for (const t of at) if (bt.has(t)) inter++;
  const union = at.size + bt.size - inter;
  if (union > 0 && inter / union >= 0.6 && !isDerivative(a, b)) return true;

  // 「Hela」对「Hela：鼠鼠奇旅」——拉丁主名 + 中文副标题，中文是国内发行时加的。
  // 反过来不行：「The Expanse」是「The Expanse: Osiris Reborn」的前缀，多出来的还是拉丁词，不是副标题。
  const small = at.size <= bt.size ? at : bt;
  const big = at.size <= bt.size ? bt : at;
  if (!small.size) return false;
  let covered = 0;
  for (const t of small) if (big.has(t)) covered++;
  if (covered !== small.size) return false;
  for (const t of big) if (!small.has(t) && !/[\u4e00-\u9fa5]/.test(t)) return false;
  return true;
}

function parseRelease(date: string): string | null {
  // 一律落成 UTC 零点：Steam 给的是「日历日期」，没有时区含义。
  // 之前用 new Date(y, m, d) 会按本机时区生成，云端（UTC）和本地（+08:00）算出
  // 的字符串差一天，盯盘就会把「同一天」误判成改期。
  const cn = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(date);
  if (cn) {
    const t = Date.UTC(Number(cn[1]), Number(cn[2]) - 1, Number(cn[3]));
    return new Date(t).toISOString();
  }
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).toISOString();
}

/** 先按原名搜；查不到再拿「主标题」搜一次（中文独立游戏常在 Steam 上挂了副标题）。 */
async function searchApp(name: string): Promise<{ appid: string; name: string } | null> {
  const queries = [name];
  const main = name.split(/[：:｜|—–\-]/)[0].trim();
  if (main && main !== name && main.length >= 2) queries.push(main);
  // Steam 的搜索是按字面匹配的：媒体写「我带过最差的一届」，商店里叫「我带过的最差一届」，
  // 原样搜是 0 结果。多试几种写法——去虚词、去掉前面几个字取尾部片段，
  // 命中结果仍要过 looksSame 这道闸，所以放宽查询不会换来错图。
  const bases = [name, main, stripParticles(name), stripParticles(main)].filter((x) => !!x && x.length >= 2);
  for (const base of bases) {
    for (const cut of [6, 5, 4]) {
      if (base.length > cut + 2) queries.push(base.slice(-cut));
    }
  }
  const uniq = [...new Set(queries)].filter((x) => x.length >= 2);
  // 纯拉丁名（Baby Steps / Sol Cesto）在国区商店常只挂中文名，schinese 搜是 0 条。
  // 再补一次 english 搜索并过同一道 looksSame，避免「国区改了中文名」直接漏匹配。
  // 中文名不补 english：中文词丢进英文索引只会捞回无关结果。
  const latinOnly = /^[\x20-\x7e]+$/.test(name);
  for (const q of uniq) {
    const hits = await searchRaw(q);
    for (const it of hits) {
      if (looksSame(name, it.name)) return { appid: it.appid, name: it.name };
    }
    if (latinOnly) {
      const en = await searchRaw(q, 'english');
      for (const it of en) {
        if (looksSame(name, it.name)) return { appid: it.appid, name: it.name };
      }
    }
  }
  return null;
}

/** 单次 Steam 商店搜索，原样返回前 8 条（名字核对交给调用方）。 */
async function searchRaw(term: string, lang: 'schinese' | 'english' = 'schinese'): Promise<Array<{ appid: string; name: string }>> {
  const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&cc=cn&l=${lang}`;
  const r = await politeFetch(url);
  if (!r.ok) return [];
  try {
    const d = JSON.parse(r.body) as { items?: Array<{ id: number; name: string }> };
    return (d.items ?? []).slice(0, 8).map((it) => ({ appid: String(it.id), name: it.name }));
  } catch {
    return [];
  }
}

/** appDetails 比 SteamFacts 多带一个商店页显示名，用来给「按链接直查」的条目补 matched。 */
type DetailsOut = Omit<SteamFacts, 'query' | 'matched' | 'appid' | 'fetchedAt'> & { storeName: string | null };

export async function appDetails(appid: string): Promise<DetailsOut> {
  const out = {
    storeName: null as string | null,
    releaseDate: null as string | null,
    comingSoon: false,
    reviews: null as number | null,
    priceYuan: null as number | null,
    shots: [] as string[],
    headerImage: null as string | null,
    players: null as number | null,
    owners: null as string | null,
    positive: null as number | null,
    negative: null as number | null,
    topRank: null as { rank: number; peak: number } | null,
    publishers: [] as string[],
    /** 本次请求的 HTTP 状态：补评价要用它识别 429（频控），0 = 网络层失败。 */
    status: 0 as number,
  };
  const r = await politeFetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&cc=cn&l=schinese`);
  out.status = r.status;
  if (!r.ok) return out;
  try {
    const parsed = JSON.parse(r.body) as Record<string, { success?: boolean; data?: Record<string, unknown> }>;
    const d = parsed[appid]?.data;
    if (!d) return out;
    // 商店页显示名：把链接里的 appid 直接查回来时，用它当 matched（中文区就是中文名）
    if (typeof d.name === 'string' && d.name.trim()) out.storeName = d.name.trim();
    const rd = (d.release_date ?? {}) as { date?: string; coming_soon?: boolean };
    out.comingSoon = Boolean(rd.coming_soon);
    if (rd.date && !out.comingSoon) out.releaseDate = parseRelease(rd.date);
    const recs = (d.recommendations as { total?: number } | undefined)?.total;
    if (typeof recs === 'number') out.reviews = recs;
    const pf = (d.price_overview as { final?: number } | undefined)?.final;
    if (typeof pf === 'number') out.priceYuan = Math.round(pf / 100);
    // 商店页的截图就是实机画面，比 capsule 封面更能代表游戏本身。
    const shots = (d.screenshots as Array<{ path_thumbnail?: string }> | undefined) ?? [];
    out.shots = shots.map((x) => x.path_thumbnail).filter((x): x is string => !!x).slice(0, 3);
    if (typeof d.header_image === 'string' && d.header_image.trim()) out.headerImage = d.header_image.trim();
    // 发行商：分池用它区分「大厂自发行」和「值得去谈的小厂作品」。原本就在同一个响应体里。
    const pubs = d.publishers;
    if (Array.isArray(pubs)) out.publishers = pubs.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 4);
  } catch {
    /* 忽略 */
  }

  // SteamDB 被 Cloudflare 挡住、appreviews 的中文占比接口也 302 了，
  // 下面三个是实测还能用的替代口径（都免 key）。
  const [players, spy, top] = await Promise.all([
    currentPlayers(appid),
    steamSpy(appid),
    mostPlayedRank(appid),
  ]);
  out.players = players;
  out.owners = spy.owners;
  out.positive = spy.positive;
  out.negative = spy.negative;
  out.topRank = top;
  return out;
}

/** 官方：当前在线人数。 */
async function currentPlayers(appid: string): Promise<number | null> {
  try {
    const r = await politeFetch(
      `https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=${appid}`
    );
    if (!r.ok) return null;
    const d = JSON.parse(r.body) as { response?: { player_count?: number; result?: number } };
    return typeof d.response?.player_count === 'number' ? d.response.player_count : null;
  } catch {
    return null;
  }
}

/** SteamSpy：估算销量区间 + 口碑。新上架的作品常常全是 0，所以要判空。 */
async function steamSpy(appid: string): Promise<{ owners: string | null; positive: number | null; negative: number | null }> {
  const empty = { owners: null, positive: null, negative: null };
  try {
    const r = await politeFetch(`https://steamspy.com/api.php?request=appdetails&appid=${appid}`);
    if (!r.ok) return empty;
    const d = JSON.parse(r.body) as { owners?: string; positive?: number; negative?: number };
    const owners = d.owners && d.owners !== '0 .. 0' ? d.owners : null;
    const positive = typeof d.positive === 'number' && d.positive > 0 ? d.positive : null;
    const negative = typeof d.negative === 'number' && d.negative >= 0 ? d.negative : null;
    return { owners, positive, negative };
  } catch {
    return empty;
  }
}

/** 官方最热游玩榜（Top 100），整张榜缓存 6 小时，避免每条游戏都拉一次。 */
let topCache: { at: number; map: Map<string, { rank: number; peak: number }> } | null = null;
async function mostPlayedRank(appid: string): Promise<{ rank: number; peak: number } | null> {
  const now = Date.now();
  if (!topCache || now - topCache.at > 6 * 3_600_000) {
    try {
      const r = await politeFetch('https://api.steampowered.com/ISteamChartsService/GetMostPlayedGames/v1/');
      if (r.ok) {
        const d = JSON.parse(r.body) as { response?: { ranks?: Array<{ rank: number; appid: number; peak_in_game: number }> } };
        const map = new Map<string, { rank: number; peak: number }>();
        for (const x of d.response?.ranks ?? []) map.set(String(x.appid), { rank: x.rank, peak: x.peak_in_game });
        topCache = { at: now, map };
      }
    } catch {
      /* 榜单拿不到就算了，不影响主流程 */
    }
  }
  return topCache?.map.get(appid) ?? null;
}

/**
 * Steam 官方「热门愿望单 / 热门即将推出」前 100 名。
 *
 * 为什么需要：抢跑池原来是「Steam 明确 comingSoon + B 站近 14 天 ≥2 条且中位数 ≥1 万」。
 * 但国内没人拍的游戏不等于没人要——《HUNGER》《酒鬼女神的酒诡》都是编辑部从外媒和
 * 社区里捞出来的，B 站上一条视频都没有。Steam 的愿望单排名是现成的「全球有多少人
 * 等着它」的硬指标，比我们猜「国内会不会火」可靠。
 *
 * 不爬 SteamDB、也不取具体愿望单数字：商店搜索接口自带这两个排序，返回 HTML 里按顺序
 * 排好前 100 名，整张榜缓存 6 小时（和 mostPlayedRank 一个思路，避免每条游戏都拉一次）。
 */
export interface HypeHit {
  /** 热门愿望单排名（1..100），没上榜为 null。 */
  wish: number | null;
  /** 热门即将推出排名（1..100），没上榜为 null。 */
  coming: number | null;
}

let hypeCache: { at: number; wish: Map<string, number>; coming: Map<string, number> } | null = null;

/** 把搜索结果 HTML 按出现顺序解析成 appid → 名次（同一 appid 只认第一次出现）。 */
export function parseHypeRanks(html: string, max = 100): Map<string, number> {
  const map = new Map<string, number>();
  for (const chunk of html.split('data-ds-appid="').slice(1)) {
    const id = /^(\d{3,})/.exec(chunk)?.[1];
    if (!id || map.has(id)) continue;
    map.set(id, map.size + 1);
    if (map.size >= max) break;
  }
  return map;
}

async function loadHype(): Promise<{ wish: Map<string, number>; coming: Map<string, number> } | null> {
  const now = Date.now();
  if (hypeCache && now - hypeCache.at < 6 * 3_600_000) return hypeCache;
  const load = async (filter: string): Promise<Map<string, number> | null> => {
    try {
      const r = await politeFetch(
        `https://store.steampowered.com/search/results/?query&start=0&count=100&filter=${filter}&infinite=1&cc=cn&l=schinese`
      );
      if (!r.ok) return null;
      const d = JSON.parse(r.body) as { results_html?: string };
      const m = parseHypeRanks(d.results_html ?? '');
      return m.size ? m : null;
    } catch {
      return null;
    }
  };
  const [wish, coming] = await Promise.all([load('popularwishlist'), load('popularcomingsoon')]);
  if (!wish && !coming) return null;
  hypeCache = { at: now, wish: wish ?? new Map(), coming: coming ?? new Map() };
  return hypeCache;
}

/** 查一个 appid 在两张 Steam 官方榜上的名次；两张都没上榜返回 null。 */
export async function hypeRank(appid: string | number | null | undefined): Promise<HypeHit | null> {
  if (appid == null || appid === '') return null;
  const key = String(appid);
  if (!/^\d+$/.test(key)) return null;
  const h = await loadHype();
  if (!h) return null;
  const wish = h.wish.get(key) ?? null;
  const coming = h.coming.get(key) ?? null;
  return wish || coming ? { wish, coming } : null;
}

/**
 * 整张榜一次性给出来（appid → 名次）。
 *
 * 导出时用它，就不必为每条游戏单独查一次、也不必把名次写进 facts 缓存——
 * 榜单本来每 6 小时才变一次，一次拉两张表、上千个 appid 直接查表即可。
 */
export async function hypeAll(): Promise<Map<string, HypeHit>> {
  const h = await loadHype();
  if (!h) return new Map();
  return hypeMapOf(h);
}

function hypeMapOf(h: { wish: Map<string, number>; coming: Map<string, number> }): Map<string, HypeHit> {
  const out = new Map<string, HypeHit>();
  for (const id of new Set([...h.wish.keys(), ...h.coming.keys()])) {
    out.set(id, { wish: h.wish.get(id) ?? null, coming: h.coming.get(id) ?? null });
  }
  return out;
}

/**
 * 只读当前内存里的 Steam 榜单缓存：不联网、不等待，无缓存或已过期（6 小时）返回 undefined。
 * 本地预览接口用它——一次页面请求不能被 Steam 抓取卡住；undefined 时 buildPools 会退回
 * facts 里的榜单片段（与榜单没拉到时的旧行为一致）。
 */
export function hypeCached(): Map<string, HypeHit> | undefined {
  if (!hypeCache || Date.now() - hypeCache.at >= 6 * 3_600_000) return undefined;
  return hypeMapOf(hypeCache);
}

/** 拼进 facts 的片段（池子按这两个短语回读名次）。 */
export function hypeSegments(h: HypeHit | null): string[] {
  const out: string[] = [];
  if (h?.wish) out.push(`Steam 愿望单第 ${h.wish} 名`);
  if (h?.coming) out.push(`Steam 热门即将推出第 ${h.coming} 名`);
  return out;
}

/** facts 里已有的 Steam 榜单片段（重刷时先剥掉旧的再写新的，免得名次叠成三四个）。 */
export const HYPE_SEG = /Steam (?:愿望单|热门即将推出)第 \d+ 名/;

/** 查一个游戏名，带库内缓存（14 天）。查不到也缓存，避免每天都去问一遍。 */
/** 只在标题里真出现过这个名字才去查，避免模型从摘要里抽个词就拉起一次查询。 */
export function mentionedInTitle(name: string, title: string): boolean {
  const n = norm(name);
  if (!n) return false;
  return norm(title).includes(n);
}

/**
 * 从文章里抠出英文作品名去 Steam 搜。
 *
 * 为什么需要：「杀戮尖塔2」在 Steam 上叫「Slay the Spire 2」，商店页没有中文名，
 * 拿中文去搜永远是 0 条。但文章正文里往往直接写着英文名——那就用文章自己的字去查，
 * 并且要求搜到的名字**在正文里原样出现过**，这样不会认错人。
 */
async function searchByContext(context: string): Promise<{ appid: string; name: string } | null> {
  const text = norm(context);
  if (!text) return null;
  // 抠出连续的拉丁片段（书名号、竖线会被 norm 变成空格），取 2–4 个词、4–40 个字符的
  const runs = text.match(/[a-z][a-z0-9'’:!&.\-]*(?: [a-z0-9'’:!&.\-]+){0,5}/g) ?? [];
  // 一段连续英文里，作品名往往只是开头的两三个词（"slay the spire 2 beta patch notes"），
  // 所以每个片段再各取前 2/3/4 个词的短版本一起试。
  const expanded: string[] = [];
  for (const run of runs) {
    const words = run.trim().split(' ').filter(Boolean);
    for (const n of [4, 3, 2]) {
      if (words.length >= n) expanded.push(words.slice(0, n).join(' '));
    }
    expanded.push(run.trim());
  }
  const cands = [...new Set(expanded.filter((x) => x.length >= 4 && x.length <= 40))].slice(0, 6);
  for (const cand of cands) {
    const hits = await searchRaw(cand);
    for (const h of hits.slice(0, 5)) {
      const n = norm(h.name);
      // 只认「正文里原样出现过」的结果
      if (n.length >= 4 && text.includes(n) && !DERIVATIVE.test(h.name)) return h;
    }
  }
  return null;
}

// --- 名字匹配三级兜底：模型猜英文名 → 中英双语搜 → 模型单选 ---
//
// 为什么需要：Steam 搜索是**字面匹配**。媒体写「杀戮尖塔2」，商店里叫 Slay the Spire 2
// 且页面没有中文名，中文搜永远 0 条；「我带过最差的一届」差一个「的」也 0 条。
// 前两级（多候选切片、正文抽词）能捞回一部分，剩下约 2 成只能靠模型。

interface AliasRow {
  appid: string | null;
  matched: string | null;
  at: string | null;
}

const ALIAS_HIT_DAYS = 30;
const ALIAS_MISS_DAYS = 7;

/** 读缓存：命中返回命中项，确认过「查不到」返回 null，没缓存过返回 undefined。 */
function readAlias(name: string): { appid: string; name: string } | null | undefined {
  // 先按查询名找，再按「匹配到的商店名」反查：媒体常用中文名，而别名缓存里存的是
  // 「英文名 → 中文商店名」这条映射，反查能把这份结论免费复用一次。
  const row =
    q<AliasRow>('SELECT appid, matched, at FROM alias_cache WHERE name = ?', name)[0] ??
    q<AliasRow>('SELECT appid, matched, at FROM alias_cache WHERE matched = ? AND appid IS NOT NULL ORDER BY at DESC LIMIT 1', name)[0];
  if (!row || !row.at) return undefined;
  const days = row.appid ? ALIAS_HIT_DAYS : ALIAS_MISS_DAYS;
  if (Date.now() - new Date(row.at).getTime() > days * 86_400_000) return undefined;
  return row.appid ? { appid: row.appid, name: row.matched ?? name } : null;
}

function writeAlias(name: string, hit: { appid: string; name: string } | null, source: string): void {
  try {
    q(
      `INSERT INTO alias_cache (name, appid, matched, source, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET appid = excluded.appid, matched = excluded.matched,
         source = excluded.source, at = excluded.at`,
      name,
      hit?.appid ?? null,
      hit?.name ?? null,
      source,
      nowIso()
    );
  } catch {
    /* 缓存失败不影响主流程 */
  }
}

let fallbackUsed = 0;

/** 模型兜底：猜英文名 → 双语搜索 → 在候选里单选。任何失败返回 null，不抛。 */
async function searchByModel(name: string, context?: string): Promise<{ appid: string; name: string } | null> {
  const cfg = llmConfig();
  if (!cfg.apiKey || fallbackUsed >= STEAM_FALLBACK_MAX) return null;
  const snippet = (context ?? '').slice(0, 600);
  fallbackUsed++;

  let aliases: string[] = [];
  try {
    const guess = await chatJson<{ aliases?: unknown }>(
      [
        `中文游戏名：「${name}」`,
        snippet ? `相关正文：${snippet}` : '',
        '',
        '任务：给出这款游戏在 Steam 上最可能使用的英文名（或官方英文别名），最多 3 个，按可能性排序。',
        '重要：如果上面的正文里已经出现了这款游戏的拉丁字母原名或副标题，优先原样抄出来，不要自己翻译。',
        '例：「杀戮尖塔2」→ Slay the Spire 2；「仁王3」→ Nioh 3；「绝地潜兵2」→ HELLDIVERS 2。',
        '只输出 JSON：{"aliases":["..."]}。完全不确定就返回空数组，绝对不要编造。',
      ]
        .filter(Boolean)
        .join('\n'),
      {
        system: '你是 Steam 商店检索助手，只输出 JSON。',
        model: cfg.cheapModel || undefined,
        maxTokens: 200,
        temperature: 0.1,
      }
    );
    aliases = (Array.isArray(guess?.aliases) ? guess!.aliases : [])
      .map((x) => String(x ?? '').trim())
      .filter((x) => x.length >= 3 && x.length <= 80)
      .slice(0, 3);
  } catch (e) {
    log(`[steam] 模型猜名失败（${name}）：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (!aliases.length) {
    writeAlias(name, null, 'model-alias');
    return null;
  }

  // 中英双语各搜一遍，合并去重（最多 5 个候选）
  const seen = new Map<string, string>();
  for (const term of [...aliases, name]) {
    for (const lang of ['schinese', 'english'] as const) {
      if (seen.size >= 5) break;
      const hits = await searchRaw(term, lang);
      for (const h of hits) {
        if (seen.size >= 5) break;
        if (!seen.has(h.appid)) seen.set(h.appid, h.name);
      }
    }
  }
  const cands = [...seen].slice(0, 5);
  if (!cands.length) {
    writeAlias(name, null, 'model-alias');
    return null;
  }

  try {
    const pick = await chatJson<{ appid?: unknown; confidence?: unknown }>(
      [
        `中文游戏名：「${name}」`,
        snippet ? `相关正文：${snippet}` : '',
        '',
        '下面是 Steam 商店搜索返回的候选，请判断哪个才是同一款游戏：',
        ...cands.map(([id, n]) => `- appid=${id}｜${n}`),
        '',
        '只输出 JSON：{"appid":"<选中的 appid>","confidence":0到1的小数}；都不是同一款就输出 {"appid":null,"confidence":0}。',
        'confidence 表示「确定是同一款游戏」的把握。名字太泛（如 Survivors、BEAST）而候选只是名字相似时，必须给低分。',
      ]
        .filter(Boolean)
        .join('\n'),
      {
        system: '你是游戏名匹配助手，宁可返回 null 也不要认错。只输出 JSON。',
        model: cfg.cheapModel || undefined,
        maxTokens: 120,
        temperature: 0,
      }
    );
    const picked = String(pick?.appid ?? '').trim();
    const conf = Number(pick?.confidence ?? 0);
    // 名字越泛越容易认错：`Survivors` 被匹配到 `Bedtime Survivors`、`BEAST` 被匹配到
    // `Bullet Beast` 都是这么来的。所以低置信度一律不采纳，宁可查不到。
    // 名字越泛越容易认错（`Survivors`→`Bedtime Survivors`、`BEAST`→`Bullet Beast`），
    // 所以短而泛的拉丁名要求更高置信度；正文里带出来的具体名字可以松一点。
    const need = /^[A-Za-z0-9 '&:.-]{1,10}$/.test(name) ? 0.8 : 0.65;
    if (process.env.STEAM_DEBUG === '1') log(`[steam] 兜底 ${name} → 选中 ${picked} conf=${conf} 门槛=${need}`);
    const hit = Number.isFinite(conf) && conf >= need ? cands.find(([id]) => id === picked) : undefined;
    writeAlias(name, hit ? { appid: hit[0], name: hit[1] } : null, 'model-pick');
    return hit ? { appid: hit[0], name: hit[1] } : null;
  } catch (e) {
    log(`[steam] 模型确认失败（${name}）：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

export async function lookupGame(
  name: string,
  opts: { fresh?: boolean; context?: string; appid?: string | null } = {}
): Promise<SteamFacts> {
  // 链接里已经带着 appid 的，直接按 appid 查商店页——不走名字搜索，更不花模型调用。
  // 这条通道零误判：同名游戏、国区改名、英文名对不上中文名，全都不再影响结果。
  const forced =
    typeof opts.appid === 'string' && /^\d+$/.test(opts.appid.trim()) ? opts.appid.trim() : null;
  const cached = q<{ steam_appid: string | null; meta_json: string | null; last_at: string | null }>(
    'SELECT steam_appid, meta_json, last_at FROM games WHERE name = ?',
    name
  )[0];
  // 只缓存「查到了」的结果。查不到的要每次重试——名字匹配规则会改，
  // 中文名/副标题对不上是常态，把失败也缓存 14 天等于把错判固化了。
  // 带 appid 进来的，只有缓存里的 appid 和它一致才能复用（别名缓存里可能是另一个版本）。
  if (cached && !opts.fresh && cached.last_at && cached.steam_appid && (!forced || cached.steam_appid === forced)) {
    const age = Date.now() - new Date(cached.last_at).getTime();
    if (age < CACHE_DAYS * 86_400_000) {
      const meta = cached.meta_json ? (JSON.parse(cached.meta_json) as SteamFacts) : null;
      // meta 可能是「当时没查到」的结论（appid 为空），而 games.steam_appid 后来被补上了。
      // 这种过期结论不能直接复用，否则 facts 会一直停在「Steam 未检索到」。
      if (meta && meta.appid && (!forced || meta.appid === forced)) return meta;
    }
  }

  const now = new Date().toISOString();
  let hit: { appid: string; name: string } | null = forced ? { appid: forced, name } : await searchApp(name);
  if (!hit && opts.context) hit = await searchByContext(opts.context);
  if (!hit && !opts.fresh) {
    // 先看别名缓存（30 天命中 / 7 天确认失败），再考虑花模型调用。
    // fresh 是「重新推一遍」的意思，连缓存也不该信，否则改规则后验不出来。
    const cachedAlias = readAlias(name);
    if (cachedAlias) hit = cachedAlias;
    else if (cachedAlias === undefined) hit = await searchByModel(name, opts.context);
  } else if (!hit) {
    hit = await searchByModel(name, opts.context);
  }
  const details = hit ? await appDetails(hit.appid) : null;
  // storeName 只是给 matched 用的，不写进 SteamFacts（否则会跟着 meta_json 进库）
  const { storeName: pickedName, ...rest } = details ?? ({} as DetailsOut);
  const facts: SteamFacts = hit && details
    ? {
        query: name,
        // 按链接查回来时用商店页显示名，这样「Usagi Shima」会记成国区名《兔兔岛》
        matched: (forced && pickedName) || hit.name,
        appid: hit.appid,
        ...rest,
        fetchedAt: now,
      }
    : { query: name, matched: null, appid: null, releaseDate: null, comingSoon: false, reviews: null, priceYuan: null, fetchedAt: now };

  q(
    `INSERT INTO games (name, name_cn, stage, steam_appid, first_at, last_at, mentions, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(name) DO UPDATE SET
       stage = excluded.stage, steam_appid = excluded.steam_appid, last_at = excluded.last_at,
       mentions = games.mentions + 1, meta_json = excluded.meta_json`,
    name,
    facts.matched,
    stageOf(facts),
    facts.appid,
    now,
    now,
    JSON.stringify(facts)
  );
  return facts;
}

export type Stage = 'coming' | 'launch' | 'new' | 'recent' | 'old' | 'unknown';

export function stageOf(f: SteamFacts): Stage {
  if (!f.appid) return 'unknown';
  if (f.comingSoon || !f.releaseDate) return f.comingSoon ? 'coming' : 'unknown';
  const days = ageDays(f);
  if (days === null || days < 0) return 'unknown';
  if (days <= 14) return 'launch';
  if (days <= 90) return 'new';
  if (days <= 365) return 'recent';
  return 'old';
}

export function ageDays(f: SteamFacts): number | null {
  if (!f.releaseDate) return null;
  const t = new Date(f.releaseDate).getTime();
  if (Number.isNaN(t)) return null;
  return Math.floor((Date.now() - t) / 86_400_000);
}

/** 塞进打分提示词的素材：只放事实，不下结论（结论交给模型）。 */
export function factsLine(f: SteamFacts): string {
  if (!f.appid) return '外部事实：Steam 未检索到该作品（可能未上架或名字对不上）。';
  const bits: string[] = [];
  bits.push(`Steam 页面为《${f.matched ?? f.query}》`);
  const age = ageDays(f);
  if (f.comingSoon) {
    bits.push('状态：尚未发售（页面显示即将推出）');
  } else if (!f.releaseDate || age === null) {
    // 缺发售日不等于未发售（抢先体验、商店页没写日期、日期解析失败都可能）。
    bits.push('状态：发售日期未知（页面未标注）');
  } else {
    const d = new Date(f.releaseDate);
    const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    bits.push(`发售日 ${iso}（已上线 ${age} 天）`);
  }
  bits.push(f.reviews === null ? '累计评价数：无（可能刚上架或无人评价）' : `累计评价数 ${f.reviews}`);
  if (typeof f.positive === 'number' && typeof f.negative === 'number' && f.positive + f.negative > 0) {
    const rate = Math.round((f.positive / (f.positive + f.negative)) * 1000) / 10;
    bits.push(`好评率约 ${rate}%（${f.positive + f.negative} 条评价）`);
  }
  if (typeof f.players === 'number' && f.players > 0) bits.push(`当前在线约 ${f.players}`);
  if (f.owners) bits.push(`SteamSpy 估算销量 ${f.owners}`);
  if (f.topRank) bits.push(`Steam 最热游玩榜第 ${f.topRank.rank}（峰值 ${Math.round(f.topRank.peak / 1000)}k）`);
  if (f.priceYuan !== null) bits.push(`国区售价约 ${f.priceYuan} 元`);
  return `外部事实（非文章内容，来自 Steam）：${bits.join('；')}。`;
}

/** 给已有分数的条目补查（用于老数据）。 */
export async function resolveForPending(radar: 'game', limit = 200): Promise<number> {
  const rows = q<{ game_name: string | null; title: string }>(
    `SELECT DISTINCT p.game_name, i.title
     FROM prescreen p
     JOIN items i ON i.id = p.item_id
     LEFT JOIN scores sc ON sc.item_id = i.id AND sc.radar = 'game'
     WHERE p.radar = 'game' AND p.game_name IS NOT NULL AND p.game_name <> ''
     LIMIT ?`,
    limit
  );
  let n = 0;
  for (const r of rows) {
    if (!r.game_name || !mentionedInTitle(r.game_name, r.title)) continue;
    try {
      await lookupGame(r.game_name);
      n++;
    } catch (e) {
      log(`[steam] 查询失败 ${r.game_name}：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  void radar;
  return n;
}

/**
 * 盯盘：把库里已经有 appid 的作品，每天重新查一次商店状态，挑出「状态变了」的。
 *
 * 解决的是 Steam 榜单抓不到的那类事件——官宣定档、改了发售日、从「即将推出」
 * 变成「已发售」、开测。这类消息在 Steam 榜单上根本不是一条「新作品」，
 * 但对我们（要不要去谈）恰恰是最有价值的时点。
 */
export interface GameWatch {
  name: string;
  appid: string;
  kind: '定档' | '改期' | '发售' | '跳票';
  before: string | null;
  after: string | null;
}

function releaseLabel(f: SteamFacts): string | null {
  if (f.comingSoon) return f.releaseDate ? `预计 ${f.releaseDate.slice(0, 10)}` : '日期未定';
  if (f.releaseDate) return `已发售 ${f.releaseDate.slice(0, 10)}`;
  return null;
}

export async function watchGames(opts: { days?: number; limit?: number } = {}): Promise<{
  checked: number;
  changed: GameWatch[];
}> {
  const days = opts.days ?? 90;
  const limit = opts.limit ?? 80;
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = q<{ name: string; steam_appid: string; meta_json: string | null }>(
    `SELECT name, steam_appid, meta_json FROM games
     WHERE steam_appid IS NOT NULL AND last_at >= ?
     ORDER BY last_at DESC LIMIT ?`,
    since,
    limit
  );

  const changed: GameWatch[] = [];
  for (const row of rows) {
    let before: SteamFacts | null = null;
    try {
      before = row.meta_json ? (JSON.parse(row.meta_json) as SteamFacts) : null;
    } catch {
      before = null;
    }
    const after = await appDetails(row.steam_appid);
    if (!after.releaseDate && !after.comingSoon) continue;

    let kind: GameWatch['kind'] | null = null;
    if (before) {
      const wasComing = before.comingSoon;
      const wasDate = before.releaseDate?.slice(0, 10) ?? null;
      const nowDate = after.releaseDate?.slice(0, 10) ?? null;
      // 只有「两个日期都在、并且不一样」才算改期。老快照里没有 releaseDate 的，
      // 第一次补全不算变化——否则一次跑能刷出八十条假的「改期」。
      if (wasComing && !after.comingSoon && nowDate) kind = '发售';
      else if (wasComing && after.comingSoon && !wasDate && nowDate) kind = '定档';
      else if (wasComing && after.comingSoon && wasDate && !nowDate) kind = '跳票';
      else if (wasComing && after.comingSoon && wasDate && nowDate && wasDate !== nowDate) kind = '定档';
      else if (
        !wasComing &&
        wasDate &&
        nowDate &&
        wasDate !== nowDate &&
        // 日期差 ≤1 天不算改期：这是「日历日期按本地零点 vs UTC 零点」的历史差异，
        // 修时区那次一次性刷出过 85 条假的改期。
        Math.abs(new Date(nowDate).getTime() - new Date(wasDate).getTime()) > 36 * 3_600_000
      )
        kind = '改期';
    }

    if (kind) {
      changed.push({ name: row.name, appid: row.steam_appid, kind, before: releaseLabel(before ?? ({} as SteamFacts)), after: releaseLabel(after) });
    }

    // 状态写回缓存，下次比较用的是这一次的快照
    q(
      `INSERT INTO games (name, name_cn, stage, steam_appid, first_at, last_at, mentions, meta_json)
       VALUES (?,?,?,?,?,?,1,?)
       ON CONFLICT(name) DO UPDATE SET stage=excluded.stage, steam_appid=excluded.steam_appid,
         meta_json=excluded.meta_json, last_at=excluded.last_at`,
      row.name,
      row.name,
      stageOf(after),
      row.steam_appid,
      nowIso(),
      nowIso(),
      JSON.stringify(after)
    );
  }
  return { checked: rows.length, changed };
}
