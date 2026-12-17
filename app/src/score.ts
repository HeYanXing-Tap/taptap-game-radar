import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ROOT, THRESHOLDS, llmConfig } from './config.ts';
import { chatJson } from './llm.ts';
import type { AxisScore, ItemScore, Radar } from './types.ts';

const PROMPT_DIR = join(APP_ROOT, 'src', 'prompts');
const promptCache = new Map<string, string>();

function prompt(name: string): string {
  const hit = promptCache.get(name);
  if (hit) return hit;
  // 所有「写给人看的文字」都要遵守同一份说话规矩（voice.md）。
  const text = readFileSync(join(PROMPT_DIR, name), 'utf8') + '\n\n' + readFileSync(join(PROMPT_DIR, 'voice.md'), 'utf8');
  promptCache.set(name, text);
  return text;
}

/** 与 prompts/radar-*.md 里写的权重保持一致。改提示词时请同步改这里。 */
const WEIGHTS: Record<Radar, Record<string, number>> = {
  topic: { quirk: 0.25, reach: 0.3, window: 0.2, craft: 0.15, fit: 0.1 },
  game: { quality: 0.3, category: 0.2, business: 0.25, momentum: 0.15, landing: 0.1 },
};

const AXIS_KEYS: Record<Radar, string[]> = {
  topic: ['quirk', 'reach', 'window', 'craft', 'fit'],
  game: ['quality', 'category', 'business', 'momentum', 'landing'],
};

export interface ScoreInput {
  title: string;
  summary?: string | null;
  url: string;
  sourceName: string;
  tier: number;
  role: string;
  publishedAt?: string | null;
  heat?: Record<string, number> | null;
  /** 补充的正文（摘要太短时抓的） */
  body?: string | null;
  /** Steam 外部事实（重点游戏雷达用）：发售日、已上线天数、评价数 */
  facts?: string | null;
  /** 这条是不是 Steam 商店页（我们只拿到官方简介，没有正文、没有评价）。 */
  storePage?: boolean;
}

function itemBlock(input: ScoreInput): string {
  const parts: string[] = [];
  parts.push(`来源：${input.sourceName}（${input.role}，${input.tier} 级信源）`);
  if (input.publishedAt) {
    const hours = Math.max(0, Math.round((Date.now() - new Date(input.publishedAt).getTime()) / 3_600_000));
    parts.push(`发布时间：${input.publishedAt}（约 ${hours} 小时前）`);
  }
  if (input.heat && Object.keys(input.heat).length) {
    parts.push(`热度字段：${JSON.stringify(input.heat)}`);
  }
  if (input.facts) parts.push(input.facts);
  parts.push(`标题：${input.title}`);
  const text = (input.body || input.summary || '').replace(/\s+/g, ' ').trim();
  if (text) parts.push(`正文/摘要：${text.slice(0, 1500)}`);
  parts.push(`链接：${input.url}`);
  return parts.join('\n');
}

interface RawParsed {
  total?: number;
  axes?: AxisScore[];
  verdict?: string;
  angle?: string;
  against?: string;
  games?: string[];
}

/** 不信任模型给的总分：按权重自己算，防止模型算错或抬分。 */
function recompute(radar: Radar, axes: AxisScore[]): number {
  const w = WEIGHTS[radar];
  let sum = 0;
  let wsum = 0;
  for (const k of AXIS_KEYS[radar]) {
    const a = axes.find((x) => x.key === k);
    const s = a ? Math.min(5, Math.max(1, Number(a.score) || 1)) : 1;
    sum += s * w[k];
    wsum += w[k];
  }
  return Math.round((sum / wsum) * 20);
}

/** 总分到这条线以上，也要独立再打一遍。 */

/** 判语 / 选题提示是否还带着旧的「评审腔」（要不要再让模型改一遍口吻）。 */
export function voiceNeedsFix(verdict: string, angle: string): boolean {
  const v = String(verdict || '').trim();
  const a = String(angle || '').trim();
  if (/^(值得做|可以做|值得写|值得一写|推荐|建议做)/.test(v)) return true;
  if (/值得做/.test(v)) return true;
  // 「起笔 / 落到 / 补个底」这套评审腔 + 营销黑话，一律要改。
  if (BANNED_VOICE.test(v) || BANNED_VOICE.test(a)) return true;
  if (!a.startsWith('可以考虑这样写：')) return true;
  return /别写|不要写|别只写|不要只写|不写|别写成|不要写成|不能写成/.test(a);
}

