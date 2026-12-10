/**
 * 小黑盒社区抓取。
 *
 * 为什么不用接口：小黑盒的 web 接口（api.xiaoheihe.cn）全部要 `_rnd` 反爬 token，
 * 由 `iSe({time,nonce,pathname})` 生成、形如 `16:xxxx`，逆向成本高且会随前端发版失效。
 * 但页面本身是公开渲染的，所以这里改成「用无头 Chrome 打开页面、拿渲染后的 DOM」。
 *
 * 已验证：`https://www.xiaoheihe.cn/app/bbs/home` 不需要登录，
 * `--dump-dom` 能拿到约 10 条帖子，含标题、正文摘要、作者、浏览/点赞数、所属游戏。
 * 其余路由（`/`、`/community`、`/bbs`、`/game/rank`）都是 404 或空页，别用。
 */

import { execFile } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN || '',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
].filter(Boolean);

export function findChrome(): string | null {
  for (const p of CHROME_CANDIDATES) {
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

/** 用无头 Chrome 渲染一个页面，返回 DOM 文本。失败返回 null（不抛）。 */
export async function dumpDom(url: string, opts: { timeoutMs?: number; budgetMs?: number } = {}): Promise<string | null> {
  const chrome = findChrome();
  if (!chrome) return null;
  const dir = mkdtempSync(join(tmpdir(), 'hh-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    `--user-data-dir=${dir}`,
    `--virtual-time-budget=${opts.budgetMs ?? 20000}`,
    '--window-size=1400,3000',
    '--dump-dom',
    url,
  ];
  try {
    const html = await new Promise<string | null>((resolve) => {
      execFile(chrome, args, { timeout: opts.timeoutMs ?? 60000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
        if (err && !stdout) return resolve(null);
        resolve(stdout || null);
      });
    });
    return html;
  } catch {
    return null;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  }
}

export interface HeihePost {
  id: string;
  url: string;
  title: string;
  summary: string;
  author: string;
  /** 帖子挂的游戏（CS2 / 深空当铺 …），可能是空 */
  game: string;
  views: number;
  likes: number;
}

function text(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function pick(chunk: string, cls: string): string {
  const re = new RegExp(`class="${cls}"[^>]*>([\\s\\S]*?)</div>`, 'i');
  const m = chunk.match(re);
  return m ? text(m[1]) : '';
}

/** 从 bbs/home 的渲染 DOM 里抽帖子。 */
export function parsePosts(html: string, limit = 20): HeihePost[] {
  const parts = html.split(/class="[^"]*bbs-home__content-item/).slice(1);
  const out: HeihePost[] = [];
  const seen = new Set<string>();
  for (const chunk of parts) {
    if (out.length >= limit) break;
    const idm = chunk.match(/\/app\/bbs\/link\/(\d+)/);
    if (!idm) continue;
    const id = idm[1];
    if (seen.has(id)) continue;
    const title = pick(chunk, 'bbs-content__title') || pick(chunk, 'hb-cpt__bbs-title');
    if (!title) continue;
    const summary = pick(chunk, 'bbs-content__content');
    const am = chunk.match(/class="list-content__username"[^>]*>([\s\S]*?)<\/p>/i);
    const author = am ? text(am[1]).replace(/\s*Lv\.\s*\d+$/i, '').trim() : '';
    // 游戏标签：卡片底部那个小胶囊，形如 “CS2” “深空当铺”。抓不到就算了。
    const gm = chunk.match(/bbs-new-style-bottom__rich-block[^>]*>([\s\S]{0,400}?)<\/div>/);
    let game = '';
    if (gm) {
      const t = text(gm[1]);
      // 底部胶囊有时是「1500+收藏」这类数据徽标，不是游戏名
      const isBadge = /^\d+\+?(收藏|分享|浏览|点赞|关注)/.test(t) || /^Lv\./i.test(t);
      if (t && t.length <= 20 && !isBadge) game = t;
    }
    // 浏览/点赞：底部操作区里的两个数字
    const bottom = chunk.slice(chunk.indexOf('bbs-new-style-bottom'));
    const nums = [...bottom.matchAll(/>\s*(\d+)\s*</g)].map((m) => Number(m[1])).filter((n) => Number.isFinite(n));
    const views = nums[0] ?? 0;
    const likes = nums[1] ?? 0;
    seen.add(id);
    out.push({ id, url: `https://www.xiaoheihe.cn/app/bbs/link/${id}`, title, summary: summary.slice(0, 400), author, game, views, likes });
  }
  return out;
}

/** 抓小黑盒社区首页的帖子。 */
export async function fetchHomePosts(opts: { limit?: number; url?: string } = {}): Promise<HeihePost[]> {
  const html = await dumpDom(opts.url ?? 'https://www.xiaoheihe.cn/app/bbs/home');
  if (!html) return [];
  return parsePosts(html, opts.limit ?? 20);
}
