/**
 * 存档页的「按周复盘」聚合。
 *
 * 按天平铺有个硬伤：同一款游戏、同一个话题会连着几天各占一条，
 * 一周翻下来看到的是「GTA6 补丁、GTA6 原声、GTA6 销量」，真正的新东西被挤到看不见。
 * 所以存档改成按自然周（周一–周日）聚合：
 *
 *   1. 选题：按「游戏主体 / 核心专词」归组，每组只留本周分最高的一条，
 *      其余同类条目收进该组的 related，主列表因此能装下 15–20 个不同的话题。
 *   2. 重点游戏：把本周每一天的三池结果合起来去重，同一款只留池内分最高的一条，
 *      并记下它这一周出现了几天。
 *
 * 全部只读 `radar.db` 里已有的分数，不调用模型；`asOf` 走参数，历史可复现。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { APP_ROOT } from './config.ts';
import { board } from './pipeline.ts';
import { buildPools, type PooledEntry } from './pools.ts';
import { rising } from './snapshots.ts';
import { displayScore, normGame } from './rank.ts';
import { parseEvidence } from './evidence.ts';
import { thresholdFor } from './score.ts';
import { q } from './db.ts';
import type { BoardEntry } from './pipeline.ts';

const TZ = 8 * 3_600_000;
const DAY = 86_400_000;

/** 只留最近 12 周，再多也没人往回翻。 */
const MAX_WEEKS = 12;
/** 每周主列表最多几组高价值话题。 */
const MAX_GROUPS = 18;
/** 每组最多收几条同类。 */
const MAX_RELATED = 8;

/**
 * 归组时被当成噪声的词。
 * 这些词几乎出现在每一条标题里，拿它们归组等于没归组。
 */
const STOP = new Set([
  '游戏', '玩家', '发售', '公布', '官方', '评测', '宣布', '上线', '曝光', '回应',
  '消息', '新闻', '最新', '今日', '我们', '他们', '这个', '那个', '一款', '全新',
  '正式', '确认', '传闻', '爆料', '更新', '版本', '开发', '推出', '采访', '表示',
  '认为', '发现', '已经', '可以', '将会', '同时', '目前', '时间', '内容', '作品',
  '类型', '支持', '免费', '销量', '收入', '在线', '测试', '预告', '演示', '直播',
  // 高频动词/通用名词：它们出现在无数条标题里，拿它们归组只会把不相干的事粘在一起
  '取消', '延期', '停服', '退款', '涨价', '降价', '合作', '起诉', '和解', '官宣',
  '定档', '开分', '评分', '销量', '价格', '折扣', '回归', '重启', '关闭', '裁员',
  '收购', '投资', '起诉', '维权', '道歉', '回应', '澄清', '曝光', '泄露', '传闻',
  '发售日', '新作', '续作', '重制', '移植', '联名', '联动', '内测', '公测', '首测',
  'steam', 'the', 'and', 'for', 'with', 'from', 'new', 'game', 'games', 'this',
]);

export interface WeeklyItem {
  title: string;
  total: number;
  display: number;
  source: string;
  published_at: string | null;
  first_captured_at: string | null;
  url: string;
  tier: number;
}

export interface WeeklyGroup extends WeeklyItem {
  key: string;
  /** 归组依据：游戏名 / 核心专词 / 单条标题。 */
  by: 'game' | 'word' | 'solo';
  game: string | null;
  related: WeeklyItem[];
}

export interface WeeklyGame {
  name: string;
  pool: 'upcoming' | 'launch' | 'surge';
  score: number;
  /** 这一周在榜单上出现了几天。 */
  days: number;
  /** 紧凑指标胶囊：上线 19天 / 评价 2638条 / 好评 97% / B站 136.4万。 */
  pills: string[];
  verdict: string;
  angle: string;
  facts: string | null;
  stage_label: string | null;
  /** 封面（实机图优先），给详情抽屉用。 */
  cover: string | null;
  source: string;
  url: string;
  image: string | null;
  shot: string | null;
  appid: number | null;
  first_captured_at: string | null;
}

