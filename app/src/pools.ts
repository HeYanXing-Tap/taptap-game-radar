/**
 * 重点游戏的分池。
 *
 * 为什么要分池：以前是一张榜、按一个分数排，结果「还没发售的抢跑标的」和
 * 「上线两个月正在起量的黑马」在同一个池子里比大小——这两件事压根不是同一种判断。
 * 编辑部早上要做的事有三类：
 *
 *   1. 抢跑（upcoming）：还没上线/只有 Demo。价值不在评价数（还没有），而在
 *      「国内有没有人在聊」「有没有策展/垂媒背书」。窗口最早，动作是去要 build。
 *   2. 首发（launch）：上线 0–14 天（含首发当天）。看首周口碑与日增评价——卖得动没动，数据会说话。
 *      第 8 天起按天扣分，保证首周新作优先排在前排，不和「上了三周才起量」的混排。
 *   3. 黑马（surge）：上线 15–180 天、评价还没爆。必须有「近期起量」的硬信号
 *      （评价涨速，或 B 站近 14 天新视频），宁缺毋滥——老口碑不等于黑马。
 *
 * 名额是固定的（每天各取 Top N，见 config.GAME_POOLS），不按分数门槛卡。
 * 门槛会随分数整体水位漂移，名额不会：每天六条抢跑、八条首发、六条黑马，
 * 编辑扫一眼就知道今天有没有货，不用猜「为什么今天一条都没有」。
 */

import { FRESH_BLOCK_CREATORS, FRESH_MIN_SCORE, GAME_BLOCK_NAMES, GAME_HARD, GAME_POOLS, isAnnualFranchise, isBlockedPublisher, isMajorPublisher } from './config.ts';
import { foldTrad } from './db.ts';
import { parseEvidence } from './evidence.ts';
import type { BoardEntry } from './pipeline.ts';

export type PoolStage = 'upcoming' | 'launch' | 'surge' | 'fresh';

export interface PooledEntry extends BoardEntry {
  /** 三池之一。 */
  stage?: PoolStage;
  /** 池内名次分（0–100），和榜上的 total 不是一回事。 */
  stage_score?: number;
  /** 一句话说明它凭什么进这个池。 */
  pool_why?: string;
  /** 海外大厂（只降权不硬拦）。前端「隐藏大厂」按这个字段过滤，四池口径一致。 */
  is_major?: boolean;
}

const clamp = (v: number, lo = 0, hi = 1): number => (v < lo ? lo : v > hi ? hi : v);

/** 对数刻度：把 0.1 万–100 万播放压到 0–1。 */
function logNorm(value: number, lo: number, hi: number): number {
  const v = Math.max(value, 0);
  if (v <= lo) return 0;
  return clamp((Math.log10(v) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo)));
}

/** 从 facts 里读 B 站「近 N 天」相关视频条数。老口径（头部 N 条合计）不认。 */
function biliVids(facts: string): number {
  const a = /近\s*\d+\s*天\s*(\d+)\s*条相关视频/.exec(facts);
  return a ? Number(a[1]) : 0;
}

/** 从 facts 里读 Steam 官方榜单名次（hot wishlist / popular coming soon 前 100）。 */
function hypeOf(facts: string): { wish: number | null; coming: number | null } {
  const w = /Steam 愿望单第 (\d+) 名/.exec(facts);
  const c = /Steam 热门即将推出第 (\d+) 名/.exec(facts);
  return { wish: w ? Number(w[1]) : null, coming: c ? Number(c[1]) : null };
}

/** 策展/垂媒背书：光有商店页不算。 */
function hasBacking(e: BoardEntry): boolean {
  return /策展|IGF|Wholesome|入围|获奖/i.test(e.source_name || '');
}

/**
 * 上线天数只认 facts（打分那一刻写进速览的外部事实）。
 *
 * 这里踩过一次坑：以前先读 stage_label，而 stage_label 是池逻辑现算的、
 * facts 是几天前打分时写下的——于是《Queen's Domain》用「今天上线 33 天」的状态
 * 进了黑马池，分数却来自它「Steam 未检索到、尚未发售」的旧 facts，证据分只有 6。
 * 数据和分数必须来自同一个时刻：facts 里没有年龄，就当它是「新出现的作品」进抢跑，
 * 宁可让编辑部自己去要 build，也不要凭空发一个 6 分的黑马。
 */
function ageOf(e: BoardEntry): number | null {
  const ev = parseEvidence(e.facts);
  return ev.ageDays ?? null;
}

