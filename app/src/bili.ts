/**
 * B 站站内热度：给「重点游戏」和「选题」补一个平台侧的量级参考——这游戏在 B 站到底有没有人拍、拍的人多不多。
 *
 * 为什么需要：模型只读得到文章正文。一篇稿子说「某作口碑崩了」和说「某作口碑崩了，但站内二创已经爆了」，
 * 在它眼里长得一样；可对编辑来说这差着一整个选题判断——前者可以直接绕过，后者是现成的流量窗口。
 * 所以要把「站内搜索该关键词后头部视频的播放量」查出来，塞进打分输入。
 *
 * 只做三件事：拿游客 cookie → 拿 wbi 签名密钥（30 分钟缓存）→ 签名后调站内搜索。
 * 任何一步失败都返回 null，调用方按「无数据」处理；本模块不抛异常、日志里也不打印 cookie/token。
 */
import { createHash } from 'node:crypto';
import { BILI_RECENT_DAYS } from './config.ts';

export interface BiliHit {
  title: string;
  plays: number;
  url: string;
  author: string;
}

export interface BiliHeat {
  /** 头部 limit 条的播放量之和（文案引用用） */
  totalPlays: number;
  top: BiliHit[];
  /** 近 days 天里对得上关键词的视频条数——「有多少人在拍」 */
  vids: number;
  /** 时间窗天数 */
  days: number;
  /** 这些视频播放量的中位数——「拍的东西有没有人看」 */
  medianPlays: number;
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const SPI_URL = 'https://api.bilibili.com/x/frontend/finger/spi';
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav';
const SEARCH_URL = 'https://api.bilibili.com/x/web-interface/wbi/search/type';

/** 同域礼貌间隔：两次请求至少隔 800ms，宁可慢一点也别被风控。 */
const GAP_MS = 800;
/** 单次请求超时 15 秒，失败重试 1 次。 */
const TIMEOUT_MS = 15_000;
const RETRIES = 1;
/** wbi 密钥有效期：官方每天轮换，这里按 30 分钟刷新一次足够稳。 */
const WBI_TTL_MS = 30 * 60 * 1000;
/** 单页取 20 条，够算头部热度了。 */
const PAGE_SIZE = 20;
/** wbi 混淆表，官方前端硬编码的那张，照抄即可。 */
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52,
];

/** 游客 cookie：长期复用；真失效了由 -352 分支重新取密钥兜底。 */
let cookieCache: string | null = null;
let cookieInflight: Promise<string | null> | null = null;
/** wbi 混淆后的密钥（32 位），带取到的时间戳。 */
let wbiCache: { mixin: string; at: number } | null = null;
let wbiInflight: Promise<string | null> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 同域串行 + 固定间隔（和 fetch.ts 的 polite 一个思路，这里独立实现是为了不受全局抓取配置影响）。 */
let gate: Promise<void> = Promise.resolve();
let lastAt = 0;

async function polite(): Promise<void> {
  const next = gate.then(async () => {
    const gap = Date.now() - lastAt;
    if (gap < GAP_MS) await sleep(GAP_MS - gap);
    lastAt = Date.now();
  });
  gate = next.catch(() => undefined);
  await next;
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * 统一请求入口：浏览器头 + 超时 + 重试 1 次，返回解析后的 JSON 对象。
 * 拿不到可解析的 JSON 就当这次失败，交给上面的重试或调用方按「无数据」处理。
 */
async function api(url: string, cookie: string | null): Promise<Record<string, unknown> | null> {
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Referer: REFERER,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookie) headers.Cookie = cookie;

  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    await polite();
    try {
      const res = await fetch(url, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      // 接口的失败码（-352/-403 等）多半还是 HTTP 200，所以不看 res.ok，能解析出对象就交上层判断。
      const json = obj(JSON.parse(text) as unknown);
      if (json) return json;
    } catch {
      /* 网络异常/超时/非 JSON 正文：下面退避重试 */
    }
    if (attempt < RETRIES) await sleep(600 * (attempt + 1));
  }
  return null;
}

