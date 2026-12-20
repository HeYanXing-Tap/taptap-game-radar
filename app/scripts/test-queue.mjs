#!/usr/bin/env node
/**
 * 打分队列离线回归测试（不联网、不调真实模型、不碰真实库）。
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-queue.mjs
 *
 * 覆盖：
 * 1) 常规 game 队列在 SQL LIMIT 前排除 topic_only=1：不发请求；
 * 2) topic_only 条数超过 SQL LIMIT 时，后面的普通 game 条目能补位；
 * 3) topic 队列保留 topic_only=1；
 * 4) 显式 --ids 定向重打保留 topic_only=1。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'radar-queue-test-'));
process.env.RADAR_DATA_DIR = dataDir;
process.env.LLM_API_KEY = 'offline-test-key';
process.env.LLM_BASE_URL = 'http://127.0.0.1:9/v1';
process.env.LLM_CONCURRENCY = '1';

const LLM_URL = 'http://127.0.0.1:9/v1/chat/completions';
const calls = [];

function titleOf(prompt) {
  return /标题：([^\n]+)/.exec(prompt)?.[1] ?? null;
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init.body ? JSON.parse(String(init.body)) : null;
  const messages = body?.messages ?? [];
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  const user = messages.find((m) => m.role === 'user')?.content ?? '';
  const title = titleOf(user);
  calls.push({ url: u, title });
  if (u !== LLM_URL) {
    // 离线测试不允许任何外部请求；返回非可重试错误，让调用方快速失败。
    return new Response('{"error":{"message":"offline test blocked external fetch"}}', {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }
  const isGame = system.includes('作品雷达评分标准');
  const axes = (isGame
    ? ['quality', 'category', 'business', 'momentum', 'landing']
    : ['quirk', 'reach', 'window', 'craft', 'fit']
  ).map((key) => ({ key, score: 4 }));
  const content = isGame
    ? {
        axes,
        verdict: '这是一款刚公布的新作，团队此前做过两款独立游戏，发售日尚未公布。',
        against: '',
        games: ['离线测试作品'],
      }
    : {
        axes,
        verdict: '一条来自社区的具体事件引发了讨论，核心矛盾清晰，适合展开。',
        angle: '可以考虑这样写：从事件本身讲起，再交代背景和各方反应。',
        against: '',
        games: [],
      };
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(content) } }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
};

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const { exec, q, closeDb } = await import('../src/db.ts');
const { scorePending } = await import('../src/pipeline.ts');

let seq = 0;
function resetDb() {
  exec('DELETE FROM scores');
  exec('DELETE FROM prescreen');
  exec('DELETE FROM items');
  exec('DELETE FROM sources');
  calls.length = 0;
}

function addSource() {
  exec(
    `INSERT INTO sources (id, name, role, region, type, url, tier)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    'test-src',
    '离线测试源',
    'overseas',
    'en',
    'rss',
    'https://example.test/feed',
    2
  );
}

function addItem({ title, topicOnly = 0, ageMinutes = 0, prescreen = 80, radar = 'game' }) {
  seq++;
  const at = new Date(Date.now() - ageMinutes * 60_000).toISOString();
  exec(
    `INSERT INTO items
     (source_id, url, url_key, title, title_key, summary, published_at, fetched_at, topic_only, is_dup)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    'test-src',
    `https://example.test/item/${seq}`,
    `example.test/item/${seq}`,
    title,
    `test-title-${seq}`,
    '离线测试摘要，内容足够长，能通过规则预筛。',
    at,
    at,
    topicOnly
  );
  const id = q('SELECT last_insert_rowid() AS id')[0].id;
  if (prescreen != null) {
    exec(
      `INSERT INTO prescreen (item_id, radar, total, related, why, model, created_at)
       VALUES (?, ?, ?, 'game', '离线测试', 'offline', ?)`,
      id,
      radar,
      prescreen,
      new Date().toISOString()
    );
  }
  return Number(id);
}

function scoredIds(radar) {
  return q('SELECT item_id FROM scores WHERE radar = ? ORDER BY item_id', radar).map((r) => r.item_id);
}

try {
  // 1) 只有 topic_only 与未过预筛的条目时，常规 game 队列零请求、零打分。
  resetDb();
  addSource();
  addItem({ title: '普通低分预筛条目一', topicOnly: 0, ageMinutes: 0, prescreen: 10 });
  addItem({ title: '选题素材视频条目二', topicOnly: 1, ageMinutes: 5, prescreen: 80 });
  addItem({ title: '选题素材视频条目三', topicOnly: 1, ageMinutes: 10, prescreen: 80 });
  const r1 = await scorePending({ radar: 'game', limit: 1 });
  check('常规 game 不对 topic_only 发请求', calls.length === 0, `calls=${calls.length} ${JSON.stringify(calls)}`);
  check('常规 game 不写 topic_only 的分数', scoredIds('game').length === 0, `scores=${JSON.stringify(scoredIds('game'))}`);
  check('预筛门槛仍生效（低分普通条也不打分）', r1.scored === 0, JSON.stringify(r1));

  // 2) topic_only 数量超过 SQL LIMIT（max(limit*4, 600)=600），后排普通条目仍补位。
  resetDb();
  addSource();
  addItem({ title: '普通低分预筛条目四', topicOnly: 0, ageMinutes: 0, prescreen: 10 });
  exec('BEGIN');
  for (let i = 0; i < 601; i++) {
    addItem({ title: `选题素材视频条目批次${i}`, topicOnly: 1, ageMinutes: 1 + i, prescreen: 80 });
  }
  exec('COMMIT');
  const targetId = addItem({ title: '后排普通游戏目标条目', topicOnly: 0, ageMinutes: 1000, prescreen: 80 });
  const r2 = await scorePending({ radar: 'game', limit: 1 });
  check('topic_only 超过 SQL LIMIT 时普通条目补位', r2.scored === 1 && scoredIds('game').length === 1 && scoredIds('game')[0] === targetId,
    `result=${JSON.stringify(r2)} scores=${JSON.stringify(scoredIds('game'))} target=${targetId}`);
  check('本场景只对补位条目发一次请求', calls.length === 1 && calls[0].title === '后排普通游戏目标条目',
    `calls=${JSON.stringify(calls)}`);

  // 3) topic 队列保留 topic_only。
  resetDb();
  addSource();
  addItem({ title: '普通选题条目五', topicOnly: 0, ageMinutes: 30, prescreen: 80, radar: 'topic' });
  const topicOnlyId = addItem({ title: '选题素材视频保留条目六', topicOnly: 1, ageMinutes: 1, prescreen: 80, radar: 'topic' });
  const r3 = await scorePending({ radar: 'topic', limit: 1 });
  check('topic 队列保留 topic_only 并正常打分', r3.scored === 1 && scoredIds('topic').length === 1 && scoredIds('topic')[0] === topicOnlyId,
    `result=${JSON.stringify(r3)} scores=${JSON.stringify(scoredIds('topic'))}`);
  check('topic 请求命中 topic_only 条目', calls.length === 1 && calls[0].title === '选题素材视频保留条目六',
    `calls=${JSON.stringify(calls)}`);

  // 4) 显式 --ids 定向重打保留 topic_only（即使低于预筛门槛也照常定向）。
  resetDb();
  addSource();
  const idOnly = addItem({ title: '定向重打选题素材条目七', topicOnly: 1, ageMinutes: 0, prescreen: 10 });
  const r4 = await scorePending({ radar: 'game', ids: [idOnly], limit: 1 });
  check('显式 ids 保留 topic_only 条目', r4.scored === 1 && scoredIds('game').length === 1 && scoredIds('game')[0] === idOnly,
    `result=${JSON.stringify(r4)} scores=${JSON.stringify(scoredIds('game'))}`);
  check('显式 ids 请求命中该 topic_only 条目', calls.length === 1 && calls[0].title === '定向重打选题素材条目七',
    `calls=${JSON.stringify(calls)}`);

  console.log(`\n队列离线测试：${passed} 通过 / ${failed} 失败`);
} finally {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
