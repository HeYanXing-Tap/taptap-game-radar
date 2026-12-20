import { eventFirstCaptured, exec, foldTrad, log, nowIso, one, q, similarity, titleKey, titleTokens } from './db.ts';
import { chatJson } from './llm.ts';
import { hasLlm, llmConfig } from './config.ts';
import { displayScore } from './rank.ts';

interface ItemRow {
  id: number;
  source_id: string;
  title: string;
  summary: string | null;
  published_at: string | null;
  fetched_at: string;
  event_id: number | null;
}

interface EventRow {
  id: number;
  title: string;
  first_at: string | null;
  last_at: string | null;
}

const MERGE_SIM = 0.24; // 直接并入
const GRAY_LOW = 0.14; // 低于此新建；之间交给模型判

/**
 * 繁简同事件收尾合并：跨语言那一遍只处理「中文 vs 英文」，
 * 而 4Gamers 台湾的繁中稿和游民星空的简中稿写的是同一件事，两边的字全不一样，
 * 既算不出相似度、也不进跨语言分支。这里用折叠后的标题相似度直接并，
 * 不调模型（便宜、可解释）。只扫最近几天、且至少一侧含繁体字的事件。
 */
/** 繁简两稿的相似度判据（导出成纯函数，方便单测）。 */
export function tradMergeScore(
  aList: string[],
  bList: string[],
  brackets: (t: string) => Set<string>
): { sim: number; sameWork: boolean } {
  let sim = 0;
  let sameWork = false;
  for (const x of aList) {
    for (const y of bList) {
      const v = similarity(x, y);
      if (v > sim) sim = v;
      if (!sameWork) {
        const bx = brackets(x);
        if (bx.size) for (const n of brackets(y)) if (bx.has(n)) sameWork = true;
      }
    }
  }
  return { sim, sameWork };
}

export function mergeTradPairs(days = 7): number {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = q<EventRow>(
    `SELECT id, title, first_at, last_at FROM events
     WHERE last_at >= ? ORDER BY last_at DESC LIMIT 2000`,
    since
  );
  if (rows.length < 2) return 0;
  // 事件标题只是「第一篇条目的标题」，同一件事换家媒体就是另一种写法，
  // 所以拿事件内每一条的标题去比（最多 4 条，够用且便宜）。
  const itemRows = q<{ event_id: number; title: string }>(
    `SELECT event_id, title FROM items
     WHERE event_id IN (${rows.map(() => '?').join(',')})
     ORDER BY COALESCE(published_at, fetched_at) DESC`,
    ...rows.map((r) => r.id)
  );
  const titlesOf = new Map<number, string[]>();
  for (const r of itemRows) {
    const arr = titlesOf.get(r.event_id) ?? [];
    if (arr.length < 4) arr.push(r.title);
    titlesOf.set(r.event_id, arr);
  }
  const textsOf = (ev: EventRow) => {
    const list = titlesOf.get(ev.id) ?? [];
    return list.length ? list : [ev.title];
  };
  const foldName = (x: string) => foldTrad(x).toLowerCase().replace(/\s+/g, '');
  const brackets = (t: string) => new Set((t.match(/《([^》]+)》/g) ?? []).map(foldName));
  const hasTrad = (t: string) => foldTrad(t) !== t;

  // 按「作品名」分组再比：3 天就有上千个事件，两两比太贵，
  // 而繁简重复几乎都发生在同一部作品上（《暗黑破壞神4》/《暗黑破坏神4》）。
  const byWork = new Map<string, Set<number>>();
  for (const ev of rows) {
    for (const t of textsOf(ev)) {
      for (const w of brackets(t)) {
        const set = byWork.get(w) ?? new Set<number>();
        set.add(ev.id);
        byWork.set(w, set);
      }
    }
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  let merged = 0;
  const dead = new Set<number>();
  for (const [work, ids] of byWork) {
    if (ids.size < 2) continue;
    const list = [...ids].map((id) => byId.get(id)!).filter(Boolean);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (dead.has(a.id)) continue;
      const aList = textsOf(a);
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (dead.has(b.id)) continue;
        const bList = textsOf(b);
        // 纯简中 vs 纯简中交给主流程，这里只收繁简混排。
        if (!aList.some(hasTrad) && !bList.some(hasTrad)) continue;
        // 光「同名作品 + 有点像」会把不同的事并到一起（Asmongold 批评 vs PC 民间移植）。
        // 再要求两条标题在「去掉作品名之后」还共享至少 2 个 token：
        // 马斯克那对共享 马斯/斯克；芙莉莲那对共享 交响/音乐/乐会。
        const { sim } = tradMergeScore(aList, bList, brackets);
        if (sim < 0.12) continue;
        const residual = (t: string) => t.replace(/《[^》]*》/g, ' ');
        const rb = new Set(bList.flatMap((y) => titleTokens(residual(y))));
        const sharedMods = [...new Set(aList.flatMap((x) => titleTokens(residual(x))))].filter((t) => rb.has(t)).length;
        if (sharedMods < 2) continue;
        const keep = (a.last_at ?? '') >= (b.last_at ?? '') ? a : b;
        const drop = keep.id === a.id ? b : a;
        exec('UPDATE items SET event_id = ? WHERE event_id = ?', keep.id, drop.id);
        exec(
          `UPDATE events SET last_at = CASE WHEN last_at IS NULL OR ? > last_at THEN ? ELSE last_at END,
           first_at = CASE WHEN first_at IS NULL OR ? < first_at THEN ? ELSE first_at END WHERE id = ?`,
          a.last_at, a.last_at, b.last_at, b.last_at, keep.id
        );
        exec('DELETE FROM events WHERE id = ?', drop.id);
        dead.add(drop.id);
        merged++;
        log(`[繁简] 并入：${drop.title.slice(0, 24)} → ${keep.title.slice(0, 24)}（${work}）`);
        if (keep.id === a.id) break;
      }
    }
  }
  if (merged) log(`繁简合并 ${merged} 组`);
  return merged;
}

