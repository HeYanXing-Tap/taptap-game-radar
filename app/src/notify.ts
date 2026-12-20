/**
 * 飞书订阅推送
 *
 * 读《游戏雷达订阅名单》多维表格 → 按每人勾选的栏目（选题 / 重点游戏 / 推特素材），
 * 把「还没给他发过」的新内容拼成一张卡片，用飞书应用机器人私信（按邮箱）送出。
 *
 * 状态记在 radar.db（随 Actions 缓存一起保存）：
 *   notify_log(key, module, item_key, sent_at)   每条内容对每个人只发一次
 *   notify_daily(key, date, sent_at, message_id) 每人每天最多一条早报
 * 注意：库里的 email 列存的是「带盐哈希」emailKey(email)，不是明文邮箱。
 * 盐在 NOTIFY_SALT（GitHub Secret / 本地 .env）；这样缓存和 artifact 里没有个人信息。
 *
 * 用法：
 *   node src/cli.ts notify --dry                 只打印谁会收到什么，不发送
 *   node src/cli.ts notify --test --to=a@b.com   给某个人发一条 TEST 样张（不写发送记录）
 *   node src/cli.ts notify                      每天早报后正常跑（由 daily.yml 调用）
 */
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, log, nowIso, one, q } from './db.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = join(HERE, '..');
const CONFIG_PATH = join(APP_ROOT, 'config', 'notify.json');
const PUBLIC_DATA = join(APP_ROOT, 'public', 'data');

export type ModuleKey = 'topic' | 'game' | 'social';

export interface NotifyFields {
  name: string;
  email: string;
  enabled: string;
  topic: string;
  game: string;
  social: string;
}

export interface NotifyConfig {
  app_id: string;
  api_base: string;
  base_token: string;
  table_id: string;
  site_url: string;
  base_url: string;
  fields: NotifyFields;
  limits: { topic: number; game: number; game_per_stage: number; social: number };
}

export interface Subscriber {
  name: string;
  email: string;
  enabled: boolean;
  topic: boolean;
  game: boolean;
  social: boolean;
  recordId?: string;
}

export interface NotifyItem {
  key: string;
  module: ModuleKey;
  title: string;
  url: string;
  line: string;
  meta: string;
  score: number;
  /** 重点游戏所属池子（抢跑/首发/黑马/创意新游）；其余栏目为空。 */
  stage?: string;
}

export interface NotifySection {
  module: ModuleKey;
  label: string;
  items: NotifyItem[];
}

export interface ModuleData {
  topic: NotifyItem[];
  game: NotifyItem[];
  social: NotifyItem[];
}

export const MODULE_LABEL: Record<ModuleKey, string> = {
  topic: '重点新闻',
  game: '重点游戏',
  social: '推特素材',
};

export const GAME_STAGE_LABEL: Record<string, string> = {
  upcoming: '抢跑',
  launch: '首发',
  surge: '黑马',
  fresh: '创意新游',
};

export const BUCKET_LABEL: Record<string, string> = {
  gameplay: '实机演示',
  quirk: '图文趣闻',
  geek: '极客整活',
  debate: '热议节点',
};

const PLATFORM_LABEL: Record<string, string> = { bilibili: 'B站', youtube: 'YouTube', web: '网页' };

const DEFAULT_FIELDS: NotifyFields = { name: '姓名', email: '邮箱', enabled: '启用', topic: '选题', game: '重点游戏', social: '推特素材' };

export const DEFAULT_LIMITS = { topic: 5, game: 6, game_per_stage: 2, social: 5 };

/** 读 config/notify.json；文件缺失时只保留字段名默认值，其余必须显式配置。 */
export function loadNotifyConfig(): NotifyConfig {
  const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  const env = process.env;
  return {
    app_id: String(env.FEISHU_APP_ID || raw.app_id || ''),
    api_base: String(raw.api_base ?? 'https://open.feishu.cn/open-apis').replace(/\/+$/, ''),
    base_token: String(env.FEISHU_BASE_TOKEN || raw.base_token || ''),
    table_id: String(env.FEISHU_TABLE_ID || raw.table_id || ''),
    site_url: String(raw.site_url ?? ''),
    base_url: String(raw.base_url ?? ''),
    fields: { ...DEFAULT_FIELDS, ...(raw.fields ?? {}) },
    limits: { ...DEFAULT_LIMITS, ...(raw.limits ?? {}) },
  };
}