/**
 * 缺项归一化：只把「这次真有数据的指标」按权重重算，回到 100 分制。
 * 否则涨速没快照时黑马池每条都凭空少 50 分，看起来像「这游戏很差」——
 * 其实是我们没数据。cap 1.6 是为了防止只剩一项指标时被放大成满分。
 */
function poolScore(parts: { w: number; v: number; has: boolean }[], cap = 1.6): number {
  const avail = parts.filter((p) => p.has).reduce((a, p) => a + p.w, 0) || 100;
  const sum = parts.reduce((a, p) => a + (p.has ? p.w * p.v : 0), 0);
  return sum * Math.min(cap, 100 / avail);
}

export interface PoolInput {
  /** appid → 7 天评价增幅倍数（1.3 = 涨 30%）。没有快照时为空。 */
  growth?: Map<number, number>;
  /**
   * appid → Steam 官方榜单名次。导出时一次拉全表传进来，
   * 比逐条回读 facts 准（facts 是打分那一刻的快照，名次会变）。
   */
  hype?: Map<string, { wish: number | null; coming: number | null }>;
}

/**
 * 分类 + 打分。硬过滤先行（不合格直接返回 null），再按池算分。
 * 返回 null 的条目仍会留在「全部候选」里，只是不进三池。
 */
// AI 判语里已经把话说死的（「不进入选品队列」「不在引进射程内」），不该再占池子名额。
// 只认明确的否定结论，避免误伤「优先级低」这种留有余地的说法。
const AI_EXCLUDE = /不进入(?:重点|选品)?队列|不进(?:重点|选品)?池|不在.{0,12}(?:引进|选品)?(?:射程|能力边界)内|不(?:建议|适合)(?:引进|跟进|入池)/;

