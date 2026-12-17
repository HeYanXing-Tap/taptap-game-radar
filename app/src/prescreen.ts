import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT, hasLlm, llmConfig } from './config.ts';
import { chatJson } from './llm.ts';
import { exec, log, nowIso, q } from './db.ts';
import type { Radar } from './types.ts';

const BATCH: Record<Radar, number> = {
  // 作品预筛每条要回「分数 + 相关性 + 作品名」，25 条一批时 JSON 常被输出预算截断，
  // 而截断在旧逻辑里等于「这批 25 款作品这一轮全白筛」。降到 12 条、预算给到 2400。
  game: 12,
  topic: 25,
};
// 12 条一组、2400 预算实测仍偶发截断（会走对半重试，多花一次调用）；
// 给到 3000 让常规批次一次过，只有真异常才触发拆分。
const BATCH_TOKENS: Record<Radar, number> = { topic: 2000, game: 3000 };

/** 相关性分类：off 的内容不进热点榜（地震、案件这类硬社会新闻） */
const RELATED = { KEEP: new Set(['game', 'acg', 'tech', 'society', 'off']) };
const PROMPT_DIR = join(APP_ROOT, 'src', 'prompts');

const PROMPT_FILE: Record<Radar, string> = {
  topic: 'prescreen-topic.md',
  game: 'prescreen-game.md',
};

/** 细评门槛：预筛低于此分数的条目不会进入第二轮。 */
export const PRESCREEN_CUTOFF: Record<Radar, number> = {
  topic: 45,
  game: 45,
};

/**
 * 泛热榜的加严门槛。
 *
 * 微博/抖音那种综合热榜已经停掉了，但百度和 B 站全站热门还是噪声大户：
 * 近 7 天百度热搜过了 45 分线的有 333 条，其中 society 213 条、tech 100 条——
 * 社会新闻和数码资讯对游戏编辑一点用没有，却要逐条跑五轴细评。
 *
 * 所以给这类源单独一道闸：分数要 60 以上（比通用的 45 高），
 * 而且相关性必须落在 game / acg 里。近 7 天实测 333 条降到 29 条。
 */
const HOT_LIST_SOURCES = new Set(['baidu-hot', 'bilibili-ranking']);
const HOT_LIST_CUTOFF = 60;
const HOT_LIST_RELATED = new Set(['game', 'acg']);

/** 泛热榜能不能进细评。非热榜源一律放行（门槛仍在候选 SQL 里）。 */
export function passesHotGate(
  sourceId: string,
  total: number | null | undefined,
  related: string | null | undefined
): boolean {
  if (!HOT_LIST_SOURCES.has(sourceId)) return true;
  if ((total ?? 0) < HOT_LIST_CUTOFF) return false;
  return !!related && HOT_LIST_RELATED.has(related);
}

interface Row {
  id: number;
  title: string;
  summary: string | null;
  source_name: string;
}

interface BatchResp {
  scores?: Array<{ i: number; s: number; why?: string; r?: string; g?: string; ge?: string }>;
}

/**
 * 预筛：先用标题批量粗排，只让过线的进第二轮细评。
 * 这一步是整个成本模型的关键——1000 条内容全部五轴细评，一天要几百万 token；
 * 先粗排能砍掉 85% 左右，且不会漏掉真正重要的东西（标题就够判断「值不值得看」）。
 */
