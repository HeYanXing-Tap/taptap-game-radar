/**
 * 故障私信（给运营/维护者，不是给订阅者的早报）。
 *
 * 边界：
 *   - 只发给单独配置的告警邮箱（ALERT_EMAIL secret），永不读订阅名单，也不发给任何订阅者
 *   - 缺配置（邮箱 / 飞书应用凭证）时静默跳过，不算错；日志只出现打码后的地址
 *   - 同一故障只发一次；恢复也只发一次。检查「未知」时绝不当作恢复
 *   - 发送失败不落状态，下一轮继续重试
 *   - 一切异常都在本模块内部吞掉：告警不能拖垮发布
 *
 * 状态存 radar.db 的 alert_state 表（单行 JSON），随 Actions cache 跨轮保存。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { q } from './db.ts';
import { getTenantToken, maskEmail, sendCard } from './notify.ts';

export type AlertKind = 'run' | 'model' | 'site' | 'stale' | 'source' | 'zero' | 'token';

export interface AlertIncident {
  key: string;
  kind: AlertKind;
  title: string;
  detail: string;
  /** 运行类故障按模式区分（full/light/social/ids），恢复也按模式各自恢复。 */
  mode?: string;
}

export interface AlertRecord extends AlertIncident {
  first_seen: string;
  last_seen: string;
  /** 只有真正发送成功后才写；没有就说明还没发出去，下一轮还会试。 */
  notified_at?: string;
}

export interface AlertState {
  active: Record<string, AlertRecord>;
  last_check_at?: string;
  zero_streak?: Record<string, number>;
  /** 每线最近一次已经计过次数的「成功快照」标记，重复巡检不累加。 */
  zero_seen?: Record<string, string>;
  /** 近几轮同类运行的 Token 总量（按模式分开，full 和 light 不能混着比）。 */
  token_history?: Record<string, number[]>;
  last_token_run?: string | null;
}

export interface AlertAction extends AlertIncident {
  action: 'fired' | 'recovered';
  first_seen?: string;
}

export const ALERT_RULES = {
  /** 预期更新时刻之后，再等多少分钟还没新数据才报 */
  staleAfterMin: 90,
  /** 重要信源连续失败多少轮才报 */
  sourceFailStreak: 3,
  /** 某条线连续多少轮零产出才报 */
  zeroRounds: 2,
  /** 本轮 token 超过前几轮可比均值的倍数才报（1 倍 = 持平，2 倍 = 2×） */
  tokenSpikeFactor: 2,
  /** 连续多少个最终失败就算「模型持续报错」 */
  modelFailures: 3,
};

/**
 * 定时表（UTC）：
 *   main   —— full 21:23、light 04:17（stats.json 的 generated_at 代表主站）
 *   social —— 每 6 小时的 :07（social-24.json 自己的 generated_at，和 stats 不同源）
 */
export type UpdateKind = 'main' | 'social';
export const EXPECTED_UTC: Record<UpdateKind, Array<[number, number]>> = {
  main: [[21, 23], [4, 17]],
  social: [[0, 7], [6, 7], [12, 7], [18, 7]],
};

export function emptyAlertState(): AlertState {
  return { active: {}, zero_streak: {}, zero_seen: {}, token_history: {} };
}

/** 告警状态独立于生产 radar.db：一个 JSON 文件，watchdog 不需要生产库也能跨轮去重。 */
export function alertStatePath(env: Record<string, string | undefined> = process.env): string {
  const p = String(env.ALERT_STATE_PATH ?? '').trim();
  return p || join(fileURLToPath(new URL('..', import.meta.url)), 'data', 'alert-state.json');
}

export function loadAlertState(path: string = alertStatePath()): AlertState {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const base = emptyAlertState();
    const th = raw?.token_history;
    const tokenHistory: Record<string, number[]> = {};
    if (th && typeof th === 'object' && !Array.isArray(th)) {
      for (const [k, v] of Object.entries(th)) if (Array.isArray(v)) tokenHistory[k] = v.filter((x: unknown) => typeof x === 'number');
    }
    return {
      active: raw && typeof raw.active === 'object' && raw.active ? raw.active : {},
      last_check_at: typeof raw?.last_check_at === 'string' ? raw.last_check_at : undefined,
      zero_streak: raw?.zero_streak && typeof raw.zero_streak === 'object' ? raw.zero_streak : {},
      zero_seen: raw?.zero_seen && typeof raw.zero_seen === 'object' ? raw.zero_seen : {},
      token_history: tokenHistory,
      last_token_run: raw?.last_token_run ?? null,
    };
  } catch {
    return emptyAlertState();
  }
}

export function saveAlertState(state: AlertState, path: string = alertStatePath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 1) + '\n');
}

/** 兼容旧调用：旧的 alert_state 表不再使用，状态迁到 JSON 文件。 */
export function ensureAlertTables(): void {}

// —— 配置 ——

export interface AlertConfig {
  appId: string;
  appSecret: string;
  email: string;
  apiBase: string;
  siteUrl: string;
}

