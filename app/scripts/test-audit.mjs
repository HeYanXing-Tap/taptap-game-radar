#!/usr/bin/env node
/**
 * audit.mjs 离线自测：不联网、不读真实导出、不碰数据库、不调模型。
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-audit.mjs
 * 所有数据都在系统临时目录生成，结束即删除。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditOfflineData, formatReport, DEFAULT_EXPORT_STALE_HOURS, DEFAULT_SOURCE_STALE_HOURS, PSEUDO_SOURCES } from './audit.mjs';
import { evidenceScore, parseEvidence } from '../src/evidence.ts';

const AUDIT_PATH = fileURLToPath(new URL('./audit.mjs', import.meta.url));
const NOW = '2026-12-18T12:00:00.000Z';
const FRESH = '2026-12-18T11:00:00.000Z';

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

const AXIS_KEYS = {
  topic: ['quirk', 'reach', 'window', 'craft', 'fit'],
  game: ['quality', 'category', 'business', 'momentum', 'landing'],
};

function axesFor(radar, score = 4) {
  return AXIS_KEYS[radar].map((key) => ({ key, score, why: '离线夹具' }));
}

function makeEntry(overrides = {}) {
  return {
    item_id: 1,
    radar: 'topic',
    title: '正常选题',
    url: 'https://media.test/topic/1',
    axes: axesFor('topic', 4),
    total: 80,
    pass: true,
    ...overrides,
  };
}

const GAME_FACTS = '累计评价数 1200｜好评率 92%｜播放中位数 12 万｜已上线 30 天';
/** 重点游戏夹具：total 必须由证据分算出（audit 已不再按五轴重算 game 总分）。 */
function gameEntry(overrides = {}) {
  const facts = overrides.facts ?? GAME_FACTS;
  const eventSources = overrides.event_sources ?? 2;
  const computed = evidenceScore({ ...parseEvidence(facts), sources: eventSources });
  return makeEntry({
    radar: 'game',
    axes: axesFor('game'),
    facts,
    event_sources: eventSources,
    total: computed,
    ...overrides,
  });
}

function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), JSON.stringify(value), 'utf8');
}

function buildHealthy(dir, { socialAxes = false } = {}) {
  mkdirSync(dir, { recursive: true });
  for (const days of [1, 3, 7, 14]) {
    const entries = days === 1
      ? [makeEntry({ item_id: 11, title: '选题甲', url: 'https://media.test/topic/11' })]
      : [
          makeEntry({ item_id: 11, title: '选题甲', url: 'https://media.test/topic/11' }),
          makeEntry({ item_id: 12, title: '选题乙', url: 'https://media.test/topic/12' }),
        ];
    writeJson(dir, `topic-${days}.json`, { radar: 'topic', days, entries });
  }
  const gameEntries = [
    gameEntry({ item_id: 101, title: '抢跑游戏', url: 'https://media.test/game/101', stage: 'upcoming' }),
    gameEntry({ item_id: 102, title: '首发游戏', url: 'https://media.test/game/102', stage: 'launch' }),
    gameEntry({ item_id: 103, title: '黑马游戏', url: 'https://media.test/game/103', stage: 'surge' }),
  ];
  const fresh = [
    makeEntry({ item_id: 201, radar: 'topic', title: '创意新游', url: 'https://media.test/topic/201', stage: 'fresh', axes: axesFor('topic'), total: 80 }),
  ];
  writeJson(dir, 'game-14.json', { radar: 'game', days: 14, entries: gameEntries, fresh });

  for (const hours of [24, 48, 72]) {
    const social = {
      key: 'social-1',
      platform: 'web',
      title: '推特素材',
      url: 'https://social.test/1',
      total: 80,
      decayed: 73.6,
      hours_ago: 10,
    };
    if (socialAxes) Object.assign(social, { visual_hook: 8, punchiness: 8, shareability: 8, taptap_fit: 8 });
    writeJson(dir, `social-${hours}.json`, { generated_at: FRESH, window_hours: hours, entries: [social] });
  }

  writeJson(dir, 'sources.json', [
    { id: 'ign', name: 'IGN', enabled: 1, fail_streak: 0, last_ok_at: '2026-12-18T10:30:00.000Z' },
    { id: 'gcores', name: '机核', enabled: 1, fail_streak: 0, last_ok_at: '2026-12-17T18:00:00.000Z' },
    { id: 'disabled', name: '停用源', enabled: 0, fail_streak: 99, last_ok_at: '2020-01-01T00:00:00.000Z' },
    { id: 'steam_discover', name: 'Steam 商店', enabled: 1, fail_streak: 0, last_ok_at: null },
  ]);
  writeJson(dir, 'stats.json', { generated_at: FRESH });
  writeJson(dir, 'manifest.json', { generated_at: FRESH });
}

