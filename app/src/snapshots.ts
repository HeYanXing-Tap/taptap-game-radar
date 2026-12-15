/**
 * 曲线监测：每天给每个作品留一条快照（Steam 评价数 / 当前在线 / B站头部播放），
 * 过几天就能算出「谁在涨」。
 *
 * 为什么需要：看板现有的作品榜都是绝对值——累计评价数、B站播放量、当前在线。
 * 绝对值榜天生被 3A 占满：一个已经有十万评价的大作，一天涨 300 条也比刚起步的
 * 小体量作品多，但它不是「刚起来」的信号，只是基数大。编辑部真正要补的窗口，
 * 是「上周还没人提、这周开始起量」的那一个；绝对值看不出速度，只有日快照之间的差
 * 才看得出。所以这里一天记一行，代价可以忽略，缺历史时 rising() 返回空数组，
 * 看板照常渲染，不阻塞任何现有链路。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { db, exec, q } from './db.ts';
import { APP_ROOT } from './config.ts';
import { appDetails } from './steam.ts';

export interface SnapshotRow {
  appid: number;
  day: string; // 'YYYY-MM-DD'，本地时区
  reviews: number | null; // Steam 累计评价数
  ccu: number | null; // 当前在线
  plays: number | null; // B站头部视频合计播放
  name: string | null;
}

/**
 * 编辑部日历日（Asia/Shanghai）。快照按「编辑部所在时区的一天」切，而不是 UTC 日。
 * 不能用 getDate()：它跟随运行机器的系统时区；本地是 GMT+8、GitHub Actions 是 UTC，
 * 同一个 UTC 时刻两边会算出不同的日期，云端补出来的快照和本地的对不上。
 * 中国无夏令时，直接按 UTC+8 平移即可。
 */
export function localDay(d: Date = new Date()): string {
  return new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}

/** 纯日历日加减（按 UTC 算，避开夏令时把某天算成 23/25 小时）。 */
function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + delta * 86_400_000).toISOString().slice(0, 10);
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

let ready = false;

/** 建表（幂等）。模块首次使用时自动跑一次。 */
export function ensureSnapshots(): void {
  if (ready) return;
  db.exec(`
CREATE TABLE IF NOT EXISTS snapshots (
  appid   INTEGER NOT NULL,
  day     TEXT NOT NULL,
  name    TEXT,
  reviews INTEGER,
  ccu     INTEGER,
  plays   INTEGER,
  PRIMARY KEY (appid, day)
);
CREATE INDEX IF NOT EXISTS idx_snapshots_day ON snapshots(day);
`);
  ready = true;
}

/** 写今天这一行。同一天重复调用用 UPSERT 覆盖：只覆盖这次真的带了的字段，取最新已知值。 */
export function recordSnapshot(
  appid: number,
  data: { reviews?: number | null; ccu?: number | null; plays?: number | null; name?: string | null }
): void {
  if (!Number.isInteger(appid) || appid <= 0) return;
  ensureSnapshots();
  exec(
    `INSERT INTO snapshots (appid, day, name, reviews, ccu, plays)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(appid, day) DO UPDATE SET
       name    = COALESCE(excluded.name, snapshots.name),
       reviews = COALESCE(excluded.reviews, snapshots.reviews),
       ccu     = COALESCE(excluded.ccu, snapshots.ccu),
       plays   = COALESCE(excluded.plays, snapshots.plays)`,
    appid,
    localDay(),
    data.name ?? null,
    data.reviews ?? null,
    data.ccu ?? null,
    data.plays ?? null
  );
}

interface GameMeta {
  releaseDate?: string | null;
  comingSoon?: boolean;
  reviews?: number | null;
  positive?: number | null;
  negative?: number | null;
  players?: number | null;
  matched?: string | null;
  reviewsAt?: string | null;
  fetchedAt?: string | null;
}