/**
 * 只认单独的告警邮箱 secret（ALERT_EMAIL），和订阅名单完全无关。
 * 缺任何一项都不发：返回 null。
 */
export function alertConfig(env: Record<string, string | undefined> = process.env): AlertConfig | null {
  const email = String(env.ALERT_EMAIL ?? '').trim();
  const appId = String(env.FEISHU_APP_ID ?? '').trim();
  const appSecret = String(env.FEISHU_APP_SECRET ?? '').trim();
  if (!email || !appId || !appSecret) return null;
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return null;
  const siteUrl = String(env.ALERT_SITE_URL ?? 'https://taptap.github.io/game-radar').replace(/\/+$/, '');
  const apiBase = String(env.FEISHU_API_BASE ?? 'https://open.feishu.cn/open-apis').replace(/\/+$/, '');
  return { appId, appSecret, email, apiBase, siteUrl };
}

// —— 时间与阈值 ——

/** 最近一个「已经过了 90 分钟宽限期」的计划时间点（只看已到期的，下一轮的宽限期不算）。 */
export function latestExpectedAt(now: Date, kind: UpdateKind = 'main'): Date {
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
  const grace = ALERT_RULES.staleAfterMin * 60_000;
  let best = 0;
  for (const [hh, mm] of EXPECTED_UTC[kind]) {
    for (const back of [0, -1]) {
      const t = Date.UTC(y, m, d + back, hh, mm, 0);
      if (t + grace <= now.getTime() && t > best) best = t;
    }
  }
  return new Date(best);
}

/**
 * 已过「最近一个到期的计划点」且站点数据还停在那一刻之前。
 * 下一轮的宽限期里仍按上一到期点判断，所以旧漏跑不会因为到了下一轮就误恢复。
 */
export function isUpdateStale(now: Date, lastUpdate: Date | null, kind: UpdateKind = 'main'): boolean {
  const due = latestExpectedAt(now, kind);
  if (!due.getTime()) return false;
  if (lastUpdate && lastUpdate.getTime() >= due.getTime()) return false;
  return true;
}

export interface SiteCheck {
  ok: boolean;
  missing: string[];
  error?: string;
  /** stats.json 的 generated_at（主站：新闻 + 游戏）。 */
  generatedAt?: string | null;
  /** social-24.json 自己的 generated_at（社交每 6 小时 UTC 00/06/12/18:07）。 */
  socialGeneratedAt?: string | null;
  counts?: Record<string, number>;
}

export const REQUIRED_SITE_FILES = ['stats.json', 'topic-3.json', 'game-14.json', 'social-24.json'];

export interface AlertSignals {
  now: string;
  run?: { status?: string | null; url?: string; mode?: string } | null;
  model?: { calls: number; failures: number; quota?: boolean } | null;
  site?: SiteCheck | null;
  sources?: Array<{ id: string; name: string; tier: number; failStreak: number }> | null;
  zeroStreak?: Record<string, number> | null;
  tokens?: { current: number; history: number[] } | null;
}

export interface AlertEvaluation {
  incidents: AlertIncident[];
  /** 本轮真正检查过的域；没检查的域不能据此判恢复。 */
  domains: Partial<Record<AlertKind, boolean>>;
  /** 本轮有明确证据的具体对象：按线 / 按源 / 按文件分开恢复，缺证据的不能清掉旧故障。 */
  checked?: { stale?: string[]; zero?: string[]; sources?: string[]; siteFiles?: string[] };
  /** 本轮覆盖到的运行模式：只有同模式明确 success 才允许恢复该模式的 run 故障。 */
  runModes?: string[];
}