export interface Week {
  key: string;
  /** 「本周 11.30–12.02」/「上周 11.23–11.29」/「11.16–11.22」 */
  label: string;
  from: string;
  to: string;
  topics: WeeklyGroup[];
  games: { upcoming: WeeklyGame[]; launch: WeeklyGame[]; surge: WeeklyGame[] };
  counts: { topics: number; groups: number; games: number };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localDay(ts: number): string {
  return new Date(ts + TZ).toISOString().slice(0, 10);
}

function dayStart(day: string): number {
  return Date.parse(`${day}T00:00:00+08:00`);
}

function mondayOf(day: string): string {
  const t = dayStart(day);
  const dow = new Date(t + TZ).getUTCDay(); // 0 = 周日
  return localDay(t - ((dow + 6) % 7) * DAY);
}

function addDays(day: string, n: number): string {
  return localDay(dayStart(day) + n * DAY);
}

/** `2026-11-30` → `11.30` */
function shortDay(day: string): string {
  const [, m, d] = day.split('-');
  return `${Number(m)}.${pad2(Number(d))}`;
}

/** 标题里值得当「核心专词」的片段：中文 2–4 字、英文 3 字母以上。 */
function candidateWords(title: string): string[] {
  const out = new Set<string>();
  for (const run of title.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    for (let len = 2; len <= 4; len += 1) {
      for (let i = 0; i + len <= run.length; i += 1) {
        const w = run.slice(i, i + len);
        if (!STOP.has(w)) out.add(w);
      }
    }
  }
  for (const tok of title.match(/[A-Za-z][A-Za-z0-9]{2,}/g) ?? []) {
    const w = tok.toLowerCase();
    if (!STOP.has(w)) out.add(w);
  }
  return [...out];
}

function toItem(e: BoardEntry, now: number): WeeklyItem {
  return {
    title: e.title,
    total: Math.round(e.total),
    display: displayScore(e, now),
    source: e.source_name,
    published_at: e.published_at,
    first_captured_at: e.first_captured_at ?? null,
    url: e.url,
    tier: e.tier,
  };
}

/**
 * 归组：优先按游戏主体，其次按本周高频专词，最后按单条。
 *
 * 为什么先看游戏：编辑部复盘时想的是「这周 GTA6 出了几件事」，
 * 而不是「这周出现了 GTA6 这个词几次」。
 */
function groupTopics(items: BoardEntry[], now: number): WeeklyGroup[] {
  const freq = new Map<string, number>();
  const wordsByItem = new Map<number, string[]>();
  for (const e of items) {
    const words = candidateWords(e.title);
    wordsByItem.set(e.item_id, words);
    for (const w of new Set(words)) freq.set(w, (freq.get(w) ?? 0) + 1);
  }

  // 《GTA 6》《GTA6》《侠盗猎车手6》是同一条，但 `games` 表里它们就是三行、还没有 appid。
  // 先按「同一条内容里一起出现」统计别名对，再只并那些**反复一起出现（≥3 次）**的对：
  // 同一款的中英文名会成片共现，而一篇「等不到 GTA6 的玩家转投 RD2」只会撞一次两次，
  // 阈值就是拿来挡住这种串味的。并完取簇里最高频的名字当展示名。
  const pairs = new Map<string, number>();
  const freqName = new Map<string, number>();
  for (const e of items) {
    const names = Array.from(new Set((e.games ?? []).map((x) => normGame(x)).filter((x) => x.length >= 2)));
    for (const n of names) freqName.set(n, (freqName.get(n) ?? 0) + 1);
    for (let i = 0; i < names.length; i += 1) {
      for (let j = i + 1; j < names.length; j += 1) {
        const k = names[i] < names[j] ? `${names[i]}|${names[j]}` : `${names[j]}|${names[i]}`;
        pairs.set(k, (pairs.get(k) ?? 0) + 1);
      }
    }
  }
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let p = parent.get(x);
    if (p == null) {
      parent.set(x, x);
      return x;
    }
    while (p !== x) {
      const up = parent.get(p) ?? p;
      parent.set(x, up);
      x = p;
      p = up;
    }
    return x;
  };
  const join = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const [k, c] of pairs) {
    if (c < 3) continue;
    const [a, b] = k.split('|');
    join(a, b);
  }
  // 展示名：簇内出现最多的别名（「GTA6」比「侠盗猎车手6」更常被写）。
  const canon = new Map<string, string>();
  for (const [name] of freqName) {
    const root = find(name);
    const cur = canon.get(root);
    if (!cur || (freqName.get(name) ?? 0) > (freqName.get(cur) ?? 0)) canon.set(root, name);
  }
  const gameKey = (e: BoardEntry): string | null => {
    const names = Array.from(new Set((e.games ?? []).map((n) => normGame(n)).filter((n) => n.length >= 2)));
    if (!names.length) return null;
    // 一条内容可能提到多个作品：取其中频次最高的那个所属的簇。
    const pick = names.sort((a, b) => (freqName.get(b) ?? 0) - (freqName.get(a) ?? 0))[0];
    const root = find(pick);
    return canon.get(root) ?? root;
  };

  const buckets = new Map<string, { by: WeeklyGroup['by']; game: string | null; rows: BoardEntry[] }>();
  for (const e of items) {
    const root = gameKey(e);
    let key: string;
    let by: WeeklyGroup['by'];
    if (root) {
      key = `g:${root}`;
      by = 'game';
    } else {
      const best = (wordsByItem.get(e.item_id) ?? [])
        .map((w) => ({ w, n: freq.get(w) ?? 0 }))
        .filter((x) => x.n >= 2 && x.w.length >= 2)
        .sort((a, b) => b.n - a.n || b.w.length - a.w.length)[0];
      key = best ? `k:${best.w}` : `i:${e.item_id}`;
      by = best ? 'word' : 'solo';
    }
    const prev = buckets.get(key);
    if (prev) prev.rows.push(e);
    else buckets.set(key, { by, game: e.games?.[0] ?? null, rows: [e] });
  }

  const groups: WeeklyGroup[] = [];
  for (const [key, b] of buckets) {
    const sorted = [...b.rows].sort((x, y) => displayScore(y, now) - displayScore(x, now) || y.total - x.total);
    const [main, ...rest] = sorted;
    groups.push({
      ...toItem(main, now),
      key,
      by: b.by,
      game: b.game,
      related: rest
        .sort((x, y) => Date.parse(y.published_at ?? '') - Date.parse(x.published_at ?? '') || 0)
        .slice(0, MAX_RELATED)
        .map((r) => toItem(r, now)),
    });
  }
  // 存档是复盘，不是今日榜：按**原始分**倒序，本周最重的事排最前，衰减只用来挑组内主条目。
  groups.sort((a, b) => b.total - a.total || b.display - a.display);
  return groups;
}

