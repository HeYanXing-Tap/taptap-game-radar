/**
 * B 站「发现」通道：从 UP 主的试玩 / 实况里挖还没被媒体报道的小体量作品。
 *
 * 为什么单开一个模块：媒体发稿有滞后，一个 UP 主拍「这游戏有点东西」的实测试玩，
 * 往往比游戏媒体早几天到几周——小体量独立作品尤其如此，它先出现在 B 站，再出现在
 * 资讯站，最后才进「新游推荐」名单。等媒体写了，选题窗口基本已经关了一半。
 * 所以这条通道的产出不是「热度」，而是「候选作品」：一批最近发布、播放量已经起来的视频，
 * 外加从标题里规则性剥出来的疑似游戏名，交给下游模型去确认真名。
 *
 * 只做两件事，都不碰数据库、不调模型：
 *   1. discoverVideos()  按预设关键词捞最近的视频，本地按 pubdate 过滤、按 bvid + 疑似游戏名去重；
 *   2. titleCandidates() 纯函数，从标题里剥栏目词和吹捧词，吐出「可能是游戏名」的片段。
 * 是不是真游戏名，这里不判断——宁可给空数组，也不硬猜一个假名字污染下游。
 *
 * 实测踩到的坑（所以代码长这样）：
 *   - 搜索接口的 pubtime_begin_s / pubtime_end_s（bili.ts 的 searchHot 用的那套）窄关键词上
 *     经常直接返回 0 条，不能当过滤依据。本模块一律「先拿结果、再按 item.pubdate 在本地算天数」，
 *     服务端时间窗只当召回优化，拿不到东西就自动降级成不带宽窗再试一次。
 *   - 不带宽窗、按默认排序时，回来的东西一半是几年前的（实测混进过 20000+ 天前的视频），
 *     所以时间过滤必须在本地做，且「拿不到 pubdate」的条目直接丢弃（无法验证新旧）。
 *   - -352 是风控 / wbi 校验失败：退避 1 秒、刷新密钥后最多再试 2 次；仍失败就当这个词没结果。
 *   - 站内搜索会「兜底」，宽泛关键词会带回大量无关内容，所以还要卡播放量、时长，
 *     并且把「这游戏有点东西」这种口语词单独当关键词用（它确实能捞出试玩类视频）。
 */
import { createHash } from 'node:crypto';

export interface BiliVideo {
  bvid: string;
  title: string;
  url: string;
  author: string;
  plays: number;
  /** ISO 时间字符串，来自视频 pubdate；拿不到就是 null */
  publishedAt: string | null;
  description: string;
  tag: string;
}

export interface DiscoverOpts {
  /** 只保留最近 N 天内发布的视频，默认 7 */
  days?: number;
  /** 每个关键词取多少条，默认 20 */
  perKeyword?: number;
  /** 播放量下限，默认 30000 */
  minPlays?: number;
  /** 视频时长下限（秒），默认 60，过滤掉短视频 */
  minDurationSec?: number;
  /** 最多返回多少条，默认 60 */
  maxItems?: number;
  /** 自定义关键词；不传用内置的通用词 */
  keywords?: string[];
}

/** 本模块的 BiliVideo 只保留「发现」需要的字段；和 bili.ts 的同名接口不是一回事，
 *  接线时按需显式 import（两个模块都导出这个名字，同时 import * 会撞名）。 */
export type DiscoveredVideo = BiliVideo;

/** 预设关键词：都是试玩 / 实况生态里的高频词，比具体游戏名更能捞出「还没被报道的新作」。 */
const KEYWORDS = ['独立游戏', '新游推荐', '游戏试玩', 'steam游戏', '这游戏有点东西'] as const;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const SPI_URL = 'https://api.bilibili.com/x/frontend/finger/spi';
const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav';
const SEARCH_URL = 'https://api.bilibili.com/x/web-interface/wbi/search/type';

/** 同域礼貌间隔：两次请求至少隔 700ms（关键词之间也一样），宁可慢也别被风控。 */
const GAP_MS = 700;
const TIMEOUT_MS = 15_000;
/** -352 重试：最多 2 次，每次退避 1 秒。 */
const RETRY_352_MAX = 2;
const RETRY_BACKOFF_MS = 1000;
/** 单次请求拿多少条：比 perKeyword 多留余量，给本地时间/时长/播放过滤筛掉的部分。 */
const MIN_FETCH_SIZE = 30;
const MAX_FETCH_SIZE = 50;
/** wbi 密钥有效期 30 分钟（官方每天轮换，30 分钟刷一次足够稳）。 */
const WBI_TTL_MS = 30 * 60 * 1000;
/** wbi 混淆表，官方前端硬编码的那张。 */
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52,
];

