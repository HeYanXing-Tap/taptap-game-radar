#!/usr/bin/env node
/**
 * 独立离线回归：后端三线（选题 / 重点游戏 / 推特素材）导出的 first_captured_at。
 *
 * 不联网、不读密钥、不碰仓库里的数据：把 app 源码复制到临时目录，用临时 SQLite
 * 夹具跑真实的 exportStatic / exportSocial / board / computeHeat，再逐行核对 JSON。
 * 用法：node --disable-warning=ExperimentalWarning scripts/test-capture.mjs
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const APP = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), 'radar-capture-'));

const CHILD = String.raw`
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { exec, q, gameFirstCapturedFor } from './app/src/db.ts';
import { board } from './app/src/pipeline.ts';
import { buildGameFocus, exportStatic } from './app/src/export.ts';
import { computeHeat } from './app/src/cluster.ts';
import { exportSocial, rowsToEntries, upsertCandidate } from './app/src/social.ts';

const now = Date.now();
const H = 3_600_000;
const ago = (h) => new Date(now - h * H).toISOString();
let pass = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    failures.push(name);
    console.log('  ✗ ' + name + (detail ? '  ' + detail : ''));
  }
}
const hasField = (row) => row && Object.prototype.hasOwnProperty.call(row, 'first_captured_at');
const allHave = (rows, label) =>
  ok(label + ' 每行都有 first_captured_at 字段', Array.isArray(rows) && rows.every(hasField),
    'rows=' + (Array.isArray(rows) ? rows.length : typeof rows));
const find = (rows, pred) => (rows || []).find(pred);
const readData = (name) => JSON.parse(readFileSync(join(process.cwd(), 'app', 'public', 'data', name), 'utf8'));

/* ---------------- 夹具：真实采集时间与所有冒牌时间都错开 ---------------- */
exec(
  "INSERT INTO sources (id, name, role, region, type, url, tier, enabled, interval_min) VALUES (?,?,?,?,?,?,?,?,?)",
  'src1', 'Fixture Media', 'media', 'cn', 'rss', 'https://example.invalid/feed', 2, 1, 60
);

exec(
  'INSERT INTO events (id, title, summary, first_at, last_at, created_at) VALUES (?,?,?,?,?,?)',
  9, 'Fixture Event', null, ago(40 * 24), ago(1), ago(40 * 24)
);

function addItem(id, o) {
  exec(
    "INSERT INTO items (id, source_id, url, url_key, title, title_key, summary, image, published_at, fetched_at, lang, topic_only, event_id, is_dup) VALUES (?, 'src1', ?, ?, ?, ?, ?, ?, ?, ?, 'zh', ?, ?, ?)",
    id,
    o.url ?? 'https://example.invalid/' + id,
    o.urlKey ?? 'example.invalid/' + id,
    o.title ?? 'Item ' + id,
    o.titleKey ?? 'title ' + id,
    o.summary ?? null,
    o.image ?? null,
    o.published ?? ago(1),
    o.fetched ?? ago(1),
    o.topicOnly ?? 0,
    o.eventId ?? null,
    o.isDup ?? 0
  );
}
function addScore(itemId, radar, total, games = [], facts = null) {
  exec(
    'INSERT INTO scores (item_id, radar, total, axes_json, verdict, angle, games_json, model, scored_at, facts) VALUES (?,?,?,?,?,?,?,?,?,?)',
    itemId, radar, total,
    JSON.stringify([{ key: 'quality', score: 4, why: 'fixture' }]),
    '', '', games.length ? JSON.stringify(games) : null, 'offline', ago(0.5), facts
  );
}

// 选题事件：代表稿 101 抓于 1h 前，更早成员 102 抓于 2h 前（但发布在 40 天前，没打分、不会出现在导出窗口里）。
addItem(101, { title: '《Capture Event》更新', published: ago(20), fetched: ago(1), eventId: 9 });
addItem(102, { title: '《Capture Event》早稿', published: ago(40 * 24), fetched: ago(2), eventId: 9 });
addScore(101, 'topic', 90);

// 无事件的普通选题：101/102 之外再验证“自身 fetched_at”和“缺 fetched_at 不回退 published_at”。
addItem(103, { title: '《Solo Topic》消息', published: ago(0.5), fetched: ago(0.25) });
addScore(103, 'topic', 85);
addItem(104, { title: '《Broken Capture》消息', published: ago(1), fetched: '' });
addScore(104, 'topic', 80);

