#!/usr/bin/env node
/**
 * audit.mjs 跨线 URL 计数回归：game-14 的创意新游 fresh 池必须计入跨线交集，
 * watch 观察条目与未过线的 topic 条目不计入。
 *
 * 独立离线：只在系统临时目录生成夹具，不联网、不读真实导出/数据库/密钥、不调模型。
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-freshcheck.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditOfflineData } from './audit.mjs';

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
  return { item_id: 1000 + id, radar: 'game', title: `游戏${id}`, url, pass: true, stage: 'upcoming', ...extra };
}

function freshEntry(id, url, extra = {}) {
  return { item_id: 2000 + id, radar: 'topic', title: `创意新游${id}`, url, stage: 'fresh', ...extra };
}

function socialEntry(id, url) {
  return { key: `s-${id}`, platform: 'web', title: `素材${id}`, url, total: 70, decayed: 60, hours_ago: 10 };
}

/**
 * 真实样本同形夹具：
 * - game-14 entries 22 条：20 条非观察 + 2 条 watch；
 * - game-14 fresh 3 条：1 条与 topic-1 重叠（第 9 个跨线重复），2 条不重叠，
 *   其中 1 条只与 topic-1 未过线条目同 URL（不该算重复）；
 * - 跨线重复：entries 贡献 8 个（topic↔game 3、topic↔social 3、game↔social 2），
 *   fresh 贡献 1 个，合计 9 个；watch 与未过线条目都不参与。
 */
function buildFixture(dir, { freshInGame = true, fallbackFresh } = {}) {
  mkdirSync(dir, { recursive: true });

  const topic1 = [];
  let tid = 1;
  for (let i = 1; i <= 3; i++) topic1.push(topicEntry(tid++, `https://example.test/news/${i}`));
  for (let i = 1; i <= 3; i++) topic1.push(topicEntry(tid++, `https://example.test/topic-social/${i}`));
  topic1.push(topicEntry(tid++, 'https://example.test/fresh-dup'));
  topic1.push(topicEntry(tid++, 'https://example.test/watch-only'));
  topic1.push(topicEntry(tid++, 'https://example.test/topic-only'));
  topic1.push(topicEntry(tid++, 'https://example.test/topic-not-passed', { pass: false }));
  writeJson(dir, 'topic-1.json', { radar: 'topic', days: 1, entries: topic1 });
  for (const days of [3, 7, 14]) {
    writeJson(dir, `topic-${days}.json`, {
      radar: 'topic',
      days,
      entries: [topicEntry(days, `https://example.test/topic-${days}`, { pass: true })],
    });
  }

  const gameEntries = [];
  for (let i = 1; i <= 3; i++) gameEntries.push(gameEntry(i, `https://example.test/news/${i}`));
  for (let i = 1; i <= 2; i++) gameEntries.push(gameEntry(10 + i, `https://example.test/game-social/${i}`));
  for (let i = 1; i <= 15; i++) gameEntries.push(gameEntry(100 + i, `https://example.test/game-unique/${i}`));
  for (let i = 1; i <= 2; i++) {
    gameEntries.push(
      gameEntry(200 + i, i === 1 ? 'https://example.test/watch-only' : 'https://example.test/watch-unique', {
        watch: true,
        stage: undefined,
        pass: false,
      }),
    );
  }
  const fresh = [
    freshEntry(1, 'https://example.test/fresh-dup'),
    freshEntry(2, 'https://example.test/fresh-unique'),
    freshEntry(3, 'https://example.test/topic-not-passed'),
  ];
  const game14 = { radar: 'game', days: 14, entries: gameEntries };
  if (freshInGame) game14.fresh = fresh;
  writeJson(dir, 'game-14.json', game14);
  if (fallbackFresh) writeJson(dir, 'game-fresh.json', fallbackFresh);

  const social24 = [];
  let sid = 1;
  for (let i = 1; i <= 2; i++) social24.push(socialEntry(sid++, `https://example.test/game-social/${i}`));
  for (let i = 1; i <= 3; i++) social24.push(socialEntry(sid++, `https://example.test/topic-social/${i}`));
  social24.push(socialEntry(sid++, 'https://example.test/social-only'));
  writeJson(dir, 'social-24.json', { window_hours: 24, entries: social24 });
  for (const hours of [48, 72]) {
    writeJson(dir, `social-${hours}.json`, {
      window_hours: hours,
      entries: [socialEntry(900 + hours, `https://example.test/social-${hours}`)],
    });
  }

  writeJson(dir, 'sources.json', [
    { id: 'ign', name: 'IGN', enabled: 1, fail_streak: 0, last_ok_at: '2026-12-18T10:30:00.000Z' },
  ]);
  writeJson(dir, 'stats.json', { generated_at: '2026-12-18T11:00:00.000Z' });
  writeJson(dir, 'manifest.json', { generated_at: '2026-12-18T11:00:00.000Z' });
}

