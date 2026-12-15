import { llmConfig, type LlmConfig } from './config.ts';
import { postJson } from './fetch.ts';

export interface LlmStats {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  failures: number;
}

export const stats: LlmStats = { calls: 0, promptTokens: 0, completionTokens: 0, failures: 0 };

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
}

/** OpenAI 兼容 chat completions。DeepSeek / 千问 / 智谱 都能直接用。 */
export async function chat(user: string, opts: ChatOpts = {}): Promise<string> {
  const cfg = llmConfig();
  if (!cfg.apiKey) throw new Error('未配置 LLM_API_KEY，见 app/.env');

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
      model: opts.model || cfg.model,
      messages,
      temperature: opts.temperature ?? 0.3,
      stream: false,
    };
    if (opts.json) body.response_format = { type: 'json_object' };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;

    for (let attempt = 0; ; attempt++) {
      assertBudget();
      stats.calls++;
      const res = await postJson(
        `${cfg.baseUrl}/chat/completions`,
        body,
        { Authorization: `Bearer ${cfg.apiKey}` },
        cfg.timeoutMs
      );

      if (res.ok) {
        const j = res.json as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        stats.promptTokens += j.usage?.prompt_tokens ?? 0;
        stats.completionTokens += j.usage?.completion_tokens ?? 0;
        return j.choices?.[0]?.message?.content ?? '';
      }

      const e = res.json as { error?: { message?: string } } | null;
      const detail = e?.error?.message ?? JSON.stringify(res.json)?.slice(0, 300);
      // 只有最终放弃时才记一次失败：一次重试后成功不该在日报里留下「失败」。
      if (!isRetryable(res.status) || attempt >= MAX_RETRIES) {
        stats.failures++;
        throw new Error(`LLM ${res.status}: ${detail}`);
      }
      const wait = retryAfterMs(res.retryAfter) ?? BACKOFF_MS[attempt];
      console.warn(
        `[llm] ${res.status} ${res.error ?? detail?.slice(0, 80)}；${Math.round(wait / 100) / 10}s 后重试（第 ${attempt + 1}/${MAX_RETRIES} 次）`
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