export function poolOf(e: PooledEntry, input: PoolInput = {}): PooledEntry | null {
  // 判语说不进队列的，连「未发售/首发」都不进——否则会出现「文案说不进，分池排第 2」。
  if (e.verdict && AI_EXCLUDE.test(e.verdict)) return null;
  const labelText = `${e.game_key || ''} ${e.games?.[0] || ''} ${e.title || ''}`;
  // 年货换皮：每年一作的体育/竞速/舞蹈授权作，不是「发掘」对象。
  // 不按发行商拦——大厂的全新 IP 仍然要进来。
  if (isAnnualFranchise(labelText)) return null;
  // 大 IP 白名单：这些作品不需要我们去「发掘」——自有人发行、也轮不到我们谈。
  // 名单在 config.GAME_BLOCK_NAMES（可用环境变量覆盖）。以前这张表定义了却没人调用，
  // 于是《上古卷轴6》进了抢跑池第 4 名。
  if (GAME_BLOCK_NAMES.some((x) => labelText.toLowerCase().includes(x.toLowerCase()))) return null;
  // 国内巨头自研自发：这类作品压根不存在「外放代理」的可能，进池只是占名额。
  // 只放极少数（腾讯/网易/米哈游），名单见 config.GAME_BLOCK_PUBLISHERS。
  if (isBlockedPublisher(e.publishers)) return null;

  // 无名条目不许进池：既没有 game_key 也没有 games[0]，连它是哪个标的都说不清。
  // 以前这类条目 game_key 为 null，normName 归一到空串，池内去重还会把两款不同游戏并成一条。
  if (!e.game_key && !(e.games && e.games[0])) return null;

  const ev = parseEvidence(e.facts);
  const facts = String(e.facts ?? '');
  const reviewsKnown = ev.reviews != null;
  const reviews = ev.reviews ?? 0;
  const rate = ev.rate ?? null;
  const median = ev.plays ?? 0;
  const vids = biliVids(facts);
  // 单条最高播放（万）。首爆期往往只有一两条视频，不能只看中位数：
  // 一条 30 万+ 的播放，跟几条没人看的视频堆出来的中位数完全不是一回事。
  const topPlay = Number(/最高《.*》\s*([\d.]+)\s*万播放/.exec(facts)?.[1] ?? 0);
  const soloHot = topPlay >= 30;
  // 排名打分时的热度值：单条爆款时把最高播放也算进来（否则中位数会把热度打成 0）
  const heat = soloHot ? Math.max(median, topPlay) : median;
  const sources = e.event_sources ?? 0;
  const age = ageOf(e);
  // 商店页没写发售日 ≠ 尚未发售：未知日期要单独标出来，不能混进抢跑池。
  const dateUnknown = /发售日期未知/.test(facts);
  const upcoming = age == null;
  // 徽标必须跟着「最新事实」走。stage_label 是抓取那天由商店页状态写死的，
  // 而 facts 里的年龄是打分时重新读到的——不刷新就会出现「事实写上线 9 天、徽标还停在尚未发售」。
  if (age !== null && age >= 0) e.stage_label = age <= 14 ? `首发 ${age} 天` : `上线 ${age} 天`;
  else if (dateUnknown) e.stage_label = '发售日期未知';
  else if (/尚未发售（页面显示即将推出）/.test(facts)) e.stage_label = '尚未发售';

  // --- 全局硬过滤：这三类不进入任何池 ---
  if (!upcoming && age !== null && age > GAME_HARD.maxAgeDays) return null;
  if (reviews > GAME_HARD.maxReviews) return null;
  if (rate !== null && reviews >= GAME_HARD.minReviewsForRate && rate < GAME_HARD.minRate) return null;

  const bili = logNorm(heat, 0.5, 100);
  const media = clamp(sources / 3);
  const rateNorm = rate == null ? 0.5 : clamp((rate - 60) / 35);

  if (upcoming) {
    // 「Steam 查不到」不等于「还没发售」。
    // Baby Steps 在国区商店叫《一步一脚印》，按英文名搜是 0 条，于是被当成未发售，
    // 在抢跑池霸榜一个多月——实际它已经上线 436 天。Prší 更直接：它根本不是 Steam 游戏，
    // B 站那 5.3 万「播放」是别人标题里的 PR 剪辑。
    // 所以抢跑池只收「Steam 页面明确标着即将推出」的作品；查不到 appid 的留在候选池观察。
    const steamKnown = /Steam 页面为《/.test(facts);
    const steComing = !dateUnknown && /尚未发售（页面显示即将推出）/.test(facts);
    if (!steamKnown || !steComing) return null;
    // 抢跑：还没有评价，只能看「国内有没有人在聊」。
    // 光有「B 站有 N 条」不算——搜索只取前 5 条，条数很容易撞满，得看中位数。
    // 门槛就一条：B 站近 14 天播放中位数 ≥1 万。
    // 以前还要求「≥2 家媒体在说或有策展背书」，但 event_sources 对没有事件的条目恒为空，
    // 实际只剩 IGF/Wholesome 背书一条路——2026-12-03 那天硬是筛成 0 条，
    // 而《叫魂》《全军出鸡》这些正中编辑部 Slack 标杆的作品就卡在这里。
    // 三条并列的准入路，满足任一条即可进抢跑：
    //   主路：国内真有人在聊（中位数 ≥1 万，且至少 2 条，防单条撞词）
    //        或首爆期的一条爆款（最高单条播放 ≥30 万，标题/作者要跟游戏名对得上才会进事实）
    //   窄口：国内还没热，但垂媒/策展在推，且社区至少 3 条（允许中位数不到 1 万）
    //   硬指标：命中 Steam 官方「热门愿望单 / 热门即将推出」前 100——哪怕国内一条视频都没有
    // 只要这次传了当前全量榜单（hype），它就是权威口径：查不到 = 当前不在榜。
    // 只有完全没传（历史回放）才允许读 facts 里的旧名次。
    const hypeProvided = input.hype != null;
    const hype =
      (e.appid != null ? input.hype?.get(String(e.appid)) : undefined) ??
      (hypeProvided ? { wish: null, coming: null } : hypeOf(facts));
    const hypeBest = Math.min(hype.wish ?? 999, hype.coming ?? 999);
    const hasHype = hypeBest <= 100;
    const vertical = ['media', 'overseas'].includes(String(e.role || ''));
    const curated = hasBacking(e) || vertical;
    const mainOk = (median >= 1 && vids >= 2) || soloHot;
    const narrowOk = vids >= 3 && curated;
    if (!mainOk && !narrowOk && !hasHype) return null;
    // facts 里没有发售日 ≠ 还没上线：也可能是打分时 Steam 没查到（Queen's Domain 那种），
    // 而 games 表今天已经同步到「上线 N 天」。这种「实际已发售、只是分数过期」的作品
    // 不该占抢跑名额——抢跑要的是真的还没上市、我们去要 build 的标的。
    if (/(?:上线|首发)\s*\d+\s*天/.test(e.stage_label || '')) return null;
    // 但国内热度已经上百万的，是 GTA6 这种不需要我们的东西（大厂自发行/第一方独占），
    // 抢跑池要的是「还没人发现、我们有机会去谈」的作品。
    if (heat >= 100) return null;
    // Steam 榜单名次越高权重越大：#1 → 1.0，#100 → 0.01
    const hypeNorm = hasHype ? clamp(1 - (hypeBest - 1) / 100) : 0;
    const score = poolScore([
      { w: 40, v: bili, has: heat > 0 },
      { w: 30, v: hypeNorm, has: hasHype },
      { w: 30, v: curated ? 1 : media, has: curated || sources > 0 },
    ]);
    // 海外大厂不拦、只降权：它们确实在榜上，但「自有人发行」，多半轮不到我们去谈；
    // 乘 0.8 让常规大作退到后排，真正的破圈作（比如大厂旗下但体量合适的中小作品）仍能进池。
    const major = isMajorPublisher(e.publishers);
    const finalScore = major ? score * 0.8 : score;
    const bits: string[] = [];
    if (hype.wish) bits.push(`Steam 愿望单第 ${hype.wish} 名`);
    if (hype.coming) bits.push(`Steam 热门即将推出第 ${hype.coming} 名`);
    if (median >= 0.5) bits.push(`B站中位数 ${median} 万播放`);
    else if (soloHot) bits.push(`B站最高单条 ${topPlay} 万播放`);
    else if (vids > 0) bits.push(`B站 ${vids} 条相关`);
    if (hasBacking(e)) bits.push('策展/垂媒背书');
    else if (vertical) bits.push(`${e.source_name} 在报`);
    else if (sources > 0) bits.push(`${sources} 家媒体在说`);
    if (major) bits.push('大厂');
    // 名次写进 facts：卡片详情抽屉、日报、周报都直接读 facts，不必再各自查一次榜
    const withHype = [facts, ...bits.filter((b) => b.startsWith('Steam '))].filter(Boolean).join('｜');
    return {
      ...e,
      facts: withHype,
      stage: 'upcoming',
      stage_score: Math.round(finalScore),
      pool_why: bits.join('；') || '未发售',
      is_major: major,
    };
  }

  const a = age ?? 0;
  const major = isMajorPublisher(e.publishers);
  if (a >= 0 && a <= 14) {
    // 没有评价数就没法判断卖得动不动，别用 0 假装「零评价」。
    if (!reviewsKnown) return null;
    // 首发池的底线：要么 Steam 上有 30 条以上评价（说明真有人买），
    // 要么 B 站中位数过 2 万（说明国内已经有人在看）。
    // 两个都没有的，就是「上了但没人发现」，塞进首发池只会占掉名额。
    if (reviews < 30 && median < 2 && !soloHot) return null;
    // 首发：卖得动没动看日增评价。上限 200/天：500 会把正常首发压到 40 分，
    // 200 既能让日增几百的爆款拿满分，也不至于把「日增 80」的普通新作压成不及格。
    const daily = reviews / Math.max(a, 1);
    const dailyNorm = logNorm(daily, 0.5, 200);
    const score = poolScore([
      { w: 30, v: rateNorm, has: rate != null },
      { w: 35, v: dailyNorm, has: reviewsKnown },
      { w: 20, v: bili, has: ev.plays != null },
      { w: 15, v: media, has: true },
    ]);
    // 新鲜度衰减：首周（1–7 天）不扣，第 8 天起每天 -2。
    // 不加这一条，上线 20 多天的作品靠累计评价把日增压上去，反而把首周新作挤到后排。
    const decay = a > 7 ? (a - 7) * 2 : 0;
    const finalScore = Math.max(0, score - decay);
    const bits = [`首发 ${a} 天`, `评价 ${reviewsKnown ? reviews : '未知'}`];
    if (rate !== null) bits.push(`好评 ${rate}%`);
    bits.push(`日增 ${daily.toFixed(0)}`);
    if (decay) bits.push(`新鲜度 -${decay}`);
    if (major) bits.push('大厂');
    return { ...e, stage: 'launch', stage_score: Math.round(finalScore), pool_why: bits.join('；'), is_major: major };
  }

  if (a >= 15 && a <= 180 && reviews <= GAME_HARD.surgeMaxReviews) {
    const g = e.appid ? input.growth?.get(e.appid) ?? null : null;
    const growNorm = g == null ? 0 : clamp((g - 1) / 0.5);
    // 没有快照时不能把涨速当 0 分算——那是「我们没数据」，不是「它没涨」。
    // 缺项直接不计入分母；涨速缺席时可用权重正好 50，严格归一回 100 分制（×2），
    // 这样「口碑不错、国内刚起量」的黑马是 50–85 分，而不是被压成 6–27 分看着像垃圾。
    // 有涨速：按「涨得多快」排（涨速占一半权重）。
    // 没有涨速（快照还没攒够 7 天）：不能只看口碑和 B 站——那样 300 条评价的小品
    // 和 1.5 万条评价的爆款会打成一样的分。改用完整画像：体量 40 / 口碑 25 / 热度 25 / 媒体 10，
    // 严格归一回 100 分制，落在 50–85 区间，看着才像「值得跟进」而不是「这游戏很差」。
    const volumeNorm = logNorm(reviews, 20, 20000);
    const score =
      g != null
        ? poolScore(
            [
              { w: 50, v: growNorm, has: true },
              { w: 20, v: rateNorm, has: rate != null },
              { w: 20, v: bili, has: ev.plays != null },
              { w: 10, v: media, has: true },
            ],
            1.6
          )
        : poolScore(
            [
              { w: 40, v: volumeNorm, has: reviewsKnown },
              { w: 25, v: rateNorm, has: rate != null },
              { w: 25, v: bili, has: ev.plays != null },
              { w: 10, v: media, has: true },
            ],
            Number.POSITIVE_INFINITY
          );
    // 准入只看「近期起量」，不再放水：
    //   a) 评价涨速 ≥1.15（7 天优先，快照不足 3 天时用 3 天涨速补）；或
    //   b) B 站中位数 ≥0.5 万且 ≥2 条（国内刚开始有人拍）。
    // 以前还有一条「有 1 家媒体写 + 好评 ≥85%」的兜底，结果黑马池里全是
    // 「口碑不错但早就凉了」的老游戏——黑马的重点是「正在涨」，不是「曾经好」。
    // 单看 vids 没意义——搜索只取前 5 条，条数容易撞满，所以仍要求中位数。
    const admitted = (g != null && g >= 1.15) || (median >= 0.5 && vids >= 2) || soloHot;
    const bits = [`上线 ${a} 天`, `评价 ${reviewsKnown ? reviews : '未知'}`];
    if (g != null) bits.push(`7 天涨 ${Math.round((g - 1) * 100)}%`);
    if (vids > 0) bits.push(`B站近 14 天 ${vids} 条`);
    if (!admitted) return null;
    if (major) bits.push('大厂');
    return { ...e, stage: 'surge', stage_score: Math.round(score), pool_why: bits.join('；'), is_major: major };
  }

  return null;
}

