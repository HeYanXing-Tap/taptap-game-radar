import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmConfig, type LlmConfig } from './config.ts';
import { postJson } from './fetch.ts';

export interface LlmStats {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  failures: number;
  /** 以下为用量细分（按真实 HTTP 尝试/逻辑调用计，各维度可重叠）。 */
  retries: number;
  rechecks: number;
  truncated: number;
  callerRetries: number;
  cachedCalls: number;
  cacheHitTokens: number;
  missingUsage: number;
  duplicateRequests: number;
  errorAttempts: number;
}

export const stats: LlmStats = {
  calls: 0,
  promptTokens: 0,
  completionTokens: 0,
  failures: 0,
  retries: 0,
  rechecks: 0,
  truncated: 0,
  callerRetries: 0,
  cachedCalls: 0,
  cacheHitTokens: 0,
  missingUsage: 0,
  duplicateRequests: 0,
  errorAttempts: 0,
};

/** 单类别/合计的用量行。calls 是真实 HTTP 尝试数；rechecks/callerRetries 是逻辑请求数。 */
export interface UsageRow {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  retries: number;
  retryPromptTokens: number;
  retryCompletionTokens: number;
  rechecks: number;
  recheckPromptTokens: number;
  recheckCompletionTokens: number;
  truncated: number;
  truncatedPromptTokens: number;
  truncatedCompletionTokens: number;
  callerRetries: number;
  callerRetryPromptTokens: number;
  callerRetryCompletionTokens: number;
  cachedCalls: number;
  cacheHitTokens: number;
  missingUsage: number;
  failures: number;
  errorAttempts: number;
  duplicateRequests: number;
}

function emptyRow(): UsageRow {
  return {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    retries: 0,
    retryPromptTokens: 0,
    retryCompletionTokens: 0,
    rechecks: 0,
    recheckPromptTokens: 0,
    recheckCompletionTokens: 0,
    truncated: 0,
    truncatedPromptTokens: 0,
    truncatedCompletionTokens: 0,
    callerRetries: 0,
    callerRetryPromptTokens: 0,
    callerRetryCompletionTokens: 0,
    cachedCalls: 0,
    cacheHitTokens: 0,
    missingUsage: 0,
    failures: 0,
    errorAttempts: 0,
    duplicateRequests: 0,
  };
}

const usageTotals = emptyRow();
const usageByCategory = new Map<string, UsageRow>();
const usageWindow: { start: Date | null; end: Date | null } = { start: null, end: null };

function categoryRow(category: string): UsageRow {
  let row = usageByCategory.get(category);
  if (!row) {
    row = emptyRow();
    usageByCategory.set(category, row);
  }
  return row;
}

const CATEGORY_ORDER = [
  '预筛',
  '细评',
  '复检',
  '口吻清洗',
  '聚簇判重',
  '跨语言判重',
  '前排归并',
  '社交打分',
  '翻译',
  '日报导读',
  'Steam匹配',
  'B站猜名',
  '其他',
];

export interface CallerFrame {
  file: string;
  fn: string;
  category: string;
}

/** 从错误栈里取第一个 llm.ts 之外的真实调用方；只用于归类，不保存/输出栈或内容。 */
export function classifyCallerStack(stack: string | undefined): CallerFrame | null {
  if (!stack) return null;
  let fallback: CallerFrame | null = null;
  for (const raw of stack.split('\n').slice(1)) {
    const line = raw.trim();
    if (!line.startsWith('at ')) continue;
    let rest = line.slice(3).trim();
    if (rest.startsWith('async ')) rest = rest.slice(6);
    let fn = '';
    let loc = rest;
    const paren = rest.lastIndexOf(' (');
    if (paren >= 0 && rest.endsWith(')')) {
      fn = rest.slice(0, paren).trim();
      loc = rest.slice(paren + 2, -1).trim();
    }
    if (loc.startsWith('node:')) continue;
    const m = /^(.*):(\d+):(\d+)$/.exec(loc);
    if (!m) continue;
    const rawPath = m[1];
    let decoded = rawPath;
    if (rawPath.startsWith('file://')) {
      try {
        decoded = decodeURIComponent(rawPath);
      } catch {
        decoded = rawPath;
      }
    }
    if (decoded.startsWith('node:')) continue;
    const base = decoded.replace(/\\/g, '/').split('/').pop() || '';
    if (!base || base === 'llm.ts' || base === 'llm.js') continue;
    const cleanFn = fn.replace(/^async\s+/, '');
    if (!fallback) fallback = { file: base, fn: cleanFn, category: '其他' };
    const category = categoryForCaller(base, cleanFn);
    // score.ts 里的 ask 之类的内层箭头函数不认识，继续往下找 fixVoice / scoreItem。
    if (category) return { file: base, fn: cleanFn, category };
  }
  return fallback;
}