/** 事件聚簇：先文字重合度找候选，再让模型判「同一件事 / 后续进展 / 两件事」。 */
export async function cluster(onProgress?: (msg: string) => void): Promise<{ merged: number; created: number; judged: number }> {
  const pending = q<ItemRow>(
    `SELECT id, source_id, title, summary, published_at, fetched_at, event_id
     FROM items WHERE event_id IS NULL AND is_dup = 0
     ORDER BY COALESCE(published_at, fetched_at) ASC`
  );
  let merged = 0;
  let created = 0;
  let judged = 0;
  // 清掉空壳事件：条目被重新归并后，原事件可能一条都不剩，
  // 留着它会以旧标题继续参与匹配，把刚归并出去的条目又吸回去。
  const orphanBefore = q<{ n: number }>('SELECT COUNT(*) AS n FROM events')[0]?.n ?? 0;
  exec('DELETE FROM events WHERE id NOT IN (SELECT DISTINCT event_id FROM items WHERE event_id IS NOT NULL)');
  const orphanAfter = q<{ n: number }>('SELECT COUNT(*) AS n FROM events')[0]?.n ?? 0;
  if (orphanBefore > orphanAfter) log(`清理空事件 ${orphanBefore - orphanAfter} 个`);

  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();

  // 事件标题只是「第一篇条目的标题」，同一件事换个说法就几乎不重合
  // （「原声专辑上线 收录34首」vs「创造历史！登顶Billboard榜」）。
  // 所以比的是「该事件里每一条的标题」，取最大相似度。
  const titleRows = q<{ event_id: number; title: string; summary: string | null }>(
    `SELECT i.event_id AS event_id, i.title AS title, substr(i.summary, 1, 300) AS summary
     FROM items i JOIN events e ON e.id = i.event_id
     WHERE e.last_at >= ? AND i.event_id IS NOT NULL
     ORDER BY e.last_at DESC LIMIT 20000`,
    since
  );
  const evSets = new Map<number, Set<string>[]>();
  for (const r of titleRows) {
    const arr = evSets.get(r.event_id) ?? [];
    if (arr.length < 6) arr.push(new Set(titleTokens(r.title)));
    evSets.set(r.event_id, arr);
  }

  // 跨语言重复（中文稿 vs 英文稿）永远算不出标题相似度：
  // 「《GTA6》原声专辑登顶Billboard」和「Grand Theft Auto 6 soundtrack tops Billboard」
  // 共享的只有 Billboard。所以额外建一份「稀有拉丁词」索引，用共同专有名词把两条拉到一起，
  // 再由模型判断是不是同一件事。
  const STOP = new Set([
    'steam','game','games','gaming','review','reviews','update','updates','release','releases',
    'trailer','trailers','news','launch','launches','patch','patches','season','seasonal',
    'about','after','their','there','these','those','which','while','would','could','should',
    'first','second','third','world','worlds','year','years','week','weeks','month','months',
    'million','billion','players','player','studio','studios','company','companies',
  ]);
  const rareTokens = (title: string): Set<string> => {
    const out = new Set<string>();
    for (const t of titleTokens(title)) {
      if (t.length >= 5 && /^[a-z]+$/.test(t) && !STOP.has(t)) out.add(t);
    }
    return out;
  };
  // 稀有词也从摘要里取：英文稿的标题常常只说「soundtrack becomes first」，
  // 真正点出共同专有名词（Billboard）的反而是正文摘要。
  const evRare = new Map<number, Set<string>>();
  for (const r of titleRows) {
    const acc = evRare.get(r.event_id) ?? new Set<string>();
    for (const tok of titleTokens(`${r.title} ${r.summary ?? ''}`)) {
      if (tok.length >= 5 && /^[a-z]+$/.test(tok) && !STOP.has(tok)) acc.add(tok);
    }
    evRare.set(r.event_id, acc);
  }

  const jac = (a: Set<string>, b: Set<string>): number => {
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    const uni = a.size + b.size - inter;
    return uni > 0 ? inter / uni : 0;
  };

  const processOne = async (it: (typeof pending)[number]): Promise<void> => {
    const recent = q<EventRow>(
      `SELECT id, title, first_at, last_at FROM events WHERE last_at >= ? ORDER BY last_at DESC LIMIT 400`,
      since
    );
    const myTok = new Set(titleTokens(it.title));
    // 取相似度最高的 3 个候选，而不是只取第 1 个：
    // 同一件事可能同时有「另一件事」的标题更像，只看最高分会误判成新事件。
    const cands = recent
      .map((ev) => {
        const sets = evSets.get(ev.id) ?? [new Set(titleTokens(ev.title))];
        let sim = 0;
        for (const st of sets) {
          const v = jac(myTok, st);
          if (v > sim) sim = v;
        }
        return { ev, sim };
      })
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 3);
    // 跨语言重复走另一条路：共同出现的专有名词（Billboard / Pokemon / Switch…）。
    if (cands.every((c) => c.sim < GRAY_LOW)) {
      const mine = rareTokens(it.title);
      if (mine.size) {
        const byToken: Array<{ ev: EventRow; sim: number; shared: string }> = [];
        for (const ev of recent) {
          const theirs = evRare.get(ev.id);
          if (!theirs) continue;
          for (const tok of mine) {
            if (theirs.has(tok)) {
              byToken.push({ ev, sim: GRAY_LOW, shared: tok });
              break;
            }
          }
        }
        if (byToken.length) {
          for (const c of byToken.slice(0, 3)) cands.push(c);
          cands.sort((a, b) => b.sim - a.sim);
        }
      }
    }
    const best = cands[0] ?? null;

    let targetId: number | null = null;

    const direct = cands.find((c) => c.sim >= MERGE_SIM);
    const gray = cands.find((c) => c.sim >= GRAY_LOW);
    if (direct) {
      targetId = direct.ev.id;
    } else if (gray && hasLlm()) {
      judged++;
      // 判同失败不能中断整轮聚簇：单条出错就当「不是同一件事」，
      // 让它独立成事件（宁可多一个事件，也不能把整批条目丢掉）。
      try {
        const verdict = await chatJson<{ same: boolean; relation?: string }>(
          `判断两条游戏资讯是不是同一个「事件」。\n\nA（已有事件）：${best.ev.title}\nB（新条目）：${it.title}\n${it.summary ? `B 摘要：${it.summary.slice(0, 300)}` : ''}\n\n判据：是不是同一个主体、同一个触发事件。\n- 同一件事的**后续发展、各方反应、不同角度、补充细节** → 算同一件事（这是最常见的情况：一家先报，第二天十家从不同角度再写一遍）\n- 只是同一个公司/游戏，但**不是同一起事**（比如上午写它裁员、下午写它发新游戏）→ 不算\n\n只输出 JSON：{"same": true/false, "relation": "same|followup|different"}`,
          { system: '你是新闻编辑，擅长判断两条资讯是否报道同一件事。只输出 JSON。', temperature: 0, model: llmConfig().reviewModel || undefined }
        );
        // relation=different 时不并（模型自相矛盾时的保守兜底）
        if (verdict?.same && verdict.relation !== 'different') targetId = best.ev.id;
      } catch {
        // 忽略，按「不同」处理
      }
    }

    if (targetId) {
      const ts = it.published_at ?? it.fetched_at;
      exec(
        `UPDATE events SET last_at = CASE WHEN last_at IS NULL OR ? > last_at THEN ? ELSE last_at END,
         first_at = CASE WHEN first_at IS NULL OR ? < first_at THEN ? ELSE first_at END WHERE id = ?`,
        ts,
        ts,
        ts,
        ts,
        targetId
      );
      exec('UPDATE items SET event_id = ? WHERE id = ?', targetId, it.id);
      merged++;
    } else {
      exec(
        'INSERT INTO events (title, summary, first_at, last_at, created_at) VALUES (?,?,?,?,?)',
        it.title,
        it.summary,
        it.published_at ?? it.fetched_at,
        it.published_at ?? it.fetched_at,
        nowIso()
      );
      const row = one<{ id: number }>('SELECT last_insert_rowid() AS id');
      const id = row?.id ?? 0;
      exec('UPDATE items SET event_id = ? WHERE id = ?', id, it.id);
      created++;
    }
    onProgress?.(`聚簇 ${merged + created}/${pending.length}`);
  };

  // 模型判定是网络等待，逐条串行时大半个聚簇时间都花在等回复。
  // 4 路并发：DB 写入是同步的（单线程事件循环），不会交错也不会锁库。
  const CLUSTER_CONCURRENCY = 4;
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(CLUSTER_CONCURRENCY, Math.max(1, pending.length)) }, async () => {
    while (nextIdx < pending.length) {
      const it = pending[nextIdx++];
      try {
        await processOne(it);
      } catch (e) {
        log(`聚簇单条失败（跳过）：${e instanceof Error ? e.message : String(e)}`);
      }
    }
  });
  await Promise.all(workers);

  log(`聚簇完成：新事件 ${created}，并入 ${merged}，模型判定 ${judged}`);

  // 跨语言重复收尾：中文稿和英文稿的标题永远算不出相似度，
  // 只能靠共同的专有名词（Billboard / Pokemon / Switch）把它们拉到一起，再交给模型确认。
  const extra = await mergeCrossLanguage(evRare, STOP);
  let trad = 0;
  try {
    trad = mergeTradPairs();
  } catch (e) {
    log(`繁简合并失败（不影响主流程）：${e instanceof Error ? e.message : String(e)}`);
  }

  return { merged: merged + extra + trad, created, judged };
}

