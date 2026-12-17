/**
 * 推特素材（social）：TapTap 海外 X 账号的选题雷达。
 *
 * 和「重点新闻 / 重点游戏」完全隔离：自己的表（social_items）、自己的配置
 * （config/social-sources.json）、自己的导出（social-12/24/48.json）。
 * 只复用抓取与 wbi 封装、LLM 客户端这些基础设施，不改任何原有池子。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT, hasLlm, llmConfig } from './config.ts';
import { exec, foldTrad, log, nowIso, q, similarity, urlKey } from './db.ts';
import { parseFeed } from './parsers.ts';
import { politeFetch } from './fetch.ts';
import { fetchFeedItems } from './feed.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
import { bvidPics, gamePopular, searchHot, spaceVideos } from './bili.ts';
import { chatJson } from './llm.ts';

/* ------------------------------------------------------------------ 配置 */

interface SocialCfg {
  youtube: Array<{ id: string; name: string; channelId: string }>;
  bili: {
    keywords: string[];
    minPlays: number;
    minPlaysFresh: number;
    freshHours: number;
    uids: Array<{ mid: string; name: string }>;
    geekKeywords?: string[];
    geekMinPlays?: number;
    /** 趣味支线关键词（AI 做游戏/整活/离谱/自制），给国内视频补 quirk & geek 供给 */
    funKeywords?: string[];
    funMinPlays?: number;
  };
  geek: Array<{ id: string; name: string; url: string }>;
  /** 重点关注国产新游：命中标题即进「测试/节点」快车道 */
  milestoneWatchlist?: string[];
  limits: { maxCandidates: number; scorePerRun: number; exportMinTotal: number; altUrlsPerCard: number };
}

let cfgCache: SocialCfg | null = null;
export function socialConfig(): SocialCfg {
  if (cfgCache) return cfgCache;
  const raw = JSON.parse(readFileSync(join(APP_ROOT, 'config', 'social-sources.json'), 'utf8')) as SocialCfg;
  cfgCache = raw;
  return raw;
}

const PROMPT_DIR = join(APP_ROOT, 'src', 'prompts');
let promptCache = '';
function prompt(): string {
  if (promptCache) return promptCache;
  promptCache = readFileSync(join(PROMPT_DIR, 'social.md'), 'utf8') + '\n\n' + readFileSync(join(PROMPT_DIR, 'voice.md'), 'utf8');
  return promptCache;
}

/* ------------------------------------------------------------------ 常量 */

export const SOCIAL_WINDOW_H = 72;
/** 时效衰减：越新越靠前，72 小时外不导出。48–72h 半衰，给 B 站官方片留出沉淀时间。 */
export const DECAY_STEPS: Array<[number, number]> = [
  [6, 1.0],
  [18, 0.92],
  [36, 0.78],
  [48, 0.55],
  [72, 0.45],
];

/** YouTube 标题硬闸：这些一律不是能发推的预告/实机。 */
export const YT_BLOCK = /podcast|review|walkthrough|full stream|livestream|\bost\b|soundtrack|interview|behind the scenes|accolades|guide|tier list|reaction/i;
/** 命中的优先放行（只影响排序与提示，不是硬闸）。 */
export const YT_PREFER = /gameplay|trailer|reveal|demo|showcase|combat|playtest|overview|first look|实机/i;
/** B 站标题去噪：二创/解说/盘点一律不要，官方原片才留。 */
export const BILI_NOISE = /反应|reaction|解析|逐帧|锐评|杂谈|吐槽|盘点|搬运|剪辑|混剪|二创|MAD|直播回放|录播|实况|攻略|测评|评测|试玩体验|开箱|教程|合集|惊呆|震惊|吓死|懵|绷不住|主播看|老外看|细看|看.{0,6}(反应|惊|傻|哭)|解说|对比|配音|看|主播|熟肉|首通|mod|替换|直播|录播|开荒|（假）|\(假\)|同人|饭制|自制/i;

export const BILI_SIGNAL = /实机|首曝|PV|预告|演示|定档|测试招募|测试开启|首测|前瞻|概念片|宣传片|角色实机|角色演示|战斗演示|技能展示/i;
/** 国内媒体：它们的欧美新闻多是二手回流。 */
export const DOMESTIC_MEDIA = /游民|3DM|游研社|机核|游戏葡萄|触乐|篝火|游戏大观|GameLook|indienova|知乎|贴吧|小黑盒|百度热搜/i;
export const BILI_OFFICIAL_HINT = /官方|工作室|游戏|Game|Studio|PlayStation|IGN|TapTap|米哈游|鹰角|库洛|叠纸|腾讯|网易|世嘉|卡普空|任天堂|索尼|微软/i;

/* 国内游戏节点快车道：测试招募/预下载/定档这类新闻常常没有新视频，海外玩家却很买账。 */
export const MILESTONE_SIGNAL =
  /测试招募|招募开启|开启招募|首测|二测|三测|限量测试|删档测试|保密测试|测试开启|开测|资格发放|预下载|预载|公测|首发|定档|上线|预约破|预约数破|预约人数破|预约里程碑|开启预约/;
/** 换皮/私服/攻略这类「节点词」也要拦掉，别让垃圾手游借道出榜。 */
export const MILESTONE_NOISE =
  /传奇|一刀999|折扣服|BT版|返利|私服|攻略|兑换码|礼包码|维护公告|停机更新|合服/i;
/** 硬件/数码也会「首发/定档」，得同时出现游戏语境才收（否则一加手机、小米手表会占满节点名额）。 */
export const MILESTONE_CONTEXT = /《|游戏|手游|端游|二游|新游|开服|网游|单机|Steam|PS5|PS4|Switch|Xbox|主机|版本/;

/** 节点快车道的独立送审名额，不挤占 B 站/图文/YouTube 的配额。 */
export const MILESTONE_QUOTA = 8;

/** 国内「有趣」通道（主库 quirk 轴 ≥4 的图文）的独立送审名额，不让它们和海外大新闻抢总 Top 60。 */
export const DOM_QUIRK_QUOTA = 14;

/** 标题是不是「测试/预下载/定档」类节点新闻（且不是换皮/私服/攻略垃圾）。 */
export function isMilestoneTitle(title: string): boolean {
  const t = (title ?? '').trim();
  if (!t) return false;
  return MILESTONE_SIGNAL.test(t) && MILESTONE_CONTEXT.test(t) && !MILESTONE_NOISE.test(t);
}

/** 节点新闻是否命中「重点关注国产新游」白名单。 */
export function milestonePriorityOf(title: string, summary: string, watch: string[]): boolean {
  // 标题常常不写游戏名（「腾讯新游预载开启」），摘要里有「《异人之下》…」也算命中
  const t = `${title ?? ''} ${summary ?? ''}`;
  return (watch || []).some((w) => Boolean(w) && t.includes(w));
}

/* ------------------------------------------------------------------ 类型 */

export interface SocialCandidate {
  key: string;
  platform: 'youtube' | 'bilibili' | 'web';
  mediaType: 'video' | 'image';
  title: string;
  url: string;
  image: string | null;
  gallery: string[];
  altUrls: Array<{ platform: string; url: string }>;
  publishedAt: string | null;
  author: string;
  plays: number;
  summary: string;
  sourceName: string;
  /** 合并用的归一化标题，不落库 */
  mergeKey?: string;
  /** 这组是「整活/趣味」词捞的，提示模型往对应桶判 */
  hint?: 'crossover' | 'quirk' | 'geek';
  /** 主库选题雷达 quirk 轴 ≥4 的国内图文：走独立配额，不和海外大新闻抢总 Top 60 */
  domQuirk?: boolean;
  /** 从主库 B 站选题矿桥接来的视频：不走官方实机标题闸门 */
  biliFromLibrary?: boolean;
  /** 国内媒体源（游民/3DM/游研社/机核等），用于二手回流判定 */
  domestic?: boolean;
  /** 库里已知的游戏名（媒体源才有），用于二手回流比对 */
  gameName?: string;
  /** 国内一手：B 站/国内源且英文池没有同款 */
  cnExclusive?: boolean;
  /** 主库预筛/细评分，用来给图文候选排优先级 */
  priority?: number;
  /** 国内游戏节点快车道（测试招募/预下载/定档），走独立配额与松绑打分 */
  milestone?: boolean;
  /** 命中国产新游白名单的节点条目，送审优先级最高 */
  milestonePriority?: boolean;
}

