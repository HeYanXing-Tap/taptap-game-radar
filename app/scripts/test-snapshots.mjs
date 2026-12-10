#!/usr/bin/env node
/**
 * snapshots.ts 自测（不联网、不花 token）。
 *
 * 用法：
 *   RADAR_DATA_DIR=/tmp/snaptest node --disable-warning=ExperimentalWarning scripts/test-snapshots.mjs
 *
 * 库的处理：db.ts 认 RADAR_DATA_DIR，所以把数据目录指到 /tmp/snaptest 就绝不会碰
 * app/data/radar.db。recordTodayFromCache() 需要有缓存数据才看得出效果，因此首次
 * 运行时从 `git show origin/main:app/data/radar.db` 拿一份只读副本；拿不到就退回
 * 拷本地库；都没有就在空库上跑（这一步允许写 0 条）。
 */
import { execFileSync, execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = dirname(APP_ROOT);
const DATA_DIR = process.env.RADAR_DATA_DIR || '/tmp/snaptest';
const DB_FILE = join(DATA_DIR, 'radar.db');

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name} ${detail}`);
  }
}

// ---------- 临时库 ----------
mkdirSync(DATA_DIR, { recursive: true });

if (!existsSync(DB_FILE)) {
  let made = false;
  // 从已提交的 origin/main 版本拿，行数稳定且不会撞上本地未落盘的 WAL
  try {
    execSync(`git show origin/main:app/data/radar.db > "${DB_FILE}"`, { cwd: REPO_ROOT, stdio: 'ignore' });
    made = true;
  } catch {
    /* 没有 git 或没有该分支 */
  }
  if (!made) {
    const local = join(APP_ROOT, 'data', 'radar.db');
    if (existsSync(local)) {
      // 连带 WAL/SHM 一起拷，否则可能读到半截数据
      copyFileSync(local, DB_FILE);
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(local + suffix)) copyFileSync(local + suffix, DB_FILE + suffix);
      }
      made = true;
    }
  }
  if (!made) {
    // 真的什么都没有：交给 db.ts 建空库，recordTodayFromCache() 应返回 0
    closeSync(openSync(DB_FILE, 'w'));
  }
}

// 环境变量必须在 import db.ts 之前生效，所以用动态 import。
const { exec, q } = await import('../src/db.ts');
const { ensureSnapshots, recordSnapshot, recordTodayFromCache, rising, localDay } = await import('../src/snapshots.ts');

function shift(day, delta) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + delta * 86_400_000).toISOString().slice(0, 10);
}

console.log('\n[1] ensureSnapshots()');
ensureSnapshots();
const table = q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'snapshots'`);
const index = q(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_snapshots_day'`);
ok('snapshots 表存在', table.length === 1);
ok('idx_snapshots_day 索引存在', index.length === 1);

console.log('\n[2] 临时库');
console.log(`  RADAR_DATA_DIR = ${DATA_DIR}`);
console.log(`  DB            = ${DB_FILE}`);
ok('没有写生产库 data/radar.db', !DB_FILE.includes(join('app', 'data')));

console.log('\n[3] 手工历史数据 + rising({days:7})');
const today = localDay();
const dayFrom = shift(today, -7);
// 只清测试作品 123，复制来的库其余数据不动
exec('DELETE FROM snapshots WHERE appid = ?', 123);
exec(
  `INSERT INTO snapshots (appid, day, name, reviews, plays) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(appid, day) DO UPDATE SET reviews = excluded.reviews, plays = excluded.plays`,
  123,
  dayFrom,
  '测试作品',
  100,
  5000
);
recordSnapshot(123, { name: '测试作品', reviews: 260, plays: 8000 });

const r7 = rising({ days: 7 });
const hit = r7.find((x) => x.appid === 123);
ok('7 天前的基线被选中', hit?.dayFrom === dayFrom, JSON.stringify(hit));
ok('最新一天是今天', hit?.dayTo === today, JSON.stringify(hit));
ok('reviewsDelta = 160', hit?.reviewsDelta === 160, String(hit?.reviewsDelta));
ok('ratio ≈ 1.6', hit != null && Math.abs(hit.ratio - 1.6) < 1e-9, String(hit?.ratio));
ok('没有 30 天窗口的历史时返回空数组', Array.isArray(rising({ days: 30 })) && rising({ days: 30 }).length === 0);

console.log('\n[4] recordTodayFromCache()');
const written = recordTodayFromCache();
console.log(`  写入条数：${written}`);
ok('写入条数在 0..500 之间', written >= 0 && written <= 500, String(written));

console.log('\n[5] rising({days:7, limit:5})');
const top = rising({ days: 7, limit: 5 });
console.log(JSON.stringify(top, null, 2));
ok('返回数组且不超过 5 条', Array.isArray(top) && top.length <= 5, String(top.length));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