// 重点游戏：games.first_at = 5h 前；items.fetched_at / published_at / last_at / meta.fetchedAt 都不同。
exec(
  'INSERT INTO games (name, name_cn, stage, steam_appid, first_at, last_at, mentions, meta_json) VALUES (?,?,?,?,?,?,?,?)',
  'Capture Game', '捕获游戏', 'coming', '12345', ago(5), ago(10 / 60), 1,
  JSON.stringify({ fetchedAt: ago(10 / 60), releaseDate: '2099-01-01', comingSoon: true, reviews: null, publishers: [] })
);
addItem(201, { title: '《Capture Game》尚未发售', published: ago(30), fetched: ago(1) });
exec(
  'INSERT INTO prescreen (item_id, radar, total, why, model, created_at, related, game_name) VALUES (?,?,?,?,?,?,?,?)',
  201, 'game', 90, '', 'offline', ago(1), 'game', 'Capture Game'
);
addScore(
  201, 'game', 82, ['Capture Game'],
  'Steam 页面为《Capture Game》；尚未发售（页面显示即将推出）；近 14 天 3 条相关视频'
);

// 游戏 first_at 缺失时为 null，不能拿 last_at / meta.fetchedAt 顶替。
exec(
  'INSERT INTO games (name, name_cn, stage, steam_appid, first_at, last_at, mentions, meta_json) VALUES (?,?,?,?,?,?,?,?)',
  'Null First', null, 'unknown', null, null, ago(3), 1,
  JSON.stringify({ fetchedAt: ago(3), releaseDate: null, comingSoon: false, reviews: null, publishers: [] })
);

// 创意新游：有 games.first_at 的用该时间；没有 games 行的缺失为 null。
exec(
  'INSERT INTO games (name, name_cn, stage, steam_appid, first_at, last_at, mentions, meta_json) VALUES (?,?,?,?,?,?,?,?)',
  'Capture Fresh', null, 'unknown', null, ago(4), ago(0.25), 1,
  JSON.stringify({ fetchedAt: ago(0.25), releaseDate: null, comingSoon: false, reviews: null, publishers: [] })
);
addItem(301, { title: '《Capture Fresh》首曝：全新独立新游', published: ago(2), fetched: ago(0.75) });
addScore(301, 'topic', 88, ['Capture Fresh']);
addItem(302, { title: '《No Capture》首曝：独立新游', published: ago(3), fetched: ago(0.8) });
addScore(302, 'topic', 86, ['No Capture']);

// 社交媒体：真实采集时间只在 fetched_at，published_at 是另一列。
exportSocial(72);
const socialScore = JSON.stringify({
  bucket: 'debate', cn_exclusive: false, is_official_video: false, has_gameplay: false,
  asia_edge: false, is_mainstream_aaa: false, cn_hook: 'h', tweet_hook: 't',
  tweet_reply_bait: 'b', media_tip: '', why: '',
});
function addSocial(key, title, published, fetched, total) {
  const p = {
    key, platform: 'web', mediaType: 'image', title, url: 'https://example.invalid/' + key,
    image: 'https://example.invalid/' + key + '.jpg', gallery: [], altUrls: [],
    publishedAt: published, author: 'Fixture', plays: 0, summary: '', sourceName: 'Fixture', domestic: true,
  };
  exec(
    'INSERT INTO social_items (key, platform, media_type, title, url, image, gallery_json, alt_json, published_at, fetched_at, first_captured_at, payload_json, score_json, total, scored_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    key, 'web', 'image', title, 'https://example.invalid/' + key,
    'https://example.invalid/' + key + '.jpg', '[]', '[]',
    published, fetched, fetched, JSON.stringify(p), socialScore, total, ago(0.4)
  );
}
addSocial('s1', 'Social One', ago(1), ago(0.5), 80);
addSocial('s2', 'Social Missing Capture', ago(2), '', 90);

/* ---------------- 真实导出 ---------------- */
await exportStatic();
exportSocial(72);

/* ---------------- 静态三线导出逐行核对 ---------------- */
const expectedEvent = ago(2); // 事件最早成员 102 的 fetched_at，而非 101 的 ago(1) 或 events.first_at
const expectedSolo = ago(0.25);
const expectedGame = ago(5);
const expectedFresh = ago(4);
const expectedSocial = ago(0.5);

for (const days of [1, 3, 7, 14]) {
  const file = 'topic-' + days + '.json';
  const data = readData(file);
  allHave(data.entries, file + ' entries');
  if (days === 14) {
    const eventRow = find(data.entries, (e) => e.item_id === 101);
    ok('topic-14 事件行用最早成员 fetched_at（不是 events.first_at / 发布时间）',
      eventRow?.first_captured_at === expectedEvent,
      JSON.stringify({ got: eventRow?.first_captured_at, want: expectedEvent }));
    const soloRow = find(data.entries, (e) => e.item_id === 103);
    ok('topic-14 无事件行用自身 fetched_at', soloRow?.first_captured_at === expectedSolo,
      JSON.stringify({ got: soloRow?.first_captured_at, want: expectedSolo }));
    const brokenRow = find(data.entries, (e) => e.item_id === 104);
    ok('topic-14 fetched_at 缺失为 null（不回退 published_at）',
      brokenRow?.first_captured_at === null, JSON.stringify(brokenRow?.first_captured_at));
  }
}