function metaOf(raw: string | null): GameMeta {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' ? (v as GameMeta) : {};
  } catch {
    return {};
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 今天该给谁拍快照（替代原来的「最近更新的 500 款」）。
 *
 * 原口径的问题：按 `last_at` 取前 500，名单每天轮换，同一款游戏很难连续两天都在，
 * 7 天窗口两端凑不齐 → 涨幅榜长期只剩十几条，新游更是永远没有基线。
 *
 * 新口径只追雷达真正关心的活跃标的（上限 300，按优先级）：
 *   1) 当前三池（抢跑/首发/黑马）与 watch 列表里的带 appid 作品；
 *   2) 近 30 天进过 pool_seen 的已发售作品；
 *   3) 已发售、上线 ≤180 天、缓存评价 ≤3 万（或未知）的作品——把超大作和老作剔掉，不占配额。
 */
export function activeTrackAppids(opts: { poolAppids?: number[]; limit?: number } = {}): number[] {
  const limit = Math.max(1, Math.floor(opts.limit ?? 300));
  const picked = new Set<number>();
  const push = (v: unknown) => {
    if (picked.size >= limit) return;
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) picked.add(n);
  };

  // 1) 当前三池
  for (const id of opts.poolAppids ?? []) push(id);

  // 1b) watch 列表（编辑部圈过的作品，不该因为分数低就消失）
  try {
    const raw = readFileSync(join(APP_ROOT, 'watch-appids.txt'), 'utf8');
    for (const line of raw.split(/\n/)) {
      const m = line.trim().match(/^(\d+)/);
      if (m) push(m[1]);
    }
  } catch {
    /* watch 列表可能不存在 */
  }

  // 2) 近 30 天进过池的
  try {
    const rows = q<{ key: string }>(
      `SELECT key FROM pool_seen WHERE first_at >= datetime('now', '-30 days') ORDER BY first_at DESC`
    );
    for (const r of rows) {
      const parts = String(r.key).split(':');
      push(parts[parts.length - 1]);
    }
  } catch {
    /* pool_seen 还没建表时跳过 */
  }

  // 3) 已发售、≤180 天、评价 ≤3 万或未知
  const now = Date.now();
  // 排序固定按「缓存评价数」降序，而不是 last_at：后者每天跟着抓取轮换，
  // 同一款游戏隔几天才轮到一次，曲线又断了。评价数变化很慢，名单因此天然稳定，
  // 只有当新作涨上来把尾部挤掉时才会换人（这正是我们想要的换血）。
  const rows = q<{ steam_appid: string | null; meta_json: string | null }>(
    `SELECT steam_appid, meta_json FROM games
     WHERE steam_appid IS NOT NULL AND trim(steam_appid) <> ''
     ORDER BY COALESCE(json_extract(meta_json, '$.reviews'), -1) DESC, name`
  );
  for (const row of rows) {
    if (picked.size >= limit) break;
    const meta = metaOf(row.meta_json);
    if (meta.comingSoon) continue;
    const rel = meta.releaseDate ? Date.parse(meta.releaseDate) : NaN;
    if (!Number.isFinite(rel)) continue;
    const age = Math.floor((now - rel) / 86_400_000);
    if (age < 0 || age > 180) continue;
    const reviews = typeof meta.reviews === 'number' ? meta.reviews : null;
    if (reviews != null && reviews > 30_000) continue;
    push(row.steam_appid);
  }

  return [...picked];
}

/**
 * 把最新事实写回 games.meta_json：评价数必写（有值时），其余字段只在拿到非空值时覆盖。
 * 保留 reviewsAt（最后一次刷新时间），刷新额度按它排队。
 */
function writeMetaFromDetails(
  appid: number,
  d: {
    reviews?: number | null;
    publishers?: string[] | null;
    releaseDate?: string | null;
    comingSoon?: boolean;
    shots?: string[] | null;
    headerImage?: string | null;
  }
): void {
  const row = q<{ meta_json: string | null }>('SELECT meta_json FROM games WHERE steam_appid = ?', String(appid))[0];
  const meta = metaOf(row?.meta_json ?? null) as GameMeta & { shots?: string[]; image?: string | null };
  if (typeof d.reviews === 'number') meta.reviews = d.reviews;
  if (Array.isArray(d.publishers) && d.publishers.length) meta.publishers = d.publishers;
  if (d.releaseDate) meta.releaseDate = d.releaseDate;
  if (typeof d.comingSoon === 'boolean') meta.comingSoon = d.comingSoon;
  if (Array.isArray(d.shots) && d.shots.length) meta.shots = d.shots;
  if (d.headerImage) meta.image = d.headerImage;
  meta.reviewsAt = new Date().toISOString();
  exec('UPDATE games SET meta_json = ? WHERE steam_appid = ?', JSON.stringify(meta), String(appid));
}