function buildProblems(dir) {
  mkdirSync(dir, { recursive: true });
  const dup = makeEntry({ item_id: 1, title: '重复标题', url: 'https://media.test/topic/dup' });
  const placeholder = makeEntry({ item_id: 2, title: '', url: 'https://media.test/topic/2' });
  const badAxes = makeEntry({
    item_id: 3,
    title: '坏轴选题',
    url: 'https://media.test/topic/3',
    axes: [
      { key: 'quirk', score: 6 },
      { key: 'reach', score: 4 },
      { key: 'window', score: 4 },
      { key: 'craft', score: 4 },
      { key: 'fit', score: 4 },
    ],
    total: 95,
  });
  writeJson(dir, 'topic-1.json', { radar: 'topic', days: 1, entries: [dup, { ...dup }, placeholder, badAxes] });
  for (const days of [3, 7, 14]) {
    writeJson(dir, `topic-${days}.json`, {
      radar: 'topic',
      days,
      entries: [makeEntry({ item_id: 4, title: '正常选题四', url: 'https://media.test/topic/4' })],
    });
  }

  writeJson(dir, 'game-14.json', {
    radar: 'game',
    days: 14,
    entries: [
      gameEntry({ item_id: 101, title: '只有抢跑', url: 'https://media.test/game/101', stage: 'upcoming' }),
    ],
    fresh: [],
  });

  const badSocial = { key: 's1', platform: 'web', title: '素材一', url: 'https://social.test/1', total: 150, decayed: 500, hours_ago: 10 };
  writeJson(dir, 'social-24.json', { window_hours: 24, entries: [badSocial, { ...badSocial }] });
  for (const hours of [48, 72]) {
    writeJson(dir, `social-${hours}.json`, {
      window_hours: hours,
      entries: [{ key: `s${hours}`, platform: 'web', title: `素材${hours}`, url: `https://social.test/${hours}`, total: 70, decayed: 63, hours_ago: 10 }],
    });
  }

  writeJson(dir, 'sources.json', [
    { id: 'ign', name: 'IGN', enabled: 1, fail_streak: 5, last_ok_at: '2026-12-16T00:00:00.000Z' },
    { id: 'old', name: '陈旧源', enabled: 1, fail_streak: 0, last_ok_at: '2026-12-15T00:00:00.000Z' },
    { id: 'ok', name: '正常源', enabled: 1, fail_streak: 0, last_ok_at: '2026-12-18T11:00:00.000Z' },
  ]);
  writeJson(dir, 'stats.json', { generated_at: '2026-12-16T12:00:00.000Z' });
}

function runCli(args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', AUDIT_PATH, ...args], {
    encoding: 'utf8',
  });
}