/** 老数据里混进来的判断句。存档是复盘事实，不摆结论。 */
const JUNK_VERDICT =
  /不是我们的标的|不值得|不进引进队列|最多做渠道上架|建议放弃|不建议|有待观察|值得接触|可以接触|体量偏小|已错过|窗口已过|优先级不高/g;

function cleanJunk(v: string): string {
  return String(v ?? '')
    .split(/[；;]/)
    .map((x) => x.trim())
    .filter((x) => x && !JUNK_VERDICT.test(x))
    .join('；');
}

/** 1.2 万 / 2638 这种读起来最省事的写法。 */
function fmtNum(n: number): string {
  if (n >= 10000) {
    const v = n / 10000;
    return `${v >= 10 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')}万`;
  }
  return String(Math.round(n));
}

/**
 * 从 facts 里抠出 3–4 个能一眼看懂的数。
 *
 * 卡片上写一整行 facts 没人读，写「评价 2638 条 · 好评 97%」反而立刻能判断体量，
 * 细节留给抽屉。
 */
function pillsOf(g: { facts: string | null; verdict: string; stage_label: string | null }): string[] {
  const ev = parseEvidence(g.facts);
  const text = `${g.stage_label ?? ''} ${g.verdict} ${g.facts ?? ''}`;
  const out: string[] = [];
  const push = (x: string) => {
    if (x && !out.includes(x)) out.push(x);
  };
  if (ev.ageDays == null) {
    push('未发售');
    if (/demo|试玩/i.test(text)) push('有 Demo');
  } else if (ev.ageDays >= 1) {
    push(`上线 ${ev.ageDays}天`);
  }
  if (/IGF/i.test(text)) push('IGF 入围');
  if (ev.reviews != null && ev.reviews > 0) push(`评价 ${fmtNum(ev.reviews)}条`);
  if (ev.rate != null) push(`好评 ${Math.round(ev.rate)}%`);
  // plays 本来就是「万」为单位（B站中位数），别再走 fmtNum 当成条数。
  if (ev.plays != null && ev.plays > 0) {
    const v = ev.plays >= 100 ? String(Math.round(ev.plays)) : ev.plays.toFixed(1).replace(/\.0$/, '');
    push(`B站 ${v}万`);
  }
  if (ev.sources != null && ev.sources >= 2) push(`${ev.sources} 家媒体`);
  return out.slice(0, 4);
}

function toGame(e: PooledEntry): WeeklyGame {
  return {
    name: e.games?.[0] ?? e.game_key ?? e.title,
    pool: (e.stage as WeeklyGame['pool']) ?? 'launch',
    score: Math.round(Number(e.stage_score ?? e.total)),
    days: 1,
    pills: pillsOf({ facts: e.facts, verdict: e.verdict, stage_label: e.stage_label ?? null }),
    verdict: cleanJunk(e.verdict),
    angle: String(e.angle ?? '').trim(),
    facts: e.facts,
    stage_label: e.stage_label ?? null,
    cover: e.shot ?? e.image ?? null,
    source: e.source_name,
    url: e.url,
    image: e.image,
    shot: e.shot ?? null,
    appid: e.appid ?? null,
    first_captured_at: e.first_captured_at ?? null,
  };
}