/** 归一化作品名：去掉书名号/括号补注（「足球经理27（Football Manager 27」和「足球经理27」是同一款）。 */
export function normName(e: PooledEntry): string {
  const raw = e.game_key || e.games?.[0] || '';
  return raw
    .split(/[（(【\[]/)[0]
    .replace(/[《》「」『』()（）\s]/g, '')
    .replace(/[。．.！!？?、,，~～：:·—-]+$/g, '')
    .toLowerCase();
}

export interface Pools {
  upcoming: PooledEntry[];
  launch: PooledEntry[];
  surge: PooledEntry[];
  /** 落选但有编辑部 watch 标记的，单独留着。 */
  watch: PooledEntry[];
  all: PooledEntry[];
}

/**
 * 创意新游（第四池）：素材来自选题雷达，不是作品雷达。
 *
 * 为什么要它：选题榜里常出现「点子很炸、刚曝光」的未发售独立新游，
 * 比如《Erosion》（每死一次时间前进十年）、《Apomo District》（怪物猎人混搭动森）。
 * 它们在作品雷达里还没攒够证据——没有评价数、没上愿望单、B 站也没人拍——
 * 三池的硬指标全都够不着，但对选品和 BD 来说，这恰恰是最早的一手信号。
 *
 * 所以这一池不按证据分算，只看三件事：选题分够高、能锁定唯一一款游戏、
 * 这游戏还没发售且不是大厂货。已经在三池里的不重复出现。
 */
export interface FreshSteam {
  appid: string | null;
  /** Steam 页面明确写着「尚未发售」 */
  comingSoon: boolean;
  /** 已发售天数；有值就直接排除 */
  releasedDays: number | null;
  /**
   * 是否「确定已经卖过了」。只有解析出过去的发售日才算 true——
   * 商店页缺发售日（抢先体验、页面没写）不能被当成已发售，
   * 否则刚曝光的新游会因为「有 appid 但没有日期」被误杀。
   */
  released: boolean;
  publishers: string[];
}

export interface FreshInput {
  /** 名称 → Steam 现状；返回 null 表示库里没有这款（多半是刚曝光、还没有商店页）。 */
  steamOf: (name: string) => FreshSteam | null;
  /** 已经进三池的游戏（归一化名与 appid），避免同一款重复上榜。 */
  takenNames: Set<string>;
  takenAppids: Set<string>;
  /** 这款（系列）此前是否已在选题雷达里出现过；出现过的就不是「创意新游」（可选，旧调用不传照常工作）。 */
  seenBefore?: (names: string[], publishedAt: string | null) => boolean;
}

/**
 * 「新游首曝」的信号词：这一池要的是「刚冒出来的新作品」，
 * 不是某款已上市游戏又出了什么新闻（起诉、销量、外设传闻都不算）。
 */
// 注意不要把裸词「发售 / 上线」放进信号词：已发售新闻（"正式发售 / 首周销量"）也会命中，
// 反而把刚上市的作品放进「创意新游」。定档 / 将于 / 试玩 这些才明确指向「还没上市」。
const REVEAL_HINT = /(公开|公布|宣布|首曝|首度|首次|亮相|预告|新作|发表|定档|将于|试玩|Demo|抢先|演示|预告片)/i;
// 「创意新游」的负面词一票否决：出现这些词说明这条讲的是老游戏的服务终止、版本更新或纠纷，
// 不是「刚露面的新点子」。宁可漏一个，也不要把停服公告、联动公告当成选品线索。
const FRESH_VETO =
  /(停服|关服|停运|下架|周年|联动|更新|补丁|DLC|赛季|道歉|网暴|起诉|裁员|删减|翻车|玩家崩溃)/i;
// 已发售 / 口碑 / 热度类词：这些是「作品已经上市了」的铁证，一票否决。
// 以前只靠 Steam 事实判断，没有 appid 的稿子（4Gamer/Xbox Wire 这类）就会漏成「新游」。
const FRESH_SOLD =
  /(正式发售|已发售|发售后|现已发售|今日发售|好评率|差评|褒贬不一|同时在线|在线峰值|销量|畅销榜|热门榜|登顶)/i;
// 老 IP 重制 / 复刻：不是我们要找的「新点子」，也一票否决。
const FRESH_REMAKE = /(重制版|重制|复刻|高清版|Remake|Remaster)/i;
// 没有 Steam「尚未发售」实锤时，标题/摘要必须命中新游信号词：
// 否则纯手游、已发售老游戏（Steam 库查不到 = 我们以为它没上架）会被当成新游塞进来。
const FRESH_POSITIVE =
  /(新作|新游|首曝|定档|试玩|Demo|2026年发售|2027|2028|公布|公开|Roguelike|魂类|独立游戏)/i;

// 「玩家立誓 / 799 天后终于解脱」——主语是玩家，讲的是事迹不是新游公布。
// 例：《Armored Core 6》玩家立誓「新作公布前每天打倒巴尔特乌斯」，799 天后终于解脱。
// 「新作」两个字在这里只是从句，不能当成新游信号。
const FRESH_STORY =
  /(玩家|主播|网友|高玩|大神|老外|速通者|up主)[^，。！？｜|]{0,10}(立誓|发誓|挑战|达成|通关|速通|打到|打穿|刷满|死磕|折磨|解锁|打破|创下|坚持|纪录|世界纪录)|(立誓|发誓)[^，。！？]{0,12}(每天|新作|通关|打倒)|\b\d+\s*天(后)?[^，。]{0,6}(终于|才)(解脱|通关|打赢|打完)/i;

const CJK_NAME_RE = /[\u3400-\u9fff]/;

function romanToInt(s: string): number {
  const map: Record<string, number> = { I: 1, V: 5, X: 10 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const cur = map[s[i]] ?? 0;
    const next = map[s[i + 1]] ?? 0;
    total += cur < next ? -cur : cur;
  }
  return total;
}

/** 名字里的数字指纹：阿拉伯数字与独立罗马数字换算后取并集（「装甲核心6」与「Armored Core VI」都是 6）。 */
function nameDigits(s: string): string {
  const ar = [...s.matchAll(/\d+/g)].map((m) => String(Number(m[0])));
  const ro = [...s.matchAll(/\b([IVX]{1,5})\b/g)]
    .map((m) => romanToInt(m[1]))
    .filter((n) => n > 0)
    .map(String);
  return [...new Set([...ar, ...ro])].sort().join(',');
}

/**
 * 把同一款作品的中英文别名合并成一个名字；不同游戏（如「神界」与「博德之门3」）仍保持多项，
 * 交给调用方按「多款对比」淘汰。判据：一项含 CJK、另一项纯拉丁，且数字指纹一致
 * （都没有数字也视为一致，如「星球大战：旧共和国武士」/「Star Wars: Knights of the Old Republic」）。
 */
export function aliasGameNames(names: string[]): string[] {
  const uniq: string[] = [];
  const seen = new Set<string>();
  for (const n of names) {
    const k = normName({ game_key: n } as BoardEntry);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    uniq.push(n);
  }
  for (let i = 0; i < uniq.length; i++) {
    for (let j = i + 1; j < uniq.length; j++) {
      const a = uniq[i];
      const b = uniq[j];
      if (CJK_NAME_RE.test(a) === CJK_NAME_RE.test(b)) continue;
      if (nameDigits(a) !== nameDigits(b)) continue;
      return [CJK_NAME_RE.test(a) ? a : b];
    }
  }
  return uniq;
}

/**
 * 系列名的「根」：去掉副标题（：/:）与尾部的续作序号（数字，或大写罗马数字）。
 * 「女神异闻录6：暗影」「Persona 6」→ 女神异闻录 / Persona；「雷曼：传奇再叙」→ 雷曼。
 * 用来查「这一款以前在没在雷达里露过面」。根太短（中文 <2 字 / 拉丁 <4 字符）不要，容易误伤。
 */
export function seriesRoots(names: string[]): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    let n = (raw ?? '').trim().replace(/^《|》$/g, '');
    if (!n) continue;
    n = n.split(/[：:]/)[0].trim();
    // 阿拉伯数字（女神异闻录6 / 装甲核心6）与独立大写罗马数字（Armored Core VI）都是续作序号
    n = n.replace(/[\s\-–—]*\d{1,2}$/, '').replace(/[\s\-–—]+[IVXLCDM]{1,6}$/, '').trim();
    const cjk = (n.match(/[\u4e00-\u9fff]/g) ?? []).length;
    if (cjk >= 2) out.add(n);
    else if (/[a-z]{3,}/i.test(n) && n.length >= 4) out.add(n);
  }
  return [...out];
}

