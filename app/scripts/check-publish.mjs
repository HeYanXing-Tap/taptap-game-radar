// 发布前门禁：推上 gh-pages 之前，把「残缺产物」挡在仓库外面。
//
// 背景：2026-12-13 的 social 轻量轮只产 social-*.json，却用整目录覆盖发布了 gh-pages，
// 把 game/topic/存档/日报 的数据全抹掉了，站点 20 小时停在「载入中…」。
// 光靠「发布后再 curl」不够——那时候坏产物已经在线上了。所以在这里先查一遍。
//
// 用法：node scripts/check-publish.mjs <发布目录>
// 退出码：0 = 全部通过；1 = 有缺失或坏文件（并打印具体是哪一条）。
//
// 校验清单刻意写得「笨」：只看文件在不在、能不能 json.parse、里面有没有东西。
// 不校验业务字段对不对——那是 selftest 的事，这里的职责只有一条：
// 别把空文件或缺文件推上线。

import { readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/** 静态文件：存在且不像空壳。 */
const STATIC_FILES = [
  ['index.html', 200],
  ['app.js', 1000],
];

/** 数据文件：存在、可解析、非空（social 允许 0 条但结构必须对）。 */
const DATA_FILES = [
  {
    path: 'data/game-14.json',
    check: (j) => Array.isArray(j?.entries) && j.entries.length > 0,
    hint: 'entries 为空（重点游戏四池没有产出）',
  },
  {
    path: 'data/topic-14.json',
    check: (j) => Array.isArray(j?.entries) && j.entries.length > 0,
    hint: 'entries 为空（重点新闻没有产出）',
  },
  {
    path: 'data/archive-weekly.json',
    check: (j) => Array.isArray(j) && j.length > 0,
    hint: '不是非空数组（存档周报没有产出）',
  },
  {
    path: 'data/social-72.json',
    check: (j) => j && Array.isArray(j.entries),
    hint: '缺少 entries 数组（推特素材结构不对）',
  },
  {
    path: 'data/social-24.json',
    check: (j) => j && Array.isArray(j.entries),
    hint: '缺少 entries 数组（social-24 结构不对）',
  },
  {
    path: 'data/social-48.json',
    check: (j) => j && Array.isArray(j.entries),
    hint: '缺少 entries 数组（social-48 结构不对）',
  },
  {
    path: 'data/weekly-picks.json',
    check: (j) => j && Array.isArray(j.topics) && Array.isArray(j.games),
    hint: '缺少 topics/games 数组（本周精选没有产出）',
  },
];

/**
 * 检查一个发布目录。
 * @param {string} dir 例如 .ghp
 * @returns {string[]} 问题列表；空数组表示通过
 */
export function checkPublish(dir) {
  const problems = [];

  for (const [rel, minSize] of STATIC_FILES) {
    const p = join(dir, rel);
    if (!existsSync(p)) {
      problems.push(`缺少 ${rel}`);
      continue;
    }
    const size = statSync(p).size;
    if (size < minSize) problems.push(`${rel} 只有 ${size} 字节（应 ≥ ${minSize}）`);
  }

  for (const f of DATA_FILES) {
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
    console.error('用法：node scripts/check-publish.mjs <发布目录>');
    process.exit(1);
  }
  const problems = checkPublish(dir);
  if (problems.length) {
    console.error(`✗ 发布前门禁未通过（${problems.length} 项）：`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`✓ 发布前门禁通过：${dir} 的静态文件与 4 个核心数据文件都在且非空`);
}
