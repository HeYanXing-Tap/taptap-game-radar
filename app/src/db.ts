import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { DB_PATH, DATA_DIR, SOURCES_PATH } from './config.ts';
import { isBiliWorkLead } from './worklead.ts';

mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);

// --- 轻量迁移：老库补列，新库建表时就带上 ---
function ensureColumn(table: string, column: string, def: string): void {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    }
  } catch {
    /* 表还不存在时交给建表语句 */
  }
}


db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;


CREATE TABLE IF NOT EXISTS sources (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL,
  region        TEXT NOT NULL,
  type          TEXT NOT NULL,
  url           TEXT NOT NULL,
  tier          INTEGER NOT NULL DEFAULT 1,
  enabled       INTEGER NOT NULL DEFAULT 1,
  interval_min  INTEGER NOT NULL DEFAULT 60,
  headers_json  TEXT,
  adapter_json  TEXT,
  note          TEXT,
  last_fetch_at TEXT,
  last_ok_at    TEXT,
  fail_streak   INTEGER NOT NULL DEFAULT 0,
  etag          TEXT,
  last_modified TEXT,
  yield_count   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id    TEXT NOT NULL REFERENCES sources(id),
  url          TEXT NOT NULL,
  url_key      TEXT NOT NULL,
  title        TEXT NOT NULL,
  title_key    TEXT NOT NULL,
  summary      TEXT,
  image        TEXT,
  author       TEXT,
  published_at TEXT,
  fetched_at   TEXT NOT NULL,
  lang         TEXT,
  heat_json    TEXT,
  topic_only   INTEGER NOT NULL DEFAULT 0,
  event_id     INTEGER,
  is_dup       INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS items_url_key ON items(url_key);
CREATE INDEX IF NOT EXISTS items_published ON items(published_at DESC);
CREATE INDEX IF NOT EXISTS items_title_key ON items(title_key);
CREATE INDEX IF NOT EXISTS items_event ON items(event_id);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  summary    TEXT,
  first_at   TEXT,
  last_at    TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_last ON events(last_at DESC);

CREATE TABLE IF NOT EXISTS scores (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  radar      TEXT NOT NULL,
  total      REAL NOT NULL,
  axes_json  TEXT,
  verdict    TEXT,
  angle      TEXT,
  games_json TEXT,
  against    TEXT,
  model      TEXT,
  scored_at  TEXT NOT NULL,
  UNIQUE(item_id, radar)
);
CREATE INDEX IF NOT EXISTS scores_radar ON scores(radar, total DESC);

CREATE TABLE IF NOT EXISTS prescreen (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  radar      TEXT NOT NULL,
  total      REAL NOT NULL,
  why        TEXT,
  model      TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(item_id, radar)
);
CREATE INDEX IF NOT EXISTS prescreen_radar ON prescreen(radar, total DESC);

CREATE TABLE IF NOT EXISTS games (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  name_cn     TEXT,
  stage       TEXT,
  steam_appid TEXT,
  first_at    TEXT,
  last_at     TEXT,
  mentions    INTEGER NOT NULL DEFAULT 0,
  meta_json   TEXT
);

CREATE TABLE IF NOT EXISTS digests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  date       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'daily',
  markdown   TEXT NOT NULL,
  data_json  TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(date, kind)
);

