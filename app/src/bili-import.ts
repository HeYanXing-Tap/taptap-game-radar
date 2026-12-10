/**
 * B站发现入口：UP 主比媒体更早发现小体量作品。
 *
 * 为什么需要：
 *   编辑部 Slack 里记的那些「重点游戏」，路径几乎都是「UP 主先拍 → 小圈子讨论 → 媒体才写」。
 *   Steam 商店页只能告诉你「它上架了」，告诉不了你「有没有人在看」。
 *   B站播放量是公开的、可比较的，而且比 Steam 评价更早——很多游戏 Demo 期就有几十万播放，
 *   而上架时评价还是 0。
 *
 * 做什么：
 *   1. 按「独立游戏/新游推荐/游戏试玩」等关键词搜近 7 天按播放排序的视频；
 *   2. 从标题里剥出游戏名（规则优先，规则给不出就交给便宜模型读标题+简介猜）；
 *   3. 拿名字去 Steam 查 appid，查到就建档，摘要里带 B 站证据（几条视频、合计多少播放、最高哪条）；
 *   4. 建档后照常走 预筛 → 打分，和媒体稿一视同仁。
 *
 * 注意：一个视频可能对应不成任何游戏（「这游戏太逆天了」），那就不入库——宁可漏，不要塞垃圾。
 */
import { discoverVideos, titleCandidates, type BiliVideo } from './bili-discover.ts';
import { lookupGame } from './steam.ts';
import { saveItems } from './collector.ts';
import { chatJson } from './llm.ts';
import { exec, log, nowIso, one, q, urlKey } from './db.ts';
import { hasLlm } from './config.ts';
import type { RawItem } from './types.ts';

const SOURCE_ID = 'bili_discover';
const SEEN = 'SELECT 1 FROM items WHERE url_key = ? LIMIT 1';

function ensureSource(): void {
  exec(
    `INSERT INTO sources (id, name, role, region, type, url, tier, enabled, interval_min)
     VALUES (?, ?, 'community', 'cn', 'bili', ?, 2, 1, 720)
     ON CONFLICT(id) DO UPDATE SET enabled = 1, name = excluded.name`,
    SOURCE_ID,
    'B站 UP 主发现',
    'https://search.bilibili.com/'
  );
}

/**
 * 规则抽不出名字时，让便宜模型读标题+简介猜一个。
 * 猜不出就返回 null——**不要让它编**，编出来的名字会查到不相干的游戏。
 */
