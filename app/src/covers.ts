/**
 * 封面兜底：资讯源（尤其日文 RSS）常常只有正文没有配图，
 * 于是「创意新游」卡片只能空着——用户看到的是一块 NO COVER。
 *
 * 这里做两件事：
 *   1. 去文章页找 og:image / twitter:image；
 *   2. 把图下载下来自己托管（data/covers/xxx.jpg）。
 *
 * 为什么必须自己托管：4Gamer、Automaton 这类站有防盗链，直接热链到我们的
 * Pages 上会 403，卡片依旧空白；而下载一张图只有几十到几百 KB，
 * 每天最多补 15 张，完全扛得住。
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { exec, q, nowIso } from './db.ts';
import { UA } from './config.ts';

const COVER_DIR = 'public/data/covers';
const MAX_PER_RUN = 15;
const MAX_BYTES = 3 * 1024 * 1024;

const SKIP_HOSTS = [
  'facebook.com',
  'x.com',
  'twitter.com',
  'youtube.com',
  'youtu.be',
  'steamcommunity.com',
];

function extOf(type: string, url: string): string {
  if (type.includes('png')) return '.png';
  if (type.includes('webp')) return '.webp';
  if (type.includes('gif')) return '.gif';
  const m = /\.(jpe?g|png|webp|gif)(?:$|\?)/i.exec(url);
  return m ? `.${m[1].toLowerCase().replace('jpeg', 'jpg')}` : '.jpg';
}

/** 从 HTML 里挖 og:image；顺带兼容 twitter:image 和相对路径。 */
export function ogImageOf(html: string, pageUrl: string): string | null {
  const patterns = [
    /<meta[^>]+property=["']og:image(?::url)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::url)?["']/i,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (!m) continue;
    try {
      return new URL(m[1].trim(), pageUrl).toString();
    } catch {
      /* 坏 URL 跳过 */
    }
  }
  return null;
}

async function get(url: string, timeoutMs: number): Promise<Response | null> {
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, accept: '*/*' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    return r.ok ? r : null;
  } catch {
    return null;
  }
}

/**
 * 给缺图的条目补封面。命中后把相对路径写回 `entry.image`，
 * 前端直接当背景图用（站点根目录下就是 data/covers/）。
 */
export async function fillMissingCovers(
  entries: Array<{ url?: string | null; image?: string | null }>,
  opts: { max?: number } = {},
): Promise<number> {
  if (process.env.RADAR_NO_NET) return 0;
  exec('CREATE TABLE IF NOT EXISTS covers (url TEXT PRIMARY KEY, path TEXT NOT NULL, fetched_at TEXT NOT NULL)');
  mkdirSync(COVER_DIR, { recursive: true });

  const budget = opts.max ?? MAX_PER_RUN;
  let done = 0;
  let tried = 0;

  for (const e of entries) {
    if (done >= budget || tried >= budget * 3) break;
    const page = (e.url ?? '').trim();
    if (!page || (e.image ?? '').trim()) continue;
    if (SKIP_HOSTS.some((h) => page.includes(h))) continue;

    const cached = q<{ path: string }>('SELECT path FROM covers WHERE url = ?', page)[0];
    if (cached) {
      e.image = cached.path;
      done++;
      continue;
    }

    tried++;
    const html = await get(page, 8000);
    if (!html) continue;
    const text = (await html.text()).slice(0, 400_000);
    const img = ogImageOf(text, page);
    if (!img) continue;

    const bin = await get(img, 10_000);
    if (!bin) continue;
    const type = bin.headers.get('content-type') ?? '';
    if (!type.startsWith('image/')) continue;
    const buf = Buffer.from(await bin.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) continue;

    const name = createHash('sha1').update(page).digest('hex').slice(0, 16) + extOf(type, img);
    const abs = join(COVER_DIR, name);
    if (!existsSync(abs)) writeFileSync(abs, buf);

    const rel = `data/covers/${name}`;
    exec('INSERT OR REPLACE INTO covers (url, path, fetched_at) VALUES (?, ?, ?)', page, rel, nowIso());
    e.image = rel;
    done++;
    await new Promise((r) => setTimeout(r, 250));
  }
  return done;
}