/** 取游客 cookie（buvid3/buvid4）。并发调用共享同一次请求。 */
async function getCookie(force = false): Promise<string | null> {
  if (!force && cookieCache) return cookieCache;
  if (!cookieInflight) {
    cookieInflight = (async () => {
      const j = await api(SPI_URL, null);
      const d = obj(j?.data);
      const b3 = str(d?.b_3);
      const b4 = str(d?.b_4);
      if (!b3) return null;
      return `buvid3=${b3}; buvid4=${b4}`;
    })().finally(() => {
      cookieInflight = null;
    });
  }
  const c = await cookieInflight;
  if (c) cookieCache = c;
  return c;
}

/** 从 wbi_img 的 URL 里取文件名（去掉目录和扩展名）。 */
function fileStem(url: string): string {
  const base = (url.split('?')[0].split('/').pop() ?? '').trim();
  return base.replace(/\.[^.]+$/, '');
}

/** 按官方混淆表重排 raw 并截前 32 位，得到最终参与签名的 mixin。 */
function mixinOf(raw: string): string {
  return MIXIN.map((i) => raw[i] ?? '')
    .join('')
    .slice(0, 32);
}

/** 取 wbi 密钥，30 分钟内复用；签名失败时用 force 强刷一次。 */
async function getMixin(cookie: string, force = false): Promise<string | null> {
  if (!force && wbiCache && Date.now() - wbiCache.at < WBI_TTL_MS) return wbiCache.mixin;
  if (force) wbiCache = null;
  if (!wbiInflight) {
    wbiInflight = (async () => {
      const j = await api(NAV_URL, cookie);
      const wbi = obj(obj(j?.data)?.wbi_img);
      const raw = fileStem(str(wbi?.img_url)) + fileStem(str(wbi?.sub_url));
      if (raw.length < 64) return null;
      return mixinOf(raw);
    })().finally(() => {
      wbiInflight = null;
    });
  }
  const m = await wbiInflight;
  if (m) wbiCache = { mixin: m, at: Date.now() };
  return m;
}