function categoryForCaller(file: string, fn: string): string {
  switch (file) {
    case 'prescreen.ts':
      return '预筛';
    case 'score.ts':
      if (fn === 'fixVoice' || fn === 'fixGameVoice') return '口吻清洗';
      if (fn === 'scoreItem') return '细评';
      return '';
    case 'polish.ts':
      return '口吻清洗';
    case 'cluster.ts':
      if (fn === 'mergeCrossLanguage') return '跨语言判重';
      if (fn === 'mergeTopTopicEvents') return '前排归并';
      return '聚簇判重';
    case 'social.ts':
      return '社交打分';
    case 'translate.ts':
      return '翻译';
    case 'digest.ts':
      return '日报导读';
    case 'steam.ts':
      return 'Steam匹配';
    case 'bili-import.ts':
      return 'B站猜名';
    default:
      return '其他';
  }
}

let running = 0;
const waiting: Array<() => void> = [];

async function acquire(cfg: LlmConfig): Promise<void> {
  if (running < cfg.concurrency) {
    running++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
}
function release(): void {
  running--;
  const next = waiting.shift();
  if (next) next();
}

export class BudgetExceeded extends Error {}

/**
 * 只重试「等一会儿就会好」的失败：限流、网关/上游抖动、超时。
 * 参数错误（400）、鉴权失败（401/403）、模型不存在（404）重试一百次也一样，
 * 直接抛出去让人看见，别把真问题藏在重试里。
 */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 2;
const BACKOFF_MS = [1500, 4000];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Retry-After 可能是秒数，也可能是 HTTP 日期。上限 60 秒，别让守护进程卡死。 */
function retryAfterMs(raw?: string | null): number | null {
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(60_000, secs * 1000);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.min(60_000, Math.max(0, at - Date.now()));
  return null;
}

/** 网络层失败（status 0）统一按可重试处理：超时、连接被重置、DNS 抖动都在这类里。 */
function isRetryable(status: number): boolean {
  return status === 0 || RETRYABLE_STATUS.has(status);
}

export interface ChatOpts {
  system?: string;
  /** 覆盖模型 */
  model?: string;
  temperature?: number;
  json?: boolean;
  maxTokens?: number;
  /** 用量统计分类；不传时按调用栈自动归类。 */
  category?: string;
}

interface PromptHistory {
  temperatures: Set<number>;
  params: Set<string>;
  /** 上一次调用的温度：复检只认「刚从初评温度换到复检温度」那一次；
   *  复检被截断后的补考（同为 0.6、只改 max_tokens）不能再算一次复检。 */
  lastTemperature: number;
}

/** 只存提示词指纹和参数集合，用于识别复检/补考/完全重复请求；不保存、不输出内容。 */
const promptHistory = new Map<string, PromptHistory>();

function sanitizeCategory(raw: string | undefined): string {
  if (!raw) return '';
  return raw.replace(/[\r\n|]/g, ' ').trim().slice(0, 40);
}

interface CallMeta {
  category: string;
  recheck: boolean;
  callerRetry: boolean;
  duplicate: boolean;
}

function promptFingerprint(model: string, system: string | undefined, user: string, json: boolean): string {
  return createHash('sha256')
    .update(JSON.stringify([model, system ?? '', user, json ? 1 : 0]))
    .digest('hex');
}

function resolveCallMeta(
  caller: CallerFrame | null,
  opts: ChatOpts,
  model: string,
  user: string,
  temperature: number,
  maxTokens: number | undefined,
  json: boolean
): CallMeta {
  const base = sanitizeCategory(opts.category) || caller?.category || '其他';
  const key = promptFingerprint(model, opts.system, user, json);
  const history = promptHistory.get(key);
  const paramKey = `${temperature}:${maxTokens ?? ''}`;
  const hasPrior = Boolean(history);
  const duplicate = hasPrior && history!.params.has(paramKey);
  // 只看「上一次」的温度：0.2 → 0.6 是复检；0.6/1600 → 0.6/3200 的补考温度没变，不再算复检。
  const temperatureChanged = hasPrior && history!.lastTemperature !== temperature;
  const recheck = base === '复检' || (base === '细评' && temperatureChanged);
  const category = recheck ? '复检' : base;
  const callerRetry = hasPrior && !recheck && !duplicate;

  if (history) {
    history.temperatures.add(temperature);
    history.params.add(paramKey);
    history.lastTemperature = temperature;
  } else {
    promptHistory.set(key, {
      temperatures: new Set([temperature]),
      params: new Set([paramKey]),
      lastTemperature: temperature,
    });
  }
  return { category, recheck, callerRetry, duplicate };
}

interface ParsedUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  cacheHitTokens: number;
  valid: boolean;
}