CREATE TABLE IF NOT EXISTS alias_cache (
  name    TEXT PRIMARY KEY,
  appid   TEXT,
  matched TEXT,
  source  TEXT,
  at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pool_seen (
  key      TEXT PRIMARY KEY,
  first_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  stats_json  TEXT
);
`);

// 展示用的中文译名，抓取/聚类/打分仍用原文
ensureColumn('items', 'title_zh', 'TEXT');
ensureColumn('items', 'summary_zh', 'TEXT');
ensureColumn('events', 'title_zh', 'TEXT');
// 内容相关性：game/acg/tech/society/off，off 的不进热点榜
ensureColumn('prescreen', 'related', 'TEXT');
ensureColumn('prescreen', 'game_name', 'TEXT');
ensureColumn('prescreen', 'game_name_alt', 'TEXT');
ensureColumn('scores', 'facts', 'TEXT');
ensureColumn('games', 'bili_json', 'TEXT');
ensureColumn('games', 'bili_at', 'TEXT');

// topic_only 补标：B站 UP 主视频默认是选题素材，不进重点游戏队列；
// 但「作品线索」类（自研新作 / 开发日志 / 试玩发布 / 商店页…）要能进游戏雷达，
// 所以要按标题逐条判定，不能对 type='bili' 一刀切。
// 每次打开库都重算：规则更新后存量数据也会自动纠正。发现层伪信源（bili_discover）
// 与 clueOnly 源本身就是作品线索，不参与这个标记。
const CLUE_ONLY_IDS = (() => {
  const ids = new Set(['steam_discover', 'bili_discover']);
  try {
    const raw = JSON.parse(readFileSync(SOURCES_PATH, 'utf8')) as
      | { sources?: Array<{ id?: string; clueOnly?: boolean }> }
      | Array<{ id?: string; clueOnly?: boolean }>;
    const list = Array.isArray(raw) ? raw : raw.sources ?? [];
    for (const s of list) if (s?.id && s.clueOnly) ids.add(s.id);
  } catch {
    /* 没有 sources.json 时只认两个伪信源 */
  }
  return [...ids].map((id) => `'${id.replace(/'/g, "''")}'`).join(',');
})();
/**
 * 按「作品线索」规则重算 B站条目的 topic_only（工作线索=0，其余=1）。
 * 启动时自动跑一遍；测试和规则更新后的存量修复也调用它。返回被改动的行数。
 */
export function refreshBiliTopicOnly(): number {
  const rows = db
    .prepare(
      `SELECT i.id, i.title FROM items i JOIN sources s ON s.id = i.source_id
        WHERE s.type IN ('bili', 'bili_rank') AND i.source_id NOT IN (${CLUE_ONLY_IDS})`
    )
    .all() as Array<{ id: number; title: string }>;
  if (!rows.length) return 0;
  const setTopicOnly = db.prepare('UPDATE items SET topic_only = ? WHERE id = ? AND topic_only <> ?');
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const flag = isBiliWorkLead(r.title) ? 0 : 1;
      changed += Number(setTopicOnly.run(flag, r.id, flag).changes ?? 0);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return changed;
}
refreshBiliTopicOnly();

/** ---------- 小工具 ---------- */

export function nowIso(): string {
  return new Date().toISOString();
}

/** URL 归一化：去 utm/去锚点/去末尾斜杠，用于判重。 */
export function urlKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|spm|from|share|ref|fbclid|gclid|source)/i.test(k)) u.searchParams.delete(k);
    }
    let s = `${u.host.replace(/^www\./, '')}${u.pathname}`.replace(/\/+$/, '');
    const q = u.searchParams.toString();
    return (s + (q ? `?${q}` : '')).toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

/**
 * 标题指纹：中文按字 bigram，英文按词，都输出「排序后用空格连接的 token 串」。
 * 存库用于精确判重；比较相似度时用 similarity() 按 token 集合算，不要拿这个串再做 n-gram。
 */
export function titleKey(title: string): string {
  return titleTokens(title).sort().join(' ');
}