export function evaluateAlerts(input: AlertSignals): AlertEvaluation {
  const incidents: AlertIncident[] = [];
  const domains: Partial<Record<AlertKind, boolean>> = {};
  const checked: NonNullable<AlertEvaluation['checked']> = { stale: [], zero: [], sources: [], siteFiles: [] };
  const push = (i: AlertIncident) => incidents.push(i);

  // 运行失败（按模式分开记、分开恢复）
  const runModes: string[] = [];
  if (input.run != null) {
    domains.run = true;
    const st = String(input.run.status ?? '').toLowerCase();
    const mode = String(input.run.mode || 'unknown');
    // 只有「同模式明确 success」才是恢复依据；cancelled / 失败 / 未知一律不算。
    if (st === 'success') runModes.push(mode);
    if (st === 'failure' || st === 'timed_out') {
      push({
        key: `run:failed:${mode}`,
        kind: 'run',
        mode,
        title: `定时更新任务失败（${mode}）`,
        detail: `最近一轮 ${mode} 运行结束状态：${st}（含发布/部署步骤）`,
      });
    }
  }

  // 模型持续报错 / 额度不足
  if (input.model != null) {
    domains.model = true;
    if (input.model.quota) {
      push({ key: 'model:quota', kind: 'model', title: '模型额度不足', detail: '模型接口返回额度/余额类错误，打分可能停摆' });
    } else if (input.model.failures >= ALERT_RULES.modelFailures) {
      push({
        key: 'model:errors',
        kind: 'model',
        title: '模型连续报错',
        detail: `本轮 ${input.model.calls} 次调用里最终失败 ${input.model.failures} 次（阈值 ${ALERT_RULES.modelFailures}）`,
      });
    }
  }

  // 站点不可用 / 缺数据
  if (input.site != null) {
    domains.site = true;
    if (!input.site.ok) {
      push({ key: 'site:down', kind: 'site', title: '看板站点打不开', detail: input.site.error || '无法访问站点数据' });
    } else {
      const missing = input.site.missing || [];
      for (const f of missing) {
        push({ key: `site:missing:${f}`, kind: 'site', title: '看板缺数据文件', detail: `站点上缺少 ${f}（或内容为空/无效）` });
      }
      // 只有「这轮确实取到并有效」的文件才可用来恢复该文件的缺失故障。
      checked.siteFiles = REQUIRED_SITE_FILES.filter((f) => !missing.includes(f));
    }

    // 预期更新超 90 分钟：主站看 stats.generated_at，社交看 social-24.generated_at，各按各的定时表。
    // 两条线各自判断、各自恢复：主站超时和素材缺失可以同时报；缺一路时间不影响另一路。
    const now = new Date(input.now);
    const mainLast = input.site.generatedAt ? new Date(input.site.generatedAt) : null;
    const socialLast = input.site.socialGeneratedAt ? new Date(input.site.socialGeneratedAt) : null;
    const mainValid = !!(mainLast && !Number.isNaN(mainLast.getTime()));
    const socialValid = !!(socialLast && !Number.isNaN(socialLast.getTime()));
    if (mainValid) {
      checked.stale.push('main');
      if (isUpdateStale(now, mainLast, 'main')) {
        push({
          key: 'stale:main',
          kind: 'stale',
          title: '主站数据超过 90 分钟没有更新',
          detail: `到期计划点 ${latestExpectedAt(now, 'main').toISOString()}，stats 最近生成 ${input.site.generatedAt}`,
        });
      }
    }
    if (socialValid) {
      checked.stale.push('social');
      if (isUpdateStale(now, socialLast, 'social')) {
        push({
          key: 'stale:social',
          kind: 'stale',
          title: '推特素材超过 90 分钟没有更新',
          detail: `到期计划点 ${latestExpectedAt(now, 'social').toISOString()}，social-24 最近生成 ${input.site.socialGeneratedAt}`,
        });
      }
    }
    if (checked.stale.length) domains.stale = true;
  }

  // 重要信源连续失败三轮（按源记：某源这轮没出现在证据里 → 它的旧故障保持原样）
  if (input.sources != null) {
    domains.source = true;
    checked.sources = input.sources.map((s) => String(s.id));
    for (const s of input.sources) {
      if (Number(s.tier) <= 1 && Number(s.failStreak) >= ALERT_RULES.sourceFailStreak) {
        push({
          key: `source:${s.id}`,
          kind: 'source',
          title: `重要信源连续 ${s.failStreak} 轮抓取失败`,
          detail: `${s.name}（${s.id}）已连续失败 ${s.failStreak} 轮`,
        });
      }
    }
  }

  // 某线连续异常零产出（按线独立：只看本轮有证据的线）
  if (input.zeroStreak != null) {
    domains.zero = true;
    checked.zero = Object.keys(input.zeroStreak);
    const label: Record<string, string> = { topic: '重点新闻', game: '重点游戏', social: '推特素材' };
    for (const [line, n] of Object.entries(input.zeroStreak)) {
      if (line in label && Number(n) >= ALERT_RULES.zeroRounds) {
        push({
          key: `zero:${line}`,
          kind: 'zero',
          title: `${label[line]}连续 ${n} 轮零产出`,
          detail: `${label[line]}榜单连续 ${n} 轮没有任何合格条目`,
        });
      }
    }
  }

  // Token 超可比历史均值 2 倍
  if (input.tokens != null) {
    domains.token = true;
    const hist = input.tokens.history.filter((n) => Number.isFinite(n) && n > 0);
    if (hist.length >= 2) {
      const mean = hist.reduce((a, b) => a + b, 0) / hist.length;
      if (mean > 0 && input.tokens.current > mean * ALERT_RULES.tokenSpikeFactor) {
        push({
          key: 'token:spike',
          kind: 'token',
          title: 'Token 用量异常偏高',
          detail: `本轮 ${input.tokens.current}，过去 ${hist.length} 轮均值 ${Math.round(mean)}（${(input.tokens.current / mean).toFixed(1)}×）`,
        });
      }
    }
  }

  return { incidents, domains, runModes, checked };
}

/**
 * 纯状态机：给定旧状态、本轮检查结果、检查过的域，算出要发哪些通知。
 * 没检查过的域里的活跃故障不会被当成「已恢复」。
 */