/** 按 key 字母序拼 query，md5(query + mixin) 作 w_rid 追加到末尾。 */
function signedQuery(params: Record<string, string | number>, mixin: string): string {
  const query = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  const wRid = createHash('md5').update(query + mixin).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

interface RawItem {
  mid?: unknown;
  play?: unknown;
  pic?: unknown;
  title?: unknown;
  bvid?: unknown;
  author?: unknown;
  tag?: unknown;
  pubdate?: unknown;
  duration?: unknown;
  description?: unknown;
  review?: unknown;
}

/** 调一次站内搜索。code 原样带回去，由上层决定要不要刷密钥重试。 */
async function searchRaw(
  keyword: string,
  cookie: string,
  mixin: string,
  extra: Record<string, string | number> = {}
): Promise<{ code: number; list: RawItem[] } | null> {
  const params: Record<string, string | number> = {
    keyword,
    page: 1,
    page_size: PAGE_SIZE,
    search_type: 'video',
    wts: Math.floor(Date.now() / 1000),
    ...extra,
  };
  const j = await api(`${SEARCH_URL}?${signedQuery(params, mixin)}`, cookie);
  if (!j) return null;
  const code = typeof j.code === 'number' ? j.code : -1;
  const result = obj(j.data)?.result;
  const list = Array.isArray(result) ? (result as RawItem[]) : [];
  return { code, list };
}

/** 站内封面 URL 归一：补协议、去掉 B 站 CDN 的 @ 尺寸后缀（保留原图）。 */
function normalizePic(raw: string): string {
  const u = raw.trim();
  if (!u) return '';
  const withProto = u.startsWith('//') ? `https:${u}` : u.replace(/^http:\/\//, 'https://');
  return withProto.split('@')[0];
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** 标题里带 <em class="keyword"> 高亮和 &quot; 之类的实体，展示前统一剥干净。 */
function cleanText(s: string): string {
  return s
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent: string) => {
      const key = ent.toLowerCase();
      if (key in ENTITIES) return ENTITIES[key];
      const hex = key.startsWith('#x');
      const dec = key.startsWith('#') && !hex;
      if (!hex && !dec) return m;
      const n = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return m;
      return String.fromCodePoint(n);
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 相关度核对：站内搜索会「兜底」——查一个压根不存在的名字，它也能凑出 20 条别的游戏（按分词糊出来的）。
 * 不拦的话，一个没人提过的游戏会被算出一百多万播放，直接把打分带沟里。所以取关键词里最有辨识度的
 * 那一段（最长的字母/数字/汉字串），要求它出现在标题、作者或标签里；对不上的一律不算（和 steam.ts 的
 * looksSame 是同一个思路，只不过那边核 app 名，这边核视频标题）。
 */
/**
 * 把带音标的拉丁字母折成 ASCII：`Prší` → `prsi`、`Pokémon` → `pokemon`。
 * 不折的话 `Prší` 只能切出 `pr` 两个字母当锚点，而 `pr` 几乎出现在任何标题里，
 * 等于这道相关性检查形同虚设——一条《[小游戏]抓内鬼-2》就这样被算成了它的播放量。
 */
function foldLatin(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** 英文名里的冠词/介词：它们不承载识别信息，不能当锚点。 */
const STOP_LATIN = new Set([
  'the', 'of', 'and', 'in', 'a', 'an', 'to', 'for', 'at', 'on', 'by', 'with', 'from', 'vs', 'x', 'its', 'it',
]);

function keywordAnchor(keyword: string): string {
  const tokens = (foldLatin(keyword).toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fa5]+/g) ?? []).filter((t) =>
    // 拉丁词至少 3 个字母才有区分度（`pr`/`od`/`ae` 这种当锚点只会误伤）；
    // 中文两个字就是完整词（《蛋仔》《原神》），门槛保持 2。
    /^[a-z0-9]+$/.test(t) ? t.length >= 3 : t.length >= 2
  );
  let best = '';
  for (const t of tokens) if (t.length > best.length) best = t;
  return best;
}

/**
 * 一个游戏名到底要视频标题命中什么，才算「在说这款游戏」。
 *
 * 老做法只取「最长的那个词」当锚点：`Ricochet: Moonlit Gardens` 于是只查 `moonlit`…
 * 实际上更糟，`Legend Dary` 只查 `legend`、`Ricochet` 只查 `ricochet`，
 * 于是一堆同名音乐、歌单、MV 全被算成它的播放量。
 *
 * 新规则：
 *   - 英文名有 ≥2 个有效词 → 前两个有效词必须**同时**出现（或整串连写出现）。
 *     `Legend Dary` 要 legend + dary，`Ricochet: Moonlit Gardens` 要 ricochet + moonlit。
 *   - 只有一个有效词（英文单名 / 中文名）→ 沿用「最长词包含」。
 *   - 中文名的顿号/冒号副标题不拆：`全军出鸡：鸡械绿洲自走棋` 命中任一段都算，
 *     否则 B 站上大量只用主标题的视频会被误杀。
 */
export function matchAnchors(keyword: string): string[] {
  const tokens = (foldLatin(keyword).toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fa5]+/g) ?? []).filter((t) =>
    /^[a-z0-9]+$/.test(t) ? t.length >= 3 && !STOP_LATIN.has(t) : t.length >= 2
  );
  const latin = tokens.filter((t) => /^[a-z0-9]+$/.test(t));
  const cjk = tokens.filter((t) => /[\u4e00-\u9fa5]/.test(t));
  // 英文多词名：只取前两个有效词（第三个往后多是副标题，要求全中会把正常视频挡掉）
  if (latin.length >= 2) return [latin[0], latin[1]];
  // 中文名带冒号/顿号副标题（`全军出鸡：鸡械绿洲自走棋`）：几段都算，命中任一段即可
  if (cjk.length >= 2) return cjk;
  const best = keywordAnchor(keyword);
  return best ? [best] : [];
}

/**
 * 视频的「标题 + 标签 + 作者」是否真的在说这款游戏。
 *
 * 多锚点的组合方式按名字类型分：
 *   - 纯中文多段（`全军出鸡：鸡械绿洲自走棋`）→ 命中任一段即可（OR）。
 *     B 站上大量视频只用主标题，要求两段全中会误杀。
 *   - 纯英文多词（`Legend Dary`）→ 必须全中（AND），或整串连写的写法。
 *     这正是「legend 二字命中一首歌」的治理点。
 *   - 中英混合（`Hela：鼠鼠奇旅`）→ 也必须全中，光有 hela 说明不了什么。
 */
export function titleMatches(anchors: string[], text: string): boolean {
  if (!anchors.length) return true; // 名字太短没法判断，不拦
  const hay = normText(text);
  const cjkOnly = anchors.every((a) => /[\u4e00-\u9fa5]/.test(a));
  if (anchors.length === 1) return hay.includes(anchors[0]);
  if (cjkOnly) return anchors.some((a) => hay.includes(a));
  if (anchors.every((a) => hay.includes(a))) return true;
  // 允许整串连写：`MoonlitGardens` / `legenddary`
  return hay.includes(normText(anchors.join('')));
}

/** 压成只含字母/数字/汉字的小写串，方便做包含判断（也顺手抹掉标点差异）。 */
function normText(s: string): string {
  return foldLatin(s).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

/** 播放数可能给数字也可能给字符串，统一转 Number，非数字当 0。 */
function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

/** 中位数（偶数个取中间两个的均值）。空数组返回 0。 */
export function median(nums: number[]): number {
  if (!nums.length) return 0;
  const a = [...nums].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/**
 * 查一个关键词在 B 站近 N 天的热度。
 *
 * 为什么只看近期：站内搜索的播放量是**历史累积**——GTA6、火焰纹章这种老牌大作，
 * 头部视频是几年攒下来的 1700 万播放，跟「今天有没有人在讨论」毫无关系。
 * 加上时间窗之后，「近 14 天有几条 + 这些视频播放中位数」才反映当下热度。
 *
 * 返回三样东西：
 * - vids：近 N 天里对得上关键词的视频条数（有多少人在拍）
 * - medianPlays：这些视频播放量的中位数（拍的人多不多人看）
 * - top：播放量最高的几条（给文案引用）
 *
 * 网络失败/被风控返回 null；搜到了但一条都不对得上，返回 0 值对象（热度确实为零）。
 * 任何情况都不给调用方抛异常。
 */
export async function searchPlays(
  keyword: string,
  opts: { limit?: number; days?: number; tids?: number | null } = {}
): Promise<BiliHeat | null> {
  const base = (keyword ?? '').trim();
  if (!base) return null;
  // 短名/纯拉丁名（「仁王3」「Dusk」）在 B 站是灾难：搜出来一半是实况、一半是同名视频。
  // 拼上「游戏」两个字把语义钉住，能显著减少跑偏的头部结果。
  const shortName = base.length <= 4 || /^[\x00-\x7F\s]+$/.test(base);
  const kw = shortName ? `${base} 游戏` : base;
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 5) || 5, 1), PAGE_SIZE);
  const days = Math.min(Math.max(Math.trunc(opts?.days ?? BILI_RECENT_DAYS) || BILI_RECENT_DAYS, 1), 30);

  try {
    const cookie = await getCookie();
    if (!cookie) return null;

    let mixin = await getMixin(cookie);
    if (!mixin) return null;

    const now = Math.floor(Date.now() / 1000);
    const begin = now - days * 86_400;
    // order=click + 时间窗：拿「近 N 天最热的 20 条」。窗口内没内容时 B 站返回 0 条，
    // 这正是我们要的语义——没有近期讨论就是没有热度，不用老视频补位。
    //
    // tids=4（游戏区）默认开：这是作品雷达的热度口径，「这游戏在国内有多少人在看」，
    // 生活区的整活/开箱不算。选题雷达走的是 searchHot，仍是全站——那边要的正是整活。
    const tids = opts?.tids === null ? null : (opts?.tids ?? 4);
    const window: Record<string, string | number> = {
      order: 'click',
      pubtime_begin_s: begin,
      pubtime_end_s: now,
      ...(tids ? { tids } : {}),
    };

    let res = await searchRaw(kw, cookie, mixin, window);
    // -352/-403 是 wbi 校验没过（密钥过期或被风控）：重取一次密钥，再试一次。
    if (res && (res.code === -352 || res.code === -403)) {
      mixin = await getMixin(cookie, true);
      if (!mixin) return null;
      res = await searchRaw(kw, cookie, mixin, window);
    }
    if (!res || res.code !== 0) return null;

    const hits: BiliHit[] = [];
    // 相关性锚点用原名，不含补上去的「游戏」——否则会把标题里没写「游戏」的视频全过滤掉。
    const anchors = matchAnchors(base);
    for (const it of res.list) {
      const bvid = str(it.bvid).trim();
      if (!bvid) continue;
      const pub = toNum(it.pubdate);
      // 接口偶尔会忽略时间窗（返回老视频），这里再兜一道
      if (pub > 0 && pub < begin) continue;
      const title = cleanText(str(it.title));
      const author = cleanText(str(it.author));
      const tag = cleanText(str(it.tag));
      // 关键词太短（比如单字）时没法判断，就别拦了；否则必须对得上才计入
      if (!titleMatches(anchors, `${title} ${tag} ${author}`)) continue;
      hits.push({
        title,
        plays: toNum(it.play),
        url: `https://www.bilibili.com/video/${bvid}`,
        author,
      });
    }

    // 接口按相关度排序，热度要按播放量重排后取头部。
    hits.sort((a, b) => b.plays - a.plays);
    const top = hits.slice(0, limit);
    return {
      totalPlays: top.reduce((sum, h) => sum + h.plays, 0),
      top,
      vids: hits.length,
      days,
      medianPlays: median(hits.map((h) => h.plays)),
    };
  } catch {
    /* 任何意外都不外抛，调用方按「无数据」处理 */
    return null;
  }
}

