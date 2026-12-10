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
import { db, exec, q } from './db.ts';

export interface SnapshotRow {
  appid: number;
  day: string; // 'YYYY-MM-DD'，本地时区
  reviews: number | null; // Steam 累计评价数
  ccu: number | null; // 当前在线
  plays: number | null; // B站头部视频合计播放
  name: string | null;
}

/** 本地日历日。快照按「编辑部所在时区的一天」切，而不是 UTC 日。 */
export function localDay(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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

/**
 * 从现有库批量生成今天的快照：只认 games 表里已经有 steam_appid 的作品，最多 500 条。
 * 数据全部来自缓存（meta_json / bili_json），不发请求；缓存缺的字段就留 null，
 * 不拿 0 冒充——0 和「没查到」在涨价计算里是两件事。
 */
export function recordTodayFromCache(): number {
  ensureSnapshots();
  const day = localDay();
  const rows = q<{ name: string; steam_appid: string | null; meta_json: string | null; bili_json: string | null }>(
    `SELECT name, steam_appid, meta_json, bili_json FROM games
     WHERE steam_appid IS NOT NULL AND trim(steam_appid) <> ''
     ORDER BY COALESCE(last_at, first_at) DESC
     LIMIT 500`
  );

  let n = 0;
  for (const row of rows) {
    const appid = Number(row.steam_appid);
    if (!Number.isInteger(appid) || appid <= 0) continue;

    const meta = parseJson<{ matched?: string | null; reviews?: number | null; players?: number | null }>(row.meta_json);
    const bili = parseJson<{ totalPlays?: number | null }>(row.bili_json);
    const name = meta?.matched || row.name || null;

    exec(
      `INSERT INTO snapshots (appid, day, name, reviews, ccu, plays)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(appid, day) DO UPDATE SET
         name    = COALESCE(excluded.name, snapshots.name),
         reviews = COALESCE(excluded.reviews, snapshots.reviews),
         ccu     = COALESCE(excluded.ccu, snapshots.ccu),
         plays   = COALESCE(excluded.plays, snapshots.plays)`,
      appid,
      day,
      name,
      num(meta?.reviews),
      num(meta?.players),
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
export function rising(opts: { days?: number; minReviews?: number; limit?: number; asOfDay?: string } = {}): Array<{
  appid: number;
  name: string;
  dayFrom: string;
  dayTo: string;
  reviewsFrom: number;
  reviewsTo: number;
  reviewsDelta: number;
  ratio: number;
  playsFrom: number | null;
  playsTo: number | null;
}> {
  ensureSnapshots();
  const days = Math.max(1, Math.floor(opts.days ?? 7));
  const minReviews = Math.max(0, Math.floor(opts.minReviews ?? 10));
  const limit = Math.max(0, Math.floor(opts.limit ?? 20));

  // 历史回放时「今天」是那一天，不是现在
  const today = opts.asOfDay ?? localDay();
  const dayTo = q<{ day: string | null }>('SELECT MAX(day) AS day FROM snapshots WHERE day <= ?', today)[0]?.day;
  if (!dayTo) return [];

  const cutoff = shiftDay(today, -days);
  const floor = shiftDay(cutoff, -3);

  const toRows = q<SnapshotRow>('SELECT appid, day, name, reviews, ccu, plays FROM snapshots WHERE day = ?', dayTo);
  if (!toRows.length) return [];
  const fromRows = q<SnapshotRow>(
    `SELECT appid, day, name, reviews, ccu, plays FROM snapshots
     WHERE day >= ? AND day <= ? ORDER BY day DESC`,
    floor,
    cutoff
  );

  // 每个 appid 只认窗口里最新的一天当基线
  const baseline = new Map<number, SnapshotRow>();
  for (const r of fromRows) if (!baseline.has(r.appid)) baseline.set(r.appid, r);

  const out: Array<{
    appid: number;
    name: string;
    dayFrom: string;
    dayTo: string;
    reviewsFrom: number;
    reviewsTo: number;
    reviewsDelta: number;
    ratio: number;
    playsFrom: number | null;
    playsTo: number | null;
  }> = [];

  for (const to of toRows) {
    const from = baseline.get(to.appid);
    if (!from || from.day >= to.day) continue;
    const reviewsFrom = num(from.reviews);
    const reviewsTo = num(to.reviews);
    // 评价数是涨幅的主口径；缺一天就没法比，不拿 B站播放硬凑一条
    if (reviewsFrom === null || reviewsTo === null) continue;
    if (reviewsTo < minReviews) continue;
    const reviewsDelta = reviewsTo - reviewsFrom;
    out.push({
      appid: to.appid,
      name: to.name || from.name || String(to.appid),
      dayFrom: from.day,
      dayTo: to.day,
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