export function reconcileAlerts(
  prev: AlertState,
  evaluation: AlertEvaluation,
  now: string
): { actions: AlertAction[]; nextState: AlertState } {
  const cur = new Map(evaluation.incidents.map((i) => [i.key, i]));
  const state: AlertState = {
    ...prev,
    active: { ...(prev.active || {}) },
    zero_streak: prev.zero_streak ? { ...prev.zero_streak } : {},
    token_history: Object.fromEntries(Object.entries(prev.token_history || {}).map(([k, v]) => [k, [...v]])),
    zero_seen: { ...(prev.zero_seen || {}) },
    last_check_at: now,
  };
  const actions: AlertAction[] = [];

  // 恢复：只有该域本轮被检查过、且不再出现，才算恢复
  for (const [key, rec] of Object.entries(state.active)) {
    if (cur.has(key)) continue;
    if (rec.kind === 'run') {
      if (!(evaluation.runModes || []).includes(rec.mode || 'unknown')) continue;
    } else if (rec.kind === 'stale') {
      const which = key.slice(key.indexOf(':') + 1);
      if (!(evaluation.checked?.stale || []).includes(which)) continue;
    } else if (rec.kind === 'zero') {
      const line = key.slice(key.indexOf(':') + 1);
      if (!(evaluation.checked?.zero || []).includes(line)) continue;
    } else if (rec.kind === 'source') {
      const id = key.startsWith('source:') ? key.slice(7) : key;
      if (!(evaluation.checked?.sources || []).includes(id)) continue;
    } else if (rec.kind === 'site') {
      if (key.startsWith('site:missing:')) {
        const f = key.slice('site:missing:'.length);
        if (!(evaluation.checked?.siteFiles || []).includes(f)) continue;
      } else if (!evaluation.domains.site) continue;
    } else if (!evaluation.domains[rec.kind]) continue;
    actions.push({ action: 'recovered', key, kind: rec.kind, title: rec.title, detail: rec.detail, first_seen: rec.first_seen });
  }

  // 新故障；或上次没发成功的旧故障再试一次
  for (const inc of evaluation.incidents) {
    const prevRec = state.active[inc.key];
    if (!prevRec) {
      state.active[inc.key] = { ...inc, first_seen: now, last_seen: now };
      actions.push({ action: 'fired', ...inc, first_seen: now });
    } else {
      state.active[inc.key] = { ...prevRec, ...inc, last_seen: now };
      if (!prevRec.notified_at) actions.push({ action: 'fired', ...inc, first_seen: prevRec.first_seen });
    }
  }
  return { actions, nextState: state };
}

/** 发送成功才落状态：fired 记 notified_at，recovered 从 active 移除。 */
export function applyAlertAction(state: AlertState, action: AlertAction, now: string, ok: boolean): AlertState {
  if (!ok) return state;
  if (action.action === 'recovered') {
    delete state.active[action.key];
    return state;
  }
  const prev = state.active[action.key];
  const mode = action.mode ?? prev?.mode;
  state.active[action.key] = {
    key: action.key,
    kind: action.kind,
    title: action.title,
    detail: action.detail,
    ...(mode ? { mode } : {}),
    first_seen: prev?.first_seen || action.first_seen || now,
    last_seen: now,
    notified_at: now,
  };
  return state;
}

// —— 站点数据抓取（周期巡检用；测试注入了 mock fetch）——

function safeSiteFetch(fetchImpl: typeof fetch, url: string): Promise<Response> {
  return fetchImpl(url, { signal: AbortSignal.timeout(15_000), headers: { 'cache-control': 'no-cache' } } as RequestInit);
}

// 结构坏了返回 null（=未知），绝不返回 0 被当成「空榜」。
function countOfTopic(data: any): number | null {
  if (!Array.isArray(data?.entries)) return null;
  return data.entries.filter((e: any) => e?.pass !== false).length;
}
function countOfGame(data: any): number | null {
  if (!Array.isArray(data?.entries)) return null;
  // 重点游戏 = 三池（entries）+ 单独的 fresh 创意新游数组。
  // watch 只是「被关注」标记：正式入池也会 watch=true，必须照计；未入池的纯观察条 pass=false，排除。
  const fromEntries = data.entries.filter((e: any) => e?.pass !== false).length;
  const fresh = Array.isArray(data?.fresh)
    ? data.fresh.filter((e: any) => e?.pass !== false).length
    : 0;
  return fromEntries + fresh;
}
function countOfSocial(data: any): number | null {
  return Array.isArray(data?.entries) ? data.entries.length : null;
}

/** 严格构造一条线的零产出快照：时间可解析 + 计数是有限的非负整数，否则 unknown（null）。 */
export function zeroSnapOf(stamp: string | null | undefined, count: unknown): { stamp: string; count: number } | null {
  const ms = Date.parse(String(stamp ?? ''));
  if (!Number.isFinite(ms)) return null;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return null;
  return { stamp: new Date(ms).toISOString(), count };
}

