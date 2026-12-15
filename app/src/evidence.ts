/**
 * 重点游戏的「证据分」。
 *
 * 为什么不用五轴加权：五轴里 quality/category/business/momentum/landing 有大量主观判断，
 * 结果就是「只有一张 Steam 商店页、0 评价」的作品也能靠「小体量、好谈、好过审」拿到 64 分。
 * 编辑要的是「值不值得打电话」——那就只该看能数出来的东西：
 *
 *   体量 35（Steam 评价数，对数刻度）
 * + 口碑 15（好评率，低于 70% 直接 0）
 * + 国内热度 20（B站头部视频合计播放，对数刻度）
 * + 媒体报道 15（有几家在写，最多 3 家算满）
 * + 涨速 15（7 天评价数增幅，没有历史快照时按 0 计且不惩罚）
 * = 100
 *
 * 涨速是唯一能体现「早」的指标，但它需要 7 天以上的每日快照才有值，
 * 所以现阶段（快照刚建）多数条目的涨速项是 0，分数主要由前四项决定。
 */

export interface Evidence {
  reviews?: number | null;
  /** 好评率，0–100 */
  rate?: number | null;
  /** B站头部 5 条视频合计播放，单位万 */
  plays?: number | null;
  /** 有几家媒体/社区在说 */
  sources?: number | null;
  /** 7 天评价数增幅倍数：1 = 没涨，1.5 = 涨了 50%。没数据传 null */
  growth?: number | null;
  /** 已上线天数。未发售传 null。用来压掉「老作品被重新提起」 */
  ageDays?: number | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? '').replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const clamp = (v: number, lo = 0, hi = 1): number => (v < lo ? lo : v > hi ? hi : v);

/** 从 facts 文本里抠出可数的证据。facts 是我们自己拼的，格式稳定。 */
/**
 * 旧口径的 B 站事实串：`B站站内搜索：头部 5 条视频合计 52.1 万播放`。
 * 那是「头部 5 条合计」的历史累积，既会被音乐/新闻撞词（Legend Dary 匹配到一首歌），
 * 又拿三年积累冒充当下热度。现在只有「近 14 天 N 条 + 播放中位数」才算数。
 *
 * 这个函数用于**展示前的最后一道兜底**：窗口里某款游戏的最新稿已经把分数重打了，
 * 但 board 展示的可能是这款游戏更早那条打分记录，那个 facts 里还留着旧串。
 * 与其让编辑在抽屉里看到一串莫名其妙的播放量，不如直接不显示。
 */
export function stripLegacyFacts(facts?: string | null): string | null {
  if (!facts) return facts ?? null;
  if (!/B站站内搜索：头部/.test(facts)) return facts;
  const kept = facts.split('｜').filter((p) => !/B站站内搜索：头部/.test(p));
  return kept.length ? kept.join('｜') : null;
}

