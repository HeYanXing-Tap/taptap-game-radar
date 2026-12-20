import { eventFirstCaptured, exec, gameFirstCapturedFor, isoUtcOrNull, log, nowIso, q } from './db.ts';
import { isValidScore, prefilter, scoreItem, scoreProblems, thresholdFor, type DetailedItemScore, type ScoreAudit, type ScoreBasis, type ScoreRound } from './score.ts';
import { evidenceBreakdown, evidenceScore, parseEvidence, stripLegacyFacts } from './evidence.ts';
import { BudgetExceeded, stats } from './llm.ts';
import { hasLlm, llmConfig } from './config.ts';
import { PRESCREEN_CUTOFF, passesHotGate } from './prescreen.ts';
import { factsLine, hypeRank, hypeSegments, lookupGame } from './steam.ts';
import { biliHeatFor, biliLine } from './heat.ts';
import type { Radar } from './types.ts';
import { loadSourceFile } from './sources.ts';
import { growthMap } from './snapshots.ts';

interface PendingItem {
  id: number;
  title: string;
  summary: string | null;
  url: string;
  game_name?: string | null;
  game_alt?: string | null;
  published_at: string | null;
  fetched_at: string;
  heat_json: string | null;
  source_name: string;
  tier: number;
  role: string;
  /** 预筛分数与相关性：泛热榜要按这个加严（见 prescreen.passesHotGate）。 */
  pre_total?: number | null;
  pre_related?: string | null;
}

export interface ScoreRunOpts {
  radar: Radar;
  limit?: number;
  days?: number;
  /** 跳过预筛门槛，全部细评（贵，调试用） */
  ignorePrescreen?: boolean;
  /** 重打：先清掉这批条目在该雷达下的旧分（改规则后重算用） */
  redo?: boolean;
  /** 只打高于即时门槛的（用于补跑） */
}

/**
 * 打分队列。默认只打「还没有该雷达分数」的条目，可反复跑。
 * 注意：选题雷达和作品雷达各自独立消化队列——同一条内容可能两边都值得。
 */
function parseHeatJson(raw: string | null | undefined): Record<string, number> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, number>) : null;
  } catch {
    return null;
  }
}

/** 评分 JSON 以旧格式（axes 数组）为主，审计信息挂在第一根轴上，读取时剥掉。 */
function serializeScoreAxes(s: DetailedItemScore): string {
  const axes = s.axes.map((a) => ({ key: a.key, score: a.score, why: a.why })) as Array<{
    key: string;
    score: number;
    why: string;
    audit?: ScoreAudit;
  }>;
  if (s.audit && axes.length) axes[0].audit = s.audit;
  return JSON.stringify(axes);
}

function parseStoredAxes(raw: string): { axes: Array<{ key: string; score: number; why: string }>; audit?: ScoreAudit } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { axes: [] };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { axes?: unknown }).axes)
      ? ((parsed as { axes: unknown[] }).axes as unknown[])
      : [];
  let audit: ScoreAudit | undefined;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const maybe = (parsed as { audit?: unknown }).audit;
    if (maybe && typeof maybe === 'object') audit = maybe as ScoreAudit;
  }
  const axes: Array<{ key: string; score: number; why: string }> = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const a = it as Record<string, unknown>;
    if (a.audit && typeof a.audit === 'object') audit = a.audit as ScoreAudit;
    if (typeof a.key !== 'string') continue;
    axes.push({ key: a.key, score: Number(a.score), why: String(a.why ?? '') });
  }
  return { axes, audit };
}

