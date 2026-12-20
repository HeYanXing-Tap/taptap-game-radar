#!/usr/bin/env node
/**
 * 社媒作品线索桥 离线回归（不联网、不调真实模型、不碰真实库）。
 *
 * 覆盖：
 *   [1] 证据判定：第一人称自述 / 开发日志 / 商店页 → 线索；周边、动画、联动、攻略二创 → 不算
 *   [2] 临时库「只有 social_items、items 里没有」→ bridgeSocialLeads() → items 出现该线索，
 *       出处 / 作者 / 首次采集时间保留；按原链接幂等（再跑不插）；新闻已存在（同 URL）跳过；
 *       同标题（不同 URL）记 is_dup=1；过期不迁；已有 items / social_items 一行不动
 *   [3] 桥接不调模型；之后照常走 game 预筛 → 细评 → game 榜；is_dup 的不进队列、不自动及格
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-social-bridge.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'radar-social-bridge-test-'));
process.env.RADAR_DATA_DIR = dataDir;
process.env.LLM_API_KEY = 'offline-test-key';
process.env.LLM_BASE_URL = 'http://127.0.0.1:9/v1';
process.env.LLM_CONCURRENCY = '1';

const LLM_URL = 'http://127.0.0.1:9/v1/chat/completions';
const calls = [];

function jsonResponse(content) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }), {
    headers: { 'content-type': 'application/json' },
  });
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u !== LLM_URL) {
    return new Response('{"error":{"message":"offline test blocked external fetch"}}', {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }
  const body = init.body ? JSON.parse(String(init.body)) : null;
  const messages = body?.messages ?? [];
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  const user = messages.find((m) => m.role === 'user')?.content ?? '';
  if (system.includes('你在做第一道粗筛')) {
    calls.push('prescreen');
    const lines = String(user)
      .split('\n')
      .filter((l) => /^\d+\.\s/.test(l));
    return jsonResponse({
      scores: lines.map((_, i) => ({ i: i + 1, s: 72, r: 'game', g: '星雨', why: '离线预筛' })),
    });
  }
  if (system.includes('作品雷达评分标准')) {
    calls.push('score');
    const axes = ['quality', 'category', 'business', 'momentum', 'landing'].map((key) => ({ key, score: 4 }));
    return jsonResponse({
      axes,
      verdict: '独立开发者用三年做出来的新游戏，今天上线。',
      against: '',
      games: ['星雨'],
    });
  }
  calls.push('unexpected:' + system.slice(0, 40));
  return new Response('{"error":{"message":"unexpected prompt"}}', {
    status: 400,
    headers: { 'content-type': 'application/json' },
  });
};

const { exec, q, one, closeDb, titleKey } = await import('../src/db.ts');
const { bridgeSocialLeads, socialLeadEvidence } = await import('../src/social-lead.ts');
const { ensureSocialTable } = await import('../src/social.ts');
const { prescreenQueue } = await import('../src/prescreen.ts');
const { scorePending, board } = await import('../src/pipeline.ts');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const now = Date.now();
const ago = (h) => new Date(now - h * 3_600_000).toISOString();
let seq = 0;

function addSocial({
  platform = 'bilibili',
  title,
  url,
  publishedAt = ago(2),
  firstCaptured,
  fetchedAt = ago(1),
  payload = {},
  score = null,
}) {
  seq++;
  const key = `${platform}:offline-${seq}`;
  exec(
    `INSERT INTO social_items
     (key, platform, media_type, title, url, published_at, fetched_at, first_captured_at, payload_json, score_json, total, scored_at)
     VALUES (?, ?, 'video', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    key,
    platform,
    title,
    url,
    publishedAt,
    fetchedAt,
    firstCaptured ?? fetchedAt,
    JSON.stringify(payload),
    score ? JSON.stringify(score) : null,
    score ? 70 : null,
    score ? fetchedAt : null
  );
  return key;
}

function itemCount() {
  return q('SELECT COUNT(*) AS n FROM items')[0].n;
}

try {
  ensureSocialTable();

  console.log('\n[1] 证据判定：自述 / 实机可入桥；周边动画、攻略二创不算');
  check('第一人称自述 → title', socialLeadEvidence('我做的独立游戏《星雨》今天上线了') === 'title');
  check('我们独立开发的 → title', socialLeadEvidence('我们独立开发的《星雨》今天上线了') === 'title');
  check('独立开发者自述 → title', socialLeadEvidence('独立开发者一个人做了三年，今天上线了') === 'title');
  check('英文自述 → title', socialLeadEvidence('I made an indie game in 30 days') === 'title');
  check('开发日志 → title', socialLeadEvidence('开发日志 #3：我们把主角重做了') === 'title');
  check('周边公布 → null', socialLeadEvidence('《原神》联动周边正式公布') === null);
  check('动画定档 → null', socialLeadEvidence('《明日方舟》动画定档') === null);
  check('攻略 → null', socialLeadEvidence('《星雨》全流程攻略') === null);
  check('二创 → null', socialLeadEvidence('【二创】当星雨遇上原神') === null);
  check(
    '官方实机（打分确认）→ score',
    socialLeadEvidence(
      '这个小镇里每盏灯都会跟着你走',
      JSON.stringify({ has_gameplay: true, is_official_video: false, bucket: 'quirk' })
    ) === 'score'
  );
  check(
    '官方一手视频（打分确认）→ score',
    socialLeadEvidence(
      'Star Rain - Official Trailer',
      JSON.stringify({ has_gameplay: false, is_official_video: true, bucket: 'debate' })
    ) === 'score'
  );
  check(
    '伪官方实机解说 → null',
    socialLeadEvidence(
      '全网最全实机讲解：这个新游戏太强了',
      JSON.stringify({ has_gameplay: true, is_official_video: false, bucket: 'gameplay' })
    ) === null
  );
  check(
    '动画标题即使带实机标签 → null',
    socialLeadEvidence(
      '《明日方舟》动画PV首曝',
      JSON.stringify({ has_gameplay: true, is_official_video: true, bucket: 'gameplay' })
    ) === null
  );

  console.log('\n[2] 仅社媒 → 主库 items：出处 / 首次采集 / 幂等 / 重复 / 无关');
  // 已存在的媒体新闻（同款已在主库，不能重复进）
  exec(
    `INSERT INTO sources (id, name, role, region, type, url, tier) VALUES ('media-test','离线媒体源','media','cn','rss','https://example.test/media',1)`
  );
  const echoUrl = 'https://www.bilibili.com/video/BV1echo00001';
  exec(
    `INSERT INTO items (source_id,url,url_key,title,title_key,summary,published_at,fetched_at,topic_only,is_dup)
     VALUES ('media-test',?,?,'我做的独立游戏《回声》今天上线了','dup-title-echo','媒体已报道',?,?,0,0)`,
    echoUrl,
    'bilibili.com/video/bv1echo00001',
    ago(3),
    ago(3)
  );
  const existingTitle = '我做的独立游戏《木星》今天上线了';
  exec(
    `INSERT INTO items (source_id,url,url_key,title,title_key,summary,published_at,fetched_at,topic_only,is_dup)
     VALUES ('media-test','https://example.test/media/jupiter',? ,?,?,'媒体已报道',?,?,0,0)`,
    'example.test/media/jupiter',
    existingTitle,
    titleKey(existingTitle),
    ago(3),
    ago(3)
  );
  const mediaBefore = one('SELECT * FROM items WHERE url = ?', 'https://example.test/media/jupiter');
  const itemsBefore = itemCount();

  const rainUrl = 'https://www.bilibili.com/video/BV1rain00001';
  const rainFirstCaptured = ago(5);
  addSocial({
    title: '我做的独立游戏《星雨》今天上线了',
    url: rainUrl,
    publishedAt: ago(2),
    firstCaptured: rainFirstCaptured,
    fetchedAt: ago(1),
    payload: { author: '小星', summary: '一个人做了三年。', plays: 123000 },
  });
  addSocial({ title: '《星雨》全流程攻略解说', url: 'https://www.bilibili.com/video/BV1noise0001' });
  addSocial({ title: '今天天气真好，出门散步', url: 'https://www.bilibili.com/video/BV1noise0002' });
  addSocial({ title: '《原神》联动周边正式公布', url: 'https://www.bilibili.com/video/BV1noise0003' });
  addSocial({ title: '《明日方舟》动画定档', url: 'https://www.bilibili.com/video/BV1noise0004' });
  addSocial({ title: '我做的独立游戏《回声》今天上线了', url: echoUrl }); // 新闻已存在（同 URL）
  addSocial({ title: existingTitle, url: 'https://www.bilibili.com/video/BV1jupiter01' }); // 同标题（不同 URL）
  addSocial({
    title: '全网最全实机讲解：这个新游戏太强了',
    url: 'https://www.bilibili.com/video/BV1fake00001',
    score: { has_gameplay: true, is_official_video: false, bucket: 'gameplay' },
  });
  addSocial({
    title: '我用 UE5 一个人做出了一座会呼吸的城',
    url: 'https://www.bilibili.com/video/BV1ue5score01',
    score: { has_gameplay: true, is_official_video: false, bucket: 'quirk' },
  });
  addSocial({
    platform: 'youtube',
    title: 'Star Rain - Official Trailer',
    url: 'https://www.youtube.com/watch?v=starrain001',
    score: { has_gameplay: false, is_official_video: true, bucket: 'debate' },
  });
  addSocial({
    title: '我做的独立游戏《旧梦》上线了',
    url: 'https://www.bilibili.com/video/BV1old000001',
    publishedAt: ago(8 * 24),
  });
  addSocial({ title: '我做的独立游戏《星雨》今天上线了', url: rainUrl }); // 社媒内同 URL 重复
  addSocial({
    title: '这段 30 秒的转场把我惊到了',
    url: 'https://www.bilibili.com/video/BV1extra0001',
    score: { has_gameplay: true, is_official_video: false, bucket: 'quirk' },
  });

  const socialBefore = one('SELECT first_captured_at, fetched_at, title FROM social_items WHERE key = ?', 'bilibili:offline-1');
  const stats = bridgeSocialLeads({ days: 7 });
  check('扫描 13 条社媒（仅 bilibili/youtube）', stats.scanned === 13, JSON.stringify(stats));
  check('新增 5 条（星雨 / 木星同名 / UE5 / YouTube / 转场）', stats.inserted === 5, JSON.stringify(stats));
  check('同 URL 已有 → 跳过 2（回声 + 星雨重复行）', stats.dupUrl === 2, JSON.stringify(stats));
  check('同标题撞库 1 条（木星）', stats.dupTitle === 1, JSON.stringify(stats));
  check('无证据 5 条（攻略 / 无关 / 周边 / 动画 / 伪官方）', stats.noEvidence === 5, JSON.stringify(stats));
  check('过期 1 条', stats.tooOld === 1, JSON.stringify(stats));
  check('桥接本身没有调模型', calls.length === 0, JSON.stringify(calls));

  const rain = one('SELECT * FROM items WHERE url = ?', rainUrl);
  check('星雨已进主库 items', !!rain);
  check('来源是社媒线索源 social_bili', rain?.source_id === 'social_bili', rain?.source_id);
  check('topic_only=0（可进 game 预筛）', rain?.topic_only === 0, String(rain?.topic_only));
  check('首次采集时间保留（= social.first_captured_at，不是本次）', rain?.fetched_at === rainFirstCaptured, `${rain?.fetched_at} vs ${rainFirstCaptured}`);
  check('原文发布时间保留', rain?.published_at === ago(2));
  check('作者保留', rain?.author === '小星', rain?.author);
  check('摘要含出处 / 播放量', /UP 主 小星/.test(rain?.summary ?? '') && /12 万播放/.test(rain?.summary ?? ''), rain?.summary);
  check('is_dup=0', rain?.is_dup === 0);
  check('社媒原文未改（first_captured_at / fetched_at）', socialBefore?.first_captured_at === rainFirstCaptured && socialBefore?.fetched_at === ago(1));
  const jupiter = one('SELECT * FROM items WHERE url = ?', 'https://www.bilibili.com/video/BV1jupiter01');
  check('同标题桥入的行 is_dup=1', jupiter?.is_dup === 1, String(jupiter?.is_dup));
  check('回声同 URL 没有重复插入', q('SELECT COUNT(*) AS n FROM items WHERE url_key = ?', 'bilibili.com/video/bv1echo00001')[0].n === 1);
  const mediaAfter = one('SELECT * FROM items WHERE url = ?', 'https://example.test/media/jupiter');
  check('已有媒体行原样不动', JSON.stringify(mediaBefore) === JSON.stringify(mediaAfter));
  check('items 只多了 5 条', itemCount() === itemsBefore + 5, `${itemsBefore} → ${itemCount()}`);
  check('两条社媒线索源已建（不参与 syncSources 停用）', q("SELECT COUNT(*) AS n FROM sources WHERE id IN ('social_bili','social_youtube')")[0].n === 2);
  const { dueSources } = await import('../src/sources.ts');
  const dueIds = dueSources(true).map((s) => s.id);
  check('PR#5 #3: 社媒线索伪信源不在 dueSources（force 也不抓）', !dueIds.includes('social_bili') && !dueIds.includes('social_youtube'), dueIds.join(','));
  check('PR#5 #3: 真正需要 HTTP 抓取的信源仍在 dueSources', dueIds.includes('media-test'), dueIds.join(','));

  const again = bridgeSocialLeads({ days: 7 });
  check('第二次桥接幂等：新增 0', again.inserted === 0, JSON.stringify(again));
  check('第二次桥接：全部算已有链接 7（含社媒内重复行）', again.dupUrl === 7, JSON.stringify(again));
  check('items 数量不变', itemCount() === itemsBefore + 5);
  check('桥接不调模型（两次都没调）', calls.length === 0, JSON.stringify(calls));

  console.log('\n[3] 照常走 game 预筛 → 细评 → game 榜（不自动及格）');
  check('桥接后未预筛前没有任何 game 分', q("SELECT COUNT(*) AS n FROM scores WHERE radar='game'")[0].n === 0);
  const pq = await prescreenQueue('game', { days: 7, limit: 50 });
  check('game 预筛跑了', pq.screened >= 4, JSON.stringify(pq));
  check('预筛调了模型', calls.includes('prescreen'), JSON.stringify(calls));
  const pre = one('SELECT total, related FROM prescreen WHERE item_id = ? AND radar = ?', rain.id, 'game');
  check('星雨进 game 预筛表', !!pre && pre.total >= 60, JSON.stringify(pre));
  check('木星（is_dup=1）没进预筛', !one('SELECT id FROM prescreen WHERE item_id = ? AND radar = ?', jupiter.id, 'game'));

  await scorePending({ radar: 'game', limit: 20 });
  const scored = q("SELECT item_id FROM scores WHERE radar = 'game'").map((r) => r.item_id);
  check('星雨被细评且写分', scored.includes(rain.id), JSON.stringify(scored));
  check('木星（is_dup=1）没被细评', !scored.includes(jupiter.id));
  const gboard = board('game', { days: 14, limit: 100, onlyPassing: false });
  check('星雨进入 game 榜', gboard.some((e) => e.item_id === rain.id), JSON.stringify(gboard.map((e) => e.item_id)));

  console.log(`\n社媒线索桥离线测试：${passed} 通过 / ${failed} 失败`);
} finally {
  closeDb();
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed === 0 ? 0 : 1);