export function parseEvidence(facts?: string | null): Evidence {
  const t = String(facts ?? '');
  const out: Evidence = {};
  // 「累计评价数：无（可能刚上架或无人评价）」= Steam 没公开（评价数在阈值以下），
  // 这跟「0 条评价」不是一回事，当未知处理，别让它把体量项算成 0 分。
  const rv = t.match(/累计评价数[：:\s]*([\d,]+)/);
  if (rv) out.reviews = Number(rv[1].replace(/,/g, ''));
  else {
    // 退一步读好评率后面括注的评价条数：「好评率约 100%（7 条评价）」
    const cnt = t.match(/好评率约?[^（(]*[（(]\s*([\d,]+)\s*条评价/);
    if (cnt) out.reviews = Number(cnt[1].replace(/,/g, ''));
  }
  const rt = t.match(/好评率(?:约)?[：:\s]*([\d.]+)\s*%/);
  if (rt) out.rate = Number(rt[1]);
  // 只认「近 N 天播放中位数」。老 facts 的「头部 5 条合计 X 万播放」是**历史累积播放**，
  // 一条三年前的爆款就能让它虚高（黑神话：钟馗 4646.9 万 → 实际近月中位数 0.5 万），
  // 拿它当中位数等于让老视频冒充当下热度，所以这类旧串一律不采信，等 refresh 刷成新口径。
  const md = t.match(/播放中位数\s*([\d.]+)\s*万/);
  if (md) out.plays = Number(md[1]);
  const ag = t.match(/已上线\s*(\d+)\s*天/);
  if (ag) out.ageDays = Number(ag[1]);
  return out;
}

/**
 * 证据 → 0–100 分。纯函数，便于单测与重算。
 *
 * 关键处理：**缺失项不计入分母**。涨速要满 7 天快照才有值，在那之前如果按满分 100 算，
 * 每条都会凭空少 15 分，黑马池看起来全是 14–27 分的「低质作品」——这是我们没数据，
 * 不是作品差。所以只把「这次真有的指标」按权重重归一化回 100 分制。
 * 上限 1.25 倍：防止只有一项指标时被放大成满分（那是另一种失真）。
 */
export function evidenceScore(ev: Evidence): number {
  const rvRaw = num(ev.reviews);
  const reviews = rvRaw ?? 0;
  const volume = 35 * clamp((Math.log10(Math.max(reviews, 1)) - Math.log10(20)) / (Math.log10(50000) - Math.log10(20)));

  const rate = num(ev.rate);
  let word = 7.5; // 没有好评率数据时给中位，不奖不罚
  if (rate != null) word = rate < 70 ? 0 : rate >= 95 ? 15 : 15 * ((rate - 70) / 25);

  const playsRaw = num(ev.plays);
  const plays = playsRaw ?? 0;
  const bili = 20 * clamp((Math.log10(plays + 0.1) - Math.log10(5)) / (Math.log10(500) - Math.log10(5)));

  const srcRaw = num(ev.sources);
  const src = srcRaw ?? 0;
  const media = (Math.min(src, 3) / 3) * 15;

  const g = num(ev.growth);
  const grow = g == null || g <= 1 ? 0 : 15 * clamp((g - 1) / 0.5);

  const parts = [
    { max: 35, has: rvRaw != null, v: volume },
    // 好评率缺失时 word=7.5（中位）：必须把这项的满分算进分母，否则这个「不奖不罚」的中位
    // 会平白多出 7.5 分并随可用项重归一化放大（无 rate 的条目曾被白送 7.5）。
    { max: 15, has: true, v: word },
    { max: 20, has: playsRaw != null, v: bili },
    { max: 15, has: srcRaw != null, v: media },
    { max: 15, has: g != null, v: grow },
  ];
  const availMax = parts.filter((p) => p.has).reduce((a, p) => a + p.max, 0) || 100;
  const sum = parts.reduce((a, p) => a + p.v, 0);
  const scale = Math.min(1.25, Math.max(1, 100 / availMax));
  const raw = sum * scale;

  // 老作品被「重新提起」不该算发现：上线一年以上压到 30，半年以上压到 45。
  const age = num(ev.ageDays);
  let capped = age == null ? raw : age > 400 ? Math.min(raw, 30) : age > 180 ? Math.min(raw, 45) : raw;
  // Steam 查不到 + 国内百万级播放：基本是老牌大作/大厂项目（GTA6 这种），
  // 不是「还没人发现的小体量作品」，不该靠热度顶到榜首。
  if (!num(ev.reviews) && (num(ev.plays) ?? 0) >= 100) capped = Math.min(capped, 30);
  // 已经是主流大作（评价两万以上）的，热度再高也不是「发掘」——引进窗口早就过了。
  if (reviews > 50000) capped = Math.min(capped, 45);
  else if (reviews > 20000) capped = Math.min(capped, 55);
  return Math.round(capped);
}

/** 拆项，给页面/日报解释「这个分是怎么来的」。 */
export function evidenceBreakdown(ev: Evidence): { key: string; label: string; value: number; max: number }[] {
  const reviews = num(ev.reviews) ?? 0;
  const volume = 35 * clamp((Math.log10(Math.max(reviews, 1)) - Math.log10(20)) / (Math.log10(50000) - Math.log10(20)));
  const rate = num(ev.rate);
  const word = rate == null ? 7.5 : rate < 70 ? 0 : rate >= 95 ? 15 : 15 * ((rate - 70) / 25);
  const plays = num(ev.plays) ?? 0;
  const bili = 20 * clamp((Math.log10(plays + 0.1) - Math.log10(5)) / (Math.log10(500) - Math.log10(5)));
  const src = num(ev.sources) ?? 0;
  const media = (Math.min(src, 3) / 3) * 15;
  const g = num(ev.growth);
  const grow = g == null || g <= 1 ? 0 : 15 * clamp((g - 1) / 0.5);
  return [
    { key: 'volume', label: '体量', value: Math.round(volume), max: 35 },
    { key: 'word', label: '口碑', value: Math.round(word), max: 15 },
    { key: 'bili', label: '国内热度', value: Math.round(bili), max: 20 },
    { key: 'media', label: '媒体在说', value: Math.round(media), max: 15 },
    { key: 'grow', label: '涨速', value: Math.round(grow), max: 15 },
  ];
}