/** 北京时间 YYYY-MM-DD（与日报、导出里的日期同口径）。 */
export function todayCst(now: Date = new Date()): string {
  return now.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

export function cleanText(v: unknown): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim();
}

export function clip(s: string, n: number): string {
  const t = cleanText(s);
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** 日志里只露首字符与域名，别把订阅人邮箱写进 Actions 日志。 */
export function maskEmail(email: string): string {
  const s = String(email ?? '').trim();
  const at = s.indexOf('@');
  if (at <= 0) return s ? '***' : '';
  return `${s.slice(0, 1)}***@${s.slice(at + 1)}`;
}

/**
 * 去重键：带盐哈希，写进 radar.db 的只有这个，不是邮箱。
 * 盐缺失直接报错——宁可不发，也不把明文邮箱落库。
 */
export function emailKey(email: string, salt = process.env.NOTIFY_SALT || ''): string {
  const e = String(email ?? '').trim().toLowerCase();
  if (!salt) throw new Error('缺少 NOTIFY_SALT：去重键哈希用的盐，本地放 .env，线上放 GitHub Secrets');
  return createHmac('sha256', salt).update(e).digest('hex').slice(0, 40);
}

/** 旧版本把明文邮箱当键用过：凡是键不是 40 位十六进制的行，启动时一并清掉。 */
export function purgeLegacyNotifyKeys(): void {
  const keep = `(length(email) = 40 AND email NOT GLOB '*[^0-9a-f]*')`;
  exec(`DELETE FROM notify_log WHERE NOT ${keep}`);
  exec(`DELETE FROM notify_daily WHERE NOT ${keep}`);
}

/** 卡片 markdown 里的安全文本：去掉会被解析成格式的字符。 */
export function escapeMd(s: unknown): string {
  return cleanText(s)
    .replace(/[*_~`[\]<>]/g, '')
    .replace(/\|/g, '｜');
}

function safeUrl(u: unknown): string {
  const s = String(u ?? '').trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return s.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20');
}

// —— 多维表格单元格 → 值 ——

export function cellText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(cellText).join('');
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text.trim();
    if (typeof o.link === 'string') return o.link.trim();
    if (typeof o.name === 'string') return o.name.trim();
    if (o.value !== undefined) return cellText(o.value);
  }
  return '';
}

export function cellBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  return ['true', '1', '是', '✓', 'yes', 'y', '开', '启用'].includes(cellText(v).toLowerCase());
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseSubscriber(rec: any, fields: NotifyFields = DEFAULT_FIELDS): Subscriber | null {
  const f = rec?.fields ?? rec ?? {};
  const email = cellText(f[fields.email]).trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return null;
  return {
    name: cleanText(cellText(f[fields.name])),
    email,
    enabled: cellBool(f[fields.enabled]),
    topic: cellBool(f[fields.topic]),
    game: cellBool(f[fields.game]),
    social: cellBool(f[fields.social]),
    recordId: rec?.record_id ? String(rec.record_id) : undefined,
  };
}

/** 解析订阅表记录：跳过无邮箱/邮箱不合法的行，同一邮箱只取第一行。 */
export function parseSubscribers(records: any[], fields: NotifyFields = DEFAULT_FIELDS): Subscriber[] {
  const out: Subscriber[] = [];
  const seen = new Set<string>();
  for (const rec of records || []) {
    const s = parseSubscriber(rec, fields);
    if (!s || seen.has(s.email)) continue;
    seen.add(s.email);
    out.push(s);
  }
  return out;
}

// —— 各栏目取数（都从已导出的静态 JSON 读，不重新打分）——

function isPass(e: any): boolean {
  return e && e.pass !== false && e.pass !== 0;
}

export function buildTopicItems(entries: any[], limit = 999): NotifyItem[] {
  return (entries || [])
    .filter((e) => isPass(e) && e.url && (e.title || e.verdict))
    .map((e) => ({
      key: `topic:${e.item_id}`,
      module: 'topic' as ModuleKey,
      title: cleanText(e.title),
      url: String(e.url),
      line: clip(cleanText(e.verdict || e.angle || e.summary || ''), 90),
      meta: [cleanText(e.source_name), `${Math.round(Number(e.display_score ?? e.total ?? 0))} 分`].filter(Boolean).join(' · '),
      score: Number(e.display_score ?? e.total ?? 0),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

const GAME_STAGE_ORDER = ['upcoming', 'launch', 'surge', 'fresh'] as const;

function gameIdentity(it: NotifyItem): string {
  const m = /^game:[^:]+:(.+)$/.exec(it.key || '');
  return cleanText(m ? m[1] : it.key || it.title).toLowerCase();
}

/** 重点游戏：四个池子（抢跑/首发/黑马/创意新游）各取前 N，按池子顺序排；同款跨池只留先出现的。 */
export function buildGameItems(entries: any[], fresh: any[] = [], perStage = 2): NotifyItem[] {
  const byStage: Record<string, any[]> = {};
  for (const e of entries || []) {
    if (!isPass(e) || !GAME_STAGE_LABEL[String(e.stage)]) continue;
    (byStage[String(e.stage)] ||= []).push(e);
  }
  for (const e of fresh || []) {
    if (!e) continue;
    (byStage.fresh ||= []).push({ ...e, stage: 'fresh' });
  }
  const out: NotifyItem[] = [];
  const seen = new Set<string>();
  for (const stage of GAME_STAGE_ORDER) {
    const list = (byStage[stage] || [])
      .slice()
      .sort((a, b) => Number(b.stage_score ?? 0) - Number(a.stage_score ?? 0));
    let taken = 0;
    for (const e of list) {
      if (taken >= perStage) break;
      const name = cleanText(e.game_key || e.games?.[0] || e.title);
      const item: NotifyItem = {
        key: `game:${stage}:${e.game_key || e.item_id}`,
        module: 'game',
        title: name,
        url: String(e.url || ''),
        line: clip(cleanText(e.verdict || e.pool_why || ''), 85),
        meta: [GAME_STAGE_LABEL[stage], `${Math.round(Number(e.stage_score ?? 0))} 分`].join(' · '),
        score: Number(e.stage_score ?? 0),
        stage,
      };
      const ident = gameIdentity(item);
      if (seen.has(ident)) continue;
      seen.add(ident);
      out.push(item);
      taken++;
    }
  }
  return out;
}

export function buildSocialItems(entries: any[], limit = 999): NotifyItem[] {
  return (entries || [])
    .filter((e) => e && e.url && (e.cn_hook || e.title))
    .map((e) => ({
      key: `social:${e.key || e.url}`,
      module: 'social' as ModuleKey,
      title: cleanText(e.cn_hook || e.title),
      url: String(e.url),
      line: clip(cleanText(e.media_tip || e.summary || ''), 70),
      meta: [BUCKET_LABEL[String(e.bucket)] || e.bucket, PLATFORM_LABEL[String(e.platform)] || e.platform, `${Math.round(Number(e.decayed ?? e.total ?? 0))} 分`]
        .filter(Boolean)
        .join(' · '),
      score: Number(e.decayed ?? e.total ?? 0),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * 从公开数据目录读三个栏目：topic-1（近 24h 选题）、game-14（含 fresh）、social-48。
 * 默认保留每个池子的全部候选，交给 composeSections 先剔历史与重复、再保一/补齐；
 * 显式传 perStage 可只留每池前 N（兼容旧调用）。
 */
export function loadModuleData(dataDir: string = PUBLIC_DATA, perStage: number = Number.POSITIVE_INFINITY): ModuleData {
  const read = (file: string) => JSON.parse(readFileSync(join(dataDir, file), 'utf8'));
  const topicJson = read('topic-1.json');
  const gameJson = read('game-14.json');
  const socialJson = read('social-48.json');
  return {
    topic: buildTopicItems(topicJson?.entries ?? []),
    game: buildGameItems(gameJson?.entries ?? [], gameJson?.fresh ?? [], perStage),
    social: buildSocialItems(socialJson?.entries ?? []),
  };
}

// —— 选择与卡片 ——

function gameStageOf(it: NotifyItem): string {
  if (it.stage && GAME_STAGE_LABEL[it.stage]) return it.stage;
  const m = /^game:([^:]+):/.exec(it.key || '');
  if (m && GAME_STAGE_LABEL[m[1]]) return m[1];
  const label = cleanText(it.meta).split(' · ')[0];
  for (const [key, val] of Object.entries(GAME_STAGE_LABEL)) if (val === label) return key;
  return '';
}

function stageRank(stage: string): number {
  const i = (GAME_STAGE_ORDER as readonly string[]).indexOf(stage);
  return i >= 0 ? i : GAME_STAGE_ORDER.length;
}

/**
 * 重点游戏挑选：先剔掉已发历史与当前重复，再给每个还有货的池子保底一条，
 * 余下名额按原优先（池序→池内分）补齐；每池最多 perStage 条、总量最多 maxTotal。
 */
function selectGameItems(list: NotifyItem[], sent: Set<string>, maxTotal: number, perStage: number): NotifyItem[] {
  const total = Math.max(0, Math.floor(Number(maxTotal) || 0));
  const cap = Math.max(0, Math.floor(Number(perStage) || 0));
  if (!total || !cap) return [];
  const sentKeys = sent ?? new Set<string>();
  const sentIds = new Set<string>();
  for (const key of sentKeys) {
    const m = /^game:[^:]+:(.+)$/.exec(String(key || ''));
    const id = cleanText(m ? m[1] : '').toLowerCase();
    if (id) sentIds.add(id);
  }
  const indexed = (list || []).map((it, idx) => ({
    it,
    idx,
    order: 0,
    stage: gameStageOf(it),
    title: cleanText(it.title).toLowerCase(),
    id: gameIdentity(it),
  }));
  indexed.sort(
    (a, b) =>
      stageRank(a.stage) - stageRank(b.stage) ||
      Number(b.it.score ?? 0) - Number(a.it.score ?? 0) ||
      a.idx - b.idx
  );
  indexed.forEach((row, i) => (row.order = i));
  const candidates: typeof indexed = [];
  const seen = new Set<string>();
  for (const row of indexed) {
    if (sentKeys.has(row.it.key) || (row.id && sentIds.has(row.id))) continue;
    const keys = [`id:${row.id}`, row.title ? `title:${row.title}` : ''].filter(Boolean);
    if (keys.some((k) => seen.has(k))) continue;
    for (const k of keys) seen.add(k);
    candidates.push(row);
  }

  const byPool = new Map<string, typeof candidates>();
  for (const row of candidates) {
    const pool = row.stage || '';
    if (!byPool.has(pool)) byPool.set(pool, []);
    byPool.get(pool)!.push(row);
  }
  const chosen: typeof candidates = [];
  const chosenRows = new Set<(typeof candidates)[number]>();
  const countByPool = new Map<string, number>();
  const take = (pool: string, row: (typeof candidates)[number]) => {
    chosen.push(row);
    chosenRows.add(row);
    countByPool.set(pool, (countByPool.get(pool) || 0) + 1);
  };
  // 1) 每个还有候选的池子先保一条（池序：抢跑→首发→黑马→创意新游）
  for (const [pool, rows] of byPool) {
    if (chosen.length >= total) break;
    take(pool, rows[0]);
  }
  // 2) 余下名额按原优先（池序→池内分）补，池内不超过上限
  for (const row of candidates) {
    if (chosen.length >= total) break;
    if (chosenRows.has(row)) continue;
    const pool = row.stage || '';
    if ((countByPool.get(pool) || 0) >= cap) continue;
    take(pool, row);
  }
  return chosen.sort((a, b) => a.order - b.order).map((row) => row.it);
}

export function composeSections(
  sub: Subscriber,
  data: ModuleData,
  sent: Record<ModuleKey, Set<string>>,
  limits: NotifyConfig['limits'] = DEFAULT_LIMITS
): NotifySection[] {
  const out: NotifySection[] = [];
  const pick = (module: ModuleKey, list: NotifyItem[], max: number) => {
    if (!sub[module]) return;
    const items = (list || []).filter((it) => !sent[module]?.has(it.key)).slice(0, Math.max(0, max));
    if (items.length) out.push({ module, label: MODULE_LABEL[module], items });
  };
  pick('topic', data.topic, limits.topic ?? DEFAULT_LIMITS.topic);
  if (sub.game) {
    const items = selectGameItems(
      data.game,
      sent.game ?? new Set<string>(),
      limits.game ?? DEFAULT_LIMITS.game,
      limits.game_per_stage ?? DEFAULT_LIMITS.game_per_stage
    );
    if (items.length) out.push({ module: 'game', label: MODULE_LABEL.game, items });
  }
  pick('social', data.social, limits.social ?? DEFAULT_LIMITS.social);
  return out;
}

export function cardUuid(date: string, email: string): string {
  return createHash('sha1').update(`${date}:${email}`).digest('hex').slice(0, 40);
}

/**
 * 极简早报卡：每栏只留「序号 + 标题链接」。
 * 不要开场白/卖点/来源分/底部说明——这些都在看板里，卡片只负责“有什么新东西”。
 */
export function buildCard(opts: { date: string; sections: NotifySection[]; siteUrl: string; subscribeUrl?: string; test?: boolean }): any {
  const { date, sections, siteUrl, subscribeUrl, test } = opts;
  const elements: any[] = [];
  for (const [idx, sec] of sections.entries()) {
    if (idx > 0) elements.push({ tag: 'hr' });
    elements.push({ tag: 'markdown', content: `**${sec.label}**` });
    const blocks = sec.items.map((it, i) => {
      const url = safeUrl(it.url);
      return url ? `${i + 1}. [${escapeMd(it.title)}](${url})` : `${i + 1}. ${escapeMd(it.title)}`;
    });
    elements.push({ tag: 'markdown', content: blocks.join('\n') });
  }
  const actions: any[] = [];
  if (siteUrl) actions.push({ tag: 'button', text: { tag: 'plain_text', content: '打开游戏雷达' }, type: 'primary', url: siteUrl });
  if (subscribeUrl) actions.push({ tag: 'button', text: { tag: 'plain_text', content: '修改订阅' }, type: 'default', url: subscribeUrl });
  if (actions.length) {
    elements.push({ tag: 'hr' });
    elements.push({ tag: 'action', actions });
  }
  return {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: `游戏雷达 · ${date.slice(5)} 早报${test ? '（测试）' : ''}` },
    },
    elements,
  };
}

// —— 飞书 API ——

interface FeishuInit {
  method?: string;
  token?: string;
  body?: unknown;
}

async function feishuJson(url: string, init: FeishuInit = {}): Promise<any> {
  const res = await fetch(url, {
    method: init.method || 'GET',
    headers: {
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      ...(init.body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(25_000),
  });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {
    /* 非 JSON 响应，走下面的报错 */
  }
  if (!res.ok || (j && typeof j.code === 'number' && j.code !== 0)) {
    const detail = j && typeof j.code === 'number' ? `code=${j.code} ${j.msg ?? ''}` : text.slice(0, 160);
    const err: any = new Error(`飞书 API 失败（HTTP ${res.status}）${new URL(url).pathname}: ${detail}`);
    err.status = res.status;
    err.code = j?.code;
    throw err;
  }
  return j ?? {};
}

export async function getTenantToken(apiBase: string, appId: string, appSecret: string): Promise<string> {
  const j = await feishuJson(`${apiBase}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    body: { app_id: appId, app_secret: appSecret },
  });
  const token = j?.tenant_access_token;
  if (!token) throw new Error('飞书未返回 tenant_access_token');
  return String(token);
}

export async function fetchSubscriberRecords(apiBase: string, token: string, baseToken: string, tableId: string): Promise<any[]> {
  const out: any[] = [];
  let pageToken = '';
  for (let i = 0; i < 30; i++) {
    const url = `${apiBase}/bitable/v1/apps/${baseToken}/tables/${tableId}/records?page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
    const j = await feishuJson(url, { token });
    out.push(...(j?.data?.items ?? []));
    if (!j?.data?.has_more) break;
    pageToken = String(j.data.page_token ?? '');
    if (!pageToken) break;
  }
  return out;
}

export async function sendCard(apiBase: string, token: string, email: string, card: any, uuid?: string): Promise<string> {
  const body: any = { receive_id: email, msg_type: 'interactive', content: JSON.stringify(card) };
  if (uuid) body.uuid = uuid;
  const j = await feishuJson(`${apiBase}/im/v1/messages?receive_id_type=email`, { token, method: 'POST', body });
  return String(j?.data?.message_id ?? '');
}

// —— 发送记录（存在 radar.db，随 Actions 缓存保存）——

export function ensureNotifyTables(): void {
  exec(`CREATE TABLE IF NOT EXISTS notify_log (
    email TEXT NOT NULL,
    module TEXT NOT NULL,
    item_key TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (email, module, item_key)
  )`);
  exec(`CREATE TABLE IF NOT EXISTS notify_daily (
    email TEXT NOT NULL,
    date TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    message_id TEXT,
    PRIMARY KEY (email, date)
  )`);
}

export function dailySent(email: string, date: string): boolean {
  const r = one<{ n: number }>(`SELECT COUNT(*) AS n FROM notify_daily WHERE email = ? AND date = ?`, email, date);
  return Number(r?.n ?? 0) > 0;
}

export function sentKeys(email: string, module: ModuleKey): Set<string> {
  const rows = q<{ item_key: string }>(`SELECT item_key FROM notify_log WHERE email = ? AND module = ?`, email, module);
  return new Set(rows.map((r) => r.item_key));
}

function recordSent(email: string, date: string, sections: NotifySection[], messageId: string): void {
  const at = nowIso();
  for (const sec of sections) {
    for (const it of sec.items) {
      exec(`INSERT OR IGNORE INTO notify_log (email, module, item_key, sent_at) VALUES (?, ?, ?, ?)`, email, sec.module, it.key, at);
    }
  }
  exec(`INSERT OR REPLACE INTO notify_daily (email, date, sent_at, message_id) VALUES (?, ?, ?, ?)`, email, date, at, messageId || null);
}

// —— 主流程 ——

export interface RunNotifyOptions {
  dry?: boolean;
  test?: boolean;
  force?: boolean;
  date?: string;
  to?: string;
  appId?: string;
  appSecret?: string;
  config?: NotifyConfig;
  dataDir?: string;
  /** 本地测试：直接给订阅者数组，就不从多维表格读（也不要求 secret，除非要真发） */
  subs?: Subscriber[];
  /** 哈希盐；默认读 NOTIFY_SALT（测试时显式传入） */
  salt?: string;
  log?: (m: string) => void;
}

export interface RunNotifyResult {
  date: string;
  dry: boolean;
  test: boolean;
  subscribers: number;
  sent: number;
  skipped: number;
  failed: number;
  details: string[];
}

export async function runNotify(opts: RunNotifyOptions = {}): Promise<RunNotifyResult> {
  const cfg = opts.config ?? loadNotifyConfig();
  const date = opts.date || todayCst();
  const say = (m: string) => (opts.log ?? console.log)(m);
  const result: RunNotifyResult = { date, dry: !!opts.dry, test: !!opts.test, subscribers: 0, sent: 0, skipped: 0, failed: 0, details: [] };

  ensureNotifyTables();
  purgeLegacyNotifyKeys();
  const salt = opts.salt || process.env.NOTIFY_SALT || '';
  if (!salt) throw new Error('缺少 NOTIFY_SALT：去重键哈希用的盐，本地放 .env，线上放 GitHub Secrets');

  const appId = opts.appId || process.env.FEISHU_APP_ID || cfg.app_id;
  const secret = opts.appSecret || process.env.FEISHU_APP_SECRET || '';
  const needApi = !opts.subs;
  if ((needApi || !opts.dry) && !secret) throw new Error('缺少 FEISHU_APP_SECRET：本地放 .env，线上放 GitHub Secrets');

  let token = '';
  if (needApi || !opts.dry) token = await getTenantToken(cfg.api_base, appId, secret);

  let subs: Subscriber[];
  if (opts.subs) {
    subs = opts.subs;
  } else {
    subs = parseSubscribers(await fetchSubscriberRecords(cfg.api_base, token, cfg.base_token, cfg.table_id), cfg.fields);
    say(`订阅名单：读到 ${subs.length} 人（启用 ${subs.filter((s) => s.enabled).length}）`);
  }
  if (opts.to) {
    const t = opts.to.trim().toLowerCase();
    subs = subs.filter((s) => s.email === t);
    if (!subs.length) throw new Error(`订阅名单里没有这个邮箱：${opts.to}`);
  }

  const data = loadModuleData(opts.dataDir);
  const subscribeUrl = cfg.base_token && cfg.table_id && cfg.base_url
    ? `${cfg.base_url}${cfg.base_token}?table=${cfg.table_id}`
    : '';

  for (const sub of subs) {
    if (!sub.enabled) {
      result.skipped++;
      continue;
    }
    result.subscribers++;
    if (!sub.topic && !sub.game && !sub.social) {
      result.skipped++;
      say(`跳过 ${maskEmail(sub.email)}：三个栏目都没勾`);
      continue;
    }
    // 库里只写哈希键，不发/不记明文邮箱
    const hkey = emailKey(sub.email, salt);
    if (!opts.force && !opts.test && !opts.dry && dailySent(hkey, date)) {
      result.skipped++;
      continue;
    }
    const sent: Record<ModuleKey, Set<string>> = {
      topic: sentKeys(hkey, 'topic'),
      game: sentKeys(hkey, 'game'),
      social: sentKeys(hkey, 'social'),
    };
    const sections = composeSections(sub, data, sent, cfg.limits);
    if (!sections.length) {
      result.skipped++;
      say(`跳过 ${maskEmail(sub.email)}：没有新内容`);
      continue;
    }
    const card = buildCard({ date, sections, siteUrl: cfg.site_url, subscribeUrl, test: !!opts.test });
    const count = sections.reduce((a, s) => a + s.items.length, 0);
    const brief = sections.map((s) => `${s.label}${s.items.length}`).join(' / ');

    if (opts.dry) {
      result.sent++;
      say(`[dry] ${maskEmail(sub.email)} 将收到 ${count} 条（${brief}）`);
      for (const s of sections) for (const it of s.items) say(`    ${s.label} | ${it.title} | ${it.meta}`);
      continue;
    }

    try {
      const mid = await sendCard(cfg.api_base, token, sub.email, card, cardUuid(date, hkey) + (opts.test ? '-test' : ''));
      if (!opts.test) recordSent(hkey, date, sections, mid);
      result.sent++;
      say(`${opts.test ? '[test] ' : ''}已发送 ${maskEmail(sub.email)}：${count} 条（${brief}）`);
    } catch (e: any) {
      result.failed++;
      const msg = `发送失败 ${maskEmail(sub.email)}：${e?.message ?? e}`;
      result.details.push(msg);
      say(msg);
    }
  }

  return result;
}