export interface HotEvent {
  event_id: number;
  title: string;
  summary: string | null;
  first_at: string;
  last_at: string;
  /** 事件真实首次采集时间（ISO UTC）：最早成员的 items.fetched_at；缺失 null。 */
  first_captured_at: string | null;
  sources: number;
  items: number;
  heat: number;
  heat_6h: number;
  delta: number;
  source_names: string;
  top_tier: number;
  /** 其中有多少家是「游戏垂类媒体」（游戏媒体 + 海外游戏媒体）。热搜话题天然没有这一项。 */
  media: number;
  /** 代表链接：优先一手来源、其次最新的一条。给「今日必知」直接点进去用。 */
  url: string | null;
}

/**
 * 热度 = 独立来源数加权的半衰和。
 * 48 小时内：每个独立来源只算一次；24 小时以前的对半折。
 * 重复抓取不涨分，一家媒体发十篇也只算一次——这是 AIHOT 的核心，照抄。
 */
export function computeHeat(asOf = Date.now()): HotEvent[] {
  const rows = q<{
    event_id: number;
    title: string;
    summary: string | null;
    first_at: string;
    last_at: string;
    src: string;
    tier: number;
    ts: string;
    srcname: string;
    iurl: string;
    role: string;
  }>(
    `SELECT e.id AS event_id, COALESCE(e.title_zh, e.title) AS title, e.summary, e.first_at, e.last_at,
            i.source_id AS src, s.tier AS tier,
            COALESCE(i.published_at, i.fetched_at) AS ts,
            s.name AS srcname,
            s.role AS role,
            i.url AS iurl
     FROM events e
     JOIN items i ON i.event_id = e.id AND i.is_dup = 0
     JOIN sources s ON s.id = i.source_id
     WHERE e.last_at >= ? AND e.last_at <= ?
       AND s.role IN ('media','community','overseas','internal')
       AND NOT EXISTS (
         SELECT 1 FROM items x JOIN prescreen px ON px.item_id = x.id AND px.radar = 'topic'
         WHERE x.event_id = e.id AND px.related = 'off'
       )
    ORDER BY ts`,
    new Date(asOf - 7 * 86_400_000).toISOString(),
    new Date(asOf).toISOString()
  );
  const eventCaptures = eventFirstCaptured(rows.map((r) => r.event_id));

  const byEvent = new Map<
    number,
    HotEvent & { _seen: Set<string>; _seen6: Set<string>; _seenAll: Set<string>; _seenMedia: Set<string>; _urlTier: number }
  >();
  const now = asOf;

  for (const r of rows) {
    let e = byEvent.get(r.event_id);
    if (!e) {
      e = {
        event_id: r.event_id,
        title: r.title,
        summary: r.summary,
        first_at: r.first_at,
        last_at: r.last_at,
        first_captured_at: eventCaptures.get(r.event_id) ?? null,
        sources: 0,
        items: 0,
        heat: 0,
        heat_6h: 0,
        delta: 0,
        source_names: '',
        top_tier: 1,
        media: 0,
        url: null,
        _seen: new Set(),
        _seen6: new Set(),
        _seenAll: new Set(),
        _seenMedia: new Set(),
        _urlTier: 0,
      };
      byEvent.set(r.event_id, e);
    }
    e.items++;
    // 代表链接：来源等级高的优先（一手 > 二手），同级保留先出现的
    if (r.iurl && r.tier > e._urlTier) {
      e._urlTier = r.tier;
      e.url = r.iurl;
    }
    // 「几家在说」按整个窗口算：一周內有五家写过，就算五家。
    // 热度仍然只算 48 小时且半衰——热的会掉下去，但「谁在说」不会一夜蒸发。
    if (!e._seenAll.has(r.src)) {
      e._seenAll.add(r.src);
      e.sources++;
      e.top_tier = Math.max(e.top_tier, r.tier);
      e.source_names = e.source_names ? `${e.source_names} / ${r.srcname}` : r.srcname;
    }

    // 游戏垂类媒体也在说 → 才算「真新闻」；纯热搜（微博/抖音/百度同题）不计入。
    if ((r.role === 'media' || r.role === 'overseas') && !e._seenMedia.has(r.src)) {
      e._seenMedia.add(r.src);
      e.media++;
    }

    const age = now - new Date(r.ts).getTime();
    if (age > 48 * 3_600_000) continue;

    const tierBoost = r.tier === 3 ? 1.6 : r.tier === 2 ? 1.15 : 1.0;
    const weight = (age > 24 * 3_600_000 ? 0.5 : 1) * tierBoost;

    if (!e._seen.has(r.src)) {
      e._seen.add(r.src);
      e.heat += weight;
    }
    if (age <= 6 * 3_600_000 && !e._seen6.has(r.src)) {
      e._seen6.add(r.src);
      e.heat_6h += weight;
    }
  }

  return [...byEvent.values()]
    .map((e) => {
      const { _seen, _seen6, _seenMedia, _urlTier, ...rest } = e;
      return { ...rest, heat: Math.round(rest.heat * 100) / 100, heat_6h: Math.round(rest.heat_6h * 100) / 100, delta: Math.round((rest.heat - rest.heat_6h) * 100) / 100 };
    })
    .sort((a, b) => b.heat - a.heat);
}

