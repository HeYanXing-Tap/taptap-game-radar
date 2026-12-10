/**
 * 权重校准（离线，可选）。
 *
 * 为什么要它：现在两套打分里的权重（0.30/0.20/0.25/…）都是拍脑袋定的，靠「看几条结果觉得像」
 * 来调。人只有一双眼睛，调两三轮就分不清「是我改了权重变好」还是「今天新闻恰好合口味」。
 *
 * 做法很土但可靠：攒 30 条左右「我认为该进 / 我认为不该进」的样本，让机器把所有可能的
 * 权重组合都算一遍，看哪一组把「该进的排在前面」做得最好。它不能替你决定标准，
 * 只能告诉你「按你现在给的标准，权重怎么配最自洽」。
 *
 * 用法：
 *   cp app/labels.example.json app/labels.json   # 按里面的格式填 30 条左右
 *   node --disable-warning=ExperimentalWarning src/cli.ts calibrate --file=labels.json
 *
 * 样本格式（每行一条）：
 *   { "name": "游戏/选题名", "dims": { "volume": 0.8, "word": 0.9, ... }, "label": "good" | "bad" }
 * dims 用 0–1 的归一化值，键名与 weights 文件里的一致。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Sample {
  name?: string;
  dims: Record<string, number>;
  label: 1 | 0;
}

export interface LabelFile {
  radar?: string;
  /** 维度顺序（权重输出按这个顺序） */
  dims?: string[];
  items: Sample[];
}

export interface WeightResult {
  weights: Record<string, number>;
  auc: number;
  pairwise: number;
}

function auc(pairs: Array<{ good: number; bad: number }>): number {
  if (!pairs.length) return 0.5;
  let score = 0;
  for (const p of pairs) score += p.good > p.bad ? 1 : p.good === p.bad ? 0.5 : 0;
  return score / pairs.length;
}

/** 读样本，顺手做点体检：少于 8 条、或只有一类，直接报错而不是给个假结论。 */
export function loadLabels(path: string): LabelFile {
  const raw = JSON.parse(readFileSync(resolve(path), 'utf8')) as LabelFile;
  const items = (raw.items ?? []).map((it) => ({
    ...it,
    label: (it.label === 1 || String(it.label) === 'good' || String(it.label) === 'up' ? 1 : 0) as 1 | 0,
  }));
  if (items.length < 8) throw new Error(`样本只有 ${items.length} 条，至少 8 条（建议 30 条）才有参考价值`);
  const good = items.filter((i) => i.label === 1).length;
  if (good === 0 || good === items.length) throw new Error('样本里必须同时有 good 和 bad，否则没法比较排序');
  const dims = raw.dims ?? Object.keys(items[0].dims);
  return { radar: raw.radar, dims, items };
}

/**
 * 网格搜索权重：每维按 step 取整，总和必须等于 1。
 * 5 个维度、step 0.05 → 只用枚举约 1 万组，毫秒级。
 */
export function calibrate(file: LabelFile, step = 0.05, topN = 3): WeightResult[] {
  const dims = file.dims ?? Object.keys(file.items[0].dims);
  const steps = Math.round(1 / step);
  const results: WeightResult[] = [];

  const pairs = file.items.filter((i) => i.label === 1).flatMap((g) =>
    file.items.filter((i) => i.label === 0).map((b) => ({ g, b }))
  );

  // 递归枚举所有 sum(units) == steps 的组合
  const units: number[] = new Array(dims.length).fill(0);
  const walk = (idx: number, left: number): void => {
    if (idx === dims.length - 1) {
      units[idx] = left;
      const w: Record<string, number> = {};
      dims.forEach((d, i) => (w[d] = Number((units[i] / steps).toFixed(2))));

      const ps = pairs.map(({ g, b }) => ({
        good: dims.reduce((acc, d, i) => acc + (units[i] / steps) * (g.dims[d] ?? 0), 0),
        bad: dims.reduce((acc, d, i) => acc + (units[i] / steps) * (b.dims[d] ?? 0), 0),
      }));
      const a = auc(ps);
      const pw = ps.length ? ps.reduce((acc, p) => acc + (p.good > p.bad ? 1 : p.good === p.bad ? 0.5 : 0), 0) / ps.length : 0.5;
      results.push({ weights: w, auc: Number(a.toFixed(4)), pairwise: Number(pw.toFixed(4)) });
      return;
    }
    for (let u = 0; u <= left; u++) {
      units[idx] = u;
      walk(idx + 1, left - u);
    }
  };
  walk(0, steps);

  // 排序：先看排序能力，再看离「平均权重」有多远。
  // 同样 AUC 的两组权重里，越接近平均的越不容易过拟合，优先拿它。
  const uniform = 1 / dims.length;
  const dist = (w: Record<string, number>): number =>
    dims.reduce((acc, d) => acc + Math.abs((w[d] ?? 0) - uniform), 0);
  results.sort((a, b) => b.auc - a.auc || b.pairwise - a.pairwise || dist(a.weights) - dist(b.weights));
  // 相邻的权重组合几乎等价（AUC 都是 1.000 时尤其明显），
  // 所以按 L1 距离去重：差异不到 0.25 的视为同一组，否则 Top3 会全是同一个点的邻居。
  const picked: WeightResult[] = [];
  for (const r of results) {
    const dup = picked.some(
      (p) => dims.reduce((acc, d) => acc + Math.abs((p.weights[d] ?? 0) - (r.weights[d] ?? 0)), 0) < 0.25
    );
    if (!dup) picked.push(r);
    if (picked.length >= topN) break;
  }
  return picked;
}

/** 给人看的报告文本。 */
export function formatCalibration(file: LabelFile, top: WeightResult[]): string {
  const dims = file.dims ?? [];
  const good = file.items.filter((i) => i.label === 1).length;
  const lines: string[] = [];
  lines.push(`样本 ${file.items.length} 条（该进 ${good} / 不该进 ${file.items.length - good}）`);
  lines.push(`维度：${dims.join(' / ')}`);
  lines.push('');
  top.forEach((r, i) => {
    const w = dims.map((d) => `${d} ${(r.weights[d] ?? 0).toFixed(2)}`).join('  ');
    lines.push(`#${i + 1}  AUC ${r.auc.toFixed(3)}  两两正确率 ${r.pairwise.toFixed(3)}`);
    lines.push(`    ${w}`);
  });
  lines.push('');
  lines.push('说明：AUC 0.5 = 和瞎猜一样，0.8 以上算能用。样本少于 30 条时结论很容易过拟合。');
  return lines.join('\n');
}