export interface BiliVideo {
  bvid: string;
  /** 投稿 UP 主 mid，搜索接口会带，空间接口没有（按 mid 查的不用它） */
  mid?: string;
  title: string;
  url: string;
  author: string;
  plays: number;
  comments: number;
  tag: string;
  description: string;
  publishedAt: string | null;
  durationSec: number;
  /** 封面图（站内搜索结果与热门都带 pic）。B 站给的是 //i0.hdslb.com/...，统一补成 https。 */
  pic?: string;
}

/** 游戏分区名（tname）。B 站的 tid 4 下面按「手机游戏/单机游戏/网络游戏/电子竞技/桌游棋牌/音游/GMV」细分。 */
const GAME_TNAMES = new Set(['单机游戏', '手机游戏', '网络游戏', '电子竞技', '桌游棋牌', '音游', 'GMV']);

/** 一个 video 对象 → BiliVideo，字段缺失时给 0/空串，不抛。 */
function toVideo(v: Record<string, unknown>): BiliVideo | null {
  const bvid = str(v.bvid).trim();
  if (!bvid) return null;
  const stat = obj(v.stat) ?? {};
  const owner = obj(v.owner) ?? {};
  const pub = toNum(v.pubdate);
  const dur = toNum(v.duration);
  return {
    bvid,
    title: cleanText(str(v.title)),
    url: `https://www.bilibili.com/video/${bvid}`,
    author: cleanText(str(owner.name)),
    plays: toNum(stat.view),
    comments: toNum(stat.reply),
    tag: cleanText(str(v.tname)),
    description: cleanText(str(v.desc)).slice(0, 300),
    publishedAt: pub > 0 ? new Date(pub * 1000).toISOString() : null,
    durationSec: dur,
    pic: normalizePic(str(v.pic)),
  };
}