/**
 * 把「讲同一件事、但一条中文一条英文」的事件并起来。
 *
 * 触发条件是共享一个稀有拉丁词（≥5 字母、不在停用表里），配对范围限最近 7 天、
 * 每个词最多问模型 3 次——否则一天几十对会把预算烧光。
 */
async function mergeCrossLanguage(
  evRare: Map<number, Set<string>>,
  STOP: Set<string>
): Promise<number> {
  if (!hasLlm()) return 0;
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const evs = q<{ id: number; title: string; last_at: string }>(
    `SELECT id, title, last_at FROM events WHERE last_at >= ? ORDER BY last_at DESC LIMIT 4000`,
    since
  );
  const byToken = new Map<string, Array<{ id: number; title: string; last_at: string }>>();
  for (const e of evs) {
    for (const t of evRare.get(e.id) ?? []) {
      const arr = byToken.get(t) ?? [];
      if (arr.length < 12) arr.push(e);
      byToken.set(t, arr);
    }
  }

  let merged = 0;
  let asked = 0;
  const seen = new Set<string>();
  // 只被两个事件共享的稀有词，命中率最高（Billboard 这种事很少同时出现在无关的两条里）；
  // 被一堆事件共享的词（gta、steam）反而没有区分度，先跳过。
  const groups = [...byToken.entries()]
    .filter(([, g]) => g.length >= 2 && g.length <= 6)
    .sort((a, b) => a[1].length - b[1].length);
  for (const [tok, group] of groups) {
    if (group.length < 2 || asked >= 10) continue;
    for (let i = 0; i < group.length && asked < 8; i++) {
      for (let j = i + 1; j < group.length && asked < 10; j++) {
        const a = group[i];
        const b = group[j];
        if (a.id === b.id) continue;
        // 只合并「跨语言」的一对：中文稿 vs 英文稿。同语言的相似度本来就由主流程处理，
        // 在这儿再判一次只会白烧预算。
        const hasCJK = (t: string) => /[\u4e00-\u9fa5]/.test(t);
        if (hasCJK(a.title) === hasCJK(b.title)) continue;
        const key = a.id < b.id ? `${a.id}-${b.id}` : `${b.id}-${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        asked++;
        try {
          const v = await chatJson<{ same: boolean; relation?: string }>(
            `判断两条游戏资讯是不是同一个「事件」（可能一条中文一条英文）。\n\nA：${a.title}\nB：${b.title}\n共同出现的专有名词：${tok}\n\n判据：同一个主体、同一件发生的事，只是语言/写法不同 → 算同一件事。\n只是碰巧都提到这个词（比如都在说别的公司、别的产品）→ 不算。\n\n只输出 JSON：{"same": true/false}`,
            { system: '你是新闻编辑，擅长判断两条资讯是否报道同一件事。只输出 JSON。', temperature: 0, model: llmConfig().reviewModel || undefined }
          );
          if (!v?.same) continue;
          const keep = a.last_at >= b.last_at ? a : b;
          const drop = keep.id === a.id ? b : a;
          exec('UPDATE items SET event_id = ? WHERE event_id = ?', keep.id, drop.id);
          exec(
            `UPDATE events SET last_at = CASE WHEN last_at IS NULL OR ? > last_at THEN ? ELSE last_at END,
             first_at = CASE WHEN first_at IS NULL OR ? < first_at THEN ? ELSE first_at END WHERE id = ?`,
            a.last_at, a.last_at, b.last_at, b.last_at, keep.id
          );
          exec('DELETE FROM events WHERE id = ?', drop.id);
          merged++;
          log(`[跨语言] 并入：${drop.title.slice(0, 24)} → ${keep.title.slice(0, 24)}`);
        } catch {
          /* 单对标定失败就当不是同一件事 */
        }
      }
    }
  }
  if (merged) log(`跨语言合并 ${merged} 组`);
  return merged;
}

/**
 * 榜单前排的事件归并：一次批量调用，专门治「改写后的标题相似度算不出来」。
 *
 * 为什么不用相似度阈值：同一件事被不同媒体改写后，中文标题的二元组重合度常常只有
 * 0.02–0.08（「馬斯克展示人機組隊直播」vs「马斯克直播用自家 AI 代练」），
 * 阈值调到能合上它们的高度，就会把「同一款游戏的两件无关事」也一起并掉。
 *
 * 代价：每次榜单前排一次模型调用（1 次，不是 80 次）。所以只在「分数都打完了、
 * 翻译和 games 都有了」之后跑一次，拿到的标题质量最高。
 */
export interface TopMergeResult {
  asked: number;
  groups: number;
  merged: number;
  skipped: string;
}

const TOP_MERGE_N = 80;
const TOP_MERGE_DAYS = 7;

export async function mergeTopTopicEvents(
  opts: { limit?: number; days?: number; dry?: boolean } = {}
): Promise<TopMergeResult> {
  const limit = Math.max(2, Math.min(200, opts.limit ?? TOP_MERGE_N));
  const days = Math.max(1, Math.min(30, opts.days ?? TOP_MERGE_DAYS));
  const dry = opts.dry === true;
  const empty: TopMergeResult = { asked: 0, groups: 0, merged: 0, skipped: '' };
  if (!hasLlm()) return { ...empty, skipped: '没有配置模型，跳过' };

  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = q<{
    item_id: number;
    event_id: number;
    title: string;
    games_json: string | null;
    published_at: string | null;
    fetched_at: string;
    total: number;
    last_at: string | null;
  }>(
    `SELECT i.id AS item_id, i.event_id AS event_id, i.title, s.games_json,
            i.published_at, i.fetched_at, s.total, e.last_at
       FROM items i
       JOIN scores s ON s.item_id = i.id AND s.radar = 'topic'
       JOIN events e ON e.id = i.event_id
      WHERE i.event_id IS NOT NULL
        AND COALESCE(i.published_at, i.fetched_at) >= ?
      ORDER BY s.total DESC
      LIMIT 6000`,
    since
  );

  // 每个事件取「代表条目」：分数最高的一条（同分取发布更晚的）
  const now = Date.now();
  const reps = new Map<number, { event_id: number; item_id: number; title: string; games: string[]; score: number; last_at: string | null }>();
  for (const r of rows) {
    let games: string[] = [];
    try {
      const v = r.games_json ? JSON.parse(r.games_json) : [];
      if (Array.isArray(v)) games = v.filter((x) => typeof x === 'string');
    } catch {
      /* 脏数据忽略 */
    }
    const score = displayScore({ total: r.total, published_at: r.published_at ?? r.fetched_at }, now);
    const prev = reps.get(r.event_id);
    if (!prev || score > prev.score) {
      reps.set(r.event_id, { event_id: r.event_id, item_id: r.item_id, title: r.title, games, score, last_at: r.last_at });
    }
  }
  const top = [...reps.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  if (top.length < 2) return { ...empty, skipped: '候选不足 2 条' };

  const lines = top
    .map((t) => `${t.event_id} | ${t.title.replace(/\s+/g, ' ').slice(0, 70)} | ${t.games.slice(0, 3).join('/') || '-'}`)
    .join('\n');

  const model = llmConfig().mergeModel || llmConfig().reviewModel || undefined;
  const buildPrompt = (body: string, n: number) =>
    `下面是一份游戏资讯榜单的前 ${n} 条，每行是「事件ID | 标题 | 作品名」。\n` +
    `请找出其中「报道的是同一件事」的事件，把它们分到一组。\n\n` +
    `算同一组的情况：\n` +
    `- 同一件事被不同媒体、不同语言（中/英/日）、繁简中文分别写了一遍；\n` +
    `- 同一件事的后续进展、各方反应、不同角度（例：「卡比采用钥匙卡」→「玩家抗议钥匙卡」→「声优因钥匙卡被网暴」是同一组）。\n\n` +
    `不算同一组的情况：\n` +
    `- 只是同一家公司 / 同一款游戏，但不是同一起事（例：「GTA6 移植作者被捕」与「PETA 抗议 GTA6」不是一组）。\n` +
    `- 同一个系列作品的不同续作。\n\n` +
    `要求：只输出被分组的（组内至少 2 个事件），不要编造不存在的 ID，不要重复输出同一个 ID。\n` +
    `输出 JSON：{"groups": [[事件ID, 事件ID]]}\n\n` +
    `榜单：\n${body}`;

  let groups: number[][] = [];
  try {
    let resp = await chatJson<{ groups: number[][] }>(buildPrompt(lines, top.length), {
      system: '你是资深游戏新闻编辑，擅长判断多条资讯是否在报道同一件事。只输出 JSON。',
      temperature: 0,
      model,
      maxTokens: 3000,
    });
    // 推理型模型在长输入上会把 max_tokens 全用在 reasoning_content 上，
    // 正文返回空（finish_reason=length）。这时退化成每批 20 条的小批调用：
    // 20 条时模型的思考能在预算内收敛，实测稳定返回 JSON。
    if (!resp) {
      log('[前排归并] 单次批量无正文（模型只输出了思考），改用每批 20 条');
      const chunk = 20;
      const merged: number[][] = [];
      for (let i = 0; i < top.length; i += chunk) {
        const part = top.slice(i, i + chunk);
        const body = part
          .map((t) => `${t.event_id} | ${t.title.replace(/\s+/g, ' ').slice(0, 70)} | ${t.games.slice(0, 3).join('/') || '-'}`)
          .join('\n');
        const r = await chatJson<{ groups: number[][] }>(buildPrompt(body, part.length), {
          system: '你是资深游戏新闻编辑，擅长判断多条资讯是否在报道同一件事。只输出 JSON。',
          temperature: 0,
          model,
          maxTokens: 4000,
        });
        if (Array.isArray(r?.groups)) merged.push(...r!.groups);
      }
      resp = { groups: merged };
    }
    if (Array.isArray(resp?.groups)) groups = resp.groups.filter((g) => Array.isArray(g) && g.length >= 2);
  } catch (e) {
    return { ...empty, asked: top.length, skipped: `模型调用失败：${e instanceof Error ? e.message : String(e)}` };
  }

  const valid = new Set(top.map((t) => t.event_id));
  let mergedGroups = 0;
  let mergedItems = 0;
  const done = new Set<number>();
  for (const raw of groups) {
    const ids = [...new Set(raw.map((x) => Number(x)))].filter((id) => Number.isFinite(id) && valid.has(id));
    if (ids.length < 2) continue;
    // 一个事件只能进一组：先到先得，后面的组跳过已处理的
    if (ids.some((id) => done.has(id))) continue;
    ids.forEach((id) => done.add(id));
    const members = ids.map((id) => reps.get(id)!).filter(Boolean);
    if (members.length < 2) continue;
    const sorted = [...members].sort((a, b) => b.score - a.score || String(b.last_at ?? '').localeCompare(String(a.last_at ?? '')));
    const keep = sorted[0];
    const drops = sorted.slice(1);
    mergedGroups++;
    if (dry) {
      log(`[前排归并·dry] ${keep.event_id} ← ${drops.map((d) => d.event_id).join(',')}：${keep.title.slice(0, 30)}`);
      continue;
    }
    for (const d of drops) {
      exec('UPDATE items SET event_id = ? WHERE event_id = ?', keep.event_id, d.event_id);
      mergedItems++;
    }
    const times = members.map((m) => m.last_at).filter((x): x is string => !!x).sort();
    const firsts = members.map((m) => m.last_at).filter((x): x is string => !!x).sort();
    exec(
      `UPDATE events SET last_at = CASE WHEN last_at IS NULL OR ? > last_at THEN ? ELSE last_at END,
       first_at = CASE WHEN first_at IS NULL OR ? < first_at THEN ? ELSE first_at END WHERE id = ?`,
      times[times.length - 1] ?? nowIso(),
      times[times.length - 1] ?? nowIso(),
      firsts[0] ?? nowIso(),
      firsts[0] ?? nowIso(),
      keep.event_id
    );
    for (const d of drops) exec('DELETE FROM events WHERE id = ?', d.event_id);
    log(`[前排归并] ${keep.event_id} ← ${drops.map((d) => d.event_id).join(',')}：${keep.title.slice(0, 30)}`);
  }
  if (!dry) log(`前排归并 ${mergedGroups} 组 / ${mergedItems} 条（候选 ${top.length} 个事件，1 次调用）`);
  return { asked: top.length, groups: mergedGroups, merged: mergedItems, skipped: '' };
}