function finiteNonNeg(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseUsage(raw: unknown): ParsedUsage {
  const usage = asRecord(raw);
  const prompt = finiteNonNeg(usage?.prompt_tokens) ?? finiteNonNeg(usage?.input_tokens);
  const completion = finiteNonNeg(usage?.completion_tokens) ?? finiteNonNeg(usage?.output_tokens);
  const details = asRecord(usage?.prompt_tokens_details);
  const inputDetails = asRecord(usage?.input_tokens_details);
  const cacheHit =
    finiteNonNeg(usage?.prompt_cache_hit_tokens) ??
    finiteNonNeg(details?.cached_tokens) ??
    finiteNonNeg(inputDetails?.cached_tokens) ??
    finiteNonNeg(usage?.cached_tokens) ??
    finiteNonNeg(usage?.cache_read_input_tokens) ??
    0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    cacheHitTokens: cacheHit,
    valid: prompt !== null && completion !== null,
  };
}

function isTruncatedResponse(payload: Record<string, unknown> | null): boolean {
  const choices = payload?.choices;
  if (!Array.isArray(choices) || !choices.length) return false;
  const first = asRecord(choices[0]);
  const reason = first?.finish_reason;
  return reason === 'length' || reason === 'max_tokens';
}

function recordAttempt(
  meta: CallMeta,
  attempt: number,
  ok: boolean,
  usage: ParsedUsage,
  truncated: boolean,
  attemptStartedAt: Date
): void {
  const now = new Date();
  if (!usageWindow.start) usageWindow.start = attemptStartedAt;
  usageWindow.end = now;

  const prompt = usage.promptTokens ?? 0;
  const completion = usage.completionTokens ?? 0;
  const missingUsage = ok && !usage.valid;
  const row = categoryRow(meta.category);

  const bump = (target: UsageRow) => {
    target.calls++;
    target.promptTokens += prompt;
    target.completionTokens += completion;
    if (usage.cacheHitTokens > 0) {
      target.cachedCalls++;
      target.cacheHitTokens += usage.cacheHitTokens;
    }
    if (attempt > 0) {
      target.retries++;
      target.retryPromptTokens += prompt;
      target.retryCompletionTokens += completion;
    }
    if (meta.recheck) {
      if (attempt === 0) target.rechecks++;
      target.recheckPromptTokens += prompt;
      target.recheckCompletionTokens += completion;
    }
    if (meta.callerRetry) {
      if (attempt === 0) target.callerRetries++;
      target.callerRetryPromptTokens += prompt;
      target.callerRetryCompletionTokens += completion;
    }
    if (meta.duplicate && attempt === 0) target.duplicateRequests++;
    if (truncated) {
      target.truncated++;
      target.truncatedPromptTokens += prompt;
      target.truncatedCompletionTokens += completion;
    }
    if (missingUsage) target.missingUsage++;
    if (!ok) target.errorAttempts++;
  };

  bump(row);
  bump(usageTotals);

  stats.promptTokens += prompt;
  stats.completionTokens += completion;
  if (usage.cacheHitTokens > 0) {
    stats.cachedCalls++;
    stats.cacheHitTokens += usage.cacheHitTokens;
  }
  if (attempt > 0) stats.retries++;
  if (meta.recheck) {
    if (attempt === 0) stats.rechecks++;
  }
  if (meta.callerRetry) {
    if (attempt === 0) stats.callerRetries++;
  }
  if (meta.duplicate && attempt === 0) stats.duplicateRequests++;
  if (truncated) stats.truncated++;
  if (missingUsage) stats.missingUsage++;
  if (!ok) stats.errorAttempts++;
}

function recordFinalFailure(meta: CallMeta): void {
  categoryRow(meta.category).failures++;
  usageTotals.failures++;
  stats.failures++;
}