/**
 * B 站「游戏分区热门」。
 *
 * ⚠️ 为什么不用 `ranking/v2?rid=4`：那个接口 2026-12-02 复核仍然冻结在
 * 2025-03-28~2025-04-02 的快照（和 2026-10-23 那次一样），`ranking/region?rid=4`
 * 也是同一份死数据，直接抓会静默污染时效。
 *
 * 现行做法：取 wbi 签名的「全站热门」`popular?ps=50` 若干页（每页 50 条、实时），
 * 只留下 tname 属于游戏分区的条目。3 页约 150 条里能筛出 12–16 条游戏内容，
 * 是整活/二创/爆料/测评浓度最高的那批，且天然带播放与评论数。
 *
 * 任何失败返回 null，不抛异常。
 */
export async function gamePopular(opts: { pages?: number; limit?: number } = {}): Promise<BiliVideo[] | null> {
  const pages = Math.min(Math.max(Math.trunc(opts?.pages ?? 3) || 3, 1), 5);
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 30) || 30, 1), 120);
  try {
    const cookie = await getCookie();
    if (!cookie) return null;
    let mixin = await getMixin(cookie);
    if (!mixin) return null;

    const seen = new Map<string, BiliVideo>();
    for (let pn = 1; pn <= pages; pn++) {
      const params = { ps: 50, pn, wts: Math.floor(Date.now() / 1000) };
      let j = await api(`https://api.bilibili.com/x/web-interface/popular?${signedQuery(params, mixin)}`, cookie);
      if (j && (j.code === -352 || j.code === -403)) {
        mixin = (await getMixin(cookie, true)) ?? mixin;
        j = await api(`https://api.bilibili.com/x/web-interface/popular?${signedQuery(params, mixin)}`, cookie);
      }
      if (!j || j.code !== 0) continue;
      const list = obj(j.data)?.list;
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        const row = obj(raw);
        if (!row) continue;
        if (!GAME_TNAMES.has(str(row.tname))) continue;
        const v = toVideo(row);
        if (v && !seen.has(v.bvid)) seen.set(v.bvid, v);
      }
    }
    if (!seen.size) return null;
    const out = [...seen.values()].sort((a, b) => b.plays - a.plays);
    return out.slice(0, limit);
  } catch {
    return null;
  }
}