export async function scorePending(
  opts: ScoreRunOpts & { ids?: number[] }
): Promise<{ scored: number; failed: number; skipped: number }> {
  if (!hasLlm()) {
    log('未配置 LLM_API_KEY，跳过打分（先跑 npm run collect 验证抓取）');
    return { scored: 0, failed: 0, skipped: 0 };
  }
  const limit = opts.limit ?? 60;
  const days = opts.days ?? 3;

  // 注意：redo 的旧分清理由「真正会重打的那批行」决定，绝不先按时间窗整窗删——
  // 那样没排进 limit / 被预筛挡下的条目会直接丢分，从看板、导出和日报里消失。

  // 默认只细评预筛过线的；没有预筛记录的老数据也放进来（首次接入时不会漏）
  // --ids：定向重打指定条目（补历史文案、验收样本）。这时不看时间窗、不看分数是否存在，
  // 直接按 id 取，并且允许覆盖已有的分数。
  const ids = opts.ids?.length ? opts.ids : null;
  const idFilter = ids ? `i.id IN (${ids.map(() => '?').join(',')})` : '';
  const candidates = q<PendingItem & { sid: number; src_id: string }>(
    `SELECT i.id AS sid, i.title, i.summary, i.url, i.published_at, i.fetched_at, i.heat_json,
            s.id AS src_id, s.name AS source_name, s.tier, s.role,
            -- 发现层的条目没有预筛记录，标题本身就是作品名，直接拿来当 game_name
            COALESCE(p.game_name, CASE WHEN s.id IN ('steam_discover','bili_discover','taptap-reserve','taptap-hot','taptap-pop') THEN i.title END) AS game_key,
            COALESCE(p.game_name, CASE WHEN s.id IN ('steam_discover','bili_discover','taptap-reserve','taptap-hot','taptap-pop') THEN i.title END) AS game_name,
            p.game_name_alt AS game_alt,
            p.total AS pre_total, p.related AS pre_related
     FROM items i
     JOIN sources s ON s.id = i.source_id
     LEFT JOIN scores sc ON sc.item_id = i.id AND sc.radar = ?
     LEFT JOIN prescreen p ON p.item_id = i.id AND p.radar = ?
     WHERE ${
       ids
         ? idFilter
         : `${opts.redo ? '1 = 1' : 'sc.id IS NULL'} AND i.is_dup = 0
       -- 重点游戏：媒体稿回看 7 天（旧稿没有行动价值），Steam 商店页留 21 天——
       -- 库存里还压着没评的发现层条目，窗口太窄它们永远排不到队。
       AND (
         COALESCE(i.published_at, i.fetched_at) >= ?
         OR (? = 'game' AND s.id = 'steam_discover' AND COALESCE(i.published_at, i.fetched_at) >= ?)
       )
       AND (? = 1 OR (p.id IS NOT NULL AND p.total >= ?) OR (? = 'game' AND s.id IN (${CLUE_ONLY_SOURCES})))
       -- 作品线索只对「重点游戏」有意义：选题雷达要的是能写成稿的事件。
       AND (? = 'game' OR s.id NOT IN (${CLUE_ONLY_SOURCES}))
       -- 选题素材（B站 UP 主视频等）不进重点游戏常规队列：必须在 LIMIT 前排除，
       -- 否则会占满候选名额、挤掉真正的游戏条目；显式 --ids 定向重打不受此限。
       AND (? = 'topic' OR i.topic_only = 0)`
     }
     -- 发现层的条目（Steam 榜单扫到的作品）优先评：它们本来就是「值得谈的标的」的候选，
     -- 分数低只是因为没有文章正文，不该因此排在几百条媒体稿后面。
     ORDER BY CASE WHEN s.id = 'steam_discover' THEN 0 ELSE 1 END,
              COALESCE(i.published_at, i.fetched_at) DESC, COALESCE(p.total, 50) DESC
     LIMIT ?`,
    opts.radar,
    opts.radar,
    ...(ids
      ? ids
      : [
          new Date(Date.now() - Math.max(days, opts.radar === 'game' ? 7 : days) * 86_400_000).toISOString(),
          opts.radar,
          new Date(Date.now() - Math.max(days, 21) * 86_400_000).toISOString(),
          opts.ignorePrescreen ? 1 : 0,
          PRESCREEN_CUTOFF[opts.radar],
          opts.radar,
          opts.radar,
          opts.radar,
        ]),
    ids ? ids.length : Math.max(limit * 4, 600)
  );

  // 规则初筛（标题预筛 + 泛热榜门槛）必须在「截 limit」之前做：
  // 以前 SQL 先 LIMIT 再逐条跳过，结果被必然淘汰的条目每轮占满名额。
  // 现在多取几倍候选，先过规则，再把真正要打的截到 limit。
  const eligible = candidates.filter((r) => {
    if (opts.radar === 'game' && r.src_id === 'steam_discover') return true;
    if (!prefilter(r.title, r.summary).pass) return false;
    if (!passesHotGate(r.src_id, r.pre_total, r.pre_related)) return false;
    return true;
  });
  const rows = ids ? eligible : eligible.slice(0, limit);
  let scored = 0;
  let failed = 0;
  let skipped = candidates.length - eligible.length;

  // 重打不再预删旧分：逐条打分并校验成功后才用单条 UPSERT 原子替换；
  // 超时、失败、限额中断的条目保留原值，未被本轮选中的条目也不受影响。
  if (opts.redo && rows.length) {
    log(`[${opts.radar}] 重打：逐条成功后替换旧分（失败/超时/限额保留原值）`);
  }

  // 逐条串行太慢：一条带推理的模型调用 20–60 秒，60 条要半小时以上。
  // 这里开工位并行，真正的并发上限由 llm.ts 的闸门控制（cfg.concurrency），
  // 工位开多一点只是为了让排队期不留空档。
  let cursor = 0;
  let stop = false;
  const workers = Math.max(1, Math.min(8, llmConfig().concurrency * 2));
  // 涨速（倍数）整轮只算一次；细评证据分第 5 项「涨速」以前从来没被赋值，恒为 0。
  const growth = opts.radar === 'game' ? growthMap() : new Map<number, number>();

  const one = async (row: PendingItem & { sid: number; src_id: string }): Promise<void> => {
    try {
      // 重点游戏雷达：先查 Steam 事实（发售日/上线天数/评价数）再打分。
      // 模型看不到时间，不喂这个它就分不清「首曝」和「两年前的游戏上了个新平台」。
      let facts: string | null = null;
      let gameAppid: number | null = null;
      if (opts.radar === 'game' && row.game_name) {
        const parts: string[] = [];
        // Steam：这游戏上线多久了、有多少人在评（判断时间窗）
        // 以前要求标题里必须出现这个名字才查，结果中文名/英文名对不上时就整条跳过，
        // 看板上既没封面也没状态。现在只要名字像个作品名就查——查不到也只是多一次请求。
        const nameOk = row.game_name.length <= 40 && !/[见报道原文？?]/.test(row.game_name);
        if (nameOk) {
          try {
            // context 让查询能从正文里抠英文名去搜（「杀戮尖塔2」在 Steam 上叫 Slay the Spire 2）
            const ctx = `${row.title} ${row.summary ?? ''}`;
            // 条目链接本身就是 Steam 商店页的（Wholesome 这类策展源专抽商店链接，
            // 也有不少媒体稿直接在正文里贴商店地址），直接拿 appid 查商店页——
            // 跳过名字匹配。反例：《Usagi Shima》在国区商店叫《兔兔岛》，
            // 靠中文 storesearch 永远搜不到英文名，但它自己的 URL 里就写着 3144010。
            const urlAppid =
              /store\.steampowered\.com\/app\/(\d+)/i.exec(`${row.url} ${row.summary ?? ''}`)?.[1] ?? null;
            // 重打分时会重新查一遍 Steam。名字匹配是字面匹配，同一款游戏这次可能就搜不到了
            // （《Stranger Than Heaven》在国区商店叫别的名字），查不到就会把「尚未发售」
            // 写成「Steam 未检索到」，抢跑池立刻把它踢出去。所以先看库里有没有已知 appid，
            // 有就直接按 appid 查，不走名字搜索。
            const known = q<{ steam_appid: string | null }>(
              `SELECT steam_appid FROM games WHERE (name = ? OR name_cn = ?) AND steam_appid IS NOT NULL LIMIT 1`,
              row.game_name,
              row.game_name
            )[0]?.steam_appid;
            const appidHint = urlAppid ?? (known && /^\d+$/.test(known) ? known : null);
            let f = await lookupGame(row.game_name, { context: ctx, appid: appidHint });
            // 中文名在 Steam 上搜不到时，用预筛给的英文原名再试一次
            // （「杀戮尖塔2」在商店里就叫「Slay the Spire 2」，中文名搜是 0 结果）。
            if (!f.appid && row.game_alt && row.game_alt !== row.game_name) {
              const alt = await lookupGame(row.game_alt, { context: ctx, appid: urlAppid });
              if (alt.appid) f = alt;
            }
            if (f.appid) gameAppid = Number(f.appid);
            parts.push(factsLine(f));
            // Steam 官方榜单（愿望单 / 热门即将推出）前 100 名：
            // 国内没人拍、但全球一堆人等着它，这是比「B 站有没有视频」更硬的指标。
            try {
              if (f.appid) parts.push(...hypeSegments(await hypeRank(f.appid)));
            } catch {
              /* 榜单拿不到就算了，不影响主流程 */
            }
          } catch (e) {
            log(`[steam] ${row.game_name} 查询失败：${e instanceof Error ? e.message : String(e)}`);
          }
        }
        // B站：国内到底有没有人在看（判断是不是首曝窗口）
        try {
          const h = await biliHeatFor(row.game_name);
          if (h && h.top.length) parts.push(biliLine(h, row.game_name ?? undefined));
        } catch (e) {
          log(`[bili] ${row.game_name} 查询失败：${e instanceof Error ? e.message : String(e)}`);
        }
        facts = parts.filter(Boolean).join('｜') || null;
        // 重打分/定向重打时，Steam 榜单那一段有可能这次没拿到（接口抽风或被限流）。
        // 已有记录里如果有，就补回来——一个「愿望单第 34 名」往往是抢跑池唯一的准入证据，
        // 不能因为一次网络抖动就把作品从池子里踢出去。
        const prev = q<{ facts: string | null }>(
          `SELECT facts FROM scores WHERE item_id = ? AND radar = 'game'`,
          row.sid
        )[0]?.facts;
        // 这一次全部查空（facts 为空）时也要回退：直接用上一轮的 facts 兜底，
        // 否则重打一次遇到抖动，整条作品的事实与领先进池的证据全没了。
        if (!facts && prev) facts = prev;
        if (facts) {
          if (prev) {
            const prevSteam = prev.split('｜').filter((x) => /Steam 页面为《|Steam 未检索到/.test(x));
            const lostSteam = !/Steam 页面为《/.test(facts) && /Steam 页面为《/.test(prev);
            // 这一轮查不到、上一轮查得到：保留上一轮的 Steam 段，别把作品从池子里踢出去。
            if (lostSteam) {
              facts = facts
                .split('｜')
                .filter((x) => !/Steam 未检索到/.test(x))
                .concat(prevSteam)
                .join('｜');
            }
            // 旧的 Steam 榜单名次不再补回：榜单每天重算，这一轮查不到就代表当前不在榜，
            // 把上一轮的名次贴回来会让掉榜作品继续享受「官方在推」的准入与权重。
          }
        }
      }
      // 发现层的硬拦：已经上线 3 天以上、又几乎是零评价或口碑崩的，不值得花一次细评。
      // Steam 新品列表里一大半是这种「上了没人买」的作品，连卡片都撑不起来，
      // 让它进池只会把抢跑/首发的名额占掉。只在「有证据」时拦，缺数据的不猜。
      if (opts.radar === 'game' && row.src_id === 'steam_discover') {
        const ev = parseEvidence(facts);
        const rv = ev.reviews != null ? ev.reviews : /累计评价数[：:\s]*无/.test(facts ?? '') ? 0 : null;
        const dead =
          ev.ageDays != null && ev.ageDays >= 3 && ((rv != null && rv < 20) || (ev.rate != null && ev.rate < 70));
        if (dead) {
          skipped++;
          return;
        }
      }
      const s = await scoreItem(
        {
          facts,
          storePage: row.src_id === 'steam_discover',
          title: row.title,
          summary: row.summary,
          url: row.url,
          sourceName: row.source_name,
          tier: row.tier,
          role: row.role,
          publishedAt: row.published_at,
          heat: parseHeatJson(row.heat_json),
        },
        opts.radar
      );
      if (!s) {
        failed++;
        return;
      }
      const problems = scoreProblems(s, opts.radar);
      if (problems.length) {
        failed++;
        log(`✗ 评分结果校验失败：${problems.join('；')}`);
        return;
      }
      // 重点游戏的分数不用模型的加权总分，改成「证据分」：
      // 体量/口碑/国内热度/媒体在说/涨速，都是能数出来的东西（见 src/evidence.ts）。
      if (opts.radar === 'game') {
        const ev = parseEvidence(s.facts ?? facts ?? null);
        // 不要拿 0 冒充「没查到评价」：parseEvidence 缺数据返回 undefined，evidenceScore 会按可得项重算权重；
        // 硬塞 0 等于把「体量」一栏判死刑，还会让「0 评价」和「没查到」混为一谈。
        if (gameAppid && growth.has(gameAppid)) ev.growth = growth.get(gameAppid) ?? null;
        const srcN = q<{ n: number }>(
          `SELECT COUNT(DISTINCT i2.source_id) AS n FROM items i2
            WHERE i2.event_id = (SELECT event_id FROM items WHERE id = ?)`,
          row.sid
        )[0]?.n;
        ev.sources = srcN ?? 0;
        (ev as unknown as { facts?: string }).facts = s.facts ?? facts ?? '';
        const evidenceTotal = evidenceScore(ev);
        s.total = evidenceTotal;
        const audit = (s as DetailedItemScore).audit;
        if (audit) {
          const evidence = {
            total: evidenceTotal,
            breakdown: evidenceBreakdown(ev),
            input: { ...ev },
            facts: s.facts ?? facts ?? null,
          };
          audit.evidence = evidence;
          audit.final.total = evidenceTotal;
          audit.basis.evidence = evidence;
        }
      }
      if (!isValidScore(s, opts.radar)) {
        failed++;
        log(`✗ 评分结果校验失败：${scoreProblems(s, opts.radar).join('；')}`);
        return;
      }
      exec(
        `INSERT INTO scores (item_id, radar, total, axes_json, verdict, angle, games_json, against, model, scored_at, facts)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(item_id, radar) DO UPDATE SET
           total=excluded.total, axes_json=excluded.axes_json, verdict=excluded.verdict,
           angle=excluded.angle, games_json=excluded.games_json, against=excluded.against,
           model=excluded.model, scored_at=excluded.scored_at, facts=excluded.facts`,
        row.sid,
        opts.radar,
        s.total,
        serializeScoreAxes(s as DetailedItemScore),
        s.verdict,
        s.angle ?? null,
        s.games ? JSON.stringify(s.games) : null,
        s.against ?? null,
        s.model,
        s.scoredAt,
        s.facts ?? null
      );
      const mark = s.total >= thresholdFor(opts.radar, row.tier) ? '★' : ' ';
      log(`${mark} [${opts.radar}] ${s.total}  ${row.title.slice(0, 44)}`);
      scored++;
    } catch (e) {
      if (e instanceof BudgetExceeded) {
        stop = true;
        return;
      }
      failed++;
      log(`✗ 打分失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const before = { calls: stats.calls, promptTokens: stats.promptTokens, completionTokens: stats.completionTokens };

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (!stop && cursor < rows.length) {
        const row = rows[cursor++];
        await one(row);
      }
    })
  );

  // stats 是全局累计的，直接打印会把上一个雷达的消耗算进来（game 段曾经凭空+638 次）。
  // 这里只报本段增量，日志才对应得上「这一轮花了多少」。
  log(
    `打分完成 [${opts.radar}]：成功 ${scored}，失败 ${failed}，规则预筛跳过 ${skipped}，` +
      `本段调用 ${stats.calls - before.calls} 次，token ${stats.promptTokens - before.promptTokens}+${stats.completionTokens - before.completionTokens}`
  );
  return { scored, failed, skipped };
}

export interface BoardEntry {
  item_id: number;
  radar: Radar;
  total: number;
  verdict: string;
  angle: string | null;
  against: string | null;
  games: string[];
  axes: Array<{ key: string; score: number; why: string }>;
  title: string;
  url: string;
  summary: string | null;
  image: string | null;
  published_at: string | null;
  source_name: string;
  tier: number;
  role: string;
  event_id: number | null;
  /** 外部事实：Steam 评价数/发售日、B站播放量。卡片和日报都靠它撑证据。 */
  facts: string | null;
  rank: number | null;
  event_heat: number | null;
  event_sources: number | null;
  scored_at: string;
  /** 同事件的其它篇数。同一件事被十家媒体写，榜上只该占一行。 */
  also?: number;
  quality?: number;
  /** 重点游戏专用：预筛阶段抽出的规范游戏名（Steam 查询用的就是它）。 */
  game_key?: string | null;
  /** 重点游戏专用：Steam appid（用来拼封面图）。 */
  appid?: number | null;
  /** 重点游戏专用：商店页写的发行商。分池靠它区分大厂自发行与值得去谈的小厂作品。 */
  publishers?: string[];
  /** 重点游戏专用：Steam 商店页里的实机截图（封面不算，实机才算）。 */
  shot?: string | null;
  /** 重点游戏专用：发布阶段。 */
  stage?: string | null;
  /** 重点游戏专用：给人看的一句话状态，如「尚未发售」「首发 1 天」「上线 23 天」「Steam 查不到」。 */
  stage_label?: string | null;
  /** 这条是什么时候被我们抓进来的。「今天新抓到」靠它判断，不能看文章的发布日。 */
  fetched_at?: string | null;
  /** 真实首次采集时间（ISO UTC）：事件取最早成员，游戏取 games.first_at；缺失 null。 */
  first_captured_at?: string | null;
  /** 评分审计：初评/复评各轴与总分、取值依据、提示版本。 */
  initial?: ScoreRound;
  recheck?: ScoreRound | null;
  promptVersion?: string;
  basis?: ScoreBasis;
}

/** 精选：过了门槛的条目，按分数 + 事件热度排。 */
export function board(
  radar: Radar,
  opts: { days?: number; limit?: number; onlyPassing?: boolean; asOf?: number; ignoreWindow?: boolean } = {}
): BoardEntry[] {
  const days = opts.days ?? 3;
  const limit = opts.limit ?? 60;
  const onlyPassing = opts.onlyPassing !== false;
  // 历史回放（`cli.ts replay-digests`）要「站在某天结束时」看榜：
  // 窗口下界、上界、热度窗口和「作品还新鲜」的判断全部以 asOf 为准。
  // 不传 asOf 就是现在，行为与以前完全一致（也不会多加一条上界条件）。
  const replay = opts.asOf != null;
  // 重点游戏池子要按「作品」而不是「稿子」来看：一款明年发售的游戏，
  // 就算我们三个月前才写过一篇，它今天仍然是待谈标的。开启后不看时间窗。
  const ignoreWindow = opts.ignoreWindow === true;
  const asOf = opts.asOf ?? Date.now();
  const asOfIso = new Date(asOf).toISOString();
  // 回放时不能看见「那天之后才抓到的稿子」，所以补一条上界。
  const upper = replay ? 'AND COALESCE(i.published_at, i.fetched_at) <= ?' : '';
  // 窗口子句单独拼：ignoreWindow 时整段退化成 1 = 1，参数也要跟着少传。
  const windowClause = ignoreWindow
    ? '1 = 1'
    : `(COALESCE(i.published_at, i.fetched_at) >= ? ${upper}
         OR (
           ? = 'game' AND EXISTS (
             SELECT 1 FROM games g
             WHERE g.name = COALESCE(ps.game_name, i.title)
               AND (
                 json_extract(g.meta_json, '$.comingSoon') = 1
                 OR (
                   json_extract(g.meta_json, '$.releaseDate') IS NOT NULL
                   AND julianday(?) - julianday(json_extract(g.meta_json, '$.releaseDate')) BETWEEN -400 AND 45
                 )
               )
           )
         ))`;

  const rows = q<Omit<BoardEntry, 'games' | 'axes'> & { axes_json: string; games_json: string | null }>(
    `SELECT i.id AS item_id, sc.radar, sc.total, sc.verdict, sc.angle, sc.against,
            sc.axes_json, sc.games_json, sc.scored_at, sc.facts,
            s.id AS source_id,
         COALESCE(i.title_zh, i.title) AS title, i.url,
            COALESCE(i.summary_zh, i.summary) AS summary,
            i.image, i.published_at, i.fetched_at, i.event_id, i.heat_json,
            s.name AS source_name, s.tier, s.role, ps.game_name AS game_key
     FROM scores sc
     JOIN items i ON i.id = sc.item_id
     JOIN sources s ON s.id = i.source_id
     LEFT JOIN prescreen ps ON ps.item_id = i.id AND ps.radar = sc.radar
     WHERE sc.radar = ?
       -- 选题雷达不收「作品线索」（商店页 / B站发现 / 策展名单）：没有正文可写。
       AND (? = 'game' OR s.id NOT IN (${CLUE_ONLY_SOURCES}))
       -- 窗口：题目类按发布时间；重点游戏除了发布时间，还认「作品本身还新鲜」——
       -- 发售日在未来、或刚发售 45 天内的作品，就算稿子是一个月前的也仍然值得谈。
       AND ${windowClause}
       AND COALESCE(ps.related, '') <> 'off'
       -- 选题素材（B站 UP 主视频等）不进重点游戏队列
       AND (? = 'topic' OR i.topic_only = 0)
     ORDER BY sc.total DESC
     LIMIT ${Math.max(1, Math.min(5000, Math.floor(opts.limit ?? 400)))}`,
    radar,
    radar,
    ...(ignoreWindow
      ? []
      : [new Date(asOf - days * 86_400_000).toISOString(), ...(replay ? [asOfIso] : []), radar, asOfIso]),
    radar
  );

  const heatMap = new Map<number, { heat: number; sources: number }>();
  const eventCaptures =
    radar === 'topic' ? eventFirstCaptured(rows.map((r) => r.event_id)) : new Map<number, string | null>();
  for (const r of q<{ event_id: number; heat: number; sources: number }>(
    `SELECT e.id AS event_id, COUNT(DISTINCT i.source_id) AS sources,
            COUNT(DISTINCT i.source_id) AS heat
     FROM events e JOIN items i ON i.event_id = e.id
     WHERE e.last_at >= ?${replay ? ' AND e.last_at <= ?' : ''} GROUP BY e.id`,
    new Date(asOf - 7 * 86_400_000).toISOString(),
    ...(replay ? [asOfIso] : [])
  )) {
    heatMap.set(r.event_id, { heat: r.heat, sources: r.sources });
  }

  // 同一件事只留一条（分最高的那条），其余记进 also。
  // 否则黄仁勋辞职这种新闻会一次占掉半个榜，把真正不一样的选题挤下去。
  const seenEvent = new Map<number, BoardEntry>();
  const out: BoardEntry[] = [];
  for (const r of rows) {
    const threshold = thresholdFor(radar, r.tier);
    if (onlyPassing && r.total < threshold) continue;
    if (r.event_id) {
      const prev = seenEvent.get(r.event_id);
      if (prev) { prev.also = (prev.also ?? 1) + 1; continue; }
    }
    const h = r.event_id ? heatMap.get(r.event_id) : undefined;
    const { axes_json, games_json, heat_json, ...rest } = r;
    const { axes: parsedAxes, audit: parsedAudit } = parseStoredAxes(axes_json);
    const quality = parsedAxes.find((a) => a.key === 'quality')?.score ?? 0;
    const entry: BoardEntry = {
      ...rest,
      first_captured_at:
        radar === 'topic'
          ? r.event_id != null
            ? eventCaptures.get(Number(r.event_id)) ?? isoUtcOrNull(r.fetched_at)
            : isoUtcOrNull(r.fetched_at)
          : null,
      facts: stripLegacyFacts(rest.facts),
      quality,
      games: games_json ? (JSON.parse(games_json) as string[]) : [],
      axes: parsedAxes,
      rank: heat_json ? (JSON.parse(heat_json) as { rank?: number }).rank ?? null : null,
      event_heat: h?.heat ?? null,
      event_sources: h?.sources ?? null,
      also: 1,
    };
    if (parsedAudit) {
      entry.initial = parsedAudit.initial;
      entry.recheck = parsedAudit.recheck;
      entry.promptVersion = parsedAudit.promptVersion;
      entry.basis = parsedAudit.basis;
    }
    out.push(entry);
    if (r.event_id) seenEvent.set(r.event_id, out[out.length - 1]);
    if (out.length >= limit) break;
  }
  // 重点游戏按「作品」去重：同一款游戏挂两条卡片（84/81 都是《勇者小队全灭了》）对
  // 「要不要打个电话」毫无增量，只会让人以为有两款。留分最高的那条，其余记进 also。
  // 选题不这么做——同一游戏的不同事件是不同选题，那是真实信息。
  if (radar === 'game' && out.length) {
    const seenGame = new Map<string, BoardEntry>();
    const deduped: BoardEntry[] = [];
    for (const e of out) {
      // 归一化再比：模型给的 game_name 可能带书名号/句号（《勇者小队全灭了。》），
      // 而游戏的显示名来自 another_model 的 games[0]，两者差一个「。」就不算同一款。
      const raw = e.game_key || e.games[0] || '';
      const key = raw.replace(/[《》「」『』()（）\s]/g, '').replace(/[。．.！!？?、,，~～]+$/g, '').toLowerCase() || null;
      if (key) {
        const prev = seenGame.get(key);
        if (prev) { prev.also = (prev.also ?? 1) + 1; continue; }
        seenGame.set(key, e);
      }
      deduped.push(e);
    }
    out.length = 0;
    out.push(...deduped);
  }

  // 重点游戏：把 Steam 状态挂上去。分数是「值不值得谈」，状态是「还来不来得及」，
  // 两者都得露出，不然编辑得逐条点开才知道这个标的是不是已经过期了。
  if (radar === 'game' && out.length) {
    // Steam 商店/发现层来的条目没有预筛给的 game_key，只剩 games[0]。
    // 不补齐的话：卡片没名字、池内去重把空 key 当成同一款、大厂/年货名单也匹配不上。
    for (const e of out) if (!e.game_key && e.games?.[0]) e.game_key = e.games[0];
    const names = [...new Set(out.map((e) => e.game_key || e.games[0]).filter((n): n is string => !!n))];
    if (names.length) {
      const gs = q<{ name: string; steam_appid: string | null; meta_json: string | null }>(
        `SELECT name, steam_appid, meta_json FROM games WHERE name IN (${names.map(() => '?').join(',')})`,
        ...names
      );
      const byName = new Map(gs.map((g) => [g.name, g]));
      for (const e of out) {
        const key = e.game_key || e.games[0];
        const g = key ? byName.get(key) : undefined;
        e.appid = g?.steam_appid ? Number(g.steam_appid) : null;
        e.stage_label = stageLabelOf(g) ?? stageFromFacts(e.facts);
        e.shot = firstShot(g?.meta_json);
        e.publishers = publishersOf(g?.meta_json);
      }

      // 同一个 appid 在表里可能有两行：一行是预筛给的短名、一行是商店页全名。
      // 发行商可能只写在其中一行上，按名字取会漏，所以再按 appid 兜一次。
      const needPub = out.filter((e) => e.appid && !e.publishers.length);
      if (needPub.length) {
        const ids = [...new Set(needPub.map((e) => String(e.appid)))];
        const rowsByAppid = q<{ steam_appid: string; meta_json: string | null }>(
          `SELECT steam_appid, meta_json FROM games WHERE steam_appid IN (${ids.map(() => '?').join(',')})`,
          ...ids
        );
        const byAppid = new Map<string, string[]>();
        for (const r of rowsByAppid) {
          const pubs = publishersOf(r.meta_json);
          if (!pubs.length) continue;
          const prev = byAppid.get(r.steam_appid) ?? [];
          byAppid.set(r.steam_appid, [...new Set([...prev, ...pubs])]);
        }
        for (const e of needPub) {
          const pubs = byAppid.get(String(e.appid));
          if (pubs && pubs.length) e.publishers = pubs;
        }
      }
    }
    const captures = gameFirstCapturedFor(
      out.map((e) => ({
        names: [e.game_key || e.games?.[0], ...(e.games ?? [])],
        appid: e.appid,
      }))
    );
    out.forEach((e, i) => {
      e.first_captured_at = captures[i] ?? null;
    });
  }

  return out;
}

/** 单条内容的详细正文抓取（详情页用），懒加载避免浪费 token。 */
export function itemDetail(id: number): Record<string, unknown> | null {
  const row = q<Record<string, unknown>>(
    `SELECT i.*, s.name AS source_name, s.tier, s.role FROM items i JOIN sources s ON s.id=i.source_id WHERE i.id = ?`,
    id
  )[0];
  if (!row) return null;
  const scores = q<Record<string, unknown>>('SELECT * FROM scores WHERE item_id = ?', id);
  const siblings = row.event_id
    ? q<Record<string, unknown>>(
        'SELECT i.id, i.title, i.url, s.name AS source_name, i.published_at FROM items i JOIN sources s ON s.id=i.source_id WHERE i.event_id = ? AND i.id != ?',
        row.event_id as number,
        id
      )
    : [];
  return { item: row, scores, siblings };
}

export function recordRun(kind: string, startedAt: string, statsObj: unknown): void {
  exec('INSERT INTO runs (kind, started_at, finished_at, stats_json) VALUES (?,?,?,?)', kind, startedAt, nowIso(), JSON.stringify(statsObj));
}


/** 商店页第一张实机截图。老记录没存过就没有，不补查——导出阶段不该发网络请求。 */
function firstShot(metaJson: string | null | undefined): string | null {
  if (!metaJson) return null;
  try {
    const m = JSON.parse(metaJson) as { shots?: string[] };
    return Array.isArray(m.shots) && m.shots.length ? m.shots[0] : null;
  } catch {
    return null;
  }
}

/** 商店页发行商。老记录没存过就返回空数组——分池那边会当成「未知」，不做降权。 */
function publishersOf(metaJson: string | null | undefined): string[] {
  if (!metaJson) return [];
  try {
    const m = JSON.parse(metaJson) as { publishers?: unknown };
    return Array.isArray(m.publishers) ? m.publishers.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** 库里没有这条游戏时，从它打分时用的 facts 文本里还原状态。 */
function stageFromFacts(facts: string | null): string | null {
  if (!facts) return null;
  if (/尚未发售/.test(facts)) return '尚未发售';
  const m = /已上线\s*(\d+)\s*天/.exec(facts);
  if (m) {
    const d = Number(m[1]);
    return d <= 14 ? (d <= 0 ? '首发当天' : `首发 ${d} 天`) : `上线 ${d} 天`;
  }
  if (/未检索到/.test(facts)) return 'Steam 查不到';
  return null;
}

/** 把 Steam 库里的状态翻成一句人话。没有 appid 就明说查不到——这本身也是信息。 */
function stageLabelOf(g?: { steam_appid: string | null; meta_json: string | null }): string | null {
  if (!g) return null;
  if (!g.steam_appid) return 'Steam 查不到';
  if (!g.meta_json) return null;
  let meta: { releaseDate?: string | null; comingSoon?: boolean } | null = null;
  try { meta = JSON.parse(g.meta_json); } catch { return null; }
  if (!meta) return null;
  if (meta.comingSoon || !meta.releaseDate) return '尚未发售';
  const t = new Date(meta.releaseDate).getTime();
  if (Number.isNaN(t)) return null;
  const days = Math.floor((Date.now() - t) / 86_400_000);
  if (days <= 0) return '首发当天';
  if (days <= 14) return `首发 ${days} 天`;
  return `上线 ${days} 天`;
}

/**
 * 这些来源的条目是「作品线索」而不是「新闻事件」：
 * - steam_discover：Steam 商店页（标题＝作品名，无正文）
 * - bili_discover：B站发现（标题＝UP 主视频标题，指向的是作品）
 * - igf_finalists / wholesome_presents / dayofthedevs_games：策展名单（一串作品名）
 * 它们只对「重点游戏」有意义；进选题雷达的话模型只能复述简介，评出来的分没有依据。
 */
/**
 * 「作品线索」源：标题本身就是作品名，没有正文，也不是新闻事件。
 * 它们的价值不由文字质量决定，所以不进选题雷达、也不该被预筛的「标题够不够像新闻」卡住。
 * TapTap 三榜加进来是因为：榜单条目只有游戏名 + 一句介绍，
 * 预筛按新闻标准打 45 分以下，结果是「抓到了但从不产出」。
 */
/**
 * 「作品线索」类信源：商店页 / 榜单 / 策展名单。它们没有正文，只用来发现标的，
 * 不能进重点新闻榜（写了也只是一句介绍）。
 *
 * 这类源现在由信源配置里的 `clueOnly: true` 声明（sources.d/*.json），
 * 新增榜单源不用再改代码；steam_discover / bili_discover 是代码里写入的伪信源，
 * 不在配置文件里，所以单独列一份。
 */
const PSEUDO_CLUE_SOURCES = ['steam_discover', 'bili_discover'];
const CLUE_ONLY_SOURCES = [
  ...new Set([...PSEUDO_CLUE_SOURCES, ...loadSourceFile().filter((s) => s.clueOnly).map((s) => s.id)]),
]
  .map((id) => `'${id}'`)
  .join(',');