/** 北京时间格式（Asia/Shanghai，固定 UTC+8，与进程 TZ 无关）。 */
export function formatBeijingTime(date: Date): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

export interface UsageReport {
  windowStart: string | null;
  windowEnd: string | null;
  beijing: { start: string | null; end: string | null; timeZone: 'Asia/Shanghai' };
  totals: UsageRow;
  categories: Record<string, UsageRow>;
}

/** 当前进程用量快照（纯数字，无提示词/回复/密钥）。 */
export function usageSnapshot(): UsageReport {
  const categories: Record<string, UsageRow> = {};
  for (const [name, row] of usageByCategory) categories[name] = { ...row };
  const start = usageWindow.start ? usageWindow.start.toISOString() : null;
  const end = usageWindow.end ? usageWindow.end.toISOString() : null;
  return {
    windowStart: start,
    windowEnd: end,
    beijing: {
      start: usageWindow.start ? formatBeijingTime(usageWindow.start) : null,
      end: usageWindow.end ? formatBeijingTime(usageWindow.end) : null,
      timeZone: 'Asia/Shanghai',
    },
    totals: { ...usageTotals },
    categories,
  };
}

export function formatUsageSummary(report: UsageReport = usageSnapshot()): string {
  if (report.totals.calls === 0) return '';
  const t = report.totals;
  const names = Object.keys(report.categories).sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a);
    const ib = CATEGORY_ORDER.indexOf(b);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return a.localeCompare(b);
  });
  const lines: string[] = [];
  lines.push(
    `### 模型用量汇总（北京时间 ${report.beijing.start ?? '-'} ~ ${report.beijing.end ?? '-'}，Asia/Shanghai）`
  );
  lines.push('');
  lines.push(
    '| 类别 | 调用 | Prompt | Completion | 缓存命中tok | 重试 | 复检 | 截断 | 补考 | 缺失usage | 失败 |'
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  const rowLine = (name: string, r: UsageRow) =>
    `| ${name} | ${r.calls} | ${r.promptTokens} | ${r.completionTokens} | ${r.cacheHitTokens} | ${r.retries} | ${r.rechecks} | ${r.truncated} | ${r.callerRetries} | ${r.missingUsage} | ${r.failures} |`;
  for (const name of names) lines.push(rowLine(name, report.categories[name]));
  lines.push(rowLine('合计', t));
  lines.push('');
  lines.push(
    `- 重试（HTTP 重发，按尝试计）: ${t.retries} 次，tokens ${t.retryPromptTokens}+${t.retryCompletionTokens}`
  );
  lines.push(
    `- 复检（复检独立第二判，按逻辑调用计）: ${t.rechecks} 次，tokens ${t.recheckPromptTokens}+${t.recheckCompletionTokens}`
  );
  lines.push(
    `- 截断（finish_reason=length/max_tokens）: ${t.truncated} 次，tokens ${t.truncatedPromptTokens}+${t.truncatedCompletionTokens}`
  );
  lines.push(
    `- 补考（调用方同提示重发，参数有变化）: ${t.callerRetries} 次，tokens ${t.callerRetryPromptTokens}+${t.callerRetryCompletionTokens}`
  );
  lines.push(
    `- 缓存命中（服务端 prompt cache）: ${t.cachedCalls} 次，缓存 tokens ${t.cacheHitTokens}`
  );
  lines.push(`- 缺失 usage（单列）: ${t.missingUsage} 次成功响应未返回完整 usage，token 未估算/未计入合计`);
  lines.push(`- 失败（最终报错）: ${t.failures} 次；失败尝试 ${t.errorAttempts} 次`);
  lines.push(`- 完全重复请求（同提示/参数由调用方重复发起）: ${t.duplicateRequests} 次`);
  lines.push('- 注：调用=HTTP 尝试数（含重试）；各事件可重叠；本地缓存跳过的调用不在统计内。');
  return lines.join('\n');
}

let summaryEmitted = false;
/** 最近一次最终失败的原始错误文本（给故障告警判断「额度不足」用，不打日志）。 */
let lastErrorDetail = '';