// 繁简折叠：4Gamers 台湾这类繁中源和简中源写同一件事时，标题里的字全不一样，
// bigram 一个都对不上（《暗黑破壞神4》vs《暗黑破坏神4》），聚簇就只能靠模型硬猜。
// 这里只做「比对用」的折叠，展示文案不动。表只收标题里高频出现的差异字。
const TRAD_MAP: Record<string, string> = (() => {
  const pairs =
    '這这 個个 們们 時时 間间 開开 發发 遊游 戲戏 電电 競竞 賽赛 戰战 鬥斗 龍龙 劍剑 島岛 傳传 說说 騎骑 獵猎 動动 復复 靈灵 師师 風风 權权 鋼钢 鐵铁 機机 潛潜 諜谍 壞坏 馬马 爾尔 萬万 億亿 價价 標标 橫横 網网 紅红 顯显 掛挂 導导 體体 會会 對对 將将 軍军 應应 該该 誰谁 麼么 樣样 處处 於于 還还 進进 過过 與与 為为 無无 數数 據据 擊击 殺杀 謀谋 創创 業业 娛娱 樂乐 視视 頻频 點点 讚赞 評评 論论 壇坛 區区 專专 欄栏 記记 報报 頁页 裝装 載载 軟软 盤盘 憶忆 資资 檔档 庫库 圖图 錄录 藝艺 術术 製制 稱称 讓让 認认 識识 變变 邊边 裡里 後后 買买 賣卖 訂订 閱阅 員员 註注 冊册 帳帐 號号 碼码 驗验 證证 關关 閉闭 啟启 執执 錯错 誤误 訊讯 隊队 貝贝 錢钱 賺赚 賠赔 虧亏 債债 稅税 額额 減减 漲涨 銷销 斷断 續续 繼继 統统 結结 絕绝 線线 編编 織织 綜综 獎奖 頒颁 禮礼 儀仪 圓圆 團团 戀恋 愛爱 夢梦 慶庆 賀贺 釋释 譯译 語语 話话 讀读 寫写 說说 聽听 聲声 響响 響响';
  const map: Record<string, string> = {};
  for (const pair of pairs.split(' ')) {
    if (pair.length === 2 && pair[0] !== pair[1]) map[pair[0]] = pair[1];
  }
  return map;
})();

/** 繁中标题折成简中，只用于相似度比对（不影响展示）。 */
export function foldTrad(text: string): string {
  if (!text) return text;
  let out = '';
  for (const ch of text) out += TRAD_MAP[ch] ?? ch;
  return out;
}