export interface SocialScore {
  bucket: 'gameplay' | 'quirk' | 'geek' | 'debate';
  has_gameplay: boolean;
  is_official_video: boolean;
  asia_edge: boolean;
  /** 海外人尽皆知的头部 3A/长青大作：导出时 ×0.75 */
  is_mainstream_aaa?: boolean;
  /** 模型判定的国内一手信息差；缺省时用启发式 */
  cn_exclusive?: boolean | null;
  reply_note?: string;
  visual_hook: number;
  punchiness: number;
  shareability: number;
  taptap_fit: number;
  why: string;
  cn_hook: string;
  tweet_hook: string;
  tweet_reply_bait: string;
  media_tip: string;
}

export interface SocialEntry extends SocialCandidate {
  bucket: SocialScore['bucket'];
  has_gameplay: boolean;
  is_official_video: boolean;
  asia_edge: boolean;
  is_mainstream_aaa: boolean;
  cn_exclusive: boolean;
  reply_note: string;
  total: number;
  decayed: number;
  hours_ago: number;
  cn_hook: string;
  tweet_hook: string;
  tweet_reply_bait: string;
  media_tip: string;
  why: string;
  alt_urls: Array<{ platform: string; url: string }>;
}

/* ------------------------------------------------------------------ 纯逻辑（可测） */

/** 条目是否在 N 小时内（published_at 缺失时按抓取时间算）。 */
export function withinHours(iso: string | null, hours: number, now = Date.now()): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return false;
  const age = now - t;
  return age >= -60 * 60 * 1000 && age <= hours * 3600 * 1000;
}

export function ageHours(iso: string | null, now = Date.now()): number {
  if (!iso) return 999;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 999;
  return Math.max(0, (now - t) / 3600000);
}

/** YouTube 标题：block 的直接淘汰，prefer 的优先。 */
export function ytTitleGate(title: string): { pass: boolean; prefer: boolean } {
  if (YT_BLOCK.test(title)) return { pass: false, prefer: false };
  return { pass: true, prefer: YT_PREFER.test(title) };
}

/** B 站：标题命中二创词直接淘汰；返回是否像官方信号。 */
export function biliTitleGate(title: string): { pass: boolean; signal: boolean } {
  if (BILI_NOISE.test(title)) return { pass: false, signal: false };
  return { pass: true, signal: BILI_SIGNAL.test(title) };
}

