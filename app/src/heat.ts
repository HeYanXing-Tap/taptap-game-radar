/**
 * 站内热度事实：把 B 站头部视频的播放量整理成一句能喂给模型的话。
 *
 * 为什么要单独一层：`bili.ts` 只负责「查」，不碰数据库；
 * 而打分时同一个游戏名会被多篇文章反复问到（一篇文章一条），
 * 不缓存的话一天能白打几十次请求。所以这里做 24 小时缓存。
 *
 * 对引进业务的意义：Steam 评价数只说明「国外有人在玩」，
 * B 站播放量才说明「国内有没有人在看」——两者都高是成熟标的，
 * 前者高后者低是「还没被国内看见」的首曝窗口，判断完全不同。
 */
import { median, searchPlays, type BiliHeat } from './bili.ts';
import { log, q } from './db.ts';

const CACHE_HOURS = 24;

/**
 * 单条爆款的播放门槛（30 万）。
 * 首爆初期往往只有一两条视频，用中位数会把「一条 50 万播放」压成 0.2 万；
 * 只要这条视频够热、标题又确实对得上这款游戏，就值得当成「国内有人看」。
 */
const SOLO_HOT_PLAYS = 300_000;

/**
 * 噪声标题：教程、二创工程文件、剪辑素材包、整合包安装教程。
 * 这些视频的播放量属于「工具/素材」需求，不是「游戏被讨论」。
 */
const NOISE_TITLE = /(教程|剪辑|字幕|插件|素材|安装包|\bPR\b|\bAE\b|\bPS\b)/;

/**
 * 只保留标题里真的出现这款游戏名的视频。
 * B站搜索对长尾词会分词兜底，把「央视曝光交友软件」「同名音乐视频」这类无关内容混进来，
 * 直接算总播放量会得到「17.5 万播放，最高一条为无关视频」这种自相矛盾的事实。
 */
function relatedOnly(h: BiliHeat, name?: string): BiliHeat {
  if (!name) return h;
  const tokens = (name.match(/[\u4e00-\u9fa5]{2,}|[a-z0-9]{2,}/gi) ?? [])
    .map((t) => t.toLowerCase())
    .filter((t) => !/^[0-9]+$/.test(t));
  if (!tokens.length) return h;

  // 拉丁词必须整词命中：`Spirit Binder` 不能因为标题里有「Team Spirit」（CS 战队）
  // 就被算成它自己的热度——那 187 万播放跟这游戏一点关系都没有。
  const hit = (text: string, tok: string): boolean => {
    if (/^[a-z0-9 ]+$/.test(tok)) return new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text);
    return text.includes(tok);
  };
  const multi = tokens.length >= 2;
  // 教程/剪辑/插件/安装包这类标题说明「有人在用这款游戏做内容」，不代表游戏本身在传播。
  // 它们会把中位数和条数一起抬高，让一个没人讨论的游戏看起来「国内很热」。
  // 但如果游戏名本身就含这些词（比如就叫《剪辑模拟器》），不拦——那是它自己的名字。
  const nameIsNoisy = NOISE_TITLE.test(name);
  const top = h.top.filter((v) => {
    const t = `${v.title} ${v.author ?? ''}`;
    if (!nameIsNoisy && NOISE_TITLE.test(v.title)) return false;
    // 多词名要求全部命中，单词名要求整词命中
    return multi ? tokens.every((tok) => hit(t, tok)) : hit(t, tokens[0]);
  });
  // 只有一条相关视频时：播放量够高（首爆常见）就算；否则不足以说明「国内有人看」，宁可当没有
  const soloHot = top.length === 1 && (top[0].plays || 0) >= SOLO_HOT_PLAYS;
  if (top.length < 2 && !soloHot) return { ...h, top: [], totalPlays: 0, vids: 0, medianPlays: 0 };
  if (top.length === h.top.length) {
    return { ...h, top, totalPlays: top.reduce((n, v) => n + (v.plays || 0), 0), vids: top.length, medianPlays: median(top.map((v) => v.plays || 0)) };
  }
  return {
    ...h,
    top,
    totalPlays: top.reduce((n, v) => n + (v.plays || 0), 0),
    vids: top.length,
    medianPlays: median(top.map((v) => v.plays || 0)),
  };
}

export function biliLine(h: BiliHeat, name?: string): string {
  const wan = (n: number) => `${(n / 10000).toFixed(1)} 万`;
  const rel = relatedOnly(h, name);
  // 一条相关视频都没有就当作「没有这个事实」，不要输出「0 条 / 0 播放」这种占位。
  if (!rel.top.length || rel.vids <= 0) return '';
  const days = rel.days ?? 14;
  const med = rel.medianPlays ?? 0;
  const head = rel.top[0];
  // 只说「近 N 天的中位数」，不说「头部 5 条合计」——合计会被单条爆款或历史老视频带偏。
  const parts = [`B站近 ${days} 天 ${rel.vids} 条相关视频，播放中位数 ${wan(med)}`];
  if (head) parts.push(`最高《${head.title.slice(0, 28)}》${wan(head.plays)}播放`);
  // 「几乎没人拍」得配上确实很低的中位数，否则会出现「2 条视频、中位数 30 万」却说没人拍的矛盾
  if (rel.vids < 3 && med < 1) parts.push('相关视频很少，国内几乎没人拍');
  return parts.join('；');
}

/** 查一个作品在 B 站的热度，带 24 小时库内缓存。查不到也缓存，避免反复空转。 */
export async function biliHeatFor(name: string, opts: { fresh?: boolean } = {}): Promise<BiliHeat | null> {
  const row = q<{ bili_json: string | null; bili_at: string | null }>(
    'SELECT bili_json, bili_at FROM games WHERE name = ?',
    name
  )[0];
  if (row && !opts.fresh && row.bili_at) {
    const age = Date.now() - new Date(row.bili_at).getTime();
    if (age < CACHE_HOURS * 3_600_000) {
      try {
        return row.bili_json ? (JSON.parse(row.bili_json) as BiliHeat) : null;
      } catch {
        /* 缓存坏了就重查 */
      }
    }
  }

  let heat: BiliHeat | null = null;
  try {
    heat = await searchPlays(name, { limit: 5 });
  } catch (e) {
    log(`[bili] ${name} 查询失败：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }

  const now = new Date().toISOString();
  q(
    `INSERT INTO games (name, first_at, last_at, mentions, bili_json, bili_at)
     VALUES (?, ?, ?, 0, ?, ?)
     ON CONFLICT(name) DO UPDATE SET bili_json = excluded.bili_json, bili_at = excluded.bili_at`,
    name,
    now,
    now,
    heat ? JSON.stringify(heat) : null,
    now
  );
  return heat;
}
