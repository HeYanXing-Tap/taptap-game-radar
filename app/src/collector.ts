import { politeFetch } from './fetch.ts';
import { extractHtmlList, mapJsonItems, parseFeed, parseDate, stripHtml } from './parsers.ts';
import { fetchViaRss2json } from './feed.ts';
import { digPath, extractRows, type JsonSourceAdapter, type RowsAdapter } from './adapters.ts';
import { exec, log, nowIso, one, titleKey, urlKey } from './db.ts';
import { dueSources, type SourceRow } from './sources.ts';
import { gamePopular, searchHot } from './bili.ts';
import { fetchHomePosts } from './xiaoheihe.ts';
import { isBiliWorkLead } from './worklead.ts';
import type { RawItem } from './types.ts';

/** "7903979" / "3.1万" / 12.5 → 数字；拿不到就 null */
function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string') return null;
  const t = v.trim().replace(/,/g, '');
  const yi = /^([\d.]+)\s*亿/.exec(t);
  if (yi) return Math.round(Number(yi[1]) * 1e8);
  const wan = /^([\d.]+)\s*万/.exec(t);
  if (wan) return Math.round(Number(wan[1]) * 1e4);
  const num = Number(t);
  return Number.isFinite(num) ? num : null;
}

/**
 * Steam 榜单只有名字和价格，没有简介、没有发售日、没有品类——
 * 单靠它没法判断值不值得引进。所以对前 N 条补一次 appdetails。
 */
