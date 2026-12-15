/**
 * 拉 RSS/Atom 的统一入口：直连被拒（403/429/5xx/超时）时，退到 rss2json 公共代理再试一次。
 * 背景（2026-12-15）：GitHub Actions 共享出口对 IGN FeedBurner 偶发 403、对 itch.io 稳定 429，
 * 而 rss2json 在 runner 上实测 200，故作为「直连失败后的兜底」而不是默认通道。
 */
import { politeFetch } from './fetch.ts';
import { parseFeed, stripHtml } from './parsers.ts';

export interface FeedItem {
  title: string;
  url: string;
  summary?: string;
  publishedAt?: string | null;
  author?: string;
  image?: string;
}

export interface FeedFetchResult {
  items: FeedItem[];
  /** direct = 直连成功；rss2json = 直连失败、经代理取回 */
  via: 'direct' | 'rss2json';
  error?: string;
}

function asIsoDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  // rss2json 的 pubDate 形如 "2026-12-15 05:00:00"（UTC，无时区后缀）
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return `${s.replace(' ', 'T')}Z`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** 把 rss2json 的 JSON 响应转成与 parseFeed 相同形状的条目（纯函数，便于单测）。 */
export function rss2jsonToItems(body: string): FeedItem[] {
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return [];
  }
  const root = (j && typeof j === 'object' ? j : {}) as { status?: unknown; items?: unknown };
  if (root.status !== 'ok' || !Array.isArray(root.items)) return [];
  const out: FeedItem[] = [];
  for (const raw of root.items) {
    if (!raw || typeof raw !== 'object') continue;
    const it = raw as Record<string, unknown>;
    const link = String(it.link ?? '').trim();
    const title = stripHtml(String(it.title ?? '')).trim();
    if (!link || !title) continue;
    const enclosure =
      it.enclosure && typeof it.enclosure === 'object'
        ? String((it.enclosure as Record<string, unknown>).link ?? '')
        : '';
    const thumb = String(it.thumbnail ?? '').trim();
    const desc = stripHtml(String(it.description ?? ''));
    const content = stripHtml(String(it.content ?? ''));
    out.push({
      title,
      url: link,
      summary: desc || content,
      publishedAt: asIsoDate(String(it.pubDate ?? '')),
      author: String(it.author ?? '').trim() || undefined,
      image: thumb || enclosure || undefined,
    });
  }
  return out;
}

function proxyUrl(url: string): string {
  return `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(url)}&count=30`;
}

/** 只走 rss2json 代理取一次（直连已失败时用，避免重复直连）。 */
export async function fetchViaRss2json(url: string): Promise<FeedItem[]> {
  const p = await politeFetch(proxyUrl(url), { timeoutMs: 20000 });
  if (!p.ok) return [];
  return rss2jsonToItems(p.body);
}

/** 直连 RSS；失败时经 rss2json 兜底。返回空数组且带 error 表示两路都失败。 */
export async function fetchFeedItems(
  url: string,
  opts: { timeoutMs?: number; retries?: number } = {}
): Promise<FeedFetchResult> {
  const r = await politeFetch(url, { timeoutMs: opts.timeoutMs ?? 15000, retries: opts.retries ?? 1 });
  if (r.ok && /<(entry|item)[\s>]/.test(r.body)) {
    return { items: parseFeed(r.body, url), via: 'direct' };
  }
  const items = await fetchViaRss2json(url);
  if (items.length) return { items, via: 'rss2json' };
  return { items: [], via: 'direct', error: r.error ?? `HTTP ${r.status}` };
}