const root = mkdtempSync(join(tmpdir(), 'radar-audit-test-'));
try {
  console.log('\n[1] 静态约束与默认值');
  {
    const src = readFileSync(AUDIT_PATH, 'utf8');
    ok('audit 脚本不引用网络/SQLite/子进程模块', !/from\s+['"](?:node:)?(?:http|https|net|dns|tls|sqlite|child_process)['"]/.test(src));
    ok('默认阈值存在且可复现', DEFAULT_SOURCE_STALE_HOURS === 36 && DEFAULT_EXPORT_STALE_HOURS === 24);
  }

  console.log('\n[2] 健康样本：三线 / 分池 / 信源正常');
  const healthyNoWebAxes = join(root, 'healthy-no-social-axes');
  buildHealthy(healthyNoWebAxes, { socialAxes: false });
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('test-audit: 禁止联网');
  };
  let healthy;
  try {
    healthy = auditOfflineData({ dataDir: healthyNoWebAxes, now: NOW });
  } finally {
    globalThis.fetch = realFetch;
  }
  const hBy = Object.fromEntries(healthy.checks.map((c) => [c.key, c]));
  ok('固定返回四类检查', healthy.checks.map((c) => c.key).join() === 'duplicates,pools,sources,axes');
  ok('健康样本：三线重复占位正常', hBy.duplicates.status === 'ok', JSON.stringify(hBy.duplicates));
  ok('健康样本：四池齐全', hBy.pools.status === 'ok' && hBy.pools.stats.counts.upcoming === 1 && hBy.pools.stats.counts.launch === 1 && hBy.pools.stats.counts.surge === 1 && hBy.pools.stats.counts.fresh === 1, JSON.stringify(hBy.pools));
  ok('健康样本：信源失败/陈旧与导出新鲜度正常', hBy.sources.status === 'ok', JSON.stringify(hBy.sources));
  ok('健康样本：停用源与代码信源不误报', hBy.sources.stats.checked === 2 && hBy.sources.stats.pseudo_skipped === 1 && hBy.sources.stats.failing === 0, JSON.stringify(hBy.sources.stats));
  ok('真实静态导出形状：social 四维轴未导出时明确未知', hBy.axes.status === 'unknown' && hBy.axes.unknowns.some((u) => u.includes('四维轴分')), JSON.stringify(hBy.axes));
  ok('整体不把未知伪装成正常', healthy.overall === 'unknown' && healthy.has_unknown === true && healthy.has_anomaly === false);

  const healthyFull = join(root, 'healthy-full');
  buildHealthy(healthyFull, { socialAxes: true });
  const full = auditOfflineData({ dataDir: healthyFull, now: NOW });
  ok('补齐四维轴分后评分轴正常', full.checks.find((c) => c.key === 'axes').status === 'ok', JSON.stringify(full.checks.find((c) => c.key === 'axes')));
  ok('全字段健康样本整体正常', full.overall === 'ok' && !full.has_unknown && !full.has_anomaly);

  console.log('\n[2b] 重点游戏总分按证据分口径（不按五轴加权）');
  {
    // 五轴全 3 = 60 分，但证据分算出来更低/更高都应合法；这里用证据分实际值当 total。
    const g = JSON.parse(readFileSync(join(healthyFull, 'game-14.json'), 'utf8')).entries[0];
    ok('夹具 total 就是证据分', g.total === evidenceScore({ ...parseEvidence(g.facts), sources: g.event_sources }) && g.total !== 60, `total=${g.total}`);
    const off = join(root, 'evidence-off');
    buildHealthy(off, { socialAxes: true });
    const doc = JSON.parse(readFileSync(join(off, 'game-14.json'), 'utf8'));
    doc.entries[0].total = 95;
    doc.entries[0].axes = axesFor('game', 3);
    writeJson(off, 'game-14.json', doc);
    const offReport = auditOfflineData({ dataDir: off, now: NOW });
    const offAxes = offReport.checks.find((c) => c.key === 'axes');
    ok('game total 偏离证据分区间会被检出', offAxes.status === 'anomaly'
      && offAxes.issues.some((i) => i.type === 'score_total' && i.detail.includes('证据分')), JSON.stringify(offAxes.issues));
    const goodAxis = join(root, 'evidence-axis-only');
    buildHealthy(goodAxis, { socialAxes: true });
    const doc2 = JSON.parse(readFileSync(join(goodAxis, 'game-14.json'), 'utf8'));
    doc2.entries[0].axes = axesFor('game', 1);
    writeJson(goodAxis, 'game-14.json', doc2);
    const ok2 = auditOfflineData({ dataDir: goodAxis, now: NOW });
    ok('game 轴分仍做字段检查（轴分可低于证据分，不按五轴封顶）', ok2.checks.find((c) => c.key === 'axes').status === 'ok', JSON.stringify(ok2.checks.find((c) => c.key === 'axes')));
  }

  console.log('\n[3] 空目录与部分缺失：明确未知');
  const empty = join(root, 'empty');
  mkdirSync(empty, { recursive: true });
  const emptyReport = auditOfflineData({ dataDir: empty, now: NOW });
  ok('空目录四项均为未知', emptyReport.checks.every((c) => c.status === 'unknown'), JSON.stringify(emptyReport.checks.map((c) => c.status)));
  ok('空目录点名缺失文件', emptyReport.checks[0].unknowns.some((u) => u.includes('topic-14.json')) && emptyReport.checks[1].unknowns.some((u) => u.includes('game-14.json')) && emptyReport.checks[2].unknowns.some((u) => u.includes('sources.json')) && emptyReport.checks[3].unknowns.some((u) => u.includes('social-72.json')));
  ok('空目录整体未知', emptyReport.overall === 'unknown');
  const emptyMd = formatReport(emptyReport);
  ok('Markdown 报告含四类标题和未知标记', ['三线重复占位', '分池缺席', '信源失败和陈旧', '评分轴异常'].every((t) => emptyMd.includes(t)) && emptyMd.includes('未知'));

  const partial = join(root, 'partial');
  mkdirSync(partial, { recursive: true });
  writeJson(partial, 'topic-1.json', { radar: 'topic', days: 1, entries: [makeEntry({ item_id: 1, title: '选题一', url: 'https://media.test/topic/1' })] });
  writeFileSync(join(partial, 'topic-14.json'), '{bad json', 'utf8');
  writeJson(partial, 'sources.json', [{ id: 'ign', name: 'IGN', enabled: 1, fail_streak: 0, last_ok_at: '2026-12-18T11:00:00.000Z' }]);
  const part = auditOfflineData({ dataDir: partial, now: NOW });
  const pBy = Object.fromEntries(part.checks.map((c) => [c.key, c]));
  ok('部分缺失：重复占位未知并点名坏 JSON 与缺失文件', pBy.duplicates.status === 'unknown' && pBy.duplicates.unknowns.some((u) => u.includes('topic-14.json')) && pBy.duplicates.unknowns.some((u) => u.includes('game-14.json')), JSON.stringify(pBy.duplicates.unknowns));
  ok('部分缺失：分池未知', pBy.pools.status === 'unknown' && pBy.pools.unknowns.some((u) => u.includes('game-14.json')));
  ok('部分缺失：信源正常但导出时间未知', pBy.sources.status === 'unknown' && pBy.sources.stats.failing === 0 && pBy.sources.unknowns.some((u) => u.includes('generated_at')), JSON.stringify(pBy.sources));
  ok('部分缺失：评分轴未知并点名缺失文件', pBy.axes.status === 'unknown' && pBy.axes.unknowns.some((u) => u.includes('game-14.json')) && pBy.axes.unknowns.some((u) => u.includes('topic-14.json')));

  console.log('\n[4] 异常样本：四类问题都能检出');
  const problems = join(root, 'problems');
  buildProblems(problems);
  const bad = auditOfflineData({ dataDir: problems, now: NOW });
  const bBy = Object.fromEntries(bad.checks.map((c) => [c.key, c]));
  ok('三线重复占位异常：重复与占位都命中', bBy.duplicates.status === 'anomaly' && bBy.duplicates.issues.some((i) => i.type === 'duplicate') && bBy.duplicates.issues.some((i) => i.type === 'placeholder'), JSON.stringify(bBy.duplicates.issues));
  ok('social 重复与空标题没有漏报', bBy.duplicates.stats.social.duplicates >= 1 && bBy.duplicates.stats.topic.placeholders >= 1);
  ok('分池缺席：缺 launch/surge/fresh，保留 upcoming', bBy.pools.status === 'anomaly' && ['launch', 'surge', 'fresh'].every((p) => bBy.pools.issues.some((i) => i.pool === p)) && !bBy.pools.issues.some((i) => i.pool === 'upcoming'), JSON.stringify(bBy.pools.issues));
  ok('信源失败和陈旧：失败源、陈旧源、过期导出均命中', bBy.sources.status === 'anomaly' && bBy.sources.issues.some((i) => i.type === 'source_failed') && bBy.sources.issues.some((i) => i.type === 'source_stale') && bBy.sources.issues.some((i) => i.type === 'export_stale'), JSON.stringify(bBy.sources.issues));
  ok('评分轴异常：轴分越界与 social 总分越界均命中', bBy.axes.status === 'anomaly' && bBy.axes.issues.some((i) => i.detail.includes('quirk') && i.detail.includes('分数异常')) && bBy.axes.issues.some((i) => i.line === 'social' && i.detail.includes('total 异常')), JSON.stringify(bBy.axes.issues));
  ok('异常样本整体为异常', bad.overall === 'anomaly' && bad.has_anomaly === true);
  const badMd = formatReport(bad);
  ok('异常 Markdown 报告包含关键描述', badMd.includes('异常') && badMd.includes('重复') && badMd.includes('占位') && badMd.includes('launch') && badMd.includes('连续失败') && badMd.includes('静态导出已'));

  console.log('\n[4b] 社媒线索伪信源不算 HTTP 信源异常（PR#5 #3）');
  {
    const dir3 = join(root, 'pseudo-sources');
    buildHealthy(dir3, { socialAxes: true });
    const srcs = JSON.parse(readFileSync(join(dir3, 'sources.json'), 'utf8'));
    srcs.push({ id: 'social_bili', name: 'B站社媒线索', enabled: 1, fail_streak: 9, last_ok_at: '2020-01-01T00:00:00.000Z' });
    srcs.push({ id: 'social_youtube', name: 'YouTube 社媒线索', enabled: 1, fail_streak: 9, last_ok_at: null });
    writeJson(dir3, 'sources.json', srcs);
    const rep = auditOfflineData({ dataDir: dir3, now: NOW });
    const src = rep.checks.find((c) => c.key === 'sources');
    ok('social_bili / social_youtube 已列为伪信源', PSEUDO_SOURCES.has('social_bili') && PSEUDO_SOURCES.has('social_youtube'));
    ok('失败的社媒伪信源不算 source_failed / source_stale', src.status === 'ok' && !src.issues.some((i) => i.type === 'source_failed' || i.type === 'source_stale'), JSON.stringify(src.issues));
  }

  console.log('\n[5] CLI：退出码 / JSON / strict');
  {
    const rEmpty = runCli([empty, `--now=${NOW}`]);
    ok('CLI 空数据非严格退出 0 且报告未知', rEmpty.status === 0 && rEmpty.stdout.includes('未知'), `status=${rEmpty.status} stderr=${rEmpty.stderr}`);
    const rStrict = runCli([empty, `--now=${NOW}`, '--strict']);
    ok('CLI --strict 下未知退出 1', rStrict.status === 1, `status=${rStrict.status}`);
    const rJson = runCli([`--dir=${healthyFull}`, `--now=${NOW}`, '--json']);
    let parsed = null;
    try {
      parsed = JSON.parse(rJson.stdout);
    } catch {
      parsed = null;
    }
    ok('CLI JSON 可解析且健康样本退出 0', rJson.status === 0 && parsed?.overall === 'ok' && parsed.checks.length === 4, `status=${rJson.status} stdout=${rJson.stdout.slice(0, 120)}`);
    const rBad = runCli([problems, `--now=${NOW}`]);
    ok('CLI 发现异常退出 1 且输出异常项', rBad.status === 1 && rBad.stdout.includes('异常项'), `status=${rBad.status}`);
    const rHelp = runCli(['--help']);
    ok('CLI --help 退出 0', rHelp.status === 0 && rHelp.stdout.includes('用法'));
    const rBadArg = runCli(['--no-such-option']);
    ok('CLI 非法参数退出 2', rBadArg.status === 2 && rBadArg.stderr.includes('参数错误'));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? '全部通过' : '有失败'}：${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
