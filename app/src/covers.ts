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
import { mkdirSync, writeFileSync, existsSync, copyFileSync, lstatSync, readdirSync } from 'node:fs';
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

/**
 * 从 HTML 里挖封面图：og:image（含 :url / :secure_url）优先，其次 twitter:image（含 :src）。
 * 按标签解析而不是拼一条大正则：属性顺序、单双引号、裸值、大小写都能吃下；
 * 也兼容 `name="twitter:image"`、`property="twitter:image"` 两种写法。
 */
export function ogImageOf(html: string, pageUrl: string): string | null {
  const hits: Array<{ url: string; rank: number }> = [];
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {};
    for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
      const name = m[1].toLowerCase();
      if (name in attrs) continue;
      attrs[name] = (m[2] ?? m[3] ?? m[4] ?? '').replace(/&amp;/gi, '&').trim();
    }
    const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase();
    const content = attrs.content || '';
    if (!content) continue;
    const rank =
      key === 'og:image' || key === 'og:image:url' || key === 'og:image:secure_url' ? 0 :
      key === 'twitter:image' || key === 'twitter:image:src' ? 1 : -1;
    if (rank < 0) continue;
    hits.push({ url: content, rank });
  }
  hits.sort((a, b) => a.rank - b.rank);
  for (const h of hits) {
    try {
      const abs = new URL(h.url, pageUrl).toString();
      if (/^https?:/i.test(abs)) return abs;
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
/** 封面文件是否真的在盘上（相对 COVER_DIR 的路径）。抽出来是为了 selftest 能断言。 */
export function coverFileExists(rel: string, dir = COVER_DIR): boolean {
  const clean = rel.replace(/^data\/covers\//, '');
  if (!clean || clean.includes('..')) return false;
  return existsSync(join(dir, clean));
}

/** 我们预取时生成的文件名：sha1(page) 前 16 位 + 图片后缀。只认这种名字，别的产物一律不碰。 */
const COVER_FILE_RE = /^[0-9a-f]{16}\.(?:jpg|png|webp|gif)$/;

/**
 * 冷启动恢复已发布的封面（完全离线，只读源目录、只写本地 dest）。
 *
 * 为什么需要：Actions 的缓存只恢复 radar.db（covers 表里还记着 URL→data/covers/xxx.jpg），
 * 但每次 runner 都是新工作目录，app/public/data/covers 里没有文件。不做这一步，预取会把
 * 这批「DB 有缓存、盘上没文件」的旧图当缺图重抓，把每轮新闻封面的 12 个名额重新占满。
 * full/light 因此在 prefetch-export 之前，从 gh-pages 克隆出来的 data/covers 恢复文件。
 *
 * 安全边界：
 *  - 只恢复符合 COVER_FILE_RE 的普通文件（名字里不可能含 / 或 ..，走不出 dest）；
 *  - 不跟随软链：源目录自身是软链不读，条目是软链/目录/超大/空文件都跳过；
 *  - 不恢复 JSON/HTML 等任何其它产物；
 *  - 已有同名文件不覆盖；dest 已有同名软链/目录也不写。
 * 源目录缺失或读不到时返回 {copied:0, skipped:0}，调用方据此安全降级（首次建站）。
 */
export function restorePublishedCovers(
  srcDir: string,
  destDir: string = COVER_DIR,
): { copied: number; skipped: number } {
  let copied = 0;
  let skipped = 0;
  let names: string[];
  try {
    if (!lstatSync(srcDir).isDirectory()) return { copied, skipped };
    names = readdirSync(srcDir);
  } catch {
    return { copied, skipped };
  }
  try {
    mkdirSync(destDir, { recursive: true });
  } catch {
    return { copied, skipped };
  }
  for (const name of names) {
    // 名字是唯一允许的路径来源：不合规（其它后缀、非 16 位 hex、奇怪字符）一律跳过。
    if (!COVER_FILE_RE.test(name)) { skipped++; continue; }
    try {
      const from = join(srcDir, name);
      const st = lstatSync(from);
      if (!st.isFile() || st.size === 0 || st.size > MAX_BYTES) { skipped++; continue; }
      const to = join(destDir, name);
      if (existsSync(to)) { skipped++; continue; }
      copyFileSync(from, to);
      copied++;
    } catch {
      skipped++;
    }
  }
  return { copied, skipped };
}

/**
 * 只应用已缓存的封面（不联网）。导出用：网络预取在 prefetch-export 里做完，
 * 这里只把 covers 表里已有、且文件确实在盘上的路径贴回条目。
 */
export function applyCachedCovers(entries: Array<{ url?: string | null; image?: string | null }>): number {
  exec('CREATE TABLE IF NOT EXISTS covers (url TEXT PRIMARY KEY, path TEXT NOT NULL, fetched_at TEXT NOT NULL)');
  let done = 0;
  for (const e of entries) {
    const local = (e.image ?? '').trim();
    if (local && !local.startsWith('data/covers/')) continue;
    if (local.startsWith('data/covers/') && coverFileExists(local)) continue;
    const page = (e.url ?? '').trim();
    if (!page) continue;
    const cached = q<{ path: string }>('SELECT path FROM covers WHERE url = ?', page)[0];
    if (cached && coverFileExists(cached.path)) {
      e.image = cached.path;
      done++;
    }
  }
  return done;
}

const MAX_CONCURRENCY = 6;

export async function fillMissingCovers(
  entries: Array<{ url?: string | null; image?: string | null }>,
  opts: { max?: number; concurrency?: number } = {},
): Promise<number> {
  if (process.env.RADAR_NO_NET) return 0;
  exec('CREATE TABLE IF NOT EXISTS covers (url TEXT PRIMARY KEY, path TEXT NOT NULL, fetched_at TEXT NOT NULL)');
  // 失败负缓存：403/超时/没有 og:image 的站点没必要每天再撞一次，48 小时内跳过。
  exec('CREATE TABLE IF NOT EXISTS cover_fail (url TEXT PRIMARY KEY, at TEXT NOT NULL)');
  const FAIL_TTL = 48 * 3600_000;
  mkdirSync(COVER_DIR, { recursive: true });

  // max 只数「真正发出去的新请求」：正/负缓存命中都在这一步就地消化，不占名额。
  const budget = Math.max(0, Math.floor(opts.max ?? MAX_PER_RUN));
  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(opts.concurrency ?? 3)));
  const failed = new Map<string, number>();
  for (const r of q<{ url: string; at: string }>('SELECT url, at FROM cover_fail')) {
    failed.set(r.url, Date.parse(r.at));
  }
  let done = 0;

  const todo: Array<{ page: string; target: { url?: string | null; image?: string | null } }> = [];
  for (const e of entries) {
    const page = (e.url ?? '').trim();
    const local = (e.image ?? '').trim();
    // 远程图直接可用；只有「本地 data/covers/ 路径」才需要在盘上确实存在。
    // 这一步不能只看 e.image 非空就跳过：新 runner 恢复了 DB 缓存但没带图片文件时，
    // 条目里仍然写着 data/covers/xxx.jpg，跳过就永远不会补图。
    if (local && !local.startsWith('data/covers/')) continue;
    if (local.startsWith('data/covers/') && coverFileExists(local)) continue;
    if (!page) continue;
    if (SKIP_HOSTS.some((h) => page.includes(h))) continue;

    const cached = q<{ path: string }>('SELECT path FROM covers WHERE url = ?', page)[0];
    if (cached) {
      // 缓存命中的前提是文件真的在盘上：Actions 新 runner 会恢复 radar.db，
      // 但 app/public/data/covers/ 是空的，直接信 DB 就会让 gh-pages 缺图、前端 404。
      const rel = cached.path.replace(/^data\/covers\//, '');
      if (coverFileExists(rel)) {
        e.image = cached.path;
        done++;
        continue;
      }
    }

    const lastFail = failed.get(page);
    if (lastFail && Date.now() - lastFail < FAIL_TTL) continue;

    todo.push({ page, target: e });
  }

  // 只对队首 budget 条真正联网；正缓存、负缓存、已有图都不在队里，不稀释名额。
  const targets = todo.slice(0, budget);
  let cursor = 0;

  function recordFail(url: string) {
    exec('INSERT OR REPLACE INTO cover_fail (url, at) VALUES (?, ?)', url, nowIso());
    failed.set(url, Date.now());
  }

  async function fetchOne(page: string, target: { url?: string | null; image?: string | null }): Promise<void> {
    // 同一条 URL 可能在一批里出现多次（不同窗口/不同榜），别的 worker 可能已经抓好。
    const again = q<{ path: string }>('SELECT path FROM covers WHERE url = ?', page)[0];
    if (again && coverFileExists(again.path.replace(/^data\/covers\//, ''))) {
      target.image = again.path;
      done++;
      return;
    }
    const html = await get(page, 8000);
    if (!html) { recordFail(page); return; }
    const text = (await html.text()).slice(0, 400_000);
    const img = ogImageOf(text, page);
    if (!img) { recordFail(page); return; }

    const bin = await get(img, 10_000);
    if (!bin) { recordFail(page); return; }
    const type = bin.headers.get('content-type') ?? '';
    if (!type.startsWith('image/')) { recordFail(page); return; }
    const buf = Buffer.from(await bin.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) { recordFail(page); return; }

    const name = createHash('sha1').update(page).digest('hex').slice(0, 16) + extOf(type, img);
    writeFileSync(join(COVER_DIR, name), buf);

    const rel = `data/covers/${name}`;
    exec('INSERT OR REPLACE INTO covers (url, path, fetched_at) VALUES (?, ?, ?)', page, rel, nowIso());
    exec('DELETE FROM cover_fail WHERE url = ?', page);
    failed.delete(page);
    target.image = rel;
    done++;
  }

  async function worker(): Promise<void> {
    while (cursor < targets.length) {
      const item = targets[cursor++];
      try {
        await fetchOne(item.page, item.target);
      } catch {
        recordFail(item.page);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
  return done;
}