/**
 * 轻量刷新活跃名单的「评价数」等事实。
 *
 * 为什么不打 appreviews 汇总接口：`store.steampowered.com/appreviews/{appid}?json=1`
 * 现在无条件 302 回商店首页（2026-12 实测，带 UA/Referer 也一样），拿不到 JSON。
 * 改走一直在用的 `api/appdetails`（~24KB/次，返回 recommendations.total 就是评价总数），
 * 顺带把发行商、发售日、截图刷新一遍——分池和封面都吃这几个字段。
 *
 * 频控：Actions 是共享 IP，Steam 对 `/api/appdetails` 大约 200 次 / 5 分钟就限流。
 * 因此默认单轮最多 180 次、串行 1 条、每次间隔 1000ms（≈ 2.4s 一条，180 条约 7 分钟，
 * 5 分钟内约 125 次，留足余量）。一旦收到 HTTP 429 立即中止本轮剩余请求——
 * 已经写回的成功结果保留，不抛错、不影响后续抓取与导出；明天的轮次会按「最久没刷过」接着补。
 */
export async function refreshReviews(
  appids: number[],
  opts: { limit?: number; delayMs?: number; concurrency?: number } = {}
): Promise<{ asked: number; ok: number; failed: number; skipped: number; aborted: boolean }> {
  const limit = Math.max(0, Math.floor(opts.limit ?? 180));
  const delayMs = Math.max(0, Math.floor(opts.delayMs ?? 1000));
  const concurrency = Math.min(2, Math.max(1, Math.floor(opts.concurrency ?? 1)));
  const day = localDay();

  const candidates: Array<{ appid: number; at: string | null }> = [];
  let skipped = 0;
  for (const appid of appids) {
    const row = q<{ meta_json: string | null }>('SELECT meta_json FROM games WHERE steam_appid = ?', String(appid))[0];
    if (!row) {
      skipped++;
      continue;
    }
    const meta = metaOf(row.meta_json);
    const at = meta.reviewsAt ?? null;
    if (at && at.slice(0, 10) === day) {
      skipped++;
      continue;
    }
    candidates.push({ appid, at });
  }
  candidates.sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')));
  const picked = candidates.slice(0, limit);

  let ok = 0;
  let failed = 0;
  let aborted = false;
  let cursor = 0;
  const worker = async () => {
    while (!aborted && cursor < picked.length) {
      const c = picked[cursor++];
      try {
        const d = await appDetails(String(c.appid));
        if (d.status === 429) {
          // 触到频控：立刻收手，已写回的结果保持不动，等下一轮再补。
          aborted = true;
          break;
        }
        // appdetails 对下架/区域屏蔽的 appid 会返回全空对象：这种不算刷新成功，下轮再试
        if (d.reviews === null && !d.storeName && !d.releaseDate) {
          failed++;
        } else {
          writeMetaFromDetails(c.appid, d);
          ok++;
        }
      } catch {
        failed++;
      }
      if (aborted) break;
      await sleep(delayMs);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, picked.length || 1) }, worker));
  return { asked: picked.length, ok, failed, skipped, aborted };
}

/**
 * 从现有库批量生成今天的快照。给了 appids 就只拍这些（活跃名单），
 * 不给就按 activeTrackAppids() 自己选。
 * 数据全部来自缓存（meta_json / bili_json），不发请求；缓存缺的字段就留 null，
 * 不拿 0 冒充——0 和「没查到」在涨幅计算里是两件事。
 */