/** 本轮（一次 CLI 进程）的用量落一行 jsonl，供故障告警做 token 异常比较。 */
function appendUsageLog(): void {
  if (!stats.calls) return;
  try {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, 'usage-log.jsonl'),
      JSON.stringify({
        at: new Date().toISOString(),
        run: process.env.GITHUB_RUN_ID || null,
        calls: stats.calls,
        failures: stats.failures,
        total: stats.promptTokens + stats.completionTokens,
        quota: /insufficient|quota|余额|额度|balance|欠费/i.test(lastErrorDetail),
      }) + '\n'
    );
  } catch {
    /* 写账本失败不影响主流程 */
  }
}

/** 把北京时间用量汇总写到 stderr（Actions 日志可见）并追加到 GITHUB_STEP_SUMMARY（如有）。 */
export function flushUsageSummary(): string {
  if (summaryEmitted) return '';
  const text = formatUsageSummary();
  if (!text) return '';
  summaryEmitted = true;
  appendUsageLog();
  try {
    writeSync(2, `${text}\n`);
  } catch {
    /* 日志不可写不影响主流程 */
  }
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `${text}\n\n`);
    } catch {
      /* 摘要写入失败不影响主流程 */
    }
  }
  return text;
}

process.on('exit', () => {
  flushUsageSummary();
});

/** OpenAI 兼容 chat completions。DeepSeek / 千问 / 智谱 都能直接用。 */
export async function chat(user: string, opts: ChatOpts = {}): Promise<string> {
  const cfg = llmConfig();
  if (!cfg.apiKey) throw new Error('未配置 LLM_API_KEY，见 app/.env');

  const caller = classifyCallerStack(new Error().stack);
  const model = opts.model || cfg.model;
  const temperature = opts.temperature ?? 0.3;
  const json = Boolean(opts.json);
  const meta = resolveCallMeta(caller, opts, model, user, temperature, opts.maxTokens, json);

  await acquire(cfg);
  // 预算检查必须在拿到并发槽之后做：以前在 acquire 之前检查，排队期间别处已经用掉的额度看不见，
  // 重试也会再多打一次请求。现在每次真正发出请求前都再检查一遍。
  const assertBudget = () => {
    if (stats.calls >= cfg.maxCallsPerRun) {
      throw new BudgetExceeded(`本次运行已达调用上限 ${cfg.maxCallsPerRun} 次`);
    }
  };
  try {
    assertBudget();
    const messages = [];
    if (opts.system) messages.push({ role: 'system', content: opts.system });
    messages.push({ role: 'user', content: user });

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature,
      stream: false,
    };
    if (opts.json) body.response_format = { type: 'json_object' };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;

    for (let attempt = 0; ; attempt++) {
      assertBudget();
      stats.calls++;
      const attemptStartedAt = new Date();
      const res = await postJson(
        `${cfg.baseUrl}/chat/completions`,
        body,
        { Authorization: `Bearer ${cfg.apiKey}` },
        cfg.timeoutMs
      );

      const payload = asRecord(res.json);
      const usage = parseUsage(payload?.usage);
      const truncated = res.ok && isTruncatedResponse(payload);
      recordAttempt(meta, attempt, res.ok, usage, truncated, attemptStartedAt);

      if (res.ok) {
        const choices = payload?.choices;
        const first = Array.isArray(choices) ? asRecord(choices[0]) : null;
        const message = asRecord(first?.message);
        return typeof message?.content === 'string' ? message.content : '';
      }

      const e = payload as { error?: { message?: string } } | null;
      const detail = e?.error?.message ?? JSON.stringify(res.json)?.slice(0, 300);
      // 只有最终放弃时才记一次失败：一次重试后成功不该在日报里留下「失败」。
      if (!isRetryable(res.status) || attempt >= MAX_RETRIES) {
        recordFinalFailure(meta);
        lastErrorDetail = String(detail || '');
        throw new Error(`LLM ${res.status}: ${detail}`);
      }
      const wait = retryAfterMs(res.retryAfter) ?? BACKOFF_MS[attempt];
      console.warn(
        `[llm] ${res.status}；${Math.round(wait / 100) / 10}s 后重试（第 ${attempt + 1}/${MAX_RETRIES} 次）`
      );
      await sleep(wait);
    }
  } finally {
    release();
  }
}

/** 从模型输出里抠出第一个完整 JSON 对象（模型偶尔会包 ```json 或加前言）。 */
export function extractJson<T>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < candidate.length; i++) {
    const c = candidate[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1)) as T;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export async function chatJson<T>(user: string, opts: ChatOpts = {}): Promise<T | null> {
  const text = await chat(user, { ...opts, json: true });
  return extractJson<T>(text);
}