/** 评审腔 / 营销黑话（与 prompts/voice.md 的清单保持一致）。 */
export const BANNED_VOICE = /起笔|落到|落脚|补个底|补底|给读者补|钩子|抓手|锚点|张力|势能|外溢|记忆点|传播力|爆款基因|撬动|颗粒度|闭环|赋能|赛道|组合拳|基本盘|心智|叙事|切口|值得注意的是|总的来说|不难看出|这背后/;

/** 重点游戏的判语应该是「事实速览」，出现这些词说明还带着评审腔/建议口吻。 */
export function gameVoiceNeedsFix(verdict: string): boolean {
  return /值得做|值得写|值得一|值得看|可以做|标的|优先级|引进|建议|抢救型/.test(String(verdict || ''));
}

const HIGH_SCORE_RECHECK = 82;

/** 结论行是「事实速览」，不是状态清单：零值（评价 0 条）和缺失（无开发组信息）都该删掉。 */
function pruneVerdict(v: string): string {
  const cleaned = v.replace(/^(为什么值得看一眼|值得看一眼的事实|值得看一眼|结论|一句话结论)\s*[：:]\s*/, '');
  const drop = /评价\s*0\s*条|暂无|无[\u4e00-\u9fa5]{0,6}(信息|数据|履历|评测|评价)|未披露|未标注|未公布|未知|0\s*万播放|0\s*播放|几乎没人拍/;
  const parts = cleaned.split(/[；;]/).map((x) => x.trim()).filter((x) => x && !drop.test(x));
  const out = parts.join('；');
  return out || cleaned;
}


const VOICE_FIX_SYSTEM = `你是 TapTap 游戏频道的编辑。把下面这条选题的「判语」和「选题提示」改写成人话。
要求：
1. verdict：直接从具体的人或事说起，说清这是什么、为什么抓人；60–110 字；不得以「值得做」「可以做」「值得写」等评价词开头，全文也不要出现这类词。
2. angle：必须以「可以考虑这样写：」开头（这几个字原样保留），用肯定句顺口说清从哪儿讲起、中间交代什么、收在哪；50–130 字；不出现「不要写」「别写」「别只写」这类否定指令。
3. 不出现这些词：起笔、落到、落脚、补个底、补底、钩子、抓手、锚点、张力、势能、外溢、记忆点、传播力、爆款基因、撬动、颗粒度、闭环、赋能、赛道、组合拳、基本盘、心智、叙事、切口、值得注意的是、总的来说、不难看出、这背后。
只输出 JSON：{"verdict":"…","angle":"…"}`;

const GAME_VOICE_FIX_SYSTEM = `你是 TapTap 游戏频道的编辑。下面是一条游戏速览（给编辑看的事实摘要）。请把它改写成干净的「事实速览」：
1. 只留事实：处在什么阶段、有什么体量数字、国内有没有人在聊、开发组/前作背书；短语用「；」分隔，总长不超过 60 字。
2. 不要写「值得做」「值得看」「标的」「优先级」「建议」「引进」这类判断或建议词，不要评价。
3. 原文没有可留的数字就写最具体的那条事实。
只输出 JSON：{"verdict":"…"}`;

export async function fixVoice(v: string, a: string, cfg: ReturnType<typeof llmConfig>): Promise<{ verdict?: string; angle?: string } | null> {
  try {
    const ask = (maxTokens: number) =>
      chatJson<{ verdict?: string; angle?: string }>(`原判语：${v}\n原提示：${a}`, {
        system: VOICE_FIX_SYSTEM,
        model: cfg.model,
        temperature: 0.2,
        maxTokens,
      });
    // 600 token 在 v4.1 flash 上不够：推理部分会把输出预算吃光、JSON 半截。
    let r = await ask(1400);
    if (!r || !r.verdict) r = await ask(2600);
    if (!r || !r.verdict) console.log('[voice] 改写无结果/缺 verdict', String(r ?? 'null').slice(0, 120));
    return r;
  } catch (e) {
    console.log('[voice] 改写失败', String(e).slice(0, 160));
    return null;
  }
}

