import { exec, log, nowIso, q } from './db.ts';
import { board } from './pipeline.ts';
import { computeHeat } from './cluster.ts';
import { hasLlm } from './config.ts';
import { chat } from './llm.ts';
import { toZhTime } from './parsers.ts';
import { buildPools, type PooledEntry, type PoolStage } from './pools.ts';
import { displayScore, diversify } from './rank.ts';
import { rising } from './snapshots.ts';
import { hypeAll } from './steam.ts';

function today(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

/** 若干天后的日期（北京时区），回放时用来裁掉超出 --days 的老存档。 */
function dayOffset(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

/** 某一天结束的时刻（北京 23:59:59）。历史回放都以它为「当时的现在」。 */
function endOfDay(date: string): number {
  const t = Date.parse(`${date}T23:59:59+08:00`);
  return Number.isFinite(t) ? t : Date.now();
}

const AXIS_LABEL: Record<string, string> = {
  quirk: '谈资',
  reach: '外溢',
  window: '时机',
  craft: '可做',
  fit: '匹配',
  quality: '品质',
  category: '品类',
  business: '商业',
  momentum: '势能',
  landing: '落地',
};

function fmtAxes(axes: Array<{ key: string; score: number; why: string }>): string {
  return axes.map((a) => `${AXIS_LABEL[a.key] ?? a.key} ${a.score}`).join(' · ');
}

const POOL_SECTIONS: Array<{ key: PoolStage; label: string; note: string }> = [
  { key: 'upcoming', label: '抢跑', note: '还没上线 / 只有 Demo' },
  { key: 'launch', label: '首发', note: '上线 1–14 天' },
  { key: 'surge', label: '黑马', note: '上线 15–180 天' },
];

export interface Digest {
  date: string;
  markdown: string;
  topicCount: number;
  gameCount: number;
  pools: Record<PoolStage, number>;
}

export interface DigestOpts {
  /** 站在哪个时刻。默认现在；历史回放传那一天 23:59:59。 */
  asOf?: number;
  /** 是否让模型写导读。历史回放一律 false——回放不该花钱，也不该改历史语气。 */
  intro?: boolean;
}

/** 7 天评价数增幅（appid → ratio），按 asOf 那一天算。 */
function growthMapAsOf(asOf: number): Map<number, number> {
  const map = new Map<number, number>();
  const day = new Date(asOf).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  for (const r of rising({ days: 7, minReviews: 1, limit: 5000, asOfDay: day })) {
    // pools.ts 按「倍数」口径（1.2 = 涨 20%），rising 给的是增量比（0.2），这里补齐
    if (r.appid && Number.isFinite(r.ratio)) map.set(Number(r.appid), 1 + Number(r.ratio));
  }
  // 与官网 export 的 growthMap() 同一口径：7 天算不出来的，用跨度 ≥2 天的 3 天涨速补。
  for (const r of rising({ days: 3, minReviews: 1, limit: 5000, asOfDay: day })) {
    const id = Number(r.appid);
    if (!id || map.has(id) || !Number.isFinite(r.ratio)) continue;
    const span = (Date.parse(r.dayTo) - Date.parse(r.dayFrom)) / 86_400_000;
    if (span < 2) continue;
    map.set(id, 1 + Number(r.ratio));
  }
  return map;
}

/**
 * 日报：选题一节（时间衰减 + 同游戏限流）+ 重点游戏三池 + 热点补充。规则化生成，模型只写导读。
 *
 * asOf 决定「站在哪一天看」：窗口、衰减、快照全跟着它走，
 * 所以同一套代码既能出今天的日报，也能回放 11-30 那天筛出了什么。
 */
export async function buildDigestAt(
  date: string,
  opts: DigestOpts & { store?: boolean } = {}
): Promise<Digest> {
  const asOf = opts.asOf ?? Date.now();
  const wantIntro = opts.intro !== false;

  // --- 选题：一天的窗口，过门槛，按衰减分排序，再做同游戏限流 ---
  // 这一步以前是「取前 12 条原始分」，于是 GTA6 那种一对多事件会把整屏占满；
  // 现在与网页榜用的是同一套规则（`src/rank.ts`），网页和存档不会互相打架。
  const topicAll = board('topic', { days: 1, limit: 200, asOf });
  const topicRanked = topicAll
    .map((e) => ({ ...e, display_score: displayScore(e, asOf) }))
    .sort((a, b) => b.display_score - a.display_score || b.total - a.total);
  const topic = diversify(topicRanked, 12).slice(0, 12);

  // --- 重点游戏：三池，各取固定名额 ---
  // 存档里不再是一张「N 条过硬门槛」的平铺榜：抢跑/首发/黑马是三种不同的判断，
  // 混在一起排大小看不出「今天该先打哪个电话」。
  // 与官网导出完全同一套输入：官网三池 ignoreWindow（作品池不按稿子时间窗切），
  // 且传入当前全量 Steam 榜单做权威 hype；否则同一天的日报与网站名单会不一致。
  const gameAll = board('game', { days: 14, limit: 5000, onlyPassing: false, ignoreWindow: true, asOf });
  const hype = await hypeAll();
  const pools = buildPools(gameAll as PooledEntry[], { growth: growthMapAsOf(asOf), hype });

  const hot = computeHeat(asOf).slice(0, 8);

  let intro = '';
  if (wantIntro && hasLlm() && (topic.length || pools.all.length)) {
    try {
      intro = await chat(
        `今天是 ${date}。下面是今天游戏资讯雷达筛出的选题候选和重点游戏候选，请写一段 80 字以内的导读，口吻像游戏媒体编辑在早会上说话，点出今天最值得注意的一两件事，不要罗列，不要用「综上所述」。\n\n选题：${topic.slice(0, 5).map((t) => t.title).join('；')}\n重点游戏：${pools.all.slice(0, 5).map((t) => t.games?.[0] || t.title).join('；')}`,
        { system: '你是 TapTap 游戏频道的资深编辑，说话直接、有判断、不用套话。', temperature: 0.7, maxTokens: 300 }
      );
      intro = intro.trim();
      // 模型偶尔不听话，把 JSON 或代码块当导读吐回来，直接丢掉
      if (/^[\[{`]|```/.test(intro)) intro = '';
    } catch {
      intro = '';
    }
  }

  const L: string[] = [];
  L.push(`# 游戏资讯雷达 · ${date}`);
  L.push('');
  if (intro) {
    L.push(`> ${intro}`);
    L.push('');
  }

  L.push(`## 一、选题雷达（${topic.length} 条）`);
  L.push('');
  if (topic.length === 0) {
    L.push('_今天没有过门槛的选题候选。_');
  }
  topic.forEach((t, i) => {
    // 衰减只在排序上生效，展示时两个数都给：原始分代表「值不值得做」，
    // 排序分代表「今天早上还来不来得及做」。两者一致时只显示一个。
    const raw = Number(t.total);
    const shown = t.display_score;
    const scoreText = shown != null && Math.abs(shown - raw) >= 0.05 ? `**${raw} 分**（排序 ${shown}）` : `**${raw} 分**`;
    L.push(`### ${i + 1}. ${t.title}`);
    L.push(`${scoreText} · ${t.source_name} · ${toZhTime(t.published_at)} · ${fmtAxes(t.axes)}`);
    L.push('');
    L.push(`**判断**：${t.verdict}`);
    if (t.angle) L.push(`**角度**：${t.angle}`);
    if (t.against) L.push(`**风险**：${t.against}`);
    L.push('');
    L.push(`[原文](${t.url})`);
    L.push('');
  });

  L.push(`---`);
  L.push('');
  L.push(`## 二、重点游戏雷达 · 三池（${pools.all.length} 条）`);
  L.push('');
  for (const sec of POOL_SECTIONS) {
    const list = pools[sec.key];
    L.push(`### ${sec.label} · ${list.length} 条（${sec.note}）`);
    L.push('');
    if (!list.length) {
      L.push('_无_');
      L.push('');
      continue;
    }
    // 用无序列表而不是 `1. 2. 3.`：存档页的极简 markdown 只认 `- `，
    // 有序列表会被渲染成一段段落，三条挤成一坨。
    list.forEach((g) => {
      const name = g.games?.length ? g.games[0] : g.game_key || g.title;
      const score = g.stage_score != null ? `池内 ${g.stage_score} 分` : `${g.total} 分`;
      L.push(`- **《${name}》 · ${score}** — ${g.verdict}`);
      const sub: string[] = [];
      if (g.pool_why) sub.push(`凭什么进池：${g.pool_why}`);
      sub.push(g.source_name);
      L.push(`  <sub>${sub.join(' · ')} · [原文](${g.url})</sub>`);
    });
    L.push('');
  }

  L.push('---');
  L.push('');
  L.push('## 三、当前热点（按独立来源数排，48h 半衰）');
  L.push('');
  for (const h of hot) {
    L.push(`- **${h.heat}** · ${h.sources} 源 · ${h.title}`);
    if (h.source_names) L.push(`  <sub>${h.source_names}</sub>`);
  }
  L.push('');

  const markdown = L.join('\n');
  const poolCounts = {
    upcoming: pools.upcoming.length,
    launch: pools.launch.length,
    surge: pools.surge.length,
  };

  if (opts.store !== false) {
    exec(
      `INSERT INTO digests (date, kind, markdown, data_json, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT(date, kind) DO UPDATE SET markdown=excluded.markdown, data_json=excluded.data_json, created_at=excluded.created_at`,
      date,
      'daily',
      markdown,
      JSON.stringify({
        topicCount: topic.length,
        gameCount: pools.all.length,
        pools: poolCounts,
        hot,
        asOf: new Date(asOf).toISOString(),
      }),
      nowIso()
    );
  }

  log(
    `日报已生成：${date}，选题 ${topic.length} 条，重点游戏 ${pools.all.length} 条` +
      `（抢跑 ${poolCounts.upcoming} / 首发 ${poolCounts.launch} / 黑马 ${poolCounts.surge}）`
  );
  return { date, markdown, topicCount: topic.length, gameCount: pools.all.length, pools: poolCounts };
}

/** 今天的日报（cron 每次 run 的最后一步）。 */
export async function buildDigest(dateStr?: string): Promise<Digest> {
  // 不传日期 = 今天的定时日报（可以花钱写导读）。
  // 显式传了日期：按那一天 23:59:59 的视角重建（asOf），且历史日期不再调模型改语气，
  // 否则 `digest --date=过去` 会用今天的数据覆盖历史、且不可恢复。
  if (!dateStr) return buildDigestAt(today(), { intro: true });
  const isToday = dateStr === today();
  return buildDigestAt(dateStr, { asOf: endOfDay(dateStr), intro: isToday });
}

/**
 * 历史回放：把已有的每一天存档按当前规则重算一遍。
 *
 * 「站在那天结束」的判定：
 *   · 条目窗口 —— 只要 `COALESCE(published_at, fetched_at) <= D 23:59:59` 的；
 *   · 时间衰减 —— 相对 D 而不是今天；
 *   · 涨速 —— 只认 D 及以前攒下的快照；
 *   · 三池 —— 同样以 D 为基准（年龄仍来自 facts，不改）。
 * 全程不调用模型（导读保留为空），只重写 `digests` 表。
 */
export async function replayDigests(opts: { days?: number } = {}): Promise<Digest[]> {
  const rows = q<{ date: string }>(`SELECT DISTINCT date FROM digests WHERE kind = 'daily' ORDER BY date DESC`);
  const floor = opts.days ? dayOffset(-Math.abs(opts.days)) : null;
  const dates = rows.map((r) => r.date).filter((d) => !floor || d >= floor);
  const out: Digest[] = [];
  for (const date of dates) {
    const d = await buildDigestAt(date, { asOf: endOfDay(date), intro: false });
    out.push(d);
  }
  log(`历史回放完成：重算 ${out.length} 天存档（${dates[dates.length - 1] ?? '-'} → ${dates[0] ?? '-'}）`);
  return out;
}

export function listDigests(limit = 30): Array<{ date: string; kind: string }> {
  return q<{ date: string; kind: string }>('SELECT date, kind FROM digests ORDER BY date DESC LIMIT ?', limit);
}

export function getDigest(date: string, kind = 'daily'): string | null {
  const r = q<{ markdown: string }>('SELECT markdown FROM digests WHERE date=? AND kind=?', date, kind)[0];
  return r?.markdown ?? null;
}