/** "12:34" / "1:02:03" → 秒。拿不到算 0。 */
function durationSec(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  const parts = s.split(':').map((x) => Number(x.replace(/[^\d]/g, '')));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/**
 * 按「播放量排序 + 时间窗」抓站内热门视频，用来发现选题母矿。
 *
 * 和 searchPlays 的区别：那边是给某个游戏名算热度，这边是拿一个宽泛关键词
 * （如「独立游戏」「游戏开发」）捞出这段时间内播放最高的若干条视频，
 * 直接当条目入账 —— 上周漏掉的「化学滴定」「游戏开发者太把数学当回事」
 * 这两条 A 级选题就属于这类：媒体没写，但 B 站几十万播放。
 *
 * 任何失败返回 null，不抛异常。
 */
export async function searchHot(
  keyword: string,
  opts: { days?: number; limit?: number; minDurationSec?: number; order?: 'click' | 'pubdate' } = {}
): Promise<BiliVideo[] | null> {
  const kw = (keyword ?? '').trim();
  if (!kw) return null;
  const days = Math.min(Math.max(Math.trunc(opts?.days ?? 3) || 3, 1), 30);
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 10) || 10, 1), PAGE_SIZE);
  const minDurationSec = Math.max(0, Math.trunc(opts?.minDurationSec ?? 0));
  const order = opts?.order === 'pubdate' ? 'pubdate' : 'click';

  try {
    const cookie = await getCookie();
    if (!cookie) return null;
    let mixin = await getMixin(cookie);
    if (!mixin) return null;

    const now = Math.floor(Date.now() / 1000);
    const window = {
      order,
      pubtime_begin_s: now - days * 86_400,
      pubtime_end_s: now,
    };

    let res = await searchRaw(kw, cookie, mixin, window);
    if (res && (res.code === -352 || res.code === -403)) {
      mixin = await getMixin(cookie, true);
      if (!mixin) return null;
      res = await searchRaw(kw, cookie, mixin, window);
    }
    if (!res || res.code !== 0) return null;

    const anchor = keywordAnchor(kw);
    const out: BiliVideo[] = [];
    for (const it of res.list) {
      const bvid = str(it.bvid).trim();
      if (!bvid) continue;
      const title = cleanText(str(it.title));
      const tag = cleanText(str(it.tag));
      const author = cleanText(str(it.author));
      // 宽泛词（游戏/单机）会带出一堆无关内容，仍要求关键词出现在标题/标签/UP 主里。
      // 但宽泛词本身信息量低，这里只在 anchors >= 2 字时才拦，避免把「游戏」类目整个挡掉。
      if (anchor.length >= 2 && !normText(`${title} ${tag} ${author}`).includes(anchor)) continue;

      const dur = durationSec(it.duration);
      if (minDurationSec && dur && dur < minDurationSec) continue;

      const pub = toNum(it.pubdate);
      out.push({
        bvid,
        mid: str(it.mid).trim() || undefined,
        title,
        url: `https://www.bilibili.com/video/${bvid}`,
        author,
        plays: toNum(it.play),
        comments: toNum(it.review),
        tag,
        description: cleanText(str(it.description)).slice(0, 300),
        publishedAt: pub > 0 ? new Date(pub * 1000).toISOString() : null,
        durationSec: dur,
        pic: normalizePic(str(it.pic)),
      });
    }

    out.sort((a, b) => b.plays - a.plays);
    return out.slice(0, limit);
  } catch {
    return null;
  }
}