export function titleTokens(title: string): string[] {
  const t = foldTrad(title)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[【】\[\]（）()《》<>「」""''·—\-\u2014…,，。.!！?？:：;；|/\\_+*#@&%$^~`]/g, ' ')
    // 字母和数字之间断开：GTA6 / GTA 6 / GTAVI 才是同一个话题，
    // 不切开的话「gta6」和「gta」是两个 token，相似度永远上不去。
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2');
  const cjk = t.match(/[\u4e00-\u9fa5]/g);
  // 中文占多数就按字 bigram 切，否则按词切
  if (cjk && cjk.length >= 4) {
    const grams: string[] = [];
    const cjkOnly = t.replace(/[^\u4e00-\u9fa5]+/g, '');
    for (let i = 0; i < cjkOnly.length - 1; i++) grams.push(cjkOnly.slice(i, i + 2));
    const words = t.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    return [...grams, ...words];
  }
  return [...new Set(t.split(/[^a-z0-9]+/).filter((w) => w.length > 2))];
}

/** 两条标题的相似度：先各自切 token，再算集合 Jaccard。中英文都走这条路。 */
export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const sa = new Set(titleTokens(a));
  const sb = new Set(titleTokens(b));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function jaccard(a: string, b: string, n = 2): number {
  if (!a || !b) return 0;
  const sa = new Set<string>();
  const sb = new Set<string>();
  for (let i = 0; i < a.length - n + 1; i++) sa.add(a.slice(i, i + n));
  for (let i = 0; i < b.length - n + 1; i++) sb.add(b.slice(i, i + n));
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function q<T>(sql: string, ...params: (string | number | null)[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function one<T>(sql: string, ...params: (string | number | null)[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function exec(sql: string, ...params: (string | number | null)[]): void {
  db.prepare(sql).run(...params);
}

/** 把时间规整成 ISO UTC；缺失或非法返回 null，绝不用当前时间/其它时间顶替。 */
export function isoUtcOrNull(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** 一组候选时间里最早的合法 ISO UTC；没有合法值返回 null。 */
export function earliestIso(...values: unknown[]): string | null {
  let best: string | null = null;
  for (const v of values) {
    const iso = isoUtcOrNull(v);
    if (!iso) continue;
    if (!best || Date.parse(iso) < Date.parse(best)) best = iso;
  }
  return best;
}

/** 事件 → 最早成员的真实采集时间（items.fetched_at）；缺失为 null。 */
export function eventFirstCaptured(eventIds: Array<number | null | undefined>): Map<number, string | null> {
  const ids = [
    ...new Set(
      eventIds.filter((x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0)
    ),
  ];
  const out = new Map<number, string | null>();
  for (const id of ids) out.set(id, null);
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const rows = q<{ event_id: number; fetched_at: string | null }>(
      `SELECT event_id, fetched_at FROM items
        WHERE event_id IN (${chunk.map(() => '?').join(',')})
          AND fetched_at IS NOT NULL AND fetched_at <> ''`,
      ...chunk
    );
    for (const r of rows) {
      const iso = isoUtcOrNull(r.fetched_at);
      if (!iso) continue;
      const id = Number(r.event_id);
      const prev = out.get(id) ?? null;
      if (!prev || Date.parse(iso) < Date.parse(prev)) out.set(id, iso);
    }
  }
  return out;
}

export interface GameCaptureRef {
  names?: Array<string | null | undefined> | null;
  appid?: string | number | null;
}

/**
 * 游戏的可信首次采集时间：只认 games.first_at（首次入库时间，插入后不再改）。
 * 不用 published_at（发布时间）、last_at / meta_json.fetchedAt（更新时间）、
 * pool_seen.first_at（首次入池）；查不到或为空一律 null。
 */
export function gameFirstCapturedFor(refs: GameCaptureRef[]): Array<string | null> {
  const names = new Set<string>();
  const appids = new Set<string>();
  for (const ref of refs) {
    for (const raw of ref.names ?? []) {
      const n = typeof raw === 'string' ? raw.trim() : '';
      if (n) names.add(n);
    }
    const a = ref.appid == null ? '' : String(ref.appid).trim();
    if (a) appids.add(a);
  }

  const byName = new Map<string, string>();
  const byAppid = new Map<string, string>();
  const keep = (map: Map<string, string>, key: string, value: unknown) => {
    const iso = isoUtcOrNull(value);
    if (!key || !iso) return;
    const prev = map.get(key);
    if (!prev || Date.parse(iso) < Date.parse(prev)) map.set(key, iso);
  };

  const nameList = [...names];
  for (let i = 0; i < nameList.length; i += 400) {
    const chunk = nameList.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(',');
    const rows = q<{ name: string | null; name_cn: string | null; steam_appid: string | null; first_at: string | null }>(
      `SELECT name, name_cn, steam_appid, first_at FROM games
        WHERE name IN (${ph}) OR name_cn IN (${ph})`,
      ...chunk,
      ...chunk
    );
    for (const r of rows) {
      if (r.name) keep(byName, r.name.trim(), r.first_at);
      if (r.name_cn) keep(byName, r.name_cn.trim(), r.first_at);
      if (r.steam_appid != null) keep(byAppid, String(r.steam_appid).trim(), r.first_at);
    }
  }

  const appidList = [...appids];
  for (let i = 0; i < appidList.length; i += 400) {
    const chunk = appidList.slice(i, i + 400);
    const rows = q<{ steam_appid: string | null; first_at: string | null }>(
      `SELECT steam_appid, first_at FROM games
        WHERE steam_appid IN (${chunk.map(() => '?').join(',')})`,
      ...chunk
    );
    for (const r of rows) {
      if (r.steam_appid != null) keep(byAppid, String(r.steam_appid).trim(), r.first_at);
    }
  }

  return refs.map((ref) => {
    const names = (ref.names ?? [])
      .map((raw) => (typeof raw === 'string' ? raw.trim() : ''))
      .filter(Boolean);
    const take = (cur: string | null, v: string | undefined) => {
      if (!v) return cur;
      if (!cur || Date.parse(v) < Date.parse(cur)) return v;
      return cur;
    };
    // 优先按条目的主游戏名（game_key / games[0]）与 appid 匹配；别名只作兜底。
    let primary: string | null = null;
    let secondary: string | null = null;
    if (names[0]) primary = take(primary, byName.get(names[0]));
    const a = ref.appid == null ? '' : String(ref.appid).trim();
    if (a) primary = take(primary, byAppid.get(a));
    for (const n of names.slice(1)) secondary = take(secondary, byName.get(n));
    return primary ?? secondary;
  });
}

/**
 * 收尾：把 WAL 合并回主库再关连接。GitHub 上要靠这个保证提交进仓库的
 * radar.db 是完整的，否则 -wal 里还有没落盘的数据。
 */
export function closeDb(): void {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  } catch {
    // 已经关了就算了
  }
}

export function log(msg: string): void {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  process.stdout.write(`[${t}] ${msg}\n`);
}