async function guessNames(videos: BiliVideo[]): Promise<Array<string | null>> {
  const out: Array<string | null> = videos.map(() => null);
  if (!hasLlm() || !videos.length) return out;

  const BATCH = 10;
  for (let i = 0; i < videos.length; i += BATCH) {
    const chunk = videos.slice(i, i + BATCH);
    const lines = chunk
      // 标签里经常直接写着游戏名（UP 主习惯挂 #游戏名），比标题和简介都准
      .map(
        (v, k) =>
          `${k + 1}. 标题：${v.title}\n   标签：${(v.tag || '').slice(0, 60)}\n   简介：${(v.description || '').slice(0, 120)}`
      )
      .join('\n');
    const res = await chatJson<{ games: Array<{ i: number; name: string | null }> }>(
      `下面是一批 B 站游戏视频。请判断每个视频讲的**具体是哪一款游戏**。

${lines}

规则：
- 只在能明确指出一款具体游戏（有名字）时填写；只是玩法梗、合集、排行榜、多个游戏的，填 null。
- 名字用 Steam 上能搜到的正式名（中文名优先；如果视频里给的是英文名，就填英文名）。
- 不要编造，不要填「某款游戏」「未知」。

只输出 JSON：{"games":[{"i":1,"name":"游戏名或 null"}]}`,
      { system: '你是游戏编辑，只输出 JSON，不要解释。', maxTokens: 700, temperature: 0 }
    );
    if (!res?.games) continue;
    const GENERIC = new Set(['游戏', '某游戏', '未知', 'null', '合集', '排行榜', '推荐']);
    for (const g of res.games) {
      const nm = g.name ? String(g.name).trim() : '';
      if (!nm || nm.length < 2 || GENERIC.has(nm)) continue;
      const idx = i + (Number(g.i) - 1);
      if (idx >= i && idx < i + chunk.length && g.name && g.name !== 'null') {
        out[idx] = String(g.name).trim().slice(0, 60);
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return out;
}

export interface BiliImportResult {
  videos: number;
  named: number;
  resolved: number;
  inserted: number;
}

/**
 * 跑一次 B站发现 → 建档。
 * @param opts.days      只看最近几天的视频（默认 7）
 * @param opts.minPlays  播放量下限（默认 10000）
 *                       1 万门槛实测只多 15% 条目（61→70），且仍落在「新游相关」域内，
 *                       降门槛是为了让「1–3 万播放的首曝/试玩」也能成为抢跑池的早期证据。
 * @param opts.maxItems  最多处理多少条视频（默认 40）
 */
export async function importBiliDiscover(opts: { days?: number; minPlays?: number; maxItems?: number } = {}): Promise<BiliImportResult> {
  ensureSource();
  const days = opts.days ?? 7;
  const minPlays = opts.minPlays ?? 10_000;
  const maxItems = opts.maxItems ?? 40;

  // 关键词按「小体量作品会出现在哪」来挑：
  // 「独立游戏/小众/冷门神作」是发现池；「游戏试玩」会被大厂投放洗掉，少用。
  const videos = await discoverVideos({
    days,
    perKeyword: 20,
    minPlays,
    maxItems,
    keywords: ['独立游戏', '独立游戏推荐', '小众游戏', '冷门神作', '新游推荐', 'steam新游'],
  });
  if (!videos.length) {
    log('[bili] 没有拿到候选视频（接口可能风控），本轮跳过');
    return { videos: 0, named: 0, resolved: 0, inserted: 0 };
  }

  // 规则抽名字有两个坑：①「对V最好的朋友」这种句子片段会被当成游戏名
  // ②「坦克大战」这种通用词能匹配到同名小游戏，但和视频没关系。
  // 所以规则只在**书名号里**才采信，其余一律交给模型判断。
  const bracketed = (title: string, cand: string | null): string | null => {
    if (!cand) return null;
    if (cand.length < 2) return null;
    const quoted = [`《${cand}》`, `「${cand}」`, `『${cand}』`, `【${cand}】`];
    return quoted.some((q) => title.includes(q)) ? cand : null;
  };
  const names: Array<string | null> = videos.map((v) => bracketed(v.title, titleCandidates(v.title)[0] ?? null));
  const unknown = videos.filter((_, i) => !names[i]);
  if (unknown.length) {
    const guessed = await guessNames(unknown);
    let k = 0;
    for (let i = 0; i < videos.length; i++) {
      if (!names[i]) names[i] = guessed[k++] ?? null;
    }
  }

  const items: RawItem[] = [];
  const seenAppid = new Set<string>();
  let resolved = 0;

  for (let i = 0; i < videos.length; i++) {
    const name = names[i];
    if (!name) continue;
    const v = videos[i];
    // 带上视频标题+简介当上下文：中文独立游戏名常和 Steam 名对不上，
    // 靠正文里的拉丁片段（英文原名）反而能命中。
    const facts = await lookupGame(name, { context: `${v.title} ${v.tag ?? ''} ${v.description ?? ''}` });
    if (!facts.appid) continue;
    // 评价数过万的已经是成熟作品，不属「发现」范畴
    if ((facts.reviews ?? 0) > 50_000) continue;
    resolved++;

    const url = `https://store.steampowered.com/app/${facts.appid}/`;
    if (seenAppid.has(facts.appid)) continue;
    if (one(SEEN, urlKey(url))) continue;
    seenAppid.add(facts.appid);

    // 同一款游戏的多条视频合成一条证据：合计播放 + 最高那条
    const sameName = videos.filter((x) => (names[videos.indexOf(x)] || '').includes(name.slice(0, 6)));
    const total = sameName.reduce((s, x) => s + (x.plays || 0), 0);
    const top = sameName.sort((a, b) => (b.plays || 0) - (a.plays || 0))[0] ?? v;

    items.push({
      sourceId: SOURCE_ID,
      url,
      title: facts.matched || name,
      summary: [
        '[B站发现]',
        `B站 ${sameName.length} 条相关视频，合计 ${(total / 10_000).toFixed(1)} 万播放`,
        `最高《${top.title.slice(0, 40)}》${(top.plays / 10_000).toFixed(1)} 万播放`,
        `UP主 ${top.author}`,
      ].join('｜').slice(0, 600),
      image: undefined,
      author: top.author || 'B站',
      publishedAt: v.publishedAt ?? nowIso(),
      lang: 'zh',
      heat: { plays: total },
    });
    await new Promise((r) => setTimeout(r, 250));
  }

  const saved = items.length ? saveItems(items) : { inserted: 0, dupUrl: 0, dupTitle: 0 };
  const named = names.filter(Boolean).length;
  log(`[bili] 候选视频 ${videos.length} 条，识别出游戏名 ${named} 个，Steam 命中 ${resolved} 个，新入库 ${saved.inserted} 条`);
  return { videos: videos.length, named, resolved, inserted: saved.inserted };
}
