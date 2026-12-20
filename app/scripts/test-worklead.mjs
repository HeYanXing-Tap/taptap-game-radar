#!/usr/bin/env node
/**
 * B站「作品线索」规则离线回归测试（不联网、不调真实模型、不碰真实库）。
 *
 * 背景：topic_only 曾按 source.type='bili' 一刀切，把「自研新作 / 开发日志 /
 * 试玩发布 / 商店页」这类可信作品线索也挡在了重点游戏队列外面。
 * 现在：
 *   1) 采集时按标题判定（isBiliWorkLead）：工作线索 topic_only=0，其它仍为 1；
 *   2) 存量数据每次打开库按同一规则重算（refreshBiliTopicOnly）；
 *   3) 发现层伪信源（bili_discover）与 clueOnly 源不参与这个标记；
 *   4) 工作线索能进入 game 评分队列与 game 榜，普通攻略/二创继续被过滤。
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-worklead.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'radar-worklead-test-'));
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
  calls.push({ url: u, title: titleOf(user) });
  if (u !== LLM_URL) {
    return new Response('{"error":{"message":"offline test blocked external fetch"}}', {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (!system.includes('作品雷达评分标准')) {
    return new Response('{"error":{"message":"该测试只应触发 game 细评"}}', {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }
  const axes = ['quality', 'category', 'business', 'momentum', 'landing'].map((key) => ({ key, score: 4 }));
  const content = {
    axes,
    verdict: '这是一款刚公布的新作，团队此前做过两款独立游戏，发售日尚未公布。',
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

const { exec, q, closeDb, refreshBiliTopicOnly } = await import('../src/db.ts');
const { isBiliWorkLead } = await import('../src/worklead.ts');
const { scorePending, board } = await import('../src/pipeline.ts');

let seq = 0;
function resetDb() {
  exec('DELETE FROM scores');
  exec('DELETE FROM prescreen');
  exec('DELETE FROM items');
  exec('DELETE FROM sources');
  calls.length = 0;
}

function addSource(id, type) {
  exec(
    `INSERT INTO sources (id, name, role, region, type, url, tier)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    `离线测试源 ${id}`,
    'community',
    'cn',
    type,
    `https://example.test/${id}`,
    2
  );
}

function addItem({ sourceId, title, topicOnly = null, prescreen = 80, radar = 'game', ageMinutes = 0 }) {
  seq++;
  const at = new Date(Date.now() - ageMinutes * 60_000).toISOString();
  exec(
    `INSERT INTO items
     (source_id, url, url_key, title, title_key, summary, published_at, fetched_at, topic_only, is_dup)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    sourceId,
    `https://example.test/item/${seq}`,
    `example.test/item/${seq}`,
    title,
    `worklead-title-${seq}`,
    '离线测试摘要，内容足够长，能通过规则预筛。',
    at,
    at,
    topicOnly == null ? (isBiliWorkLead(title) ? 0 : 1) : topicOnly
  );
  const id = Number(q('SELECT last_insert_rowid() AS id')[0].id);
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
  return id;
}

function topicOnlyOf(id) {
  return q('SELECT topic_only FROM items WHERE id = ?', id)[0]?.topic_only;
}

try {
  console.log('\n[1] 标题判定：四类作品线索放行，攻略/二创/实况继续拦');
  const leads = [
    '【自研新作】我们做了三年的《星海旅人》终于公布',
    '开发日志 #12：角色动画从 0 到 1',
    '《某某》试玩版今日发布，免费下载',
    '《某某》Steam 商店页上线，欢迎加入愿望单',
    '《某某》正式公布，2027 年发售',
    '《某某》首测招募开启',
    '《某某》抢先体验上线 Steam',
    '【独立游戏开发记录】一个人做了两年半',
    '《某某》游戏开发周报：第一周',
    '我做的独立游戏《星雨》今天上线了',
    '我们独立开发的《星雨》今天上线了',
    '独立开发者一个人做了三年，今天上线了',
    'I made an indie game in 30 days',
  ];
  for (const t of leads) check(`工作线索：${t.slice(0, 24)}`, isBiliWorkLead(t) === true);
  const noise = [
    '《某某》全流程攻略',
    '【二创】当某某遇上某某',
    '《某某》实况：开荒第三天',
    '锐评：某某新作到底怎么样',
    '《某某》试玩体验：玩了 3 小时之后',
    '【搬运】某某新作预告',
    'mod 替换 教程',
    '《某某》新作公布前，他每天打一个 Boss',
    '《原神》联动周边正式公布',
    '《明日方舟》动画定档',
    '《某某》动画PV首曝',
    '《某某》联动活动公布',
    '《某某》舞台剧定档',
  ];
  for (const t of noise) check(`继续过滤：${t.slice(0, 24)}`, isBiliWorkLead(t) === false);

  console.log('\n[2] 存量补标：按线索重算 topic_only，发现层不被一刀切');
  resetDb();
  addSource('bili-test', 'bili');
  addSource('bili-rank-test', 'bili_rank');
  addSource('bili_discover', 'bili');
  addSource('rss-test', 'rss');
  const leadId = addItem({ sourceId: 'bili-test', title: '开发日志 #3：我们把主角重做了', topicOnly: 1 });
  const guideId = addItem({ sourceId: 'bili-test', title: '《某某》全流程攻略', topicOnly: 0 });
  const shopId = addItem({ sourceId: 'bili-rank-test', title: '《某某》商店页上线', topicOnly: 1 });
  const discoveryId = addItem({ sourceId: 'bili_discover', title: 'UP 主试玩了一个冷门新游', topicOnly: 0 });
  const rssId = addItem({ sourceId: 'rss-test', title: '媒体：某游戏开发日志公布', topicOnly: 1 });
  refreshBiliTopicOnly();
  check('工作线索从 1 改回 0', topicOnlyOf(leadId) === 0, `topic_only=${topicOnlyOf(leadId)}`);
  check('普通攻略从 0 改回 1', topicOnlyOf(guideId) === 1, `topic_only=${topicOnlyOf(guideId)}`);
  check('bili_rank 商店页线索 = 0', topicOnlyOf(shopId) === 0, `topic_only=${topicOnlyOf(shopId)}`);
  check('bili_discover 发现层保持 0', topicOnlyOf(discoveryId) === 0, `topic_only=${topicOnlyOf(discoveryId)}`);
  check('非 B站源不动', topicOnlyOf(rssId) === 1, `topic_only=${topicOnlyOf(rssId)}`);

  console.log('\n[3] 评分队列：工作线索能进 game 队列，普通攻略不进');
  await scorePending({ radar: 'game', limit: 20 });
  const scored = q('SELECT item_id FROM scores WHERE radar = ? ORDER BY item_id', 'game').map((r) => r.item_id);
  check('工作线索进了 game 队列并被打分', scored.includes(leadId) && scored.includes(shopId), JSON.stringify(scored));
  check('bili_discover 发现层也被打分', scored.includes(discoveryId), JSON.stringify(scored));
  check('普通攻略没进 game 队列', !scored.includes(guideId), JSON.stringify(scored));
  const gboard = board('game', { days: 14, limit: 100, onlyPassing: false });
  check('工作线索进入 game 榜（导出用 onlyPassing:false）', gboard.some((e) => e.item_id === leadId), JSON.stringify(gboard.map((e) => e.item_id)));

  console.log(`\n作品线索离线测试：${passed} 通过 / ${failed} 失败`);
} finally {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
