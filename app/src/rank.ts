/**
 * 榜单排序的三件公共工具：时间衰减、同游戏限流、作品名归一化。
 *
 * 为什么单独一个文件：这套规则现在有两个消费者——
 *   1. 静态导出（`export.ts`）决定网页上「选题榜」怎么排；
 *   2. 日报（`digest.ts`）决定存档里那一天「筛出了什么」。
 * 两边必须是同一套规则，否则网页和存档对同一天会给出不同的答案。
 * 放在 export.ts 里会造成 export ⇄ digest 的循环依赖，所以抽出来。
 *
 * 全部是纯函数（now / topN 都走参数），历史回放才能「站在那一天」算。
 */

/** 24 小时、3 天、7 天…这些时间单位在选题里不是「标签」，是价值本身。 */
const HOUR = 3_600_000;

/**
 * 选题的时间衰减。
 *
 * 编辑部早上翻选题，和「这条新闻写过没有」一样重要的是「它还新不新」：
 * 一条 5 天前的 90 分，实际价值不如今天早上 78 分——因为读者已经刷到过了。
 * 但库里的 total 是「这条内容值不值得做」的纯判断，不该被时间污染（重算会串），
 * 所以衰减只发生在排序与展示这一层：写一个 display_score，库里分数一动不动。
 *
 * 曲线（用户定的）：
 *   ≤1 天     不扣
 *   1–3 天    每天 −2
 *   >3 天     先累计 −4，之后每天再 −4（4 天 = −4，5 天 = −8，6 天 = −12 …）
 */
export function decayPenalty(publishedAt: string | null, now = Date.now()): number {
  if (!publishedAt) return 0;
  const t = Date.parse(publishedAt);
  if (!Number.isFinite(t)) return 0;
  const days = Math.max(0, (now - t) / 86_400_000);
  if (days <= 1) return 0;
  if (days <= 3) return (days - 1) * 2;
  return 4 + (days - 3) * 4;
}

/** 选题榜排序分：原始分减去时间衰减，别掉到 0 以下。 */
export function displayScore(e: { total: number; published_at?: string | null }, now = Date.now()): number {
  return Math.max(0, Math.round((Number(e.total) - decayPenalty(e.published_at ?? null, now)) * 10) / 10);
}

/** 作品名归一化：`《GTA 6》`、`GTA6`、`GTA 6` 是同一款，别让同一款屠榜。 */
export function normGame(raw: string): string {
  return raw
    .split(/[（(【\[]/)[0]
    .replace(/[《》「」『』()（）【】\s·・._—-]/g, '')
    .toLowerCase();
}

/**
 * 超级 IP 归一化：同一个 IP 的英文全称、缩写、中文译名会被写成三种样子
 * （`Grand Theft Auto VI` / `GTA6` / `侠盗猎车手6`），按原样计数等于各算一票，
 * 前 15 名就被同一款游戏刷屏。这里把它们折叠到同一个键上，只影响限流计数。
 */
const SUPER_IP: Array<[RegExp, string]> = [
  [/^(grandtheftauto|gta|侠盗猎车手)/, 'ip:gta'],
  [/^(diablo|暗黑破坏神)/, 'ip:diablo'],
  [/^(pokemon|宝可梦|寶可夢|精灵宝可梦)/, 'ip:pokemon'],
  [/^(super mario|mario|马里奥|瑪利歐|超级马里奥)/, 'ip:mario'],
  [/^(the legend of zelda|zelda|塞尔达|薩爾達)/, 'ip:zelda'],
  [/^(resident evil|biohazard|生化危机|惡靈古堡)/, 'ip:residentevil'],
  [/^(minecraft|我的世界|當個創世神)/, 'ip:minecraft'],
  [/^(genshin|原神)/, 'ip:genshin'],
  [/^(league of legends|lol|英雄联盟|英雄聯盟)/, 'ip:lol'],
  [/^(call of duty|cod|使命召唤|使命召喚)/, 'ip:cod'],
  [/^(final fantasy|ff\d*|最终幻想|最終幻想)/, 'ip:ff'],
  [/^(musk|elonmusk|马斯克|馬斯克)/, 'ip:musk'],
  [/^(trump|特朗普|川普)/, 'ip:trump'],
  [/^(nintendo|任天堂)/, 'ip:nintendo'],
  [/^(sony|索尼|playstation)/, 'ip:sony'],
  [/^(tencent|腾讯|騰訊)/, 'ip:tencent'],
];

export function superIpKey(raw: string): string {
  const n = normGame(raw);
  if (!n) return '';
  for (const [re, key] of SUPER_IP) if (re.test(n)) return key;
  return '';
}

/** 整榜同游戏最多几条。 */
export const MAX_ALL = 5;
/** 前 N 名同游戏最多几条。 */
export const MAX_TOP = 2;

/**
 * 多样性限流：同一款游戏的选题最多占这么多席位。
 *
 * 为什么要分两段：一款热度游戏同时在吵三件事（发售日、口碑、退款），
 * 三条都是好选题，全塞进前 15 会把别的题材挤没；
 * 但直接删又太狠——它们确实值得做，只是不该都在第一屏。所以超额的部分顺延到后面。
 *
 *   整榜同游戏 ≤ MAX_ALL（5）
 *   前 N 名同游戏 ≤ MAX_TOP（2）
 */
export function diversify<T extends { games?: string[]; game_key?: string | null; title: string }>(
  sorted: T[],
  topN = 15
): T[] {
  const head: T[] = [];
  const deferred: T[] = [];
  const all = new Map<string, number>();
  const top = new Map<string, number>();

  for (const e of sorted) {
    // 一条内容可能带多个别名（`GTA 6` / `侠盗猎车手6` / `Grand Theft Auto VI`），
    // 而另一条只带其中一个。按「任意别名撞上限就算同一款」计数，
    // 中文名和英文名才不会各算一票——《GTA 6》和《侠盗猎车手6》就是这样漏过去的。
    const rawNames = (e.games?.length ? e.games : [e.game_key || '']).map((n) => String(n ?? ''));
    const names = Array.from(
      new Set([
        ...rawNames.map((n) => normGame(n)).filter(Boolean),
        // 《GTA 6》《侠盗猎车手6》《Grand Theft Auto VI》折叠成同一个键。
        ...rawNames.map((n) => superIpKey(n)).filter(Boolean),
      ])
    );
    const maxOf = (m: Map<string, number>) => (names.length ? Math.max(...names.map((n) => m.get(n) ?? 0)) : 0);
    if (names.length && maxOf(all) >= MAX_ALL) continue;
    // 顺延（deferred）的条目最终也会输出，必须计入 MAX_ALL；
    // 以前先判断再计数，顺延的条目完全不计入整榜上限，同一款游戏可以超过 5 条。
    if (names.length) for (const n of names) all.set(n, (all.get(n) ?? 0) + 1);
    const inTop = head.length < topN;
    if (names.length && inTop && maxOf(top) >= MAX_TOP) {
      deferred.push(e);
      continue;
    }
    if (names.length && inTop) for (const n of names) top.set(n, (top.get(n) ?? 0) + 1);
    head.push(e);
  }
  return [...head, ...deferred];
}

/** 距现在多少小时——日报里「几小时前」的说法两处共用。 */
export function hoursAgo(publishedAt: string | null, now = Date.now()): number | null {
  if (!publishedAt) return null;
  const t = Date.parse(publishedAt);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round((now - t) / HOUR));
}