/** periodic 和 afterRun 共用的快照构造：缺该线计数或时间无效 → 该线未知，不参与计次。 */
export function zeroSnapsOf(
  mainStamp: string | null | undefined,
  socialStamp: string | null | undefined,
  counts: Record<string, unknown> | null | undefined
): Partial<Record<'topic' | 'game' | 'social', { stamp: string; count: number } | null>> {
  const c = counts && typeof counts === 'object' ? counts : {};
  return {
    topic: zeroSnapOf(mainStamp, c.topic),
    game: zeroSnapOf(mainStamp, c.game),
    social: zeroSnapOf(socialStamp, c.social),
  };
}

export async function checkSite(fetchImpl: typeof fetch, siteUrl: string): Promise<{ check: SiteCheck; counts?: Record<string, number> }> {
  const missing: string[] = [];
  const counts: Record<string, number> = {};
  let generatedAt: string | null = null;
  let socialGeneratedAt: string | null = null;
  try {
    const manifestRes = await safeSiteFetch(fetchImpl, `${siteUrl}/data/manifest.json?t=${Date.now()}`);
    if (!manifestRes.ok) {
      return { check: { ok: false, missing: [], error: `manifest.json HTTP ${manifestRes.status}` } };
    }
    const manifest = await manifestRes.json();
    const files: string[] = Array.isArray(manifest?.files) ? manifest.files : [];
    for (const f of REQUIRED_SITE_FILES) {
      let data: any = null;
      if (!files.includes(f)) {
        missing.push(f);
        continue;
      }
      const res = await safeSiteFetch(fetchImpl, `${siteUrl}/data/${f}?t=${Date.now()}`);
      if (!res.ok) {
        missing.push(f);
        continue;
      }
      try {
        data = await res.json();
      } catch {
        missing.push(f);
        continue;
      }
      if (!data || typeof data !== 'object') {
        missing.push(f);
        continue;
      }
      if (f === 'stats.json') {
        generatedAt = typeof data.generated_at === 'string' ? data.generated_at : null;
        const items = Number(data.items ?? 0);
        const scored = Number(data.scored ?? 0);
        if (items <= 0 || scored <= 0) missing.push(f);
        counts.items = items;
        counts.scored = scored;
      } else if (f === 'topic-3.json') {
        const n = countOfTopic(data);
        if (n === null) { missing.push(f); continue; }
        counts.topic = n;
      } else if (f === 'game-14.json') {
        const n = countOfGame(data);
        if (n === null) { missing.push(f); continue; }
        counts.game = n;
      } else if (f === 'social-24.json') {
        const ga = typeof data.generated_at === 'string' ? data.generated_at : '';
        const n = countOfSocial(data);
        if (n === null || !Number.isFinite(Date.parse(ga))) { missing.push(f); continue; }
        counts.social = n;
        socialGeneratedAt = ga;
      }
    }
    return { check: { ok: true, missing, generatedAt, socialGeneratedAt, counts }, counts };
  } catch (e: any) {
    return { check: { ok: false, missing: [], error: String(e?.message || e).slice(0, 160) } };
  }
}

// —— 用量记录 ——

export interface UsageEntry {
  at?: string;
  run?: string | null;
  total?: number;
  calls?: number;
  failures?: number;
  quota?: boolean;
}

/** 读取 llm 退出时写的 jsonl，按 run 汇总；当前 run 的算「本轮」，其余算历史。 */
export function tokenSummaryFromLog(
  entries: UsageEntry[],
  currentRun: string | null | undefined
): { current: number; history: number[] } {
  const byRun = new Map<string, number>();
  let noRun = 0;
  let current = 0;
  for (const e of entries) {
    const total = Number(e.total ?? 0);
    if (!Number.isFinite(total) || total <= 0) continue;
    if (currentRun && e.run && e.run === currentRun) current += total;
    else if (e.run) byRun.set(e.run, (byRun.get(e.run) || 0) + total);
    else noRun += total;
  }
  if (!currentRun) {
    current = noRun;
  }
  const history = [...byRun.values()].slice(-14);
  return { current, history };
}

export function modelSummaryFromLog(entries: UsageEntry[], currentRun: string | null | undefined): { calls: number; failures: number; quota: boolean } | null {
  if (!currentRun) return null;
  const mine = entries.filter((e) => e.run === currentRun);
  if (!mine.length) return null;
  return {
    calls: mine.reduce((a, e) => a + Number(e.calls ?? 0), 0),
    failures: mine.reduce((a, e) => a + Number(e.failures ?? 0), 0),
    quota: mine.some((e) => !!e.quota),
  };
}