const game14 = readData('game-14.json');
allHave(game14.entries, 'game-14.json entries');
allHave(game14.fresh, 'game-14.json fresh');
const gameRow = find(game14.entries, (e) => e.game_key === 'Capture Game');
ok('game-14 游戏行用可信首次采集 games.first_at', gameRow?.first_captured_at === expectedGame,
  JSON.stringify({ got: gameRow?.first_captured_at, want: expectedGame }));
ok('game-14 不使用发布时间/更新时间/首次入池冒充',
  gameRow &&
    gameRow.first_captured_at !== ago(30) &&
    gameRow.first_captured_at !== ago(1) &&
    gameRow.first_captured_at !== ago(10 / 60) &&
    gameRow.first_captured_at !== gameRow.first_seen_at,
  JSON.stringify({ got: gameRow?.first_captured_at, first_seen_at: gameRow?.first_seen_at }));
const freshA = find(game14.fresh, (e) => e.game_key === 'Capture Fresh');
const freshB = find(game14.fresh, (e) => e.game_key === 'No Capture');
ok('game-14 fresh 有 games.first_at 时用该时间', freshA?.first_captured_at === expectedFresh,
  JSON.stringify({ got: freshA?.first_captured_at, want: expectedFresh }));
ok('game-14 fresh 缺失可信首次采集为 null', freshB && freshB.first_captured_at === null,
  JSON.stringify(freshB?.first_captured_at));

const gameFresh = readData('game-fresh.json');
allHave(gameFresh, 'game-fresh.json');
ok('game-fresh.json 与 game-14 fresh 一致',
  find(gameFresh, (e) => e.game_key === 'Capture Fresh')?.first_captured_at === expectedFresh &&
    find(gameFresh, (e) => e.game_key === 'No Capture')?.first_captured_at === null);

const focus = readData('game-focus.json');
allHave(focus, 'game-focus.json');
ok('game-focus.json 游戏行用 games.first_at',
  find(focus, (e) => e.game_key === 'Capture Game')?.first_captured_at === expectedGame);

const hot = readData('hot.json');
allHave(hot, 'hot.json');
ok('hot.json 事件行用最早成员 fetched_at',
  find(hot, (e) => e.event_id === 9)?.first_captured_at === expectedEvent,
  JSON.stringify(find(hot, (e) => e.event_id === 9)?.first_captured_at));
const mustknow = readData('mustknow.json');
allHave(mustknow, 'mustknow.json');

const weekly = readData('weekly-picks.json');
allHave(weekly.topics, 'weekly-picks.json topics');
allHave(weekly.games, 'weekly-picks.json games');
ok('weekly-picks.json 游戏行用 games.first_at',
  find(weekly.games, (g) => g.name === 'Capture Game')?.first_captured_at === expectedGame);

const archive = readData('archive-weekly.json');
let archiveRows = 0;
let archiveAllHave = true;
for (const w of archive) {
  for (const t of w.topics || []) {
    archiveRows++;
    if (!hasField(t)) archiveAllHave = false;
    for (const r of t.related || []) {
      archiveRows++;
      if (!hasField(r)) archiveAllHave = false;
    }
  }
  for (const pool of ['upcoming', 'launch', 'surge']) {
    for (const g of (w.games && w.games[pool]) || []) {
      archiveRows++;
      if (!hasField(g)) archiveAllHave = false;
    }
  }
}
ok('archive-weekly.json 各行都有 first_captured_at（若有数据）', archiveAllHave, 'rows=' + archiveRows);

for (const h of [24, 48, 72]) {
  const data = readData('social-' + h + '.json');
  allHave(data.entries, 'social-' + h + '.json entries');
  const s1 = find(data.entries, (e) => e.key === 's1');
  const s2 = find(data.entries, (e) => e.key === 's2');
  ok('social-' + h + ' 行用 fetched_at（不是 published_at）', s1?.first_captured_at === expectedSocial,
    JSON.stringify({ got: s1?.first_captured_at, want: expectedSocial }));
  ok('social-' + h + ' fetched_at 缺失为 null', s2 && s2.first_captured_at === null,
    JSON.stringify(s2?.first_captured_at));
}

