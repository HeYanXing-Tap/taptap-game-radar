// 每轮跑完把「信源健康」写进 GitHub Actions 的 Job Summary（$GITHUB_STEP_SUMMARY）。
//
// 背景：IGN 从 2026-12-01 起每天 403、fail_streak 已经到 15，但流水线一直是绿的，
// 没人看得到「有几个源在持续失败」。这里只读数据库，不抓取、不改任何东西。
//
// 用法：node scripts/health-report.mjs [radar.db]
// 输出：Markdown 到 stdout（workflow 里 >> $GITHUB_STEP_SUMMARY）。

import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));
const dbPath = process.argv[2] || join(APP_ROOT, 'data', 'radar.db');

if (!existsSync(dbPath)) {
  console.log('### 信源健康\n\n（本次没有产出数据库，跳过）');
  process.exit(0);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const q = (sql, ...args) => db.prepare(sql).all(...args);

const out = [];
out.push('### 信源健康');
out.push('');

const sources = q('SELECT id, name, fail_streak, last_ok_at, last_fetch_at FROM sources WHERE enabled = 1');
const failing = sources.filter((s) => Number(s.fail_streak) > 0).sort((a, b) => b.fail_streak - a.fail_streak);
const ok = sources.length - failing.length;
out.push(`- 启用信源 **${sources.length}** 个：正常 ${ok} 个，当前失败 ${failing.length} 个`);
if (failing.length) {
  out.push('');
  out.push('| 连续失败 | 信源 | 最后一次成功 | 最后尝试 |');
  out.push('|---|---|---|---|');
  for (const s of failing.slice(0, 20)) {
    out.push(`| ${s.fail_streak} | ${s.name} | ${s.last_ok_at ?? '从未'} | ${s.last_fetch_at ?? '-'} |`);
  }
  if (failing.length > 20) out.push(`\n……还有 ${failing.length - 20} 个，见数据库 sources 表`);
} else {
  out.push('- 没有连续失败的信源');
}

try {
  const items = q('SELECT COUNT(*) AS n FROM items')[0]?.n ?? 0;
  const social = q('SELECT COUNT(*) AS n FROM social_items')[0]?.n ?? 0;
  const runs = q('SELECT id, kind, started_at, finished_at FROM runs ORDER BY id DESC LIMIT 3');
  out.push('');
  out.push(`- 库内条目 ${items} 条，推特素材 ${social} 条`);
  if (runs.length) {
    out.push('- 最近运行：' + runs.map((r) => `${r.kind} #${r.id} ${r.started_at}${r.finished_at ? '→' + r.finished_at : '（未结束）'}`).join('；'));
  }
} catch (e) {
  out.push(`- 统计失败：${e instanceof Error ? e.message : String(e)}`);
}

db.close();
console.log(out.join('\n'));