/** 零产出：每线独立、只认「严格更新的有效成功快照」计一次；同/旧快照不累加；缺快照或无效 = 未知（不计也不恢复）。 */
export function updateZeroStreak(
  state: AlertState,
  snaps: Partial<Record<'topic' | 'game' | 'social', { stamp: string; count: number } | null>>
): string[] {
  state.zero_seen = state.zero_seen || {};
  state.zero_streak = state.zero_streak || {};
  const known: string[] = [];
  for (const line of ['topic', 'game', 'social'] as const) {
    const sn = snaps[line];
    if (!sn) continue;
    const stampMs = Date.parse(String(sn.stamp ?? ''));
    const count = Number(sn.count);
    if (!Number.isFinite(stampMs) || !Number.isFinite(count) || count < 0) continue;
    const stamp = new Date(stampMs).toISOString();
    const seenMs = Date.parse(String(state.zero_seen[line] ?? ''));
    if (Number.isFinite(seenMs) && stampMs < seenMs) continue; // 旧/倒流时间戳：忽略
    if (Number.isFinite(seenMs) && stampMs === seenMs) { known.push(line); continue; } // 同一快照：不重复计
    state.zero_seen[line] = stamp;
    state.zero_streak[line] = count > 0 ? 0 : Number(state.zero_streak[line] ?? 0) + 1;
    known.push(line);
  }
  return known;
}

/** 用本轮三线条数更新零产出连续计数（0 条则 +1，有产出则清零）。 */
export function nextZeroStreak(prev: Record<string, number> | undefined, counts: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of ['topic', 'game', 'social']) {
    const n = Number(counts[line] ?? 0);
    out[line] = n > 0 ? 0 : (Number(prev?.[line] ?? 0) + 1);
  }
  return out;
}

// —— 卡片 ——

function mdEscape(s: string): string {
  return String(s).replace(/[<>]/g, (c) => (c === '<' ? '&lt;' : '&gt;'));
}

export function buildAlertCard(opts: {
  time: string;
  actions: AlertAction[];
  siteUrl: string;
  runUrl?: string;
}): any {
  const fired = opts.actions.filter((a) => a.action === 'fired');
  const recovered = opts.actions.filter((a) => a.action === 'recovered');
  const anyFired = fired.length > 0;
  const lines: string[] = [];
  lines.push(`**时间**：${opts.time}`);
  if (fired.length) {
    lines.push('');
    lines.push('**影响 / 原因**');
    for (const a of fired) lines.push(`• **${mdEscape(a.title)}** — ${mdEscape(a.detail)}`);
  }
  if (recovered.length) {
    lines.push('');
    lines.push('**已恢复**');
    for (const a of recovered) lines.push(`• ${mdEscape(a.title)}（${mdEscape(a.detail)}）`);
  }
  if (!fired.length && !recovered.length) lines.push('本轮无故障。');
  const actions: any[] = [];
  if (opts.siteUrl) {
    actions.push({ tag: 'button', text: { tag: 'plain_text', content: '打开看板' }, type: 'primary', url: opts.siteUrl });
  }
  if (opts.runUrl) {
    actions.push({ tag: 'button', text: { tag: 'plain_text', content: '查看最近运行' }, type: 'default', url: opts.runUrl });
  }
  const elements: any[] = [{ tag: 'markdown', content: lines.join('\n') }];
  if (actions.length) elements.push({ tag: 'action', actions });
  return {
    config: { wide_screen_mode: true },
    header: {
      template: anyFired ? 'red' : 'green',
      title: { tag: 'plain_text', content: anyFired ? '游戏雷达 · 故障提醒' : '游戏雷达 · 故障已恢复' },
    },
    elements,
  };
}

// —— 主流程（CLI: alert） ——

/** daily 在发布结束后写出的小信号文件（不含任何密钥/邮箱；watchdog 读它，不读生产库）。 */
export interface RunSignalFile {
  now?: string;
  run?: { id?: string; status?: string | null; url?: string; mode?: string };
  counts?: { topic?: number; game?: number; social?: number };
  stamps?: { main?: string | null; social?: string | null };
  tokens?: { current?: number };
  model?: { calls?: number; failures?: number; quota?: boolean } | null;
  sources?: Array<{ id: string; name: string; tier: number; failStreak: number }>;
}

/** 从本轮导出的 public/data 读三线计数和两个「成功快照」时间戳。 */
export function afterRunSnapshot(dataDir: string): { counts: Record<string, number>; mainStamp: string | null; socialStamp: string | null } {
  const counts: Record<string, number> = {};
  const t = readJsonSafe(`${dataDir}/topic-3.json`);
  const g = readJsonSafe(`${dataDir}/game-14.json`);
  const s = readJsonSafe(`${dataDir}/social-24.json`);
  const st = readJsonSafe(`${dataDir}/stats.json`);
  const tn = t ? countOfTopic(t) : null;
  const gn = g ? countOfGame(g) : null;
  const sn = s ? countOfSocial(s) : null;
  if (tn !== null) counts.topic = tn;
  if (gn !== null) counts.game = gn;
  if (sn !== null) counts.social = sn;
  return {
    counts,
    mainStamp: st && typeof st.generated_at === 'string' ? st.generated_at : null,
    socialStamp: s && typeof s.generated_at === 'string' ? s.generated_at : null,
  };
}