async function enrichSteam(items: RawItem[]): Promise<void> {
  for (const it of items) {
    const m = /\/app\/(\d+)/.exec(it.url);
    if (!m) continue;
    const appid = m[1];
    const r = await politeFetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&cc=cn&l=schinese`);
    if (!r.ok) continue;
    try {
      const parsed = JSON.parse(r.body) as Record<string, { success?: boolean; data?: Record<string, unknown> }>;
      const d = parsed[appid]?.data;
      if (!d) continue;
      const desc = String(d.short_description ?? '');
      const genres = Array.isArray(d.genres)
        ? (d.genres as Array<{ description?: string }>)
            .map((g) => g.description)
            .filter(Boolean)
            .join(' / ')
        : '';
      const release = (d.release_date as { date?: string } | undefined)?.date;
      it.summary = [genres, desc].filter(Boolean).join('｜').slice(0, 800) || undefined;
      it.image = (d.header_image as string) ?? it.image;
      if (release && !/coming soon|即将推出/i.test(release)) {
        const cn = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(release);
        const when = cn
          ? new Date(Number(cn[1]), Number(cn[2]) - 1, Number(cn[3])).toISOString()
          : parseDate(release);
        // 未发售作品的发售日不能当发布时间：否则 2027 年才上的游戏会排到「最新」第一
        if (when && new Date(when).getTime() <= Date.now()) it.publishedAt = when;
      }
      const recs = (d.recommendations as { total?: number } | undefined)?.total;
      if (typeof recs === 'number') it.heat = { ...(it.heat ?? {}), reviews: recs };
    } catch {
      // 补全失败不影响主流程
    }
  }
}

export async function fetchSource(
  src: SourceRow,
  force = false
): Promise<{ items: RawItem[]; error?: string; notModified?: boolean }> {
  const baseHeaders = src.headers_json ? (JSON.parse(src.headers_json) as Record<string, string>) : {};
  const adapter = src.adapter_json ? (JSON.parse(src.adapter_json) as Record<string, unknown>) : {};
  const headers: Record<string, string> = { ...baseHeaders, ...((adapter.headers as Record<string, string>) ?? {}) };
  if (adapter.referer) headers.Referer = String(adapter.referer);

  // B 站热门视频源：没有固定 URL，按关键词现搜，所以不走下面的 politeFetch。
  // 小黑盒：接口有反爬 token，改走无头 Chrome 渲染 DOM（见 src/xiaoheihe.ts）
  if (src.type === 'xiaoheihe') {
    const limit = Number(adapter.maxItems ?? 20);
    const url = typeof adapter.url === 'string' ? adapter.url : src.url;
    const posts = await fetchHomePosts({ limit, url });
    if (!posts.length) {
      return { items: [], error: '小黑盒没有渲染出帖子（本机/CI 缺 Chrome，或被拦）' };
    }
    const items: RawItem[] = posts.map((p) => ({
      sourceId: src.id,
      url: p.url,
      title: p.title,
      summary: [p.author ? `作者：${p.author}` : '', p.game ? `社区：${p.game}` : '', p.summary]
        .filter(Boolean)
        .join('｜')
        .slice(0, 600),
      author: p.author,
      lang: 'zh',
      heat: { views: p.views, likes: p.likes },
    }));
    return { items };
  }

  if (src.type === 'bili_rank') {
    // B 站「游戏分区热门」：全站热门池按 tname 筛游戏分区（rid=4 的排行接口已冻结，见 bili.ts 注释）。
    const pages = Number(adapter.pages ?? 3);
    const limit = Number(adapter.maxItems ?? 30);
    const minDurationSec = Number(adapter.minDurationSec ?? 60);
    const vids = await gamePopular({ pages, limit: Math.max(limit, 40) });
    if (!vids?.length) return { items: [], error: 'B 站热门没取到数据（风控或接口变更）' };
    const picked: RawItem[] = [];
    for (const v of vids) {
      if (picked.length >= limit) break;
      if (minDurationSec && v.durationSec && v.durationSec < minDurationSec) continue;
      picked.push({
        sourceId: src.id,
        url: v.url,
        title: v.title,
        summary: [v.author ? `UP主：${v.author}` : '', v.tag ? `分区：${v.tag}` : '', v.description]
          .filter(Boolean)
          .join('｜')
          .slice(0, 600),
        author: v.author,
        publishedAt: v.publishedAt,
        lang: 'zh',
        heat: { plays: v.plays, comments: v.comments },
        // 同 bili 源：默认是选题素材；但自研新作 / 开发日志 / 试玩发布 / 商店页这类
        // 明确的作品线索要能进游戏队列，不走一刀切。
        topicOnly: !isBiliWorkLead(v.title),
      });
    }
    return { items: picked };
  }

  if (src.type === 'bili') {
    const keywords = Array.isArray(adapter.keywords) ? adapter.keywords.map(String).filter(Boolean) : [];
    if (!keywords.length) return { items: [], error: 'bili 源缺少 keywords' };
    const days = Number(adapter.days ?? 3);
    const perKeyword = Number(adapter.perKeyword ?? 6);
    const minPlays = Number(adapter.minPlays ?? 30_000);
    const minDurationSec = Number(adapter.minDurationSec ?? 90);
    const maxItems = Number(adapter.maxItems ?? 40);
    const seen = new Set<string>();
    const picked: RawItem[] = [];
    for (const kw of keywords) {
      if (picked.length >= maxItems) break;
      let vids: Awaited<ReturnType<typeof searchHot>> = null;
      try {
        vids = await searchHot(kw, { days, limit: perKeyword + 8, minDurationSec });
      } catch {
        vids = null;
      }
      if (!vids) continue; // 单个关键词失败不影响整体
      // B 站搜索有频率风控：连打会返回 -352。每个关键词之间喘一口。
      await new Promise((r) => setTimeout(r, 700));
      let taken = 0;
      for (const v of vids) {
        if (taken >= perKeyword || picked.length >= maxItems) break;
        if (seen.has(v.bvid)) continue;
        if (v.plays < minPlays) continue;
        seen.add(v.bvid);
        taken++;
        picked.push({
          sourceId: src.id,
          url: v.url,
          title: v.title,
          summary: [
            v.author ? `UP主：${v.author}` : '',
            v.tag ? `标签：${v.tag}` : '',
            v.description,
          ]
            .filter(Boolean)
            .join('｜')
            .slice(0, 600),
          author: v.author,
          publishedAt: v.publishedAt,
          lang: 'zh',
          heat: { plays: v.plays, comments: v.comments },
          // B站 UP 主的视频默认是「选题素材」（UP 主挖到了什么），不是「引进标的」。
          // 但自研新作 / 开发日志 / 试玩发布 / 商店页这类可信作品线索要放行进游戏队列。
          topicOnly: !isBiliWorkLead(v.title),
        });
      }
    }
    return { items: picked };
  }

  const res = await politeFetch(src.url, {
    headers,
    // --force 时忽略缓存校验，否则调试时永远拿到 304
    etag: force ? null : src.etag,
    lastModified: force ? null : src.last_modified,
    // 429/5xx/超时最多再试两次：GitHub 共享出口遇 itch.io 限流时有机会缓过来
    retries: 2,
  });
  if (res.notModified) return { items: [], notModified: true };
  // 直连失败（IGN FeedBurner 的 403、itch.io 的 429、超时）时，RSS 源经 rss2json 兜底再取一次。
  // 2026-12-15 实测：GitHub runner 上两路直连接连被拒，而 rss2json 返回 200。
  let fallbackItems: ReturnType<typeof parseFeed> | null = null;
  if (!res.ok && src.type === 'rss') {
    const fb = await fetchViaRss2json(src.url);
    if (fb.length) {
      fallbackItems = fb;
      log(`  ↳ ${src.name}: 直连 HTTP ${res.status}，经 rss2json 代理取回 ${fb.length} 条`);
    }
  }
  if (!res.ok && !fallbackItems) return { items: [], error: res.error ?? `HTTP ${res.status}` };

  const items: RawItem[] = [];
  // region 决定语言：繁中站（巴哈姆特）按中文处理、不触发翻译；日文站要过翻译。
  const REGION_LANG: Record<string, RawItem['lang']> = { cn: 'zh', tw: 'zh', hk: 'zh', jp: 'ja' };
  const lang: RawItem['lang'] = REGION_LANG[src.region] ?? 'en';

  if (src.type === 'rss') {
    for (const it of fallbackItems ?? parseFeed(res.body, src.url)) items.push({ sourceId: src.id, ...it, lang });
  } else if (src.type === 'json') {
    const a = adapter as unknown as JsonSourceAdapter;
    let root: unknown;
    try {
      root = JSON.parse(res.body);
    } catch {
      return { items: [], error: 'JSON 解析失败' };
    }

    const slices: Array<{ label: string; rows: unknown[] }> = [];
    if (a.sections?.length) {
      for (const sec of a.sections) {
        const rows = digPath(root, sec);
        if (Array.isArray(rows)) slices.push({ label: sec, rows });
      }
    } else {
      const rows = digPath(root, a.path);
      if (!Array.isArray(rows)) return { items: [], error: `JSON 路径无数组: ${a.path}` };
      slices.push({ label: '', rows });
    }

    for (const slice of slices) {
      const mapped = mapJsonItems(slice.rows, a.map, src.url, a.urlTemplate);
      mapped.forEach((it, idx) => {
        const native = (it.native ?? {}) as Record<string, unknown>;
        const heat: Record<string, number> = { rank: idx + 1 };
        if (slice.label) heat[slice.label] = idx + 1;
        if (a.heat) {
          for (const [k, path] of Object.entries(a.heat)) {
            const n = toNumber(digPath(native, path));
            if (n !== null) heat[k] = n;
          }
        }
        if (a.imagePrefix && it.image && !/^https?:\/\//.test(it.image)) {
          it.image = a.imagePrefix.replace(/\/$/, '') + '/' + it.image.replace(/^\//, '');
        }
        items.push({ sourceId: src.id, ...it, lang, heat });
      });
    }

    if (a.enrich === 'steamApp' && items.length) await enrichSteam(items.slice(0, a.enrichLimit ?? 12));
  } else {
    const a = adapter as unknown as RowsAdapter & {
      rowPattern?: string;
      hrefPattern?: string;
      minTitle?: number;
      limit?: number;
    };
    if (a.rowPattern) {
      for (const r of extractRows(res.body, a as RowsAdapter, src.url)) {
        const heat: Record<string, number> = {};
        const rowAdapter = a as RowsAdapter;
        if (rowAdapter.heat) {
          for (const [k, spec] of Object.entries(rowAdapter.heat)) {
            const pattern = typeof spec === 'string' ? spec : spec.pattern;
            const mult = typeof spec === 'string' ? 1 : (spec.mult ?? 1);
            const m = new RegExp(pattern, 'i').exec(r.raw ?? '');
            const n = toNumber(m ? m[1] ?? m[0] : undefined);
            if (n !== null) heat[k] = Math.round(n * mult);
          }
        }
        items.push({
          sourceId: src.id,
          url: r.url,
          title: r.title,
          summary: r.summary,
          image: r.image,
          author: r.author,
          lang,
          publishedAt: parseDate(r.time ?? null),
          heat: Object.keys(heat).length ? heat : null,
        });
      }
    } else {
      for (const it of extractHtmlList(res.body, src.url, {
        hrefPattern: a.hrefPattern,
        minTitle: a.minTitle,
        limit: a.limit,
      })) {
        items.push({
          sourceId: src.id,
          url: it.url,
          title: it.title,
          lang,
          // 通用抽链拿不到真实发布时间，显式标 null——绝不能拿抓取时间冒充
          publishedAt: null,
        });
      }
    }
  }

  const polished = polishItems(src.id, items);

  if (res.headers.get('etag')) exec('UPDATE sources SET etag=? WHERE id=?', res.headers.get('etag'), src.id);
  if (res.headers.get('last-modified')) {
    exec('UPDATE sources SET last_modified=? WHERE id=?', res.headers.get('last-modified'), src.id);
  }
  return { items: polished };
}

/** TapTap 三个榜单：条目标题就是游戏名，没有正文，也没有发布时间。 */
const TAPTAP_BOARDS = new Set(['taptap-reserve', 'taptap-hot', 'taptap-pop']);

/** 数字写成人话：「12.3 万」「8600」。 */
function humanNum(n: number): string {
  return n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : String(n);
}

/**
 * 按源做条目润色。放在入库之前，因为它改的是「这条内容长什么样」。
 *
 * - TapTap 三榜：补 published_at（榜单没有时间戳，不补就永远进不了时间窗榜单），
 *   并把 stat 里的预约/评价/下载数写进 summary —— 原来 summary 只有一句介绍，
 *   预筛和细评都看不出「这个标的有多大」，所以这三榜几乎从不产出。
 * - itch.io：标题尾巴带 [Free] [Visual Novel] [Windows] 这类标签，剥掉才能当作品名用；
 *   另外它是「新且热」不是「最新」，留下 30 天内的，避免去年的老游戏混进抢跑池。
 */
function polishItems(sourceId: string, items: RawItem[]): RawItem[] {
  if (TAPTAP_BOARDS.has(sourceId)) {
    for (const it of items) {
      it.publishedAt = nowIso();
      const h = it.heat ?? {};
      const bits: string[] = [];
      if (h.rank) bits.push(`榜单第 ${h.rank} 名`);
      if (h.reserve) bits.push(`预约 ${humanNum(h.reserve)}`);
      if (h.hits) bits.push(`累计下载 ${humanNum(h.hits)}`);
      if (h.reviews) bits.push(`评价 ${humanNum(h.reviews)}`);
      if (h.fans) bits.push(`关注 ${humanNum(h.fans)}`);
      const stat = bits.join('｜');
      it.summary = [stat, it.summary ?? ''].filter(Boolean).join('｜').slice(0, 600) || null;
    }
    return items;
  }

  if (sourceId === 'itch_discover') {
    // 60 天窗口（用户定的）：new-and-popular 是「新且热」的滚动表，真正的新作常在两三周前。
    // 30 天只剩 14 条，放宽到 60 天能多给抢跑池留点苗子。
    const cutoff = Date.now() - 60 * 86_400_000;
    return items
      .map((it) => ({ ...it, title: it.title.replace(/\s*\[[^\]]*\]/g, '').trim() }))
      .filter((it) => {
        if (!it.title) return false;
        const t = it.publishedAt ? new Date(it.publishedAt).getTime() : NaN;
        return Number.isNaN(t) ? true : t >= cutoff;
      });
  }

  return items;
}

/** 入库：URL 判重 + 跨源标题指纹判重（同一件事不重复进队列）。 */
export function saveItems(items: RawItem[]): { inserted: number; dupUrl: number; dupTitle: number } {
  let inserted = 0;
  let dupUrl = 0;
  let dupTitle = 0;
  const now = nowIso();

  for (const it of items) {
    if (!it.url || !it.title) continue;
    const uk = urlKey(it.url);
    if (one('SELECT id FROM items WHERE url_key = ?', uk)) {
      dupUrl++;
      continue;
    }
    const tk = titleKey(it.title);
    const near = one<{ id: number }>('SELECT id FROM items WHERE title_key = ? LIMIT 1', tk);
    const isDup = near ? 1 : 0;
    if (isDup) dupTitle++;

    exec(
      `INSERT OR IGNORE INTO items
       (source_id,url,url_key,title,title_key,summary,image,author,published_at,fetched_at,lang,heat_json,topic_only,is_dup)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      it.sourceId,
      it.url,
      uk,
      it.title.slice(0, 400),
      tk,
      it.summary ? stripHtml(it.summary).slice(0, 1200) : null,
      it.image ?? null,
      it.author ?? null,
      it.publishedAt ?? null,
      now,
      it.lang ?? 'zh',
      it.heat ? JSON.stringify(it.heat) : null,
      it.topicOnly ? 1 : 0,
      isDup
    );
    inserted++;
  }
  return { inserted, dupUrl, dupTitle };
}

