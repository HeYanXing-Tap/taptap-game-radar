// 每轮跑完把信源健康和选题口吻检查写进 GitHub Actions 的 Job Summary。
//
// 背景：IGN 从 2026-12-01 起每天 403、fail_streak 已经到 15，但流水线一直是绿的，
// 没人看得到「有几个源在持续失败」。这里只读数据库和导出的榜单，不联网。
//
// 用法：node scripts/health-report.mjs [radar.db]
// 输出：Markdown 到 stdout（workflow 里 >> $GITHUB_STEP_SUMMARY）。

import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditTopicVoice } from '../src/topic-board.ts';

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));
const dbPath = process.argv[2] || join(APP_ROOT, 'data', 'radar.db');

// social 轮没有导出选题。指定了其他数据库时也不混入本地看板的数据。
if (process.env.SOCIAL_ONLY !== 'true' && !process.argv[2]) {
  console.log('### 选题口吻\n');
  let file;
  try {
    const { checked, pending } = auditTopicVoice((days) => {
      file = `topic-${days}.json`;
      const data = JSON.parse(readFileSync(join(APP_ROOT, 'public', 'data', file), 'utf8'));
      if (data.radar !== 'topic' || data.days !== days || !Array.isArray(data.entries) ||
          data.entries.some((e) => !Number.isInteger(e?.item_id) || typeof e.pass !== 'boolean')) throw new Error(file);
      return data.entries;
    });
    const passing = pending.filter((e) => e.pass).length;
    console.log(`- 跨窗口去重后检查 ${checked} 条，命中口吻规则 **${pending.length}** 条，其中过线 ${passing} 条。`);
    if (pending.length) {
      const ids = pending.slice(0, 10).map((e) => e.item_id);
      console.log(`- 待复核 ID（过线优先）${ids.join('、')}。需要批量清洗时，手动运行 daily-radar 并勾选 polish。`);
    }
  } catch {
    console.log(`- ${file} 缺失或格式不符，本轮未能检查完整榜单。`);
  }
  console.log('');
}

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