let cookieCache: string | null = null;
let cookieInflight: Promise<string | null> | null = null;
let wbiCache: { mixin: string; at: number } | null = null;
let wbiInflight: Promise<string | null> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 同域串行 + 固定间隔，避免并发把风控惹毛。 */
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

/** 播放数可能给数字也可能给字符串，统一转 Number，非数字当 0。 */
function toNum(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

/** 统一请求入口：浏览器头 + 超时，返回解析后的 JSON 对象；失败返回 null（不外抛）。 */
async function api(url: string, cookie: string | null): Promise<Record<string, unknown> | null> {
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Referer: REFERER,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookie) headers.Cookie = cookie;
  try {
    await polite();
    const res = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    // 业务失败码（-352/-403）多半还是 HTTP 200，所以不看 res.ok，解析成功就交上层判断。
    return obj(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/** 取游客 cookie（buvid3/buvid4），并发调用共享同一次请求。 */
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

function fileStem(url: string): string {
  const base = (url.split('?')[0].split('/').pop() ?? '').trim();
  return base.replace(/\.[^.]+$/, '');
}

function mixinOf(raw: string): string {
  return MIXIN.map((i) => raw[i] ?? '')
    .join('')
    .slice(0, 32);
}

/** 取 wbi 密钥，30 分钟内复用；-352 时用 force 强刷。 */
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

/** 按 key 字母序拼 query，md5(query + mixin) 作 w_rid 追加末尾。 */
function signedQuery(params: Record<string, string | number>, mixin: string): string {
  const query = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  const wRid = createHash('md5').update(query + mixin).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

interface RawItem {
  play?: unknown;
  title?: unknown;
  bvid?: unknown;
  author?: unknown;
  tag?: unknown;
  pubdate?: unknown;
  duration?: unknown;
  description?: unknown;
}

/** 调一次站内搜索（不自带重试），code 原样带回给上层决定要不要刷密钥。 */
async function searchRaw(
  keyword: string,
  cookie: string,
  mixin: string,
  extra: Record<string, string | number>,
  pageSize: number
): Promise<{ code: number; list: RawItem[] } | null> {
  const params: Record<string, string | number> = {
    keyword,
    page: 1,
    page_size: pageSize,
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

/**
 * 带 -352 退避重试的搜索：风控时刷 wbi 密钥再试，最多 2 次（每次退避 1 秒）。
 * 任何异常都收敛成「空结果」，绝不外抛。
 */
async function searchWithRetry(
  keyword: string,
  cookie: string,
  extra: Record<string, string | number>,
  pageSize: number
): Promise<{ code: number; list: RawItem[] }> {
  let mixin = await getMixin(cookie);
  if (!mixin) return { code: -1, list: [] };

  let res = await searchRaw(keyword, cookie, mixin, extra, pageSize);
  for (let attempt = 0; attempt < RETRY_352_MAX; attempt++) {
    if (!res || (res.code !== -352 && res.code !== -403)) break;
    await sleep(RETRY_BACKOFF_MS);
    const fresh = await getMixin(cookie, true);
    if (!fresh) break;
    mixin = fresh;
    res = await searchRaw(keyword, cookie, mixin, extra, pageSize);
  }
  return res ?? { code: -1, list: [] };
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** 标题里带 <em class="keyword"> 高亮和 &quot; 之类的实体，入库前统一剥干净。 */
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

/** "12:34" / "1:02:03" → 秒；拿不到算 0（0 视为未知，不参与时长过滤）。 */
function durationSec(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  const parts = s.split(':').map((x) => Number(x.replace(/[^\d]/g, '')));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

interface Candidate extends BiliVideo {
  durationSec: number;
}

function toPublic(c: Candidate): BiliVideo {
  return {
    bvid: c.bvid,
    title: c.title,
    url: c.url,
    author: c.author,
    plays: c.plays,
    publishedAt: c.publishedAt,
    description: c.description,
    tag: c.tag,
  };
}

/* ------------------------------------------------------------------------- *
 * 标题 → 疑似游戏名
 * ------------------------------------------------------------------------- */

/** HTML 实体 + 各种装饰括号 + 话题标签，都是不该出现在候选名里的噪声。 */
function stripDecorators(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent: string) => {
      const key = String(ent).toLowerCase();
      return key in ENTITIES ? ENTITIES[key] : ' ';
    })
    .replace(/【[^】]*】/g, ' ')
    .replace(/［[^］]*］/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/#[^#\s]{1,30}#/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 纯栏目词 / 纯形容词：单独出现时不是游戏名。 */
const NOISE_ONLY = new Set([
  '推荐',
  '盘点',
  '合集',
  '实况',
  '解说',
  '试玩',
  '试玩版',
  '新游',
  '新游戏',
  '新游推荐',
  '游戏',
  '游戏推荐',
  '独立游戏',
  'steam',
  'steam游戏',
  'ep',
  '攻略',
  '测评',
  '评测',
  '教程',
  '预告',
  '演示',
  'demo',
  '第一次',
  '第一期',
  '上集',
  '下集',
  '官方',
  '中文',
  '中字',
  '4k',
  '1080p',
  '高能',
  '精彩',
  '本期',
  '今天',
  '最近',
  '片段',
  '排行榜',
  '这游戏',
  '这游戏有点东西',
]);

/** 吹捧 / 口播 / 栏目词：出现就不可能是一个游戏名（书名号里的内容除外，见 looksBookName）。 */
const BAD_FRAGMENTS = [
  '这游戏',
  '这个游戏',
  '这款游戏',
  '那个游戏',
  '我玩',
  '玩了',
  '我试',
  '我们',
  '大家',
  '兄弟',
  '一定要',
  '千万别',
  '不能错过',
  '必玩',
  '必看',
  '神作',
  '逆天',
  '离谱',
  '治愈',
  '上头',
  '绝了',
  '真香',
  '破防',
  '笑死',
  '游戏推荐',
  '排行榜',
  '盘点',
  '合集',
  '推荐',
  '独立游戏',
  '新游',
  '试玩',
  '实况',
  '解说',
  '攻略',
  '测评',
  '评测',
  '教程',
  '下载',
  '安装',
  '怎么',
  '如何',
  '为什么',
  '什么',
  '有一说一',
  '说实话',
  '只要',
  '就能',
  '居然',
  '竟然',
  '终于',
  '然后',
  '结果',
  '还在',
  '看了',
  '有一天',
];

/** 只保留汉字 / 字母 / 数字，用来判「这一串到底是不是词」。 */
function normKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

function trimName(s: string): string {
  return s
    .replace(/^[\s"'“”‘’「」『』《》〈〉·・\-—…]+/, '')
    .replace(/[\s"'“”‘’「」『』《》〈〉·・\-—…!！?？,，.。、:：|｜]+$/, '')
    .replace(/^[\s"'“”‘’「」『』《》〈〉·・\-—…!！?？,，.。、:：|｜]+/, '')
    .trim();
}

/** 通用「像不像一个名字」：长度、字符构成、栏目词、吹捧词。 */
function looksLikeName(s: string, maxLen: number): boolean {
  const t = trimName(s);
  if (t.length < 2 || t.length > maxLen) return false;
  const key = normKey(t);
  if (key.length < 2) return false;
  if (NOISE_ONLY.has(key)) return false;
  // 至少得有 2 个汉字，或一个 ≥3 字母的拉丁词，否则是「5款」「!!」这类碎片
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  const latin = /\b[a-z]{3,}\b/i.test(t);
  if (cjk < 2 && !latin) return false;
  // 数字打头 + 量词（5款 / 3部 / 10期）是榜单式标题，不是名字
  if (/^\d+\s*[款部个期集条件]/.test(t)) return false;
  if (/\bep\s?\d+/i.test(t)) return false;
  if (/第[一二三四五六七八九十百零两0-9]{1,3}[期集季]/.test(t)) return false;
  // 「太XX了」这个句式一定是在评论，不是在报名字
  if (/太[^，。!！?？]{0,6}了/.test(t)) return false;
  for (const bad of BAD_FRAGMENTS) if (t.includes(bad)) return false;
  return true;
}

/** 书名号里的内容优先信：允许更长、允许带冒号副标题，但仍挡掉明显的句子。 */
function looksBookName(s: string): boolean {
  const t = trimName(s);
  if (t.length < 2 || t.length > 40) return false;
  if (normKey(t).length < 2) return false;
  if (NOISE_ONLY.has(normKey(t))) return false;
  if (/这游戏|我玩|太[^，。！!？?]{0,6}了|必玩|千万别/.test(t)) return false;
  return true;
}

/** 副标题分隔符：《全军出鸡：鸡械绿洲自走棋》→ 前缀「全军出鸡」也是候选。 */
const SUBTITLE_SEP = /[：:|｜/／·・]+|—{1,2}|-{2,}/;

/** 栏目词 / 句式切分点：取第一段当名字候选（《》缺席时的兜底）。 */
const CUT_RE =
  /[！!，,。.；;？?、:：|｜~～\s]|实况|试玩|解说|评测|测评|推荐|盘点|合集|新游|攻略|速通|预告|演示|开箱|\bEP\s?\d+/i;

/** 方括号里的内容大多是【4K中字】这种画质标签，剥掉再看。 */
const QUALITY_TAG_RE = /^(4k|8k|1080p|720p|60fps|中字|中配|字幕|双语|高清|超清|完整版|无删减|熟肉|生肉)+/i;

/** 方括号里的活动/栏目名，不是片名。 */
const BRACKET_NOISE_RE =
  /公开赛|大赛|比赛|活动|企划|投稿|直播|预告|片头|花絮|彩蛋|教程|攻略|全集|合集|福利|抽奖|联动|挑战|系列|点击即玩|b站|官方|宣传片|实机/i;

/**
 * 从视频标题里规则性地剥掉吹捧词与栏目名，得到「可能是游戏名」的片段。
 *
 * 顺序：书名号内容 → 书名号副标题前缀 → 方括号里的英文/短名 → 「」/『』引用 → 标题首段。
 * 拿不到像样的名字就返回空数组——这里宁可漏，也不要把「这游戏太治愈了」当成游戏名。
 *
 * 纯函数、不联网、不调模型。
 */
export function titleCandidates(title: string): string[] {
  const raw = (title ?? '').trim();
  if (!raw) return [];
  const text = stripDecorators(raw);
  if (!text) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: string) => {
    const t = trimName(v);
    if (!t) return;
    const key = normKey(t);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(t);
  };

  // 1) 中文书名号：UP 主标片名最常用的写法，内容直接当首选候选
  const books = [...text.matchAll(/《([^》]{1,40})》/g)].map((m) => m[1]);
  for (const b of books) {
    if (!looksBookName(b)) continue;
    push(b);
    // 2) 带副标题的，前缀单独也算一个候选：《全军出鸡：鸡械绿洲自走棋》→ 全军出鸡
    const parts = trimName(b)
      .split(SUBTITLE_SEP)
      .map((p) => trimName(p))
      .filter(Boolean);
    if (parts.length > 1 && looksLikeName(parts[0], 24)) push(parts[0]);
  }
  if (out.length) return out.slice(0, 5);

  // 3) 方括号里的内容：多数是【4K中字】这种装饰（上面已剥掉），但确实有 UP 主把片名放这里，
  //    比如「【Storyteller】新内容！」。所以只认「纯英文名」或「短中文名」，并挡掉活动/栏目词。
  for (const m of raw.matchAll(/【([^】]{1,30})】/g)) {
    const t = cleanText(m[1])
      .replace(QUALITY_TAG_RE, '')
      .trim();
    if (!t || BRACKET_NOISE_RE.test(t)) continue;
    const latinOnly = !/[\u4e00-\u9fa5]/.test(t);
    if (latinOnly ? /\b[a-z]{3,}\b/i.test(t) : looksLikeName(t, 12)) push(t);
  }
  if (out.length) return out.slice(0, 5);

  // 4) 「」/『』引用：口语标题里常用它包游戏名
  for (const m of text.matchAll(/[「『]([^」』]{1,40})[」』]/g)) {
    if (looksLikeName(m[1], 28)) push(m[1]);
  }
  if (out.length) return out.slice(0, 5);

  // 5) 兜底：书名号缺席时，取标题第一段当名字（在栏目词/标点处切开）。
  //    没有书名号背书，长度卡得更死（16 字）：再长就基本都是句子而不是片名了。
  const first = trimName(text.split(CUT_RE)[0] ?? '');
  if (looksLikeName(first, 16)) push(first);

  return out.slice(0, 5);
}

/* ------------------------------------------------------------------------- *
 * 抓取
 * ------------------------------------------------------------------------- */

/**
 * 搜一个关键词，返回原始条目。
 *
 * 先带一个时间窗 + 按播放量排序请求：这样回来的就是「窗口内播放最高的」，信噪比最好。
 * 窗口 + 关键词没命中（窄工作常用词很常见）就降级成不带宽窗再试一次，
 * 无论如何最后都由调用方按 pubdate 在本地过滤——服务端时间窗只是召回的优化项，不是依据。
 */
async function fetchKeyword(keyword: string, days: number, pageSize: number): Promise<RawItem[]> {
  const cookie = await getCookie();
  if (!cookie) return [];

  const now = Math.floor(Date.now() / 1000);
  const windowed: Record<string, string | number> = {
    order: 'click',
    pubtime_begin_s: now - days * 86_400,
    pubtime_end_s: now,
  };

  const hits = await searchWithRetry(keyword, cookie, windowed, pageSize);
  if (hits.code === 0 && hits.list.length) return hits.list;

  const wide = await searchWithRetry(keyword, cookie, {}, pageSize);
  return wide.code === 0 ? wide.list : [];
}

/**
 * 按「独立游戏 / 新游推荐 / 游戏试玩 / steam游戏 / 这游戏有点东西」等关键词搜，
 * 按播放量排序，返回去重后的视频列表。
 *
 * 过滤链：bvid 非空 → 有 pubdate 且在 days 天内 → 播放量 ≥ minPlays → 时长 ≥ minDurationSec。
 * 去重：先按 bvid，再按「标题的第一个游戏名候选」归并，同一游戏只留播放量最高那条。
 * 任何请求失败都返回空数组（不影响其他关键词），永不抛异常。
 */
export async function discoverVideos(opts: DiscoverOpts = {}): Promise<BiliVideo[]> {
  try {
    return await collect(opts);
  } catch {
    // 兜底：无论哪一步出了意外，对调用方都表现为「这次没抓到东西」，绝不抛异常。
    return [];
  }
}

async function collect(opts: DiscoverOpts): Promise<BiliVideo[]> {
  const days = Math.min(Math.max(Math.trunc(opts?.days ?? 7) || 7, 1), 365);
  const perKeyword = Math.min(Math.max(Math.trunc(opts?.perKeyword ?? 20) || 20, 1), 50);
  const minPlays = Math.max(0, Math.trunc(opts?.minPlays ?? 10_000) || 0);
  const minDurationSec = Math.max(0, Math.trunc(opts?.minDurationSec ?? 60) || 0);
  const maxItems = Math.min(Math.max(Math.trunc(opts?.maxItems ?? 60) || 60, 1), 200);

  const pageSize = Math.min(MAX_FETCH_SIZE, Math.max(MIN_FETCH_SIZE, perKeyword));
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - days * 86_400;
  const collected: Candidate[] = [];

  for (const keyword of (opts.keywords?.length ? opts.keywords : KEYWORDS)) {
    let items: RawItem[] = [];
    try {
      items = await fetchKeyword(keyword, days, pageSize);
    } catch {
      items = []; // 单词失败不影响其他词
    }

    const perWord: Candidate[] = [];
    for (const it of items) {
      const bvid = str(it.bvid).trim();
      if (!bvid) continue;

      // 时间过滤必须在本地做：接口的 pubtime 参数不可靠，且老视频会混进来
      const pub = toNum(it.pubdate);
      if (pub <= 0) continue; // 拿不到发布时间就无法验证新旧，直接丢
      if (pub < cutoff) continue;
      if (pub > now + 86_400) continue; // 明显离谱的未来时间戳，丢掉（也避免 toISOString 抛 RangeError）

      const plays = toNum(it.play);
      if (plays < minPlays) continue;

      const dur = durationSec(it.duration);
      if (minDurationSec && dur > 0 && dur < minDurationSec) continue;

      perWord.push({
        bvid,
        title: cleanText(str(it.title)),
        url: `https://www.bilibili.com/video/${bvid}`,
        author: cleanText(str(it.author)),
        plays,
        publishedAt: new Date(pub * 1000).toISOString(),
        description: cleanText(str(it.description)).slice(0, 300),
        tag: cleanText(str(it.tag)),
        durationSec: dur,
      });
    }

    perWord.sort((a, b) => b.plays - a.plays);
    collected.push(...perWord.slice(0, perKeyword));
  }

  // 按 bvid 去重（同一个视频可能在多个关键词下出现）
  const byBvid = new Map<string, Candidate>();
  for (const c of collected) {
    const prev = byBvid.get(c.bvid);
    if (!prev || c.plays > prev.plays) byBvid.set(c.bvid, c);
  }

  // 再按「同一游戏只留最高播放」归并：这里只做粗略归并，真名字交给下游模型确认
  const ranked = [...byBvid.values()].sort((a, b) => b.plays - a.plays);
  const seenGame = new Set<string>();
  const out: Candidate[] = [];
  for (const c of ranked) {
    const first = titleCandidates(c.title)[0];
    const gameKey = first ? normKey(first) : '';
    if (gameKey) {
      if (seenGame.has(gameKey)) continue;
      seenGame.add(gameKey);
    }
    out.push(c);
    if (out.length >= maxItems) break;
  }

  return out.map(toPublic);
}
