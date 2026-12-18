// 发布前门禁：推上 gh-pages 之前，把「残缺产物」挡在仓库外面。
//
// 背景：2026-12-13 的 social 轻量轮只产 social-*.json，却用整目录覆盖发布了 gh-pages，
// 把 game/topic/存档/日报 的数据全抹掉了，站点 20 小时停在「载入中…」。
// 光靠「发布后再 curl」不够——那时候坏产物已经在线上了。所以在这里先查一遍。
//
// 用法：node scripts/check-publish.mjs <目录> [all|social|radar]
// 退出码：0 = 全部通过；1 = 有缺失或坏文件（并打印具体是哪一条）。
//
// 只检查页面依赖的文件、结构和窗口标记。分数、分池等业务规则由 selftest 负责。

import { readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** 静态文件：存在且不像空壳。 */
const STATIC_FILES = [
  ['index.html', 200],
  ['app.js', 1000],
  ['style.css', 1],
];

/** 短窗口可能没有新稿，保留原有 14 天榜单的非空检查。 */
const DATA_FILES = [
  {
    path: 'data/stats.json',
    check: (j) => Number.isInteger(j?.items) && j.items > 0 && Number.isFinite(Date.parse(j.generated_at)),
    hint: '缺少有效的条目数或生成时间',
  },
  {
    path: 'data/sources.json',
    check: (j) => Array.isArray(j) && j.length > 0,
    hint: '信源列表缺失或为空',
  },
  {
    path: 'data/game-14.json',
    check: (j) => j?.radar === 'game' && j.days === 14 && Array.isArray(j.entries) && j.entries.length > 0 && Array.isArray(j.fresh),
    hint: '重点游戏窗口错误、entries 为空或缺少 fresh 数组',
  },
  ...[1, 3, 7, 14].map((days) => ({
    path: `data/topic-${days}.json`,
    check: (j) => j?.radar === 'topic' && j.days === days && Array.isArray(j.entries) && (days !== 14 || j.entries.length > 0),
    hint: `应为 ${days} 天重点新闻，entries 应为${days === 14 ? '非空' : ''}数组`,
  })),
  {
    path: 'data/archive-weekly.json',
    check: (j) => Array.isArray(j) && j.length > 0,
    hint: '不是非空数组（存档周报没有产出）',
  },
  ...[24, 48, 72].map((hours) => ({
    path: `data/social-${hours}.json`,
    check: (j) => j?.window_hours === hours && Array.isArray(j.entries),
    hint: `应为 ${hours} 小时推特素材，entries 应为数组`,
  })),
  {
    path: 'data/weekly-picks.json',
    check: (j) => j && Array.isArray(j.topics) && Array.isArray(j.games),
    hint: '缺少 topics/games 数组（本周精选没有产出）',
  },
];

/**
 * 检查一个发布目录。
 * @param {string} dir 例如 .ghp
 * @param {'all'|'social'|'radar'} scope 本轮产物可分开验，最终发布目录始终验全量
 * @returns {string[]} 问题列表；空数组表示通过
 */
export function checkPublish(dir, scope = 'all') {
  if (!['all', 'social', 'radar'].includes(scope)) return ['检查范围应为 all、social 或 radar'];
  const problems = [];

  for (const [rel, minSize] of STATIC_FILES) {
    if (scope === 'social') continue;
    const p = join(dir, rel);
    if (!existsSync(p)) {
      problems.push(`缺少 ${rel}`);
      continue;
    }
    const stat = statSync(p);
    if (!stat.isFile()) {
      problems.push(`${rel} 不是文件`);
      continue;
    }
    const size = stat.size;
    if (size < minSize) problems.push(`${rel} 只有 ${size} 字节（应 ≥ ${minSize}）`);
  }

  for (const f of DATA_FILES) {
    const social = f.path.startsWith('data/social-');
    if ((scope === 'social' && !social) || (scope === 'radar' && social)) continue;
    const p = join(dir, f.path);
    if (!existsSync(p)) {
      problems.push(`缺少 ${f.path}`);
      continue;
    }
    let j;
    try {
      j = JSON.parse(readFileSync(p, 'utf8'));
    } catch (e) {
      problems.push(`${f.path} 不是合法 JSON（${e.message}）`);
      continue;
    }
    if (!f.check(j)) problems.push(`${f.path} ${f.hint}`);
  }

  return problems;
}

/** 直接执行时当命令行用。 */
const invoked = process.argv[1] && process.argv[1].endsWith('check-publish.mjs');
if (invoked) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('用法：node scripts/check-publish.mjs <目录> [all|social|radar]');
    process.exit(1);
  }
  const scope = process.argv[3] ?? 'all';
  const problems = checkPublish(dir, scope);
  if (problems.length) {
    console.error(`✗ 发布前门禁未通过（${problems.length} 项）：`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`✓ 发布前门禁通过：${dir}（${scope}）`);
}