export function readUsageLog(p: string): UsageEntry[] {
  try {
    if (!p) return [];
    return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as UsageEntry[];
  } catch {
    return [];
  }
}

/** 生成「本轮运行」的原始信号（不评估、不写状态）。 */
export function buildRunSignalFile(opts: {
  env?: Record<string, string | undefined>;
  dataDir: string;
  usageLogPath?: string;
  run?: RunSignalFile['run'];
  now?: Date;
}): RunSignalFile {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const snap = afterRunSnapshot(opts.dataDir);
  const runId = opts.run?.id ?? (env.GITHUB_RUN_ID || undefined);
  const entries = readUsageLog(opts.usageLogPath ?? env.ALERT_USAGE_LOG ?? '');
  const ts = tokenSummaryFromLog(entries, runId ?? null);
  const ms = modelSummaryFromLog(entries, runId ?? null);
  let sources: RunSignalFile['sources'];
  try {
    sources = q<{ id: string; name: string; tier: number; fail_streak: number }>(
      'SELECT id, name, tier, fail_streak FROM sources WHERE enabled = 1 AND tier <= 1'
    ).map((r) => ({ id: r.id, name: r.name, tier: r.tier, failStreak: Number(r.fail_streak ?? 0) }));
  } catch {
    sources = undefined;
  }
  return {
    now: now.toISOString(),
    run: { id: runId, ...opts.run },
    counts: snap.counts,
    stamps: { main: snap.mainStamp, social: snap.socialStamp },
    tokens: { current: ts.current },
    model: ms ?? null,
    sources,
  };
}

export interface AlertRunOptions {
  dry?: boolean;
  /** 独立巡检：抓站点、查缺数据 / 超时 */
  periodic?: boolean;
  /** 日常跑完：查运行结果 / 模型 / 信源 / 零产出 / token */
  afterRun?: boolean;
  now?: Date;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  usageLogPath?: string;
  dataDir?: string;
  runStatus?: string | null;
  runUrl?: string;
  runMode?: string;
  /** daily 写好的小信号文件（watchdog 没有生产库时用） */
  signalFile?: string;
  /** 仅供测试注入：覆盖某一类信号 */
  override?: Partial<AlertSignals>;
}

export interface AlertRunResult {
  skipped: boolean;
  reason?: string;
  actions: AlertAction[];
  sent: number;
  failed: number;
  incidents: AlertIncident[];
}