export async function prescreenQueue(
  radar: Radar,
  opts: { days?: number; limit?: number; ids?: number[] } = {}
): Promise<{ screened: number; calls: number; failed: number }> {
  if (!hasLlm()) {
    log(`[预筛/${radar}] 未配置 LLM_API_KEY，跳过`);
    return { screened: 0, calls: 0, failed: 0 };
  }
  const days = opts.days ?? 2;
  const limit = opts.limit ?? 400;

  // --ids 是补数据用的入口：只重跑指定的条目（比如给老记录补 ge 英文名），
  // 不按时间窗和「有没有筛过」过滤，所以能反复对同一批跑。
  const ids = (opts.ids ?? []).filter((n) => Number.isInteger(n) && n > 0);
  const rows = ids.length
    ? q<Row>(
        `SELECT i.id, i.title, i.summary, s.name AS source_name
         FROM items i JOIN sources s ON s.id = i.source_id
         WHERE i.id IN (${ids.map(() => '?').join(',')})
         ORDER BY i.id`,
        ...ids
      )
    : q<Row>(
        `SELECT i.id, i.title, i.summary, s.name AS source_name
         FROM items i
         JOIN sources s ON s.id = i.source_id
         LEFT JOIN prescreen p ON p.item_id = i.id AND p.radar = ?
         LEFT JOIN scores sc ON sc.item_id = i.id AND sc.radar = ?
         WHERE (p.id IS NULL OR p.related IS NULL) AND i.is_dup = 0
           -- 已经打过分的条目不再预筛：白筛一遍（12-16 实测 400 条里 126 条是旧分）。
           AND sc.id IS NULL
           AND COALESCE(i.published_at, i.fetched_at) >= ?
         ORDER BY COALESCE(i.published_at, i.fetched_at) DESC
         LIMIT ?`,
        radar,
        radar,
        // 以前这里还有第三个 radar 参数用于「game_name 为空则重筛」，但预筛模型不一定给得出游戏名，
        // 这些行每轮都会被重新选中、重复烧调用。现在只筛真正没筛过的行。
        new Date(Date.now() - days * 86_400_000).toISOString(),
        limit
      );

  if (!rows.length) {
    log(`[预筛/${radar}] 没有待筛条目`);
    return { screened: 0, calls: 0, failed: 0 };
  }

  const system = readFileSync(join(PROMPT_DIR, PROMPT_FILE[radar]), 'utf8') + '\n\n' + readFileSync(join(PROMPT_DIR, 'voice.md'), 'utf8');
  let screened = 0;
  let calls = 0;
  let failed = 0;

  /**
   * 跑一小批。返回入库条数；返回的不是合法 JSON（多半是输出被截断）就抛错，
   * 交给外层决定要不要对半拆开重试——漏筛一批等于 12–25 条内容晚一天见人。
   */
  const runBatch = async (batch: Row[]): Promise<number> => {
    const lines = batch.map((r, idx) => {
      const sum = (r.summary ?? '').replace(/\s+/g, ' ').slice(0, 110);
      return `${idx + 1}. [${r.source_name}] ${r.title}${sum ? ` —— ${sum}` : ''}`;
    });
    const resp = await chatJson<BatchResp>(lines.join('\n'), {
      system,
      temperature: 0.1,
      maxTokens: BATCH_TOKENS[radar],
      // 粗排一次要跑几十批，用便宜模型能省一个数量级
      model: llmConfig().cheapModel || undefined,
    });
    calls++;
    if (!resp?.scores?.length) throw new Error('返回不是合法 JSON，或 scores 为空');
    {
      let applied = 0;
      for (const s of resp.scores) {
        const idx = Number(s.i) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length) continue;
        const total = Math.max(0, Math.min(100, Math.round(Number(s.s))));
        if (!Number.isFinite(total)) continue;
        const g = s.g ? String(s.g).replace(/[《》]/g, '').trim().slice(0, 80) : null;
        const ge = s.ge ? String(s.ge).replace(/[《》]/g, '').trim().slice(0, 80) : null;
        exec(
          `INSERT INTO prescreen (item_id, radar, total, why, model, created_at, related, game_name, game_name_alt)
           VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(item_id, radar) DO UPDATE SET total=excluded.total, why=excluded.why,
             created_at=excluded.created_at, related=excluded.related,
             game_name=COALESCE(excluded.game_name, prescreen.game_name),
             game_name_alt=COALESCE(excluded.game_name_alt, prescreen.game_name_alt)`,
          batch[idx].id,
          radar,
          total,
          String(s.why ?? '').slice(0, 60),
          'prescreen',
          nowIso(),
          RELATED.KEEP.has(String(s.r ?? '')) ? String(s.r) : 'game',
          g,
          ge
        );
        applied++;
      }
      return applied;
    }
  };

  const size = BATCH[radar];
  for (let start = 0; start < rows.length; start += size) {
    const batch = rows.slice(start, start + size);
    try {
      screened += await runBatch(batch);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (batch.length <= 1) {
        failed++;
        log(`[预筛/${radar}] 批次失败（1 条）：${msg}`);
        continue;
      }
      // 整批挂掉通常就是输出被截断。对半拆开再试一次，比让这批作品干等一轮划算。
      log(`[预筛/${radar}] 批次失败（${batch.length} 条）：${msg}；对半重试`);
      const mid = Math.ceil(batch.length / 2);
      for (const half of [batch.slice(0, mid), batch.slice(mid)]) {
        try {
          screened += await runBatch(half);
        } catch (e2) {
          failed++;
          log(
            `[预筛/${radar}] 拆分后仍失败（${half.length} 条）：${e2 instanceof Error ? e2.message : String(e2)}`
          );
        }
      }
    }
  }

  const passed = q<{ n: number }>(
    'SELECT COUNT(*) AS n FROM prescreen WHERE radar = ? AND total >= ?',
    radar,
    PRESCREEN_CUTOFF[radar]
  )[0]?.n ?? 0;
  log(
    `[预筛/${radar}] 筛 ${screened}/${rows.length} 条，${calls} 次调用，失败 ${failed} 批；过线（≥${PRESCREEN_CUTOFF[radar]}）累计 ${passed} 条待细评`
  );
  return { screened, calls, failed };
}