function watchAppids(path: string): Set<string> {
  try {
    return new Set(
      readFileSync(path, 'utf8')
        .split(/\n/)
        .map((x) => x.trim())
        .filter((x) => /^\d+$/.test(x))
    );
  } catch {
    return new Set();
  }
}

/** 某一天这一周里是否已经有了数据（用于决定标签写「本周」还是「上周」）。 */
function weekLabel(from: string, to: string, today: string): string {
  const end = to < today ? to : today;
  const range = `${shortDay(from)}–${shortDay(end)}`;
  if (from <= today && today <= to) return `本周 ${range}`;
  // 只有紧邻上一个自然周才是「上周」，再往前一律写日期区间。
  if (addDays(mondayOf(today), -7) === from) return `上周 ${range}`;
  return range;
}

/**
 * 生成按周复盘的存档数据。
 *
 * @param asOf 以哪一刻为准（回放用）。默认现在。
 */
export function buildWeeklyArchive(asOf = Date.now()): Week[] {
  const today = localDay(asOf);
  const span = q<{ a: string | null; b: string | null }>(
    `SELECT date(MIN(COALESCE(published_at, fetched_at)), '+8 hours') AS a,
            date(MAX(COALESCE(published_at, fetched_at)), '+8 hours') AS b
     FROM items WHERE COALESCE(published_at, fetched_at) IS NOT NULL`
  )[0];
  if (!span?.a) return [];

  const first = mondayOf(span.a);
  const last = mondayOf(today);
  const mondays: string[] = [];
  for (let m = last; m >= first && mondays.length < MAX_WEEKS; m = addDays(m, -7)) mondays.push(m);

  const watch = watchAppids(join(APP_ROOT, 'watch-appids.txt'));

  const weeks: Week[] = [];
  for (let i = 0; i < mondays.length; i += 1) {
    const from = mondays[i];
    const to = addDays(from, 6);
    const endTs = Math.min(dayStart(addDays(to, 1)) - 1, asOf);
    // 本周还没过完时，窗口从周一到「现在」，否则正好覆盖整周。
    const days = Math.max(1, Math.ceil((endTs - dayStart(from)) / DAY));

    const topicRows = board('topic', { days, limit: 400, onlyPassing: false, asOf: endTs }).filter(
      (e) => e.total >= 55
    );
    const groups = groupTopics(topicRows, endTs).slice(0, MAX_GROUPS);

    const gameRows = board('game', { days, limit: 400, onlyPassing: false, asOf: endTs });
    const growth = new Map<number, number>();
    for (const r of rising({ days: 7, minReviews: 1, limit: 2000, asOfDay: localDay(endTs) })) {
      if (r.appid && Number.isFinite(r.ratio)) growth.set(Number(r.appid), 1 + Number(r.ratio));
    }
    const pools = buildPools(gameRows, { growth }, watch);

    // 「这周上了几天」要按天算：buildPools 已经把同一款并成一条，
    // 拿池结果数次数永远是 1。所以用本周全部候选的发布日去重。
    const daySet = new Map<string, Set<string>>();
    for (const e of gameRows) {
      const name = e.games?.[0] ?? e.game_key;
      if (!name) continue;
      const k = normGame(name);
      const day = localDay(Date.parse(e.published_at ?? e.fetched_at ?? '') || endTs);
      const set = daySet.get(k) ?? new Set<string>();
      set.add(day);
      daySet.set(k, set);
    }


    // 同一款在三个池里只留一条（池内分高的那个）。
    const best = new Map<string, WeeklyGame>();
    for (const e of [...pools.upcoming, ...pools.launch, ...pools.surge]) {
      const g = toGame(e);
      const key = normGame(g.name);
      g.days = daySet.get(key)?.size ?? 1;
      const prev = best.get(key);
      if (!prev || g.score > prev.score) best.set(key, g);
      else prev.days = Math.max(prev.days, g.days);
    }
    const games = { upcoming: [] as WeeklyGame[], launch: [] as WeeklyGame[], surge: [] as WeeklyGame[] };
    for (const g of best.values()) games[g.pool].push(g);
    for (const k of ['upcoming', 'launch', 'surge'] as const) games[k].sort((a, b) => b.score - a.score);

    weeks.push({
      key: from,
      label: weekLabel(from, to, today),
      from,
      to,
      topics: groups,
      games,
      counts: {
        topics: topicRows.length,
        groups: groups.length,
        games: games.upcoming.length + games.launch.length + games.surge.length,
      },
    });
  }
  return weeks;
}

/** 与 `export.ts` 的选题口径保持一致，避免存档和榜单对同一条给出不同判断。 */
export function weekThreshold(item: WeeklyItem): boolean {
  return item.total >= thresholdFor('topic', item.tier);
}