export function recordTodayFromCache(appids?: number[]): number {
  ensureSnapshots();
  const day = localDay();
  const list = appids && appids.length ? appids : activeTrackAppids({ poolAppids: [] });
  if (!list.length) return 0;
  const placeholders = list.map(() => '?').join(',');
  const rows = q<{ name: string; steam_appid: string | null; meta_json: string | null; bili_json: string | null }>(
    `SELECT name, steam_appid, meta_json, bili_json FROM games
     WHERE steam_appid IN (${placeholders})`,
    ...list.map((x) => String(x))
  );

  const byAppid = new Map<string, (typeof rows)[number]>();
  for (const row of rows) byAppid.set(String(row.steam_appid), row);

  let n = 0;
  for (const appid of list) {
    const row = byAppid.get(String(appid));
    if (!row) continue;
    const meta = metaOf(row.meta_json);
    const bili = parseJson<{ totalPlays?: number | null }>(row.bili_json);
    const name = meta.matched || row.name || null;

    exec(
      `INSERT INTO snapshots (appid, day, name, reviews, ccu, plays)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(appid, day) DO UPDATE SET
         name    = COALESCE(excluded.name, snapshots.name),
         reviews = COALESCE(excluded.reviews, snapshots.reviews),
         ccu     = COALESCE(excluded.ccu, snapshots.ccu),
         plays   = COALESCE(excluded.plays, snapshots.plays)`,
      Number(appid),
      day,
      name,
      num(meta.reviews),
      num(meta.players),
      num(bili?.totalPlays)
    );
    n++;
  }
  return n;
}

/**
 * 涨幅榜：拿「最新一天」跟 days 天前的基线比，先按涨幅（ratio）排，同涨幅再看绝对增量。
 *
 * 基线取 `day <= 今天 - days` 里最近的一天；如果那天没记录，再往前找 3 天（窗口
 * [今天-days-3, 今天-days]）。窗口外还没有就跳过这个 appid——拿一个月前的数据
 * 冒充「7 天前」，算出来的是平均速度，不是近期斜率，反而误导。
 * 绝不用「最新一天」跟自己比：那样 ratio 恒等于 1，榜单等于按绝对值重排。
 *
 * ratio = (reviewsTo - reviewsFrom) / max(reviewsFrom, 1)，1.5 = 涨了 50%。
 * minReviews 卡的是 reviewsTo：0 → 1 条也是 +∞% 的涨幅，但它只是噪声。
 */
export interface RisingRow {
  appid: number;
  name: string;
  /** 起点快照日（基线） */
  dayFrom: string;
  /** 终点快照日（最新） */
  dayTo: string;
  /** 真实跨度：dayTo - dayFrom 的天数。7 天口径下如果基线回退了，这里会是 8–10。 */
  spanDays: number;
  reviewsFrom: number;
  reviewsTo: number;
  reviewsDelta: number;
  /** 增量比：0.2 = 涨 20%。注意这是「比例」不是「倍数」，倍数 = 1 + ratio。 */
  ratio: number;
  playsFrom: number | null;
  playsTo: number | null;
}