/** 标题里的游戏名常常带注释，这里只放行「像一款作品」的短名。 */
function usableGameName(raw: string | null | undefined): string | null {
  const name = (raw ?? '').trim().replace(/^《|》$/g, '');
  if (!name || name.length < 2 || name.length > 40) return null;
  // 整句、列表、疑问句都不是作品名（选题阶段模型偶尔会把标题塞进 games）
  if (/[，。；！？、]|…{2,}|\.{3,}/.test(name)) return null;
  if (/\s{2,}/.test(name)) return null;
  return name;
}

export function buildFreshPicks(topics: BoardEntry[], input: FreshInput, limit = GAME_POOLS.freshTop): PooledEntry[] {
  const picked: PooledEntry[] = [];
  const seenNames = new Set<string>();
  const seenAppids = new Set<string>();

  for (const e of topics) {
    if (e.total < FRESH_MIN_SCORE) continue;
    // 只收「新游露面」的稿子：老游戏的新增新闻（起诉、销量、掌机传闻）不是选品线索
    if (!REVEAL_HINT.test(`${e.title} ${e.title_zh ?? ''}`)) continue;
    // 负面词一票否决：停服/联动/补丁/道歉/删减这类都是「老游戏有动静」，不是新游
    const rawText = `${e.title ?? ''} ${e.title_zh ?? ''} ${e.summary ?? ''}`;
    if (FRESH_VETO.test(rawText)) continue;
    if (FRESH_SOLD.test(rawText)) continue;
    if (FRESH_REMAKE.test(rawText)) continue;
    // 玩家/主播的事迹稿不是新游公布（「玩家立誓…799 天后终于解脱」）
    if (FRESH_STORY.test(rawText)) continue;
    // 必须是「明确单一游戏名」：两个以上名字说明这条讲的是对比/合集，不适合当选品线索。
    // 同一款游戏常常同时给出中文名和英文名（「女神异闻录6 / Persona 6」），
    // 以前这里要求 games 只有一项，别名对会被当成「多款对比」误杀——
    // 创意新游长期空池有一部分就是它们造成的。先合并别名，再判是否单一作品。
    const names = aliasGameNames(
      (e.games ?? []).map(usableGameName).filter((x): x is string => !!x)
    );
    if (names.length !== 1) continue;
    const name = names[0];
    const key = normName({ game_key: name } as BoardEntry);
    if (!key || seenNames.has(key) || input.takenNames.has(key)) continue;
    // 大 IP / 年货不进这一池：它们不缺曝光，也不会是我们能去谈的独立新游
    if (isAnnualFranchise(name)) continue;
    if (GAME_BLOCK_NAMES.some((x) => name.toLowerCase().includes(x.toLowerCase()))) continue;
    // 在这个雷达里以前就出现过（同系列任一款的稿子）→ 不是「创意新游」。
    // 例：女神异闻录、雷曼、装甲核心都报道过；而《黒屋》《Can We Cook?》《No More BzZz》是第一次出现。
    if (input.seenBefore?.(names, e.published_at ?? null)) continue;

    // 大牌制作人的新项目：标题里通常只写人名、没有发行商字段（《OD》= 小岛秀夫 + Xbox），
    // 靠 publishers 拦不住，所以在这一池里按人名再兜一层。
    // 繁中媒体会把「小島秀夫」写成繁体，必须先折叠再比对，否则名单形同虚设
    const titleText = foldTrad(`${e.title ?? ''} ${e.summary ?? ''}`).toLowerCase();
    if (FRESH_BLOCK_CREATORS.some((x) => titleText.includes(x.toLowerCase()))) continue;

    const steam = input.steamOf(name);
    // 只有「确定卖过了」才排除；缺发售日的商店页留给这一池（正是我们要的早期信号）
    if (steam?.released) continue;
    // 没有「Steam 明确尚未发售」这条实锤时，必须能从标题/摘要看出它是新游，
    // 否则《哈利波特：魔法觉醒》这种停服/老游戏新闻（Steam 查不到）会被误当新游。
    if (!steam?.comingSoon && !FRESH_POSITIVE.test(rawText)) continue;
    if (steam?.publishers?.length) {
      if (isBlockedPublisher(steam.publishers)) continue;
      // 大厂作品不占这个「早期苗子」的位置（《潜水员戴夫》那种仍会在三池里出现）
      if (isMajorPublisher(steam.publishers)) continue;
    }
    const appidKey = steam?.appid ? String(steam.appid) : '';
    if (appidKey && (seenAppids.has(appidKey) || input.takenAppids.has(appidKey))) continue;

    seenNames.add(key);
    if (appidKey) seenAppids.add(appidKey);

    picked.push({
      ...e,
      stage: 'fresh',
      stage_score: e.total,
      // 这一池大多没有 Steam appid（还没上架），封面全靠原资讯的配图，
      // 所以显式把 image 带过去，不能指望下游自己从 topic 行里找。
      image: e.image ?? null,
      game_key: name,
      appid: steam?.appid ? Number(steam.appid) : null,
      pool_why: steam?.comingSoon ? '尚未发售 · 刚曝光的点子' : '刚曝光 · 还没有 Steam 榜位',
    });
  }

  picked.sort((a, b) => b.total - a.total || a.item_id - b.item_id);
  return picked.slice(0, limit);
}