export interface CollectResult {
  sources: number;
  ok: number;
  failed: number;
  inserted: number;
  errors: Array<{ id: string; error: string }>;
}

export async function collect(force = false, only?: string, ignoreInterval = false): Promise<CollectResult> {
  let list = dueSources(force, ignoreInterval);
  if (only) list = list.filter((s) => s.id === only);
  const result: CollectResult = { sources: list.length, ok: 0, failed: 0, inserted: 0, errors: [] };

  for (const src of list) {
    const startedAt = nowIso();
    try {
      const r = await fetchSource(src, force);
      if (r.error) {
        result.failed++;
        result.errors.push({ id: src.id, error: r.error });
        // 抓取失败本轮没有产量，不能继续沿用上一次成功时的 yield_count。
        exec('UPDATE sources SET last_fetch_at=?, fail_streak=fail_streak+1, yield_count=0 WHERE id=?', startedAt, src.id);
        log(`✗ ${src.name}: ${r.error}`);
        continue;
      }
      if (r.notModified) {
        result.ok++;
        exec('UPDATE sources SET last_fetch_at=?, last_ok_at=?, fail_streak=0 WHERE id=?', startedAt, startedAt, src.id);
        log(`= ${src.name}: 未变更`);
        continue;
      }
      const saved = saveItems(r.items);
      result.ok++;
      result.inserted += saved.inserted;
      exec(
        `UPDATE sources SET last_fetch_at=?, last_ok_at=?, fail_streak=0,
         yield_count=CASE WHEN ? > 0 THEN ? ELSE yield_count END WHERE id=?`,
        startedAt,
        startedAt,
        saved.inserted,
        saved.inserted,
        src.id
      );
      log(`✓ ${src.name}: 抓到 ${r.items.length} 条，新增 ${saved.inserted}，跨源重复 ${saved.dupTitle}`);
    } catch (e) {
      result.failed++;
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push({ id: src.id, error: msg });
      exec('UPDATE sources SET last_fetch_at=?, fail_streak=fail_streak+1, yield_count=0 WHERE id=?', startedAt, src.id);
      log(`✗ ${src.name}: ${msg}`);
    }
  }
  // 失败源一行汇总：Actions 日志里几百行，失败源散落在 ✓ 之间很容易漏看
  if (result.errors.length) {
    log(`采集失败汇总：${result.failed}/${result.sources} 个源失败 → ${result.errors.map((x) => x.id).join('、')}`);
  }
  return result;
}