/**
 * 某个 UP 主（mid）最近发布的视频。
 *
 * 为什么单独开一路：新游的官宣/实机经常由官方号先发，媒体的稿子要晚半天；
 * 运营要的是「官方原片」本身，所以按 UID 白名单直接捞最新投稿。
 * vlist 的字段和站内搜索不同（created/play/length），这里单独解析，不套 toVideo。
 * 任何失败返回 null，不抛异常。
 */
export async function spaceVideos(mid: string, opts: { limit?: number; name?: string } = {}): Promise<BiliVideo[] | null> {
  const m = String(mid ?? '').trim();
  if (!/^\d+$/.test(m)) return null;
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 20) || 20, 1), 50);
  try {
    const cookie = await getCookie();
    if (!cookie) return null;
    let mixin = await getMixin(cookie);
    if (!mixin) return null;

    const params: Record<string, string | number> = {
      mid: m,
      ps: Math.min(50, limit),
      pn: 1,
      order: 'pubdate',
      platform: 'web',
      web_location: 1550101,
      wts: Math.floor(Date.now() / 1000),
    };
    const url = `https://api.bilibili.com/x/space/wbi/arc/search?${signedQuery(params, mixin)}`;
    let j = await api(url, cookie);
    if (j && (j.code === -352 || j.code === -403)) {
      mixin = (await getMixin(cookie, true)) ?? mixin;
      const retry = `https://api.bilibili.com/x/space/wbi/arc/search?${signedQuery(params, mixin)}`;
      j = await api(retry, cookie);
    }
    if (!j || j.code !== 0) {
      if (process.env.BILI_DEBUG) console.error('[space]', m, 'code=', j?.code, 'msg=', j?.message);
      // 空间接口被 -412 限流时，退到「搜 UP 主名 + 结果里按 mid 过滤」，比整路放弃稳
      if (opts?.name) {
        const byName = await searchHot(opts.name, { days: 3, limit: 50, order: 'pubdate' });
        if (byName) {
          // 搜索接口的 mid 字段常年为空，退回按 UP 主名精确匹配（去掉空白后比对）
          const want = opts.name.replace(/\s+/g, '');
          const hit = byName.filter((v) => v.author.replace(/\s+/g, '') === want);
          if (hit.length) return hit.slice(0, limit);
          return byName.filter((v) => v.mid === m).slice(0, limit);
        }
      }
      return null;
    }
    const vlist = obj(obj(obj(j.data)?.list)?.vlist);
    const rows = Array.isArray(vlist) ? (vlist as Record<string, unknown>[]) : [];
    const out: BiliVideo[] = [];
    for (const v of rows) {
      const bvid = str(v.bvid).trim();
      if (!bvid) continue;
      const created = toNum(v.created);
      out.push({
        bvid,
        title: cleanText(str(v.title)),
        url: `https://www.bilibili.com/video/${bvid}`,
        author: cleanText(str(v.author)),
        plays: toNum(v.play),
        comments: toNum(v.comment),
        tag: '',
        description: cleanText(str(v.description)).slice(0, 300),
        publishedAt: created > 0 ? new Date(created * 1000).toISOString() : null,
        durationSec: durationSec(v.length),
        pic: normalizePic(str(v.pic)),
      });
    }
    out.sort((a, b) => Date.parse(b.publishedAt ?? '') - Date.parse(a.publishedAt ?? ''));
    return out.slice(0, limit);
  } catch {
    return null;
  }
}

/**
 * 按 bvid 取视频封面：主库桥接的 B 站「选题矿」条目没有图，用这条补。
 * 失败返回空对象，不抛异常；一次最多查 12 个（api() 自带同域节流，别把 social 轻轮拖慢）。
 */
export async function bvidPics(bvids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const cookie = await getCookie();
  for (const raw of bvids.slice(0, 12)) {
    const bvid = (raw ?? '').trim();
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) continue;
    const j = await api(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, cookie);
    const d = obj(j?.data);
    const pic = normalizePic(str(d?.pic));
    if (pic) out[bvid] = pic;
  }
  return out;
}
