#!/usr/bin/env node
/**
 * audit.mjs 跨线 URL 交集回归测试（独立离线，不联网、不读真实导出、不碰数据库）。
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-fixaudit.mjs
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditOfflineData } from './audit.mjs';

const AUDIT_PATH = fileURLToPath(new URL('./audit.mjs', import.meta.url));
const PUBLISHED_AUDIT_WRAPPER = fileURLToPath(new URL('./published-audit.sh', import.meta.url));
const WORKFLOW_PATH = fileURLToPath(new URL('../../.github/workflows/audit.yml', import.meta.url));
const NOW = '2026-12-18T12:00:00.000Z';

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), JSON.stringify(value), 'utf8');
}

function topicEntry(id, url, extra = {}) {
  return { item_id: id, radar: 'topic', title: `选题${id}`, url, pass: true, ...extra };
}

function gameEntry(id, url, extra = {}) {
  return { item_id: id, radar: 'game', title: `游戏${id}`, url, pass: true, stage: 'upcoming', ...extra };
}

function socialEntry(id, url, extra = {}) {
  return { key: `s-${id}`, platform: 'web', title: `素材${id}`, url, total: 70, decayed: 60, hours_ago: 10, ...extra };
}

function writeWindows(dir, { topic1, gameEntries, gameFresh, social24 }) {
  writeJson(dir, 'topic-1.json', { radar: 'topic', days: 1, entries: topic1 });
  writeJson(dir, 'topic-3.json', { radar: 'topic', days: 3, entries: [topicEntry(903, 'https://example.test/only-topic-3')] });
  writeJson(dir, 'topic-7.json', { radar: 'topic', days: 7, entries: [topicEntry(907, 'https://example.test/topic-7')] });
  writeJson(dir, 'topic-14.json', { radar: 'topic', days: 14, entries: [topicEntry(914, 'https://example.test/topic-14')] });
  writeJson(dir, 'game-14.json', {
    radar: 'game',
    days: 14,
    entries: gameEntries,
    fresh: gameFresh ?? [topicEntry(991, 'https://example.test/fresh-base', { stage: 'fresh' })],
  });
  for (const hours of [24, 48, 72]) {
    const entries = hours === 24
      ? social24
      : [socialEntry(900 + hours, `https://example.test/social-${hours}`)];
    writeJson(dir, `social-${hours}.json`, { window_hours: hours, entries });
  }
}

function buildNineCrossDuplicates(dir) {
  mkdirSync(dir, { recursive: true });
  const topic1 = [];
  for (let i = 1; i <= 3; i++) {
    topic1.push(topicEntry(i, `https://www.Example.test/news/${i}/?utm_source=radar#top`));
  }
  for (let i = 4; i <= 6; i++) {
    topic1.push(topicEntry(i, `https://example.test/social/${i}`));
  }
  // 以下都不应计入跨线交集：没过线、观察、非目标窗口。
  // 创意新游 fresh 已纳入跨线交集：fresh-only 与 topic-1 的 /fresh-only 构成第 10 个跨线重复。
  topic1.push(topicEntry(21, 'https://example.test/not-passed', { pass: false }));
  topic1.push(topicEntry(22, 'https://example.test/watch'));
  topic1.push(topicEntry(23, 'https://example.test/fresh-only'));
  topic1.push(topicEntry(24, 'https://example.test/only-topic1'));
  topic1.push(topicEntry(25, 'https://example.test/social48-only'));

  const gameEntries = [];
  for (let i = 1; i <= 3; i++) {
    gameEntries.push(gameEntry(101 + i, `https://example.test/news/${i}`));
  }
  for (let i = 7; i <= 9; i++) {
    gameEntries.push(gameEntry(100 + i, `https://example.test/game/${i}`));
  }
  gameEntries.push(gameEntry(121, 'https://example.test/not-passed', { stage: 'launch' }));
  gameEntries.push(gameEntry(122, 'https://example.test/watch', { watch: true, stage: undefined, pass: false }));
  gameEntries.push(gameEntry(123, 'https://example.test/only-topic-3', { stage: 'surge' }));

  const gameFresh = [topicEntry(991, 'https://example.test/fresh-only', { stage: 'fresh' })];

  const social24 = [];
  for (let i = 4; i <= 6; i++) {
    social24.push(socialEntry(i, `http://Example.TEST/social/${i}/?from=x`));
  }
  for (let i = 7; i <= 9; i++) {
    social24.push(socialEntry(i, `https://example.test/game/${i}?utm_medium=y`));
  }
  writeWindows(dir, { topic1, gameEntries, gameFresh, social24 });
  // topic-3 / social-48 与其它线重合，但不在跨线口径的三个窗口内。
  writeJson(dir, 'topic-3.json', {
    radar: 'topic',
    days: 3,
    entries: [topicEntry(903, 'https://example.test/only-topic-3'), topicEntry(904, 'https://example.test/social48-only')],
  });
  writeJson(dir, 'social-48.json', {
    window_hours: 48,
    entries: [socialEntry(48, 'https://example.test/social48-only'), socialEntry(49, 'https://example.test/only-topic-3')],
  });
}

function buildHealthyNoCross(dir) {
  mkdirSync(dir, { recursive: true });
  writeWindows(dir, {
    topic1: [topicEntry(1, 'https://example.test/topic/1')],
    gameEntries: [gameEntry(101, 'https://example.test/game/101')],
    social24: [socialEntry(1, 'https://example.test/social/1')],
  });
}

function runCli(args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', AUDIT_PATH, ...args], {
    encoding: 'utf8',
  });
}

function dupCheck(report) {
  return report.checks.find((c) => c.key === 'duplicates');
}

const root = mkdtempSync(join(tmpdir(), 'radar-fixaudit-'));
try {
  console.log('\n[1] 跨线 URL 交集：精确命中 10 个（含 fresh），且只取指定窗口/口径');
  const nineDir = join(root, 'nine');
  buildNineCrossDuplicates(nineDir);
  const nineReport = auditOfflineData({ dataDir: nineDir, now: NOW });
  const nineCheck = dupCheck(nineReport);
  const crossNotes = nineCheck.notes.filter((n) => n.includes('跨线同链接'));
  const crossUrls = nineCheck.stats.cross_line.urls;
  ok('10 个跨线同链接全部列为信息提示', crossNotes.length === 10 && nineCheck.stats.cross_line.duplicates === 10 && crossUrls.length === 10, JSON.stringify(crossNotes));
  ok('跨线同链接不再让重复占位检查变成异常', nineCheck.status === 'ok' && nineCheck.issues.length === 0 && nineCheck.summary.includes('跨线同链接 10 个'), nineCheck.summary);
  ok('规范 URL 归一后命中（www/协议/大小写/查询参数/尾斜杠）', crossUrls.includes('example.test/news/1') && crossUrls.includes('example.test/social/4') && crossUrls.includes('example.test/game/7'));
  ok('没过线条目不参与交集', !crossUrls.some((u) => u.includes('not-passed')));
  ok('game-14 观察条目不参与交集', !crossUrls.some((u) => u.includes('watch')));
  // fresh 创意池现在纳入跨线交集，原「不参与」断言翻转为必须命中。
  ok('game-14 fresh 参与交集', crossUrls.includes('example.test/fresh-only'));
  ok('非目标窗口 topic-3 / social-48 不参与交集', !crossUrls.some((u) => u.includes('only-topic-3') || u.includes('social48-only')));
  ok('跨线提示为信息提示并标明双方', crossNotes.every((n) => n.includes('正常，三榜独立入选') && n.includes('同时出现在')));
  ok('跨线计数标注口径', nineCheck.summary.includes('topic-1 过线') && nineCheck.summary.includes('game-14 非观察') && nineCheck.summary.includes('social-24') && nineCheck.summary.includes('仅信息提示'));

  console.log('\n[2] 没有交集时为正常');
  const cleanDir = join(root, 'clean');
  buildHealthyNoCross(cleanDir);
  const cleanCheck = dupCheck(auditOfflineData({ dataDir: cleanDir, now: NOW }));
  ok('三线无重合：重复占位正常且跨线 0 个', cleanCheck.status === 'ok' && cleanCheck.stats.cross_line.complete === true && cleanCheck.stats.cross_line.duplicates === 0, JSON.stringify(cleanCheck));

  console.log('\n[3] 缺文件 / 缺字段报未知');
  for (const missingFile of ['topic-1.json', 'game-14.json', 'social-24.json']) {
    const dir = join(root, `missing-${missingFile}`);
    cpSync(nineDir, dir, { recursive: true });
    rmSync(join(dir, missingFile));
    const check = dupCheck(auditOfflineData({ dataDir: dir, now: NOW }));
    ok(`缺 ${missingFile}：重复占位为未知并点名跨线`, check.status === 'unknown' && check.unknowns.some((u) => u.includes('跨线') && u.includes(missingFile)), JSON.stringify(check.unknowns));
  }

  const missingUrlDir = join(root, 'missing-url');
  buildHealthyNoCross(missingUrlDir);
  writeJson(missingUrlDir, 'game-14.json', {
    radar: 'game',
    days: 14,
    entries: [gameEntry(101, 'https://example.test/game/101'), gameEntry(102, undefined)],
    fresh: [],
  });
  const missingUrlCheck = dupCheck(auditOfflineData({ dataDir: missingUrlDir, now: NOW }));
  ok('缺 URL：跨线交集未知而不是正常', missingUrlCheck.status === 'unknown' && missingUrlCheck.unknowns.some((u) => u.includes('跨线') && u.includes('缺少有效 URL')), JSON.stringify(missingUrlCheck.unknowns));

  const missingPassDir = join(root, 'missing-pass');
  buildHealthyNoCross(missingPassDir);
  writeJson(missingPassDir, 'topic-1.json', {
    radar: 'topic',
    days: 1,
    entries: [{ item_id: 1, radar: 'topic', title: '选题1', url: 'https://example.test/topic/1' }],
  });
  const missingPassCheck = dupCheck(auditOfflineData({ dataDir: missingPassDir, now: NOW }));
  ok('缺 pass 标记：跨线交集未知而不是正常', missingPassCheck.status === 'unknown' && missingPassCheck.unknowns.some((u) => u.includes('跨线') && u.includes('pass')), JSON.stringify(missingPassCheck.unknowns));

  const emptyDir = join(root, 'empty');
  mkdirSync(emptyDir, { recursive: true });
  const emptyCheck = dupCheck(auditOfflineData({ dataDir: emptyDir, now: NOW }));
  ok('空目录：重复占位为未知', emptyCheck.status === 'unknown');

  console.log('\n[4] CLI：空数据不判红，跨线只提示退出 0，真实异常仍退出 1');
  const rEmpty = runCli([`--dir=${emptyDir}`, `--now=${NOW}`]);
  ok('空数据 CLI 退出 0 且报告未知', rEmpty.status === 0 && rEmpty.stdout.includes('未知'), `status=${rEmpty.status} stderr=${rEmpty.stderr}`);
  const rNine = runCli([`--dir=${nineDir}`, `--now=${NOW}`]);
  ok('跨线只提示：CLI 退出 0 并输出提示明细', rNine.status === 0 && rNine.stdout.includes('跨线同链接 10 个') && rNine.stdout.includes('提示：') && rNine.stdout.includes('跨线同链接（正常，三榜独立入选）'), `status=${rNine.status}`);
  const rNineJson = runCli([`--dir=${nineDir}`, `--now=${NOW}`, '--json']);
  let parsed = null;
  try {
    parsed = JSON.parse(rNineJson.stdout);
  } catch {
    parsed = null;
  }
  ok('JSON 报告含跨线计数且不把跨线当异常', rNineJson.status === 0 && parsed && dupCheck(parsed).stats.cross_line.duplicates === 10 && dupCheck(parsed).issues.length === 0 && dupCheck(parsed).notes.length === 10, `status=${rNineJson.status}`);

  // 跨线变为提示后，真正的异常（线内重复）仍必须拦住。
  const dupDir = join(root, 'nine-with-inline-dup');
  cpSync(nineDir, dupDir, { recursive: true });
  const dupTopic = JSON.parse(readFileSync(join(dupDir, 'topic-1.json'), 'utf8'));
  dupTopic.entries.push({ ...dupTopic.entries[0], item_id: 999 });
  writeJson(dupDir, 'topic-1.json', dupTopic);
  const dupReport = auditOfflineData({ dataDir: dupDir, now: NOW });
  const dupCheckOne = dupCheck(dupReport);
  ok('真实的线内重复仍判异常', dupCheckOne.status === 'anomaly' && dupCheckOne.issues.some((i) => i.type === 'duplicate'), JSON.stringify(dupCheckOne.issues));
  const rDup = runCli([`--dir=${dupDir}`, `--now=${NOW}`]);
  ok('真实异常 CLI 仍退出 1', rDup.status === 1 && rDup.stdout.includes('三线重复占位（异常）'), `status=${rDup.status}`);

  console.log('\n[5] CI 工作流静态约定');
  const workflow = readFileSync(WORKFLOW_PATH, 'utf8');
  ok('离线循环排除联网与快照测试', workflow.includes('EXCLUDED=') && workflow.includes('scripts/test-bili-discover.mjs') && workflow.includes('scripts/test-snapshots.mjs'));
  ok('不再用空 public/data 做线上体检', !workflow.includes('audit.mjs --dir=public/data'));
  ok('独立 job 只读 checkout gh-pages 的 data 并用 main 脚本分析', workflow.includes('published-data-audit:') && workflow.includes('ref: gh-pages') && workflow.includes('sparse-checkout: data') && workflow.includes('DATA_DIR: ${{ github.workspace }}/pages/data') && workflow.includes('working-directory: main/app') && workflow.includes('scripts/published-audit.sh "$DATA_DIR"'));
  ok('线上体检报告保留：step summary + artifact', workflow.includes('PUBLISHED_AUDIT_REPORT') && workflow.includes('actions/upload-artifact@v4') && workflow.includes('if: always()'));
  ok('线上数据异常不直接算代码失败（交出 wrapper 分类处理）', workflow.includes('bash scripts/published-audit.sh "$DATA_DIR"') && !workflow.includes('node --disable-warning=ExperimentalWarning scripts/audit.mjs --dir="$DATA_DIR" | tee'));

  console.log('\n[6] 线上数据体检封装：数据异常只提示、脚本错误仍失败');
  const spawnWrapper = (dir, extra = []) => {
    const reportPath = join(root, `published-report-${Math.random().toString(36).slice(2)}.md`);
    const summaryPath = join(root, `published-summary-${Math.random().toString(36).slice(2)}.md`);
    const r = spawnSync('bash', [PUBLISHED_AUDIT_WRAPPER, dir, `--now=${NOW}`, ...extra], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath, PUBLISHED_AUDIT_REPORT: reportPath },
    });
    return { ...r, reportPath, summaryPath };
  };
  const healthyDir = join(root, 'wrapper-healthy');
  cpSync(cleanDir, healthyDir, { recursive: true });
  const healthyGame = JSON.parse(readFileSync(join(healthyDir, 'game-14.json'), 'utf8'));
  healthyGame.entries.push(
    gameEntry(102, 'https://example.test/game/102', { stage: 'launch' }),
    gameEntry(103, 'https://example.test/game/103', { stage: 'surge' })
  );
  writeJson(healthyDir, 'game-14.json', healthyGame);
  const healthyRun = spawnWrapper(healthyDir);
  ok('健康数据：退出 0、无 warning、报告落盘', healthyRun.status === 0 && !healthyRun.stdout.includes('::warning') && readFileSync(healthyRun.reportPath, 'utf8').includes('# 离线体检报告'), `status=${healthyRun.status}`);
  ok('健康数据：报告同时写入 step summary', readFileSync(healthyRun.summaryPath, 'utf8').includes('# 离线体检报告'));
  const dirtyRun = spawnWrapper(dupDir);
  ok('数据异常（线内重复）：退出 0 只给 warning', dirtyRun.status === 0 && dirtyRun.stdout.includes('::warning') && !dirtyRun.stdout.includes('::error'), `status=${dirtyRun.status}`);
  ok('数据异常时报告仍完整保留', readFileSync(dirtyRun.reportPath, 'utf8').includes('三线重复占位（异常）') && readFileSync(dirtyRun.summaryPath, 'utf8').includes('三线重复占位（异常）'));
  const brokenRun = spawnWrapper(cleanDir, ['--source-stale-hours=0']);
  ok('体检脚本参数/代码错误：非 0 退出并 error', brokenRun.status === 2 && brokenRun.stdout.includes('::error'), `status=${brokenRun.status} out=${brokenRun.stdout.slice(0, 200)}`);
  // 直接跑 audit 才能校验：数据异常本身仍是 1（别把脚本层的 0 误当 audit 也 0）
  ok('audit 原样：数据异常仍返回 1', runCli([`--dir=${dupDir}`, `--now=${NOW}`]).status === 1);
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? '全部通过' : '有失败'}：${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