/* ---------------- 动态查询与新游/局部发布兼容 ---------------- */
const topicBoard = board('topic', { days: 14, limit: 5000, onlyPassing: false });
ok('动态 board(topic) 事件行用最早成员', find(topicBoard, (e) => e.item_id === 101)?.first_captured_at === expectedEvent);
ok('动态 board(topic) 缺失为 null', find(topicBoard, (e) => e.item_id === 104)?.first_captured_at === null);
const gameBoard = board('game', { days: 14, limit: 5000, onlyPassing: false, ignoreWindow: true });
ok('动态 board(game) 用 games.first_at', find(gameBoard, (e) => e.item_id === 201)?.first_captured_at === expectedGame);
const dynamicFocus = buildGameFocus(4, undefined, { write: false });
ok('动态 game-focus 用 games.first_at', find(dynamicFocus, (e) => e.item_id === 201)?.first_captured_at === expectedGame);
const heat = computeHeat();
ok('动态 computeHeat 事件用 earliest member', find(heat, (e) => e.event_id === 9)?.first_captured_at === expectedEvent);

const caps = gameFirstCapturedFor([
  { names: ['Capture Game'] },
  { names: ['Null First'] },
  { names: ['Capture Fresh'] },
]);
ok('games.first_at 缺失严格返回 null（不回退 last_at / meta.fetchedAt）',
  caps[0] === expectedGame && caps[1] === null && caps[2] === expectedFresh, JSON.stringify(caps));

const noCaptureRow = rowsToEntries([{
  key: 'direct',
  platform: 'web',
  media_type: 'image',
  title: 'Direct Row',
  url: 'https://example.invalid/direct',
  image: 'https://example.invalid/direct.jpg',
  gallery_json: '[]',
  alt_json: '[]',
  published_at: ago(0.5),
  payload_json: JSON.stringify({ domestic: true }),
  score_json: socialScore,
  total: 80,
}], 48);
ok('social 行缺 fetched_at 时输出 null（不回退 published_at）',
  noCaptureRow.length === 1 && noCaptureRow[0].first_captured_at === null,
  JSON.stringify(noCaptureRow[0]?.first_captured_at));

// 局部发布：social 轻轮只重写 social-*.json，不依赖 topic/game 导出文件，字段仍然完整。
exportSocial(72);
const socialAgain = readData('social-24.json');
ok('局部发布（只重跑 social 导出）仍有 first_captured_at',
  find(socialAgain.entries, (e) => e.key === 's1')?.first_captured_at === expectedSocial);

// 同 key 跨天再抓到（upsert）不能覆盖首次采集时间；fetched_at 照常更新。
const beforeRecapture = q("SELECT first_captured_at, fetched_at FROM social_items WHERE key = 's1'");
upsertCandidate({
  key: 's1', platform: 'web', mediaType: 'image', title: 'Social One (recaptured)',
  url: 'https://example.invalid/s1', image: 'https://example.invalid/s1.jpg',
  gallery: [], altUrls: [], publishedAt: ago(1), author: 'Fixture', plays: 0,
  summary: '', sourceName: 'Fixture', domestic: true,
});
const afterRecapture = q("SELECT first_captured_at, fetched_at FROM social_items WHERE key = 's1'")[0];
ok('同 key 再次 upsert：first_captured_at 保持不变（不是本次时间）',
  afterRecapture.first_captured_at === beforeRecapture[0].first_captured_at,
  JSON.stringify({ before: beforeRecapture[0].first_captured_at, after: afterRecapture.first_captured_at }));
ok('同 key 再次 upsert：fetched_at 已更新且晚于首次采集',
  afterRecapture.fetched_at !== beforeRecapture[0].fetched_at &&
    Date.parse(afterRecapture.fetched_at) > Date.parse(afterRecapture.first_captured_at),
  JSON.stringify(afterRecapture));
exportSocial(72);
ok('重抓后的导出仍保留 first_captured_at',
  find(readData('social-24.json').entries, (e) => e.key === 's1')?.first_captured_at === expectedSocial);

console.log('\n' + pass + ' 通过 / ' + failures.length + ' 失败');
if (failures.length) process.exit(1);
`;

let code = 1;
try {
  const app = join(tmp, 'app');
  mkdirSync(join(app, 'public'), { recursive: true });
  cpSync(join(APP, 'src'), join(app, 'src'), { recursive: true });
  cpSync(join(APP, 'config'), join(app, 'config'), { recursive: true });
  cpSync(join(APP, 'sources.json'), join(app, 'sources.json'));
  cpSync(join(APP, 'public', 'index.html'), join(app, 'public', 'index.html'));
  writeFileSync(join(app, 'watch-appids.txt'), '12345\n');
  writeFileSync(join(tmp, 'run.mjs'), CHILD);

  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(tmp, 'run.mjs')], {
    cwd: tmp,
    env: { ...process.env, RADAR_DATA_DIR: join(app, 'data'), LLM_API_KEY: '', RADAR_NO_NET: '1' },
    encoding: 'utf8',
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  code = r.status ?? 1;
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