function readJsonSafe(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export async function runAlertCheck(opts: AlertRunOptions = {}): Promise<AlertRunResult> {
  const env = opts.env ?? process.env;
  const cfg = alertConfig(env);
  const empty = (reason: string): AlertRunResult => ({ skipped: true, reason, actions: [], sent: 0, failed: 0, incidents: [] });
  if (!cfg) return empty('missing-config');
  if (env.ALERT_DISABLED === '1') return empty('disabled');

  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const statePath = alertStatePath(env);
  const state = loadAlertState(statePath);
  const signals: AlertSignals = { now: nowIso };

  try {
    if (opts.periodic) {
      const { check, counts } = await checkSite(opts.fetchImpl ?? fetch, cfg.siteUrl);
      signals.site = opts.override?.site ?? check;
      const c = counts ?? {};
      // 站点一次成功抓取 = 三线各一份当前快照；主站看 stats 的 generated_at，社交看 social-24 自己的。
      const mainStamp = check.generatedAt || null;
      const socialStamp = check.socialGeneratedAt || null;
      const snaps = zeroSnapsOf(mainStamp, socialStamp, c);
      const known = updateZeroStreak(state, snaps);
      if (known.length) {
        signals.zeroStreak = Object.fromEntries(known.map((l) => [l, Number(state.zero_streak?.[l] ?? 0)]));
      }
    }
    if (opts.afterRun) {
      let sf: RunSignalFile | null = null;
      if (opts.signalFile) sf = readJsonSafe(opts.signalFile) as RunSignalFile | null;
      const runMode = String(opts.runMode ?? env.ALERT_RUN_MODE ?? sf?.run?.mode ?? 'unknown');
      signals.run = {
        status: opts.runStatus ?? env.ALERT_RUN_STATUS ?? sf?.run?.status ?? null,
        url: opts.runUrl ?? env.ALERT_RUN_URL ?? sf?.run?.url,
        mode: runMode,
      };
      // 三线计数 + 两个「成功快照」时间戳：有信号文件用文件（watchdog 不碰生产库），否则读 dataDir。
      let counts: Record<string, number> | undefined;
      let mainStamp: string | null = null;
      let socialStamp: string | null = null;
      if (sf?.counts) {
        counts = sf.counts;
        mainStamp = sf.stamps?.main ?? null;
        socialStamp = sf.stamps?.social ?? null;
      } else if (opts.dataDir) {
        const snap = afterRunSnapshot(opts.dataDir);
        counts = snap.counts;
        mainStamp = snap.mainStamp;
        socialStamp = snap.socialStamp;
      }
      // 零产出只在「同模式且明确 success 的运行」里计：失败 / cancelled 的发布不算一轮空榜。
      const runSucceeded = String(signals.run?.status ?? '').toLowerCase() === 'success';
      if (counts && runSucceeded) {
        const snaps = zeroSnapsOf(mainStamp, socialStamp, counts);
        const known = updateZeroStreak(state, snaps);
        if (known.length) {
          signals.zeroStreak = Object.fromEntries(known.map((l) => [l, Number(state.zero_streak?.[l] ?? 0)]));
        }
      }
      // 用量：优先信号文件，否则读本轮 usage-log。
      const runId = sf?.run?.id ?? (env.GITHUB_RUN_ID || null);
      let current = 0;
      let ms: RunSignalFile['model'] = null;
      if (sf) {
        current = Number(sf.tokens?.current ?? 0) || 0;
        ms = sf.model ?? null;
      } else {
        const entries = readUsageLog(opts.usageLogPath ?? env.ALERT_USAGE_LOG ?? '');
        current = tokenSummaryFromLog(entries, runId).current;
        ms = modelSummaryFromLog(entries, runId) ?? null;
      }
      if (current > 0 && runId) {
        const th = { ...(state.token_history || {}) };
        const stored = Array.isArray(th[runMode]) ? [...th[runMode]] : [];
        // 同一 run 的重复检查（例如上一轮告警发送失败后的重试）：本轮自己的值已经入账，
        // 评估时要把它从历史里剔除，否则均值被本轮抬高，异常会漏判、甚至被误判成恢复。
        const accounted = state.last_token_run === runId;
        const hist = accounted && stored.length && stored[stored.length - 1] === current
          ? stored.slice(0, -1)
          : stored;
        // 无论是否已入账都要构造 signals.tokens：去重（不重复记历史）和告警重试是两件事。
        signals.tokens = { current, history: hist };
        // 只有「明确 success」的轮次才进入可比历史（失败/取消的 Token 不能污染基准）；
        // 同一 run 只入账一次。
        if (runSucceeded && !accounted) {
          th[runMode] = [...stored, current].slice(-14);
          state.token_history = th;
          state.last_token_run = runId;
        }
      }
      signals.tokens = opts.override?.tokens ?? signals.tokens;
      if (ms) signals.model = ms;
      signals.model = opts.override?.model ?? signals.model;
      if (opts.signalFile) {
        // 有信号文件路径时：有 sources 才用；文件缺失 / 该字段缺失一律算「未知」，
        // 绝不回头读（watchdog 那边的）空库当证据，否则会把重要源故障误判成恢复。
        if (sf && Array.isArray(sf.sources)) signals.sources = sf.sources;
      } else if (!opts.override?.sources) {
        const rows = q<{ id: string; name: string; tier: number; fail_streak: number }>(
          'SELECT id, name, tier, fail_streak FROM sources WHERE enabled = 1 AND tier <= 1'
        );
        signals.sources = rows.map((r) => ({ id: r.id, name: r.name, tier: r.tier, failStreak: Number(r.fail_streak ?? 0) }));
      }
    }

    // 测试可整体覆盖信号
    if (opts.override) Object.assign(signals, { ...signals, ...opts.override });

    const evaluation = evaluateAlerts(signals);
    const { actions, nextState } = reconcileAlerts(state, evaluation, nowIso);

    let sent = 0;
    let failed = 0;
    if (opts.dry) {
      // dry-run 只展示将触发的动作，绝不写状态（否则一跑 dry 就把故障记成已发 / 把恢复落掉）。
      return { skipped: false, actions, sent: 0, failed: 0, incidents: evaluation.incidents };
    }
    if (actions.length) {
      const time = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
      const card = buildAlertCard({ time, actions, siteUrl: cfg.siteUrl, runUrl: opts.runUrl ?? env.ALERT_RUN_URL });
      try {
        const token = await getTenantToken(cfg.apiBase, cfg.appId, cfg.appSecret);
        await sendCard(cfg.apiBase, token, cfg.email, card);
        for (const a of actions) applyAlertAction(nextState, a, nowIso, true);
        sent = actions.length;
      } catch (e: any) {
        failed = actions.length;
        const msg = String(e?.message ?? e).replaceAll(cfg.email, '***').slice(0, 200);
        console.warn(`[alert] 发往 ${maskEmail(cfg.email)} 失败（状态不落，下轮重试）：${msg}`);
      }
    }
    nextState.last_check_at = nowIso;
    saveAlertState(nextState, statePath);
    return { skipped: false, actions, sent, failed, incidents: evaluation.incidents };
  } catch (e: any) {
    // 告警模块自己出错不能影响主流程
    console.warn(`[alert] 检查异常（已忽略）：${String(e?.message ?? e).slice(0, 200)}`);
    return { skipped: true, reason: 'error', actions: [], sent: 0, failed: 0, incidents: [] };
  }
}