/** 分池 + 每池取固定名额。 */
export function buildPools(entries: PooledEntry[], input: PoolInput = {}, watch?: Set<string>): Pools {
  const buckets: Record<PoolStage, PooledEntry[]> = { upcoming: [], launch: [], surge: [] };
  const watchList: PooledEntry[] = [];

  // 同一款游戏只留一条：不同媒体写同一款、名字带不带副标题，会占掉两个名额。
  const best = new Map<string, PooledEntry>();
  for (const e of entries) {
    const pooled = poolOf(e, input);
    if (!pooled?.stage) {
      if (watch && e.appid && watch.has(String(e.appid))) watchList.push(e);
      continue;
    }
    // 有 appid 就按 appid 归并：同一个游戏的两条记录（《Usagi Shima》和《兔兔岛》）
    // 中文名不同、归一化后也不相等，只有 appid 能证明它们是同一款。
    // 键里不再带 stage：同一款作品（按 appid 优先、其次归一化名）只进一个池，
    // 以前「预告期」和「发售期」两条会各自占一个名额，同一游戏在两个池各出现一次。
    const key = pooled.appid ? `appid:${pooled.appid}` : `name:${normName(pooled)}`;
    const prev = best.get(key);
    if (!prev || (pooled.stage_score ?? 0) > (prev.stage_score ?? 0)) best.set(key, pooled);
    else prev.also = (prev.also ?? 1) + 1;
  }
  for (const e of best.values()) buckets[e.stage as PoolStage].push(e);

  const quotas: Record<PoolStage, number> = {
    upcoming: GAME_POOLS.upcomingTop,
    launch: GAME_POOLS.launchTop,
    surge: GAME_POOLS.surgeTop,
  };
  for (const key of Object.keys(buckets) as PoolStage[]) {
    buckets[key].sort((a, b) => (b.stage_score ?? 0) - (a.stage_score ?? 0) || b.total - a.total);
    buckets[key] = buckets[key].slice(0, quotas[key]);
  }

  return {
    upcoming: buckets.upcoming,
    launch: buckets.launch,
    surge: buckets.surge,
    watch: watchList,
    all: [...buckets.upcoming, ...buckets.launch, ...buckets.surge],
  };
}