function dupCheck(dir) {
  const report = auditOfflineData({ dataDir: dir, now: NOW });
  const check = report.checks.find((c) => c.key === 'duplicates');
  return { report, check, crossNotes: check.notes.filter((n) => n.includes('跨线同链接')) };
}

const root = mkdtempSync(join(tmpdir(), 'radar-freshcheck-'));
try {
  console.log('\n[1] 真实样本同形：game-14 计入 fresh 后应为 23 条 / 9 个跨线重复（原 20 / 8）');
  const dir = join(root, 'fresh-in-game14');
  buildFixture(dir, { freshInGame: true });
  const { check, crossNotes } = dupCheck(dir);
  ok(
    '跨线 URL 计数含 fresh：game 23 / topic 9 / social 6',
    check.stats.cross_line.complete === true &&
      check.stats.cross_line.game_urls === 23 &&
      check.stats.cross_line.topic_urls === 9 &&
      check.stats.cross_line.social_urls === 6,
    JSON.stringify(check.stats.cross_line),
  );
  ok(
    '跨线重复 9 个（entries 8 + fresh 1）',
    check.stats.cross_line.duplicates === 9 && crossNotes.length === 9,
    `${check.stats.cross_line.duplicates} / ${crossNotes.length}`,
  );
  ok(
    'fresh 命中的重复被报出并标明 game-14.json#fresh',
    crossNotes.some(
      (n) => n.includes('example.test/fresh-dup') && n.includes('game-14.json#fresh 第 1 条') && n.includes('topic-1.json 第 7 条'),
    ),
    JSON.stringify(crossNotes),
  );
  ok(
    'watch 观察条目不计入（watch-only 不是跨线重复）',
    !crossNotes.some((n) => n.includes('watch')),
    JSON.stringify(crossNotes),
  );
  ok(
    '未过线 topic 不计入（topic-not-passed 不是跨线重复）',
    !crossNotes.some((n) => n.includes('topic-not-passed')),
    JSON.stringify(crossNotes),
  );
  ok(
    '摘要写明 game-14 含创意池 23 条与 9 个重复',
    check.summary.includes('跨线同链接 9 个') &&
      check.summary.includes('game-14 非观察（含创意池） 23 条') &&
      check.summary.includes('topic-1 过线 9 条') &&
      check.summary.includes('social-24 6 条'),
    check.summary,
  );
  ok('夹具本身无线内重复（只有跨线重复）', check.stats.game.duplicates === 0 && check.stats.topic.duplicates === 0 && check.stats.social.duplicates === 0, JSON.stringify(check.stats));

  console.log('\n[2] 兼容旧导出：game-14 无 fresh 数组时按 game-fresh.json 计入');
  const fallbackDir = join(root, 'fallback-fresh');
  buildFixture(fallbackDir, {
    freshInGame: false,
    fallbackFresh: [
      freshEntry(1, 'https://example.test/fresh-dup'),
      freshEntry(2, 'https://example.test/fresh-unique'),
      freshEntry(3, 'https://example.test/topic-not-passed'),
    ],
  });
  const fallback = dupCheck(fallbackDir);
  ok(
    'fallback：game 23 条 / 跨线重复 9 个，仍标明 game-fresh.json 来源',
    fallback.check.stats.cross_line.game_urls === 23 &&
      fallback.check.stats.cross_line.duplicates === 9 &&
      fallback.crossNotes.some((n) => n.includes('example.test/fresh-dup') && n.includes('game-fresh.json 第 1 条')),
    JSON.stringify({ stats: fallback.check.stats.cross_line, notes: fallback.crossNotes }),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? '全部通过' : '有失败'}：${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