export async function fixGameVoice(v: string, facts: string, cfg: ReturnType<typeof llmConfig>): Promise<{ verdict?: string } | null> {
  try {
    const ask = (maxTokens: number) =>
      chatJson<{ verdict?: string }>(`原速览：${v}\n\n外部事实：${facts}`.slice(0, 2400), {
        system: GAME_VOICE_FIX_SYSTEM,
        model: cfg.model,
        temperature: 0.2,
        maxTokens,
      });
    let r = await ask(1200);
    if (!r || !r.verdict) r = await ask(2400);
    if (!r || !r.verdict) console.log('[voice] 游戏速览改写无结果', String(r ?? 'null').slice(0, 120));
    return r;
  } catch (e) {
    console.log('[voice] 游戏速览改写失败', String(e).slice(0, 160));
    return null;
  }
}

export async function scoreItem(input: ScoreInput, radar: Radar): Promise<ItemScore | null> {
  const cfg = llmConfig();
  const system = prompt(radar === 'topic' ? 'radar-topic.md' : 'radar-game.md');
  const user = `请按你的评分标准给下面这条内容打分。\n\n---\n${itemBlock(input)}\n---`;

  const model = cfg.model;
  // 重点游戏的排序已经不看模型总分（三池用客观证据分），所以这类条目只值一次调用：
  // 直接把预算给到 2400，避免「1600 被截断 → 再补一次 3200」等于每条打两遍。
  const firstBudget = radar === 'game' ? 2400 : 1600;
  let first = await chatJson<RawParsed>(user, { system, model, temperature: 0.2, maxTokens: firstBudget });
  // flash 档模型的推理有时候会把输出预算吃光，JSON 被截断。
  // 这类失败只是「话没说完」，不是判断错误，给一次更大的预算重试比直接丢掉划算。
  if (!first || !Array.isArray(first.axes)) {
    first = await chatJson<RawParsed>(user, { system, model, temperature: 0.2, maxTokens: 3200 });
  }
  if (!first || !Array.isArray(first.axes)) return null;

  let axes: AxisScore[] = first.axes
    .filter((a) => a && typeof a.key === 'string')
    .map((a) => ({ key: a.key, score: Number(a.score) || 1, why: String(a.why ?? '').slice(0, 120) }));

  let total = recompute(radar, axes);

  // AIHOT 的双打分精神：分数贴着门槛时再打一次，取均值降低随机性。
  // 这里不做无脑两遍，只在「可能改变结论」的区间复检，省 token。
  // 重点游戏不打第二遍：它的排序看客观证据分，模型总分只用来记录，重打没有收益。
  const threshold = THRESHOLDS[radar][(input.tier >= 1 && input.tier <= 3 ? input.tier : 1) as 1 | 2 | 3];
  // 复检两个区间：①贴着门槛（结论会翻）②总分很高（编辑当天真会动手）。
  // 高分区不打第二遍是个漏洞——低分误判只是沉底没人看，高分误判会让人白跑一趟。
  // 区间收窄到 ±4：±8 时约 35% 的题要复检，复检只对「结论可能翻」的边界有意义，
  // ±4 覆盖了绝大多数翻分情况（35% → 22%），另保留高分复检。
  if (radar === 'topic' && (Math.abs(total - threshold) <= 4 || total >= HIGH_SCORE_RECHECK)) {
    let second = await chatJson<RawParsed>(user, { system, model, temperature: 0.6, maxTokens: 1600 });
    // 复检这一遍也会被截断（1600 预算同样可能被推理吃光），失败时给一次 3200 的补考。
    if (!second || !Array.isArray(second.axes)) {
      second = await chatJson<RawParsed>(user, { system, model, temperature: 0.6, maxTokens: 3200 });
    }
    if (second && Array.isArray(second.axes)) {
      const axes2: AxisScore[] = second.axes
        .filter((a) => a && typeof a.key === 'string')
        .map((a) => ({ key: a.key, score: Number(a.score) || 1, why: String(a.why ?? '').slice(0, 120) }));
      const total2 = recompute(radar, axes2);
      // 两次分歧大就取低值（保守，防止单次抬分把噪音送进精选）
      total = Math.abs(total - total2) > 12 ? Math.min(total, total2) : Math.round((total + total2) / 2);
      // 保留「拆分与总分对得上」的那一轮，否则卡片上五个轴算出来不是这个总分
      if (Math.abs(total2 - total) < Math.abs(recompute(radar, axes) - total)) axes = axes2;
    }
  }

  // 品质闸门：Steam 商店页只有官方简介，「能下载 Demo」不是品质证据。
  // 没有评价数、媒体评测、实机体验，品质最多 2 分，且总分不得越过门槛
  // —— 否则「题材对 + 窗口开 + 没代理」就能把一个没人玩过的东西推到 73 分。
  if (radar === 'game' && input.storePage) {
    axes = axes.map((a) =>
      a.key === 'quality' && a.score > 2
        ? { ...a, score: 2, why: `商店页只有官方简介、无评价与实机证据，品质按未验证处理（模型原评 ${a.score}）` }
        : a
    );
    const capped = Math.min(recompute(radar, axes), 68);
    total = Math.min(total, capped);
  }

  // 品质地板：没有任何外部证据（评价/评测/实机）的作品，其余四项再好也只是「可能能谈」，
  // 不是「值得谈」。所以品质 2 分封顶 55、3 分封顶 72 —— 让它排在门槛之下先观察。
  if (radar === 'game') {
    const q = axes.find((a) => a.key === 'quality')?.score ?? 0;
    if (q <= 2) total = Math.min(total, 55);
    else if (q === 3) total = Math.min(total, 72);
  }

  // 时间窗硬闸：已上线超过一年、又不是进入新地区/新平台的事件，不该占重点游戏队列。
  // 提示词里写了这条，但模型会偶尔越过去，所以在这里兜一道，保证「老游戏」压不到门槛以上。
  if (radar === 'game' && input.facts) {
    const m = /已上线\s*(\d+)\s*天/.exec(input.facts);
    if (m && Number(m[1]) > 365) {
      const before = total;
      total = Math.min(total, 65);
      if (total !== before) {
        axes = [...axes];
      }
    }
  }

  // 结论是这张卡的主体：没有结论，卡片就只剩一个孤零零的分数，读的人不知道凭什么。
  // 这种情况按失败处理，下一轮重评，而不是把空结论写进库。
  // 模型爱把提示词的用词当开头抄一遍（「为什么值得看一眼：…」），卡片上不需要这层壳。
  let verdictText = pruneVerdict(String(first.verdict ?? '').trim());
  if (!verdictText) throw new Error('模型没给结论（verdict 为空），按失败重评');
  let angleText = first.angle ? String(first.angle).slice(0, 300) : undefined;

  // 提示词里写了「不要用值得做开头 / 要用可以考虑这样写开头」，但模型只有六成遵守。
  // 越界时不重打分（分数已经稳定），只花一次很小的调用把这两句改成编辑口吻。
  if (radar === 'topic' && voiceNeedsFix(verdictText, angleText || '')) {
    const fixed = await fixVoice(verdictText, angleText || '', cfg);
    if (fixed) {
      const v2 = String(fixed.verdict ?? '').trim();
      const a2 = String(fixed.angle ?? '').trim();
      const vOk = !!v2 && !voiceNeedsFix(v2, '可以考虑这样写：');
      const aOk = !!a2 && !voiceNeedsFix('', a2);
      if (vOk) verdictText = pruneVerdict(v2);
      if (aOk) angleText = a2.slice(0, 300);
      if (!vOk || !aOk) console.log('[voice] 改写后仍不合规', JSON.stringify({ v: v2.slice(0, 50), a: a2.slice(0, 50) }));
    }
  }

  return {
    radar,
    total,
    axes,
    verdict: verdictText.slice(0, 200),
    angle: angleText,
    against: first.against ? String(first.against).slice(0, 300) : undefined,
    games: Array.isArray(first.games) ? first.games.filter(Boolean).map(String).slice(0, 6) : [],
    facts: input.facts ?? undefined,
    model,
    scoredAt: new Date().toISOString(),
  };
}

export function thresholdFor(radar: Radar, tier: number): number {
  const t = (tier === 2 || tier === 3 ? tier : 1) as 1 | 2 | 3;
  return THRESHOLDS[radar][t];
}

/** 预筛：在花 token 之前把明显不值得的内容挡掉。 */
const NOISE = /(招聘|诚聘|免责声明|版权声明|广告|商务合作|投稿邮箱|关于我们|用户协议|隐私政策|下载客户端|登录注册)/;

export function prefilter(title: string, summary?: string | null): { pass: boolean; reason?: string } {
  if (!title || title.trim().length < 6) return { pass: false, reason: '标题过短' };
  if (NOISE.test(title)) return { pass: false, reason: '页面噪音' };
  if (/^(首页|新闻|资讯|游戏|专题)$/.test(title.trim())) return { pass: false, reason: '导航标题' };
  const full = `${title} ${summary ?? ''}`;
  if (full.length < 12) return { pass: false, reason: '内容过少' };
  return { pass: true };
}