/** 合并用的归一化标题：去掉「官方/预告/实机/PV/4K」这类噪声词。 */
export function socialMergeKey(title: string): string {
  return foldTrad(title)
    .toLowerCase()
    .replace(/(official|trailer|gameplay|reveal|teaser|pv|4k|60fps|hd|实机|演示|预告|首曝|宣传片|完整版|中文版|官方)/gi, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 四个维度（0–10，整数）按 30/25/25/20 折算成 0–100。 */
export function socialTotal(s: Pick<SocialScore, 'visual_hook' | 'punchiness' | 'shareability' | 'taptap_fit'>): number {
  const clamp = (n: number) => Math.min(10, Math.max(0, Number(n) || 0));
  return Math.round(
    (clamp(s.visual_hook) / 10) * 30 +
      (clamp(s.punchiness) / 10) * 25 +
      (clamp(s.shareability) / 10) * 25 +
      (clamp(s.taptap_fit) / 10) * 20,
  );
}

/** 时效衰减系数。 */
export function decayFor(hours: number): number {
  for (const [h, k] of DECAY_STEPS) if (hours <= h) return k;
  return 0.45;
}

/** 48–72h 的国内一手片子衰减温和一档，别让 B 站实机刚过 48h 就掉没。 */
export function decayForEntry(hours: number, cnExclusive: boolean): number {
  const base = decayFor(hours);
  if (cnExclusive && hours > 48 && hours <= 72) return 0.65;
  return base;
}

/** 伪官方：标题像实机、其实是二创解说。导出时一律拦掉。 */
export function isFakeOfficial(s: Pick<SocialScore, 'is_official_video' | 'has_gameplay' | 'bucket'>): boolean {
  return s.is_official_video === false && s.has_gameplay === true && s.bucket === 'gameplay';
}

/**
 * 跨平台同款合并：归一化标题相同（或高度相似）的条目合成一张主卡，
 * 主卡优先视频、其次播放量、其次有封面；其余平台的链接挂进 altUrls。
 */
const STOP_TOKENS = new Set(['game','games','official','trailer','launch','update','reveal','switch','steam','xbox','playstation','nintendo','world','series','edition','premiere','footage','gameplay']);

/** 强特征词：足够长、足够少见的拉丁词，用来兜住「中文标题改写」造成的重复。 */
export function strongTokens(title: string): string[] {
  return foldTrad(title)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 5 && !STOP_TOKENS.has(t));
}

export function mergeCandidates(list: SocialCandidate[], maxAlt = 3): SocialCandidate[] {
  const out: SocialCandidate[] = [];
  const rank = (c: SocialCandidate) => (c.mediaType === 'video' ? 2 : 0) + (c.plays > 0 ? 1 : 0);
  for (const raw of list) {
    const c: SocialCandidate = { ...raw, gallery: [...raw.gallery], altUrls: [...raw.altUrls], mergeKey: socialMergeKey(raw.title) };
    const cTokens = strongTokens(c.title);
    const hit = out.find((o) => {
      if (!o.mergeKey || !c.mergeKey) return false;
      if (o.mergeKey === c.mergeKey) return true;
      const oTokens = strongTokens(o.title);
      const shared = oTokens.filter((t) => cTokens.includes(t) && t.length >= 7);
      if (shared.length && (o.mergeKey.length < 6 || c.mergeKey.length < 6 || similarity(o.mergeKey, c.mergeKey) >= 0.3)) return true;
      if (o.mergeKey.length < 6 || c.mergeKey.length < 6) return false;
      return similarity(o.mergeKey, c.mergeKey) >= 0.66;
    });
    if (!hit) {
      out.push(c);
      continue;
    }
    const keepC = rank(c) > rank(hit);
    const primary = keepC ? c : hit;
    const secondary = keepC ? hit : c;
    const gallery = [...new Set([...primary.gallery, ...secondary.gallery])].slice(0, 4);
    const alts = [...primary.altUrls];
    for (const a of [{ platform: secondary.platform, url: secondary.url }, ...secondary.altUrls]) {
      if (alts.length >= maxAlt) break;
      if (alts.some((x) => x.url === a.url)) continue;
      alts.push(a);
    }
    const merged: SocialCandidate = {
      ...primary,
      gallery,
      altUrls: alts,
      summary: primary.summary.length >= secondary.summary.length ? primary.summary : secondary.summary,
      image: primary.image || secondary.image,
    };
    const idx = out.indexOf(hit);
    out[idx] = merged;
  }
  return out;
}

/* ------------------------------------------------------------------ 采集 */

function ytVideoId(url: string): string | null {
  const m = /[?&]v=([\w-]{6,})/.exec(url);
  return m ? m[1] : null;
}

async function fetchYouTube(): Promise<{ list: SocialCandidate[]; ok: string[]; failed: string[] }> {
  const cfg = socialConfig();
  const list: SocialCandidate[] = [];
  const ok: string[] = [];
  const failed: string[] = [];
  for (const ch of cfg.youtube) {
    const bare = ch.channelId.replace(/^UC/, '');
    const urls = [
      `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${bare}`,
      `https://www.youtube.com/feeds/videos.xml?channel_id=${ch.channelId}`,
    ];
    let items: Awaited<ReturnType<typeof fetchFeedItems>>['items'] = [];
    for (const u of urls) {
      const r = await fetchFeedItems(u, { timeoutMs: 15000 });
      if (r.items.length) {
        items = r.items;
        if (r.via === 'rss2json') log(`  ↳ YouTube[${ch.name}]: 直连失败，经 rss2json 取回 ${r.items.length} 条`);
        break;
      }
    }
    if (!items.length) {
      failed.push(ch.name);
      continue;
    }
    ok.push(ch.name);
    for (const it of items) {
      const vid = ytVideoId(it.url);
      if (!vid) continue;
      list.push({
        key: `yt:${vid}`,
        platform: 'youtube',
        mediaType: 'video',
        title: it.title,
        url: it.url,
        image: it.image ?? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        gallery: [`https://i.ytimg.com/vi/${vid}/maxresdefault.jpg`],
        altUrls: [],
        publishedAt: it.publishedAt ?? null,
        author: ch.name,
        plays: 0,
        summary: (it.summary ?? '').slice(0, 240),
        sourceName: ch.name,
      });
    }
  }
  return { list, ok, failed };
}

function biliToCandidate(v: { bvid: string; title: string; url: string; author: string; plays: number; description: string; publishedAt: string | null; pic?: string }, name: string): SocialCandidate {
  return {
    key: `bili:${v.bvid}`,
    platform: 'bilibili',
    mediaType: 'video',
    title: v.title,
    url: v.url,
    image: v.pic ?? null,
    gallery: v.pic ? [v.pic] : [],
    altUrls: [],
    publishedAt: v.publishedAt,
    author: v.author,
    plays: v.plays,
    summary: (v.description ?? '').slice(0, 240),
    sourceName: name,
  };
}

async function fetchBili(): Promise<{ list: SocialCandidate[]; stat: Record<string, number> }> {
  const cfg = socialConfig().bili;
  const list: SocialCandidate[] = [];
  const stat: Record<string, number> = { popular: 0, search: 0, uid: 0, geek: 0, fun: 0 };

  // 1) 游戏区热门/排行榜扫雷：48 小时内 + 标题命中预告信号词
  const pop = await gamePopular({ pages: 3, limit: 60 });
  for (const v of pop ?? []) {
    if (!withinHours(v.publishedAt, SOCIAL_WINDOW_H)) continue;
    if (!biliTitleGate(v.title).signal) continue;
    list.push(biliToCandidate(v, `B站热门·${v.tag || '游戏'}`));
    stat.popular++;
  }

  // 2) 关键词定向反搜（播放量门槛）
  for (const kw of cfg.keywords ?? []) {
    const hits = await searchHot(kw, { days: 2, limit: 15 });
    for (const v of hits ?? []) {
      if (!withinHours(v.publishedAt, SOCIAL_WINDOW_H)) continue;
      if (!biliTitleGate(v.title).pass) continue;
      const fresh = ageHours(v.publishedAt) <= cfg.freshHours;
      const floor = fresh ? cfg.minPlaysFresh : cfg.minPlays;
      if ((v.plays || 0) < floor) continue;
      list.push(biliToCandidate(v, `B站搜索·${kw}`));
      stat.search++;
    }
  }

  // 2b) 极客整活支线：手搓/自制/虚幻5 演示，喂 crossover & quirk
  for (const kw of cfg.geekKeywords ?? []) {
    const hits = await searchHot(kw, { days: 2, limit: 12 });
    for (const v of hits ?? []) {
      if (!withinHours(v.publishedAt, SOCIAL_WINDOW_H)) continue;
      // 极客词天然带「自制/手搓」，命中白名单时不按二创噪声处理
      const geekWhitelisted = /手搓|自制|虚幻\s*5|独立游戏/i.test(v.title);
      if (!geekWhitelisted && BILI_NOISE.test(v.title)) continue;
      if ((v.plays || 0) < (cfg.geekMinPlays ?? 20000)) continue;
      const c = biliToCandidate(v, `B站整活·${kw}`);
      c.hint = 'crossover';
      list.push(c);
      stat.geek = (stat.geek ?? 0) + 1;
    }
  }

  // 2c) 趣味支线（AI 做游戏 / 整活 / 离谱 / 自制）：给 quirk & geek 补国内视频供给
  for (const kw of cfg.funKeywords ?? []) {
    const hits = await searchHot(kw, { days: 2, limit: 12 });
    for (const v of hits ?? []) {
      if (!withinHours(v.publishedAt, SOCIAL_WINDOW_H)) continue;
      // 这批词天然带「整活/自制/开发」等噪声词，命中趣味白名单时不按二创噪声处理
      const funWhitelisted = /AI|GPT|整活|离谱|自制|魔改|模型|开发/i.test(v.title);
      if (!funWhitelisted && BILI_NOISE.test(v.title)) continue;
      if ((v.plays || 0) < (cfg.funMinPlays ?? 15000)) continue;
      const c = biliToCandidate(v, `B站趣闻·${kw}`);
      c.hint = /AI|GPT|模型|开发|技术/i.test(kw) ? 'geek' : 'quirk';
      list.push(c);
      stat.fun = (stat.fun ?? 0) + 1;
    }
  }

  // 3) 官方 UID 白名单
  for (const u of cfg.uids ?? []) {
    // 带 name：空间接口被 -412 限流时自动退到「按 UP 名搜索 + 按 mid 过滤」
    const hits = await spaceVideos(u.mid, { limit: 12, name: u.name });
    for (const v of hits ?? []) {
      if (!withinHours(v.publishedAt, SOCIAL_WINDOW_H)) continue;
      if (!biliTitleGate(v.title).pass) continue;
      list.push(biliToCandidate(v, `${u.name}（官方号）`));
      stat.uid++;
    }
    await sleep(400);
  }
  return { list, stat };
}

async function fetchGeek(): Promise<{ list: SocialCandidate[]; ok: string[]; failed: string[] }> {
  const list: SocialCandidate[] = [];
  const ok: string[] = [];
  const failed: string[] = [];
  for (const g of socialConfig().geek) {
    const r = await fetchFeedItems(g.url, { timeoutMs: 15000 });
    if (!r.items.length) {
      failed.push(g.name);
      continue;
    }
    if (r.via === 'rss2json') log(`  ↳ 泛极客[${g.name}]: 直连失败，经 rss2json 取回 ${r.items.length} 条`);
    ok.push(g.name);
    for (const it of r.items) {
      if (!withinHours(it.publishedAt ?? null, SOCIAL_WINDOW_H)) continue;
      list.push({
        key: `web:${urlKey(it.url)}`,
        platform: 'web',
        mediaType: 'image',
        title: it.title,
        url: it.url,
        image: it.image ?? null,
        gallery: it.image ? [it.image] : [],
        altUrls: [],
        publishedAt: it.publishedAt ?? null,
        author: g.name,
        plays: 0,
        summary: (it.summary ?? '').slice(0, 240),
        sourceName: g.name,
      });
    }
  }
  return { list, ok, failed };
}

/** 复用现有媒体库：近 72 小时、带图、非 B 站来源的条目直接进候选。 */
async function fetchExistingMedia(): Promise<SocialCandidate[]> {
  // 主库互通桥：不盲捞原文，优先拿主线已经筛过的高分图文（topic 细评 ≥65 或预筛 ≥70），
  // 荒诞/乐子/神人操作这类正是「图文趣闻」的主力供给。
  const rows = q<{
    url: string;
    title: string;
    image: string;
    summary: string | null;
    published_at: string | null;
    name: string;
    game_name: string | null;
    topic_score: number | null;
    pre_total: number | null;
  }>(
    `SELECT i.url, i.title, i.image, i.summary, i.published_at, s.name,
            sc.total AS topic_score, ps.total AS pre_total,
            (SELECT p.game_name FROM prescreen p WHERE p.item_id = i.id AND p.game_name IS NOT NULL AND p.game_name != '' LIMIT 1) AS game_name
       FROM items i JOIN sources s ON s.id = i.source_id
       LEFT JOIN scores sc ON sc.item_id = i.id AND sc.radar = 'topic'
       LEFT JOIN prescreen ps ON ps.item_id = i.id AND ps.radar = 'topic'
      WHERE s.type != 'bili'
        AND i.image IS NOT NULL AND i.image != ''
        AND substr(COALESCE(i.published_at, i.fetched_at), 1, 10) >= date('now', '-3 days')
        AND (sc.total >= 65 OR ps.total >= 70)
      ORDER BY COALESCE(sc.total, ps.total) DESC
      LIMIT 60`,
  );
  const out: SocialCandidate[] = [];
  for (const r of rows) {
    if (!withinHours(r.published_at, SOCIAL_WINDOW_H)) continue;
    if (!r.title || !r.url) continue;
    out.push({
      key: `web:${urlKey(r.url)}`,
      platform: 'web',
      mediaType: 'image',
      title: r.title,
      url: r.url,
      image: r.image,
      gallery: [r.image],
      altUrls: [],
      publishedAt: r.published_at,
      author: r.name,
      plays: 0,
      summary: (r.summary ?? '').slice(0, 240),
      sourceName: r.name,
      domestic: DOMESTIC_MEDIA.test(r.name),
      gameName: r.game_name ?? undefined,
      priority: Math.max(r.topic_score ?? 0, r.pre_total ?? 0),
    });
  }

  const seen = new Set(out.map((c) => c.key));

  // 国内「有趣」独立通道：主库选题雷达 quirk 轴 ≥4 的国内媒体图文，不再和海外大新闻抢总 Top 60；
  // 每轮由 pickForScoring 的 DOM_QUIRK_QUOTA 单独保底，按 quirk 轴 + 新鲜度送审。
  const quirkRows = q<{ url: string; title: string; image: string; summary: string | null; published_at: string | null; name: string; topic_score: number; quirk: number }>(
    `SELECT i.url, i.title, i.image, i.summary, i.published_at, s.name,
            sc.total AS topic_score,
            (SELECT CAST(json_extract(j.value, '$.score') AS INTEGER) FROM json_each(sc.axes_json) j
              WHERE json_extract(j.value, '$.key') = 'quirk' LIMIT 1) AS quirk
       FROM items i JOIN sources s ON s.id = i.source_id
       JOIN scores sc ON sc.item_id = i.id AND sc.radar = 'topic'
      WHERE s.type != 'bili' AND s.region = 'cn'
        AND i.image IS NOT NULL AND i.image != ''
        AND substr(COALESCE(i.published_at, i.fetched_at), 1, 10) >= date('now', '-3 days')
        AND sc.total >= 45
        AND EXISTS (SELECT 1 FROM json_each(sc.axes_json) j
                     WHERE json_extract(j.value, '$.key') = 'quirk' AND CAST(json_extract(j.value, '$.score') AS INTEGER) >= 4)
      ORDER BY quirk DESC, COALESCE(i.published_at, i.fetched_at) DESC
      LIMIT 120`,
  );
  for (const r of quirkRows) {
    if (!DOMESTIC_MEDIA.test(r.name)) continue;
    if (!r.url || !r.title) continue;
    if (!withinHours(r.published_at, SOCIAL_WINDOW_H)) continue;
    const key = `web:${urlKey(r.url)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      platform: 'web',
      mediaType: 'image',
      title: r.title,
      url: r.url,
      image: r.image,
      gallery: [r.image],
      altUrls: [],
      publishedAt: r.published_at,
      author: r.name,
      plays: 0,
      summary: (r.summary ?? '').slice(0, 240),
      sourceName: r.name,
      domestic: true,
      priority: (r.quirk ?? 0) * 100 + (r.topic_score ?? 0),
      domQuirk: true,
    });
  }

  // B 站选题矿桥接：主库 type='bili'/'bili_rank' 的 UP 主选题没有图，按 bvid 现取封面；
  // 只取近 72h、选题雷达 ≥60 分的，作为国内视频类趣闻/极客素材。
  const biliRows = q<{ url: string; title: string; summary: string | null; published_at: string | null; author: string | null; heat_json: string | null; name: string; topic_score: number }>(
    `SELECT i.url, i.title, i.summary, i.published_at, i.author, i.heat_json, s.name, sc.total AS topic_score
       FROM items i JOIN sources s ON s.id = i.source_id
       JOIN scores sc ON sc.item_id = i.id AND sc.radar = 'topic'
      WHERE s.type IN ('bili', 'bili_rank')
        AND substr(COALESCE(i.published_at, i.fetched_at), 1, 10) >= date('now', '-3 days')
        AND sc.total >= 60
      ORDER BY sc.total DESC
      LIMIT 12`,
  );
  const bvids = biliRows.map((r) => /\/video\/(BV[0-9A-Za-z]{10})/.exec(r.url)?.[1] ?? '').filter(Boolean);
  const pics = bvids.length ? await bvidPics(bvids) : {};
  for (const r of biliRows) {
    const bvid = /\/video\/(BV[0-9A-Za-z]{10})/.exec(r.url)?.[1] ?? '';
    if (!bvid || !withinHours(r.published_at, SOCIAL_WINDOW_H)) continue;
    const pic = pics[bvid];
    if (!pic) continue;
    const key = `bili:${bvid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let plays = 0;
    try {
      plays = Number(JSON.parse(r.heat_json || '{}').plays) || 0;
    } catch {
      /* 热度字段坏了不影响主流程 */
    }
    out.push({
      key,
      platform: 'bilibili',
      mediaType: 'video',
      title: r.title,
      url: `https://www.bilibili.com/video/${bvid}`,
      image: pic,
      gallery: [pic],
      altUrls: [],
      publishedAt: r.published_at,
      author: r.author ?? '',
      plays,
      summary: (r.summary ?? '').slice(0, 240),
      sourceName: `B站选题矿·${r.name}`,
      priority: r.topic_score,
      biliFromLibrary: true,
    });
  }

  // 节点快车道：近 72 小时、国内媒体、标题命中节点词就够，不要求主库分数。
  // 这类新闻往往没有新视频（只有海报/公告），但海外玩家对「能报名/能预下载/有日期」非常买账。
  const watch = socialConfig().milestoneWatchlist ?? [];
  const milestoneRows = q<{
    url: string;
    title: string;
    image: string | null;
    summary: string | null;
    published_at: string | null;
    name: string;
  }>(
    `SELECT i.url, i.title, i.image, i.summary, i.published_at, s.name
       FROM items i JOIN sources s ON s.id = i.source_id
      WHERE s.region = 'cn' AND s.type != 'bili'
        AND substr(COALESCE(i.published_at, i.fetched_at), 1, 10) >= date('now', '-4 days')
      ORDER BY i.published_at DESC
      LIMIT 500`,
  );
  for (const r of milestoneRows) {
    const title = r.title ?? '';
    if (!title || !r.url) continue;
    if (!isMilestoneTitle(title)) continue;
    if (!DOMESTIC_MEDIA.test(r.name)) continue;
    if (!withinHours(r.published_at, SOCIAL_WINDOW_H)) continue;
    const key = `web:${urlKey(r.url)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const image = r.image && r.image !== '' ? r.image : null;
    out.push({
      key,
      platform: 'web',
      mediaType: 'image',
      title,
      url: r.url,
      image,
      gallery: image ? [image] : [],
      altUrls: [],
      publishedAt: r.published_at,
      author: r.name,
      plays: 0,
      summary: (r.summary ?? '').slice(0, 240),
      sourceName: r.name,
      domestic: true,
      priority: 100,
      milestone: true,
      milestonePriority: milestonePriorityOf(title, r.summary ?? '', watch),
    });
  }
  return out;
}

/** 图文类候选补 gallery：抓一次页面，找 og:image 与正文大图，最多 4 张。 */
async function fillGallery(list: SocialCandidate[]): Promise<void> {
  // 节点类先补：它们常常只有正文海报，没有封面
  const targets = list
    .filter((c) => c.mediaType === 'image' && c.gallery.length < 4)
    .sort((a, b) => Number(Boolean(b.milestone)) - Number(Boolean(a.milestone)))
    .slice(0, 36);
  for (let i = 0; i < targets.length; i += 3) {
    const batch = targets.slice(i, i + 3);
    await Promise.all(
      batch.map(async (c) => {
        const r = await politeFetch(c.url, { timeoutMs: 12000, headers: { 'user-agent': 'Mozilla/5.0 (compatible; GameRadar/1.0)' } });
        if (!r.ok) return;
        const imgs = extractGallery(r.body, c.url, c.image);
        const clean = cleanGallery(imgs);
        if (clean.length > c.gallery.length) c.gallery = clean.slice(0, 4);
      }),
    );
  }
}

/** 老数据里可能混着 logo/分享头图，导出时再兜一次，免得运营看到黑方块。 */
export function cleanGallery(list: string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const u = String(raw ?? '').trim();
    if (!u) continue;
    if (/(avatar|logo|icon|sprite|emoji|badge|pixel|share_|sharing|favicon|placeholder|spacer|lazy\.png|qcode|wpbjt|wxdy|themer\/)/i.test(u)) continue;
    let path = u;
    try {
      path = new URL(u).pathname;
    } catch {
      /* 保底 */
    }
    if (out.some((x) => {
      try {
        return new URL(x).pathname === path;
      } catch {
        return x === u;
      }
    })) continue;
    out.push(u);
    if (out.length >= 4) break;
  }
  // 游民等站点的文章封面预览图与正文首图常是同一场景的两份文件，
  // 去掉 /new_preview/ 封面，避免抽屉里出现两张几乎一样的缩略图。
  if (out.length >= 3) return out.filter((u) => !/\/new_preview\//.test(u));
  return out;
}

export function extractGallery(html: string, baseUrl: string, cover: string | null): string[] {
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    if (!raw) return;
    let u = raw.trim();
    if (!u || u.startsWith('data:')) return;
    try {
      u = new URL(u, baseUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:\/\//.test(u)) return;
    // 站点 logo / 分享头图 / 统计像素这类「小图」混进多图会变成黑方块，直接滤掉
    if (/(avatar|logo|icon|sprite|emoji|badge|pixel|share_face|favicon|placeholder|spacer)/i.test(u)) return;
    let path = u;
    try {
      path = new URL(u).pathname;
    } catch {
      /* 保底用原串 */
    }
    // 同一张图的 ?w=800 缩略版不算第二张
    if (out.some((x) => {
      try {
        return new URL(x).pathname === path;
      } catch {
        return x === u;
      }
    })) return;
    out.push(u);
  };
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html);
  push(og?.[1]);
  push(cover);
  const re = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < 8) push(m[1]);
  return out.slice(0, 4);
}

/* ------------------------------------------------------------------ 跨语言比对 */

const EN_STOP = new Set(['the','and','for','with','this','that','from','your','into','game','games','new','official','trailer','launch','update','reveal','gameplay','full','first','look','more','than','you','all','are','now','out']);

function latinWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9:'-]{3,}/g) ?? []).filter((w) => !EN_STOP.has(w));
}

export function englishCorpus(titles: string[]): Set<string> {
  const set = new Set<string>();
  for (const t of titles) for (const w of latinWords(t)) set.add(w);
  return set;
}

/** 国内媒体的欧美新闻二手回流：标题/游戏名里的英文词已被英文源完整覆盖。 */
export function isSecondHand(c: SocialCandidate, corpus: Set<string>): boolean {
  if (!c.domestic || !c.gameName) return false;
  const words = latinWords(c.gameName);
  return words.length > 0 && words.every((w) => corpus.has(w));
}

/**
 * 桶的最终归属：有真机实机画面且确认官方一手 → 一律 gameplay（与「仅看实机」同一把尺子）；
 * 其余信模型；旧数据的 crossover 归 geek，未知值兜底 quirk。
 */
export function normalizeBucket(
  v: unknown,
  opts: { has_gameplay?: boolean; is_official_video?: boolean } = {},
): SocialScore['bucket'] {
  if (opts.has_gameplay && opts.is_official_video) return 'gameplay';
  const b = String(v ?? '').trim();
  if (b === 'gameplay' || b === 'quirk' || b === 'geek' || b === 'debate') return b;
  if (b === 'crossover') return 'geek';
  return 'quirk';
}

/** 国内一手启发式：B 站/国内源，且英文池里找不到同款英文词（纯中文标题默认算一手）。 */
export function cnExclusiveGuess(c: SocialCandidate, corpus: Set<string>): boolean {
  if (c.platform !== 'bilibili' && !c.domestic) return false;
  const words = latinWords(c.title);
  if (!words.length) return true;
  return !words.some((w) => corpus.has(w));
}

/** 海外英文频道：YouTube 且频道名不含中文，或 web 且非国内媒体。这一类永远不可能是「国内一手」。 */
export function isOverseasEnglish(c: Pick<SocialCandidate, 'platform' | 'author' | 'domestic'>): boolean {
  if (c.platform === 'youtube') return !/[\u4e00-\u9fa5]/.test(c.author || '');
  if (c.platform === 'web') return !c.domestic;
  return false;
}

const MAINSTREAM_CHANNEL = /playstation|xbox|nintendo|\bign\b|gamespot|pc gamer/i;

/** 海外主流频道 + 全球人尽皆知的头部 3A/长青 IP：导出时降权。 */
export const MAINSTREAM_IP =
  /生化危机|resident evil|光环|\bhalo\b|堡垒之夜|fortnite|生化奇兵|bioshock|丝之歌|silksong|漫威争锋|marvel rivals|装甲核心|armored core|王国之心|kingdom hearts|微软模拟飞行|flight simulator|使命召唤|call of duty|战地|battlefield|侠盗猎车|grand theft auto|\bgta\b|刺客信条|assassin'?s creed|塞尔达|zelda|最终幻想|final fantasy|怪物猎人|monster hunter|艾尔登法环|elden ring/i;

export function isMainstreamAaa(c: Pick<SocialCandidate, 'title' | 'sourceName'>): boolean {
  return MAINSTREAM_CHANNEL.test(c.sourceName) && MAINSTREAM_IP.test(c.title);
}

/* ------------------------------------------------------------------ 预筛 */

export interface SocialPrescreen {
  list: SocialCandidate[];
  dropped: Record<string, number>;
  stats: { youtube: string[]; youtubeFailed: string[]; geek: string[]; geekFailed: string[]; bili: Record<string, number>; media: number };
}

export async function fetchAll(): Promise<SocialPrescreen> {
  const dropped: Record<string, number> = {};
  const drop = (why: string) => (dropped[why] = (dropped[why] ?? 0) + 1);

  const [yt, bili, geek] = await Promise.all([fetchYouTube(), fetchBili(), fetchGeek()]);
  const media = await fetchExistingMedia();
  const corpus = englishCorpus([...yt.list, ...geek.list].map((c) => c.title));
  EN_TITLES = [...yt.list, ...geek.list].map((c) => c.title).slice(0, 14);
  const all = [...yt.list, ...bili.list, ...geek.list, ...media];

  const kept: SocialCandidate[] = [];
  for (const c of all) {
    if (!withinHours(c.publishedAt, SOCIAL_WINDOW_H)) {
      drop('超过 48 小时');
      continue;
    }
    if (c.mediaType === 'video' && !c.url) {
      drop('没有视频链接');
      continue;
    }
    // 节点类新闻允许先无图进候选：fillGallery 会去正文补海报，补不到也放行（运营可配官方图）
    if (c.mediaType === 'image' && !c.gallery.length && !c.milestone) {
      drop('没有可用图片');
      continue;
    }
    if (c.platform === 'youtube' && !ytTitleGate(c.title).pass) {
      drop('YouTube 标题不合格');
      continue;
    }
    if (c.platform === 'bilibili' && !c.biliFromLibrary && !biliTitleGate(c.title).pass) {
      drop('B 站二创/解说');
      continue;
    }
    if (!c.milestone && isSecondHand(c, corpus)) {
      drop('国内二手回流');
      continue;
    }
    // 海外英文源一律不是国内一手：杜绝 PlayStation 频道《漫威争锋》亮一手标
    c.cnExclusive = isOverseasEnglish(c) ? false : cnExclusiveGuess(c, corpus);
    kept.push(c);
  }

  await fillGallery(kept);
  // 补图之后仍然一张有效图都没有的图文，直接淘汰：否则线上是黑卡 + 「4 图」假角标
  const withMedia = kept.filter((c) => {
    if (c.mediaType === 'video') return true;
    c.gallery = cleanGallery(c.gallery);
    if (!c.image && c.gallery.length === 0) {
      drop('无有效图片');
      return false;
    }
    return true;
  });
  const merged = mergeCandidates(withMedia, socialConfig().limits.altUrlsPerCard).slice(0, socialConfig().limits.maxCandidates);
  if (yt.failed.length) log(`social: YouTube 未取到：${yt.failed.join('、')}`);
  if (geek.failed.length) log(`social: 泛极客未取到：${geek.failed.join('、')}`);
  return {
    list: merged,
    dropped,
    stats: {
      youtube: yt.ok,
      youtubeFailed: yt.failed,
      geek: geek.ok,
      geekFailed: geek.failed,
      bili: bili.stat,
      media: media.length,
    },
  };
}

/* ------------------------------------------------------------------ 打分 */

const SCORED_CACHE = new Set<string>();

function ensureTable(): void {
  exec(`CREATE TABLE IF NOT EXISTS social_items (
    key TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    media_type TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    image TEXT,
    gallery_json TEXT,
    alt_json TEXT,
    published_at TEXT,
    fetched_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    score_json TEXT,
    total INTEGER,
    scored_at TEXT
  )`);
  exec(`CREATE INDEX IF NOT EXISTS idx_social_pub ON social_items(published_at)`);
}

function loadScoredKeys(): Set<string> {
  if (SCORED_CACHE.size) return SCORED_CACHE;
  for (const r of q<{ key: string }>(`SELECT key FROM social_items WHERE scored_at IS NOT NULL`)) SCORED_CACHE.add(r.key);
  return SCORED_CACHE;
}

function upsertCandidate(c: SocialCandidate): void {
  exec(
    `INSERT INTO social_items (key, platform, media_type, title, url, image, gallery_json, alt_json, published_at, fetched_at, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       title = excluded.title, url = excluded.url, image = excluded.image,
       gallery_json = excluded.gallery_json, alt_json = excluded.alt_json,
       published_at = excluded.published_at, fetched_at = excluded.fetched_at, payload_json = excluded.payload_json`,
    c.key,
    c.platform,
    c.mediaType,
    c.title,
    c.url,
    c.image,
    JSON.stringify(c.gallery),
    JSON.stringify(c.altUrls),
    c.publishedAt,
    nowIso(),
    JSON.stringify({ ...c, mergeKey: undefined }),
  );
}

function saveScore(c: SocialCandidate, s: SocialScore, total: number): void {
  exec(
    `UPDATE social_items SET score_json = ?, total = ?, scored_at = ? WHERE key = ?`,
    JSON.stringify(s),
    total,
    nowIso(),
    c.key,
  );
}

let EN_TITLES: string[] = [];

function promptFor(c: SocialCandidate): string {
  const hours = Math.round(ageHours(c.publishedAt));
  return [
    `平台：${c.platform}（${c.mediaType === 'video' ? '视频' : '图文'}）`,
    `频道/UP 主：${c.author}（${c.sourceName}）`,
    `标题：${c.title}`,
    c.summary ? `简介：${c.summary}` : '',
    `发布：${hours} 小时前`,
    c.plays ? `播放量：${c.plays}` : '',
    `链接：${c.url}`,
    c.hint ? `这批是「趣味」词捞的，优先往 ${c.hint === 'geek' ? 'geek（极客整活）' : c.hint === 'quirk' ? 'quirk（图文趣闻）' : 'crossover'} 判。` : '',
    c.domestic
      ? '来源是国内媒体：只有「转译海外已报新闻」才把 cn_exclusive 判 false，内容本身有趣就正常给高分，不要因为「非一手」压内容分。'
      : '',
    c.domQuirk ? '这条来自主库「有趣」高分通道，重点评它够不够好笑/反差/有传播力。' : '',
    EN_TITLES.length ? `近 48h 英文源标题（判断 cn_exclusive 用）：${EN_TITLES.join(' / ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function scoreOne(c: SocialCandidate): Promise<number | null> {
  const opts = (maxTokens: number, temperature: number) => ({
    system: prompt(),
    temperature,
    maxTokens,
    model: llmConfig().cheapModel || undefined,
  });
  // 推理型 flash 模型偶尔会把 token 全烧在思考里、正文为空：第一次没抠出 JSON 就放宽预算再试一次。
  let raw = await chatJson<SocialScore>(promptFor(c), opts(1200, 0.4));
  if (!raw) raw = await chatJson<SocialScore>(promptFor(c), opts(3000, 0.3));
  if (!raw) return null;
  // 四维必须都给出数字：缺维度不能静默当 0（以前 `Number(x) || 0` 会把缺项算成 0 分，
  // 于是一条模型漏写某维的好素材会被判死），任一维缺失就放弃本条，下轮重打。
  const axisRaw = [raw.visual_hook, raw.punchiness, raw.shareability, raw.taptap_fit];
  if (axisRaw.some((v) => v === null || v === undefined || v === '' || !Number.isFinite(Number(v)))) {
    return null;
  }
  const axis = (v: unknown, max: number) => Math.max(0, Math.min(max, Math.round(Number(v))));
  const bucket = normalizeBucket(raw.bucket, {
    has_gameplay: Boolean(raw.has_gameplay),
    is_official_video: Boolean(raw.is_official_video),
  });
  const overseas = isOverseasEnglish(c);
  const s: SocialScore = {
    bucket,
    has_gameplay: Boolean(raw.has_gameplay),
    is_official_video: Boolean(raw.is_official_video),
    asia_edge: Boolean(raw.asia_edge),
    // 海外英文源强制 false；其余以模型判定为主，缺省时用启发式
    cn_exclusive: overseas ? false : typeof raw.cn_exclusive === 'boolean' ? raw.cn_exclusive : c.cnExclusive ?? false,
    is_mainstream_aaa: Boolean(raw.is_mainstream_aaa) || isMainstreamAaa(c),
    reply_note: String(raw.reply_note ?? '').slice(0, 80),
    visual_hook: axis(raw.visual_hook, 10),
    punchiness: axis(raw.punchiness, 10),
    shareability: axis(raw.shareability, 10),
    taptap_fit: axis(raw.taptap_fit, 10),
    why: String(raw.why ?? '').slice(0, 80),
    cn_hook: String(raw.cn_hook ?? '').replace(/[*`]/g, '').slice(0, 60),
    tweet_hook: String(raw.tweet_hook ?? '').slice(0, 280),
    tweet_reply_bait: String(raw.tweet_reply_bait ?? '').slice(0, 240),
    media_tip: String(raw.media_tip ?? '').replace(/[*`]/g, '').slice(0, 40),
  };
  // 纯 CG / 复刻合集 / 常规更新：视觉上限 2 分、总分封 60，避免霸屏
  // 测试/预下载节点本来就可能没有新视频（只有海报/公告），不按「纯 CG 播片」压分
  const cgish = !c.milestone && !c.domQuirk && !s.has_gameplay && (s.bucket === 'debate' || /collection|remaster|合集|复刻/i.test(c.title));
  if (cgish) {
    s.visual_hook = Math.min(s.visual_hook, 2);
    s.is_mainstream_aaa = s.is_mainstream_aaa || isMainstreamAaa(c);
  }
  const total = cgish ? Math.min(socialTotal(s), 60) : socialTotal(s);
  saveScore(c, s, total);
  return total;
}

/**
 * 送 LLM 的配额：分渠道保底，避免图文永远排在视频后面、每轮都赶不上导出。
 * B 站 18 / 图文与主库互通 18 / YouTube 14（独游与亚洲频道优先）；某路不足时名额顺延。
 */
export const SCORE_QUOTA = { bili: 18, image: 18, youtube: 14 } as const;

export function pickForScoring(list: SocialCandidate[], scored: Set<string>, limit: number): SocialCandidate[] {
  const fresh = list.filter((c) => !scored.has(c.key));
  const byPlay = (a: SocialCandidate, b: SocialCandidate) =>
    b.plays - a.plays || ageHours(a.publishedAt) - ageHours(b.publishedAt);

  // 节点快车道：白名单优先，其次其他节点；独立保底名额，不占正常配额。
  const milestones = fresh
    .filter((c) => c.milestone)
    .sort(
      (a, b) =>
        Number(Boolean(b.milestonePriority)) - Number(Boolean(a.milestonePriority)) ||
        ageHours(a.publishedAt) - ageHours(b.publishedAt),
    )
    .slice(0, Math.min(MILESTONE_QUOTA, limit));
  const picked: SocialCandidate[] = [...milestones];
  const taken = new Set(milestones.map((c) => c.key));
  const rest = fresh.filter((c) => !taken.has(c.key));

  // 国内「有趣」独立通道：排在最前，先拿 DOM_QUIRK_QUOTA 个保底名额，不和海外大新闻抢总排序。
  const domQuirk = rest
    .filter((c) => c.domQuirk && c.mediaType === 'image')
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || ageHours(a.publishedAt) - ageHours(b.publishedAt));
  const normalRest = rest.filter((c) => !c.domQuirk);
  const bili = normalRest.filter((c) => c.platform === 'bilibili').sort(byPlay);
  const image = normalRest.filter((c) => (c.mediaType === 'image' || c.platform === 'web') && !c.milestone)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || ageHours(a.publishedAt) - ageHours(b.publishedAt));
  const ytPriority = /wholesome|devolver|gematsu/i;
  const yt = normalRest.filter((c) => c.platform === 'youtube')
    .sort((a, b) => {
      const pa = ytPriority.test(a.sourceName) ? 1 : 0;
      const pb = ytPriority.test(b.sourceName) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return byPlay(a, b);
    });

  // 配额必须按剩余名额缩放：原来写死 18/18/14，加上 8 条节点快车道后只剩 40 个位置，
  // B 站与图文各拿满 18 后 YouTube 只剩 4 席，云端 YouTube 出榜长期只有 2 条就是这么来的。
  const normal = Math.max(0, limit - picked.length);
  // 国内有趣保底 → B 站保底 → 剩下在图文与 YouTube 之间按 18:14 分；
  // 不再让图文先吃满 18 把 YouTube 挤到只剩 4 席。
  // 国内有趣通道没货时，这部分名额让回正常配额（不能空占）
  const qd = Math.min(DOM_QUIRK_QUOTA, domQuirk.length, normal);
  const normalNoQuirk = normal - qd;
  const qb = Math.min(SCORE_QUOTA.bili, normalNoQuirk);
  const remain = normalNoQuirk - qb;
  const base = SCORE_QUOTA.image + SCORE_QUOTA.youtube;
  const qi = Math.floor((remain * SCORE_QUOTA.image) / base);
  const qy = remain - qi;

  const take = (src: SocialCandidate[], quota: number) => {
    const room = Math.max(0, limit - picked.length);
    picked.push(...src.slice(0, Math.min(quota, room)));
  };
  take(domQuirk, qd);
  take(bili, qb);
  take(image, qi);
  take(yt, qy);

  // 还有余量：按总量从大到小顺延
  if (picked.length < limit) {
    const spill = [...domQuirk.slice(qd), ...bili.slice(qb), ...image.slice(qi), ...yt.slice(qy)].sort(byPlay);
    picked.push(...spill.slice(0, limit - picked.length));
  }
  return picked.slice(0, limit);
}

/* ------------------------------------------------------------------ 导出 */

const OUT = join(APP_ROOT, 'public', 'data');

function writeJson(name: string, data: unknown): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, name), JSON.stringify(data, null, 1), 'utf8');
}

export interface SocialRow {
  key: string;
  platform: string;
  media_type: string;
  title: string;
  url: string;
  image: string | null;
  gallery_json: string;
  alt_json: string;
  published_at: string | null;
  payload_json: string;
  score_json: string;
  total: number;
}

export function rowsToEntries(rows: SocialRow[], maxHours: number, now = Date.now()): SocialEntry[] {
  const minTotal = socialConfig().limits.exportMinTotal;
  const out: SocialEntry[] = [];
  for (const r of rows) {
    if (r.total == null || !r.score_json) continue;
    const hrs = ageHours(r.published_at, now);
    if (hrs > maxHours || hrs > SOCIAL_WINDOW_H) continue;
    const s = JSON.parse(r.score_json) as SocialScore;
    if (isFakeOfficial(s)) continue;
    const payload = JSON.parse(r.payload_json) as SocialCandidate;
    // 国内一手只给 B 站或国内媒体：同一个判定量用到底（门槛放宽、72h 衰减 0.65、×1.1 加权、导出字段），
    // 以前后面几处直接用模型给的 s.cn_exclusive，未过来源闸门的条目也会享受加权。
    const cnExcl = Boolean(s.cn_exclusive) && (r.platform === 'bilibili' || Boolean(payload.domestic));
    // 稀缺题材单独放宽到 60 分：国内一手、或白名单新游节点（仍要过 60，防低质水稿）
    const scarce = cnExcl || isMilestoneTitle(r.title);
    if (r.total < Math.min(minTotal, scarce ? 60 : minTotal)) continue;
    const altUrls = JSON.parse(r.alt_json || '[]') as Array<{ platform: string; url: string }>;
    const gallery = cleanGallery(JSON.parse(r.gallery_json || '[]') as string[]);
    // 只有正文里的站点头图、没有真图的老数据，不要再上黑卡
    if (r.media_type !== 'video' && !r.image && gallery.length === 0) continue;
    out.push({
      ...payload,
      platform: r.platform as SocialCandidate['platform'],
      mediaType: r.media_type === 'video' ? 'video' : 'image',
      image: r.image,
      gallery,
      altUrls,
      alt_urls: altUrls,
      published_at: r.published_at ?? undefined,
      bucket: normalizeBucket(s.bucket, { has_gameplay: s.has_gameplay, is_official_video: s.is_official_video }),
      has_gameplay: s.has_gameplay,
      is_official_video: s.is_official_video,
      asia_edge: s.asia_edge,
      cn_exclusive: cnExcl,
      is_mainstream_aaa: Boolean(s.is_mainstream_aaa),
      reply_note: s.reply_note ?? '',
      total: r.total,
      // 0.75 只压「没实机的海外大作」；有实机就不降，免得大厂实机预告被误伤
      decayed:
        Math.round(r.total * decayForEntry(hrs, cnExcl) * (cnExcl ? 1.1 : 1) * (s.is_mainstream_aaa && !s.has_gameplay ? 0.75 : 1) * 10) / 10,
      hours_ago: Math.round(hrs),
      cn_hook: s.cn_hook,
      tweet_hook: s.tweet_hook,
      tweet_reply_bait: s.tweet_reply_bait,
      media_tip: s.media_tip,
      why: s.why,
    });
  }
  // 榜单默认按质量分（total）排；时效只做 72h 上限与徽标，不再用衰减分决定排位
  return out.sort((a, b) => b.total - a.total || b.decayed - a.decayed);
}

/** 同一场事件的关键词（《游戏名》+ 预下载/公测/定档…）。 */
const EVENT_WORD = /预下载|预注册|预约|定档|发售日|首发|公测|上线|开测|首测|测试招募|首曝|实机演示|实机|预告片|预告|联动|版本更新|资料片|DLC|试玩|Demo/i;

/** 《X》+ 同一类事件 → 同名事件 key；任一缺省返回空串。 */
export function eventKeyOf(title: string): string {
  const t = String(title ?? '');
  const m = t.match(/《([^》]{2,40})》/);
  if (!m) return '';
  const ev = (t.match(EVENT_WORD) || [''])[0].toLowerCase();
  return ev ? `${m[1].trim().toLowerCase()}|${ev}` : '';
}

/** 导出前再合一次：同一场发布会被不同频道/中文改写拆成多条，按强特征词与标题相似度收口。 */
export function dedupeEntries(entries: SocialEntry[]): SocialEntry[] {
  const out: SocialEntry[] = [];
  for (const e of [...entries].sort((a, b) => b.decayed - a.decayed)) {
    const mk = socialMergeKey(e.title);
    const toks = strongTokens(e.title).filter((t) => t.length >= 7);
    const ek = eventKeyOf(e.title);
    const hit = out.find((o) => {
      const om = socialMergeKey(o.title);
      if (om && mk && om === mk) return true;
      const shared = strongTokens(o.title).filter((t) => toks.includes(t));
      if (shared.length) return true;
      if (om.length >= 6 && mk.length >= 6 && similarity(om, mk) >= 0.72) return true;
      const ok = eventKeyOf(o.title);
      return Boolean(ek && ok && ek === ok);
    });
    if (!hit) {
      out.push(e);
      continue;
    }
    const alts = [...hit.alt_urls];
    for (const a of [{ platform: e.platform, url: e.url }, ...e.alt_urls]) {
      if (alts.length >= 3) break;
      if (!alts.some((x) => x.url === a.url)) alts.push(a);
    }
    hit.alt_urls = alts;
    hit.altUrls = alts;
    hit.gallery = [...new Set([...hit.gallery, ...e.gallery])].slice(0, 4);
  }
  return out;
}

/** 泛极客外部源（Hackaday 这类）单源最多 2 条，让版面主体仍是游戏。 */
export function capGeekSources(entries: SocialEntry[], perSource = 2): SocialEntry[] {
  const used = new Map<string, number>();
  const out: SocialEntry[] = [];
  for (const e of entries) {
    if (e.platform !== 'web') {
      out.push(e);
      continue;
    }
    const src = (e.source || e.author || '').trim().toLowerCase() || 'web';
    const n = used.get(src) ?? 0;
    if (n >= perSource) continue;
    used.set(src, n + 1);
    out.push(e);
  }
  return out;
}

export function exportSocial(maxHours = 48): { counts: Record<string, number>; top: SocialEntry[] } {
  ensureTable();
  const since = new Date(Date.now() - SOCIAL_WINDOW_H * 3600 * 1000).toISOString();
  const rows = q<SocialRow>(
    `SELECT key, platform, media_type, title, url, image, gallery_json, alt_json, published_at, payload_json, score_json, total
       FROM social_items WHERE scored_at IS NOT NULL AND published_at >= ?`,
    since,
  );
  const counts: Record<string, number> = {};
  let top: SocialEntry[] = [];
  for (const h of [24, 48, 72]) {
    const entries = capGeekSources(dedupeEntries(rowsToEntries(rows, h))).sort(
      (a, b) => b.total - a.total || b.decayed - a.decayed,
    );
    writeJson(`social-${h}.json`, { generated_at: nowIso(), window_hours: h, entries });
    counts[`social-${h}`] = entries.length;
    if (h === 72) top = entries;
  }
  return { counts, top };
}

/* ------------------------------------------------------------------ 主流程 */

export interface SocialRunResult {
  candidates: number;
  fresh: number;
  scored: number;
  failed: number;
  counts: Record<string, number>;
  dropped: Record<string, number>;
  stats: SocialPrescreen['stats'];
  top: SocialEntry[];
}

export async function runSocial(opts: { limit?: number; dry?: boolean; rescore?: boolean } = {}): Promise<SocialRunResult> {
  ensureTable();
  const cfg = socialConfig();
  log('social: 采集四路信源（YouTube / B站三层 / 泛极客 / 现有媒体库）…');
  const pre = await fetchAll();
  log(
    `social: 候选 ${pre.list.length} 条；YouTube ${pre.stats.youtube.length} 个源 / B站 热门 ${pre.stats.bili.popular}·搜索 ${pre.stats.bili.search}·UID ${pre.stats.bili.uid}·趣味 ${pre.stats.bili.fun ?? 0} / 泛极客 ${pre.stats.geek.length} 个源 / 现库 ${pre.stats.media} 条`,
  );
  for (const c of pre.list) upsertCandidate(c);

  if (opts.dry) {
    return { candidates: pre.list.length, fresh: 0, scored: 0, failed: 0, counts: {}, dropped: pre.dropped, stats: pre.stats, top: [] };
  }

  let scored = 0;
  let failed = 0;
  const pending = pickForScoring(pre.list, opts.rescore ? new Set<string>() : loadScoredKeys(), opts.limit ?? cfg.limits.scorePerRun);
  if (!hasLlm()) {
    log('social: 没有配置 LLM_API_KEY，跳过打分');
  } else if (!pending.length) {
    log('social: 本轮没有新素材需要打分（其余都命中缓存）');
  } else {
    log(`social: 送 LLM 打分 ${pending.length} 条…`);
    let firstErr = '';
    const conc = Math.max(1, Math.min(4, llmConfig().concurrency));
    for (let i = 0; i < pending.length; i += conc) {
      const batch = pending.slice(i, i + conc);
      const res = await Promise.all(
        batch.map((c) =>
          scoreOne(c).catch((e: Error) => {
            if (!firstErr) firstErr = e.message;
            return null;
          }),
        ),
      );
      for (const r of res) {
        if (r == null) failed++;
        else scored++;
      }
    }
    log(`social: 打分完成 ${scored} 条${failed ? `（失败 ${failed}）` : ''}${firstErr ? ` 首个错误：${firstErr.slice(0, 160)}` : ''}`);
  }

  const { counts, top } = exportSocial(SOCIAL_WINDOW_H);
  log(`social: 导出 ${JSON.stringify(counts)}；Top ${top.length} 条`);
  return { candidates: pre.list.length, fresh: pre.list.length, scored, failed, counts, dropped: pre.dropped, stats: pre.stats, top };
}