export function rising(
  opts: { days?: number; minReviews?: number; limit?: number; asOfDay?: string; baseline?: 'latest' | 'earliest' } = {}
): RisingRow[] {
  ensureSnapshots();
  const days = Math.max(1, Math.floor(opts.days ?? 7));
  const minReviews = Math.max(0, Math.floor(opts.minReviews ?? 10));
  const limit = Math.max(0, Math.floor(opts.limit ?? 20));
  const earliestMode = opts.baseline === 'earliest';

  // 历史回放时「今天」是那一天，不是现在
  const today = opts.asOfDay ?? localDay();
  const dayTo = q<{ day: string | null }>('SELECT MAX(day) AS day FROM snapshots WHERE day <= ?', today)[0]?.day;
  if (!dayTo) return [];

  // 两种基线：
  // - latest（默认）：[今天-days-3, 今天-days] 里最近的一天 —— 稳定口径，宁可丢弃也不拿更老的数据充数；
  // - earliest：近 2–6 天里最早的一天 —— 只给「刚发售、没有 7 天前基线」的新游兜底用。
  const cutoff = earliestMode ? shiftDay(today, -6) : shiftDay(today, -days);
  const floor = earliestMode ? shiftDay(today, -6) : shiftDay(cutoff, -3);
  const ceiling = earliestMode ? shiftDay(today, -1) : cutoff;

  const toRows = q<SnapshotRow>('SELECT appid, day, name, reviews, ccu, plays FROM snapshots WHERE day = ?', dayTo);
  if (!toRows.length) return [];
  const fromRows = q<SnapshotRow>(
    earliestMode
      ? `SELECT appid, day, name, reviews, ccu, plays FROM snapshots
         WHERE day >= ? AND day <= ? ORDER BY day ASC`
      : `SELECT appid, day, name, reviews, ccu, plays FROM snapshots
         WHERE day >= ? AND day <= ? ORDER BY day DESC`,
    floor,
    ceiling
  );

  // 每个 appid 只认窗口里的一天：默认取最新（离今天最近），兜底模式取最早（跨度最大）
  const baseline = new Map<number, SnapshotRow>();
  for (const r of fromRows) if (!baseline.has(r.appid)) baseline.set(r.appid, r);

  const out: RisingRow[] = [];

  for (const to of toRows) {
    const from = baseline.get(to.appid);
    if (!from || from.day >= to.day) continue;
    const reviewsFrom = num(from.reviews);
    const reviewsTo = num(to.reviews);
    // 评价数是涨幅的主口径；缺一天就没法比，不拿 B站播放硬凑一条
    if (reviewsFrom === null || reviewsTo === null) continue;
    if (reviewsTo < minReviews) continue;
    const spanDays = Math.round((Date.parse(to.day) - Date.parse(from.day)) / 86_400_000);
    // 兜底模式只接受「隔了至少 2 天」的对比：隔一天涨 20% 不是周涨速，是噪声
    if (earliestMode && spanDays < 2) continue;
    const reviewsDelta = reviewsTo - reviewsFrom;
    out.push({
      appid: to.appid,
      name: to.name || from.name || String(to.appid),
      dayFrom: from.day,
      dayTo: to.day,
      spanDays,
      reviewsFrom,
      reviewsTo,
      reviewsDelta,
      ratio: reviewsDelta / Math.max(reviewsFrom, 1),
      playsFrom: num(from.plays),
      playsTo: num(to.plays),
    });
  }

  out.sort(
    (a, b) =>
      b.ratio - a.ratio ||
      b.reviewsDelta - a.reviewsDelta ||
      (b.playsTo ?? 0) - (b.playsFrom ?? 0) - ((a.playsTo ?? 0) - (a.playsFrom ?? 0))
  );
  return limit > 0 ? out.slice(0, limit) : out;
}

// 模块首次使用时建表；后续调用靠 ready 短路。
ensureSnapshots();


/**
 * 把 `rising()` 的增量比（0.2 = 涨 20%）转成倍数（1.2 = 涨 20%）。
 *
 * 这里曾经直接存 ratio，而 `pools.ts` 按倍数口径写的是 `g >= 1.15` / `(g - 1) * 100%`，
 * 结果游戏要涨 115% 才够得着黑马池——线上涨速条件因此长期是死的。转换只在这一处做。
 */
export function growthFromRising(rows: Array<{ appid: number; ratio: number }>): Map<number, number> {
  const map = new Map<number, number>();
  for (const r of rows) {
    const id = Number(r.appid);
    if (!id || !Number.isFinite(r.ratio)) continue;
    map.set(id, 1 + Number(r.ratio));
  }
  return map;
}

/** 评价数增幅（appid → 倍数，1.2 = 涨 20%）。优先 7 天；快照不够 7 天时退到 3 天，避免冷启动期涨速全空。 */
export function growthMap(): Map<number, number> {
  const map = growthFromRising(rising({ days: 7, minReviews: 1, limit: 5000 }));
  // 3 天口径只补 7 天没算出来的：跨度至少 2 天，否则「隔一天涨了 20%」会被当成周涨速放大。
  for (const r of rising({ days: 3, minReviews: 1, limit: 5000 })) {
    const id = Number(r.appid);
    if (!id || map.has(id) || !Number.isFinite(r.ratio)) continue;
    const span = (Date.parse(r.dayTo) - Date.parse(r.dayFrom)) / 86_400_000;
    if (span < 2) continue;
    map.set(id, 1 + Number(r.ratio));
  }
  return map;
}
