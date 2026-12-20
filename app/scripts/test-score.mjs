#!/usr/bin/env node
/**
 * 评分/重打/审计 JSON/采集失败产量 的独立离线测试。
 * 不联网、不读密钥、不碰 app/data：全部在临时 RADAR_DATA_DIR 和 mock fetch 上跑。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/test-score.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'radar-score-test-'));
process.env.RADAR_DATA_DIR = DATA_DIR;
process.env.RADAR_SOURCES = join(DATA_DIR, 'no-sources.json');
process.env.LLM_API_KEY = 'offline-test-key';
process.env.LLM_BASE_URL = 'http://offline.invalid/v1';
process.env.LLM_MODEL = 'offline-model';
process.env.LLM_CONCURRENCY = '1';
process.env.LLM_MAX_CALLS_PER_RUN = '1000';

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const { closeDb, exec, q } = await import('../src/db.ts');
const { stats } = await import('../src/llm.ts');
const { board, scorePending } = await import('../src/pipeline.ts');
const { promptVersionFor, scoreItem, scoreProblems, parseAxes } = await import('../src/score.ts');
const { collect } = await import('../src/collector.ts');

let fetchCalls = 0;
let fetchHandler = async () => {
  throw new Error('测试里出现了未预期的 fetch 请求');
};
globalThis.fetch = async (url, init) => {
  fetchCalls++;
  return fetchHandler(String(url), init);
};

function llmReply(obj) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(obj) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 13 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

const TOPIC_KEYS = ['quirk', 'reach', 'window', 'craft', 'fit'];
const GAME_KEYS = ['quality', 'category', 'business', 'momentum', 'landing'];

function topicReply({ verdict, angle, against = '测试反方', scores, whyPrefix, modelTotal }) {
  return {
    total: modelTotal,
    axes: TOPIC_KEYS.map((key) => ({ key, score: scores[key], why: `${whyPrefix}-${key}` })),
    verdict,
    angle,
    against,
    games: ['测试游戏'],
  };
}

const CLEAN_VERDICT = '一个玩家花 92 小时把角色练到 100 级后献祭了。';
const CLEAN_ANGLE = '可以考虑这样写：从玩家原帖讲起，说清 100 级是怎么回事。';

function resetDb() {
  exec('DELETE FROM scores');
  exec('DELETE FROM prescreen');
  exec('DELETE FROM items');
  exec('DELETE FROM sources');
  exec(
    `INSERT INTO sources (id,name,role,region,type,url,tier,enabled,interval_min)
     VALUES ('test-src','测试源','media','cn','rss','https://example.com/feed',3,1,60)`
  );
}

function seedItem(id, title, oldTotal = 50, publishedOffsetMs = 0) {
  const at = new Date(Date.now() + publishedOffsetMs).toISOString();
  exec(
    `INSERT INTO items (id,source_id,url,url_key,title,title_key,summary,published_at,fetched_at,lang,is_dup)
     VALUES (?,?,?,?,?,?,?,?,?,'zh',0)`,
    id,
    'test-src',
    `https://example.com/${id}`,
    `example.com/${id}`,
    title,
    `key-${id}`,
    `${title} 的摘要内容`,
    at,
    at
  );
  exec(
    `INSERT INTO prescreen (item_id,radar,total,why,model,created_at,related)
     VALUES (?,'topic',80,'离线预筛','offline',?,'game')`,
    id,
    at
  );
  const oldAxes = JSON.stringify([
    { key: 'quirk', score: 2, why: '旧-谈资' },
    { key: 'reach', score: 2, why: '旧-出圈' },
    { key: 'window', score: 2, why: '旧-窗口' },
    { key: 'craft', score: 2, why: '旧-可做' },
    { key: 'fit', score: 2, why: '旧-适配' },
  ]);
  const oldAt = '2026-01-01T00:00:00.000Z';
  exec(
    `INSERT INTO scores (item_id,radar,total,axes_json,verdict,angle,games_json,against,model,scored_at,facts)
     VALUES (?,'topic',?,?,?,?,?,'旧反方','old-model',?,?)`,
    id,
    oldTotal,
    oldAxes,
    `旧结论-${id}`,
    '可以考虑这样写：旧提示。',
    JSON.stringify(['旧游戏']),
    oldAt,
    '旧事实'
  );
}

function rowScore(id) {
  return q(
    `SELECT item_id,total,axes_json,verdict,angle,games_json,against,model,scored_at,facts
     FROM scores WHERE item_id = ? AND radar = 'topic'`,
    id
  )[0];
}

function sameOld(row, id) {
  return (
    row &&
    row.total === 50 &&
    row.verdict === `旧结论-${id}` &&
    row.scored_at === '2026-01-01T00:00:00.000Z' &&
    row.model === 'old-model' &&
    row.angle === '可以考虑这样写：旧提示。' &&
    row.against === '旧反方' &&
    row.facts === '旧事实'
  );
}

console.log('\n[1] 评分审计：初评/复评各轴、总分、取值依据、提示版本（规则不变）');
{
  resetDb();
  stats.calls = 0;
  const replies = [
    topicReply({
      verdict: CLEAN_VERDICT,
      angle: CLEAN_ANGLE,
      scores: { quirk: 3, reach: 3, window: 3, craft: 3, fit: 3 },
      whyPrefix: '初评',
      modelTotal: 90,
    }),
    topicReply({
      verdict: '复评结论不应覆盖初审判语',
      angle: '可以考虑这样写：复评提示。',
      against: '复评反方',
      scores: { quirk: 5, reach: 2, window: 3, craft: 3, fit: 2 },
      whyPrefix: '复评',
      modelTotal: 62,
    }),
  ];
  fetchHandler = async () => llmReply(replies.shift());
  const s = await scoreItem(
    {
      title: '一条用来测试复评审计的选题标题',
      summary: '摘要内容足够长，通过规则预筛没有问题。',
      url: 'https://example.com/item',
      sourceName: '测试源',
      tier: 3,
      role: 'media',
      publishedAt: new Date().toISOString(),
    },
    'topic'
  );
  ok('scoreItem 返回结果', !!s);
  ok('评分规则未变：两轮 60/62 → 均值 61', s?.total === 61, String(s?.total));
  ok('最终轴按原规则保留初评（60 离 61 与初评距离相同）', s?.axes.find((a) => a.key === 'quirk')?.score === 3);
  ok('初评各轴与总分留档', s?.initial.total === 60 && s.initial.axes.find((a) => a.key === 'quirk')?.score === 3 && s.initial.modelTotal === 90);
  ok('复评各轴与总分留档', s?.recheck?.total === 62 && s.recheck.axes.find((a) => a.key === 'quirk')?.score === 5);
  ok('复评依据保留', s?.recheck?.axes.find((a) => a.key === 'quirk')?.why === '复评-quirk' && s.recheck.against === '复评反方');
  ok('最终取值依据保留 why/verdict/against/weights/gates',
    s?.basis.why.quirk === '初评-quirk' &&
      s.basis.verdict === CLEAN_VERDICT &&
      s.basis.against === '测试反方' &&
      s.basis.weights.quirk === 0.25 &&
      s.basis.gates.some((g) => g.gate === 'recheck_blend'));
  ok('提示版本来自提示词+权重内容哈希', s?.promptVersion === promptVersionFor('topic') && /^topic@[0-9a-f]{12}$/.test(s?.promptVersion ?? ''));
  ok('audit 元数据齐全', s?.audit.schema === 1 && s.audit.final.total === 61 && s.audit.promptFiles.includes('voice.md'));
  ok('校验函数认可有效结果', scoreProblems(s, 'topic').length === 0);
}

console.log('\n[1b] 原始五轴严格校验：缺轴/0/越界/非法不兜成 1，坏分不覆盖旧分，坏复检保留初评');
{
  const good = { axes: TOPIC_KEYS.map((key) => ({ key, score: 3, why: 'ok' })) };
  const parsed = parseAxes(good, 'topic');
  ok('五轴齐全的合法返回解析成功', parsed?.length === 5 && parsed.every((a) => a.score === 3));
  const noAxes = parseAxes({}, 'topic');
  const missingOne = parseAxes({ axes: good.axes.filter((a) => a.key !== 'fit') }, 'topic');
  const zero = parseAxes({ axes: good.axes.map((a) => (a.key === 'quirk' ? { ...a, score: 0 } : a)) }, 'topic');
  const six = parseAxes({ axes: good.axes.map((a) => (a.key === 'quirk' ? { ...a, score: 6 } : a)) }, 'topic');
  const text = parseAxes({ axes: good.axes.map((a) => (a.key === 'quirk' ? { ...a, score: 'oops' } : a)) }, 'topic');
  const nullScore = parseAxes({ axes: good.axes.map((a) => (a.key === 'quirk' ? { ...a, score: null } : a)) }, 'topic');
  ok('缺 axes / 缺一轴 → null', noAxes === null && missingOne === null);
  ok('0 分 / 6 分 / 非数值 / null → null（绝不兜成 1 分）', zero === null && six === null && text === null && nullScore === null);
  ok('数字字符串在范围内可接受', parseAxes({ axes: good.axes.map((a) => (a.key === 'quirk' ? { ...a, score: '4' } : a)) }, 'topic')?.[0]?.score === 4);

  // 初评返回非法五轴：尝试一次 3200 预算后仍非法 → null（旧分不动）
  resetDb();
  stats.calls = 0;
  fetchCalls = 0;
  seedItem(301, '五轴为0的坏评分测试标题，至少六个字');
  const badAxes = { ...good, axes: good.axes.map((a) => (a.key === 'fit' ? { ...a, score: 0 } : a)), verdict: CLEAN_VERDICT, angle: CLEAN_ANGLE, against: '新反方', games: ['测试游戏'] };
  fetchHandler = async () => llmReply(badAxes);
  const bad = await scoreItem(
    { title: '五轴为0的坏评分测试标题，至少六个字', summary: '摘要内容足够长，通过规则预筛没有问题。', url: 'https://example.com/item-301', sourceName: '测试源', tier: 3, role: 'media', publishedAt: new Date().toISOString() },
    'topic'
  );
  ok('坏初评返回 null（而不是 1 分兜底）', bad === null);
  ok('坏初评只重试一次预算 3200 后放弃', fetchCalls === 2, String(fetchCalls));

  fetchHandler = async () => llmReply(badAxes);
  const r = await scorePending({ radar: 'topic', redo: true, limit: 1, days: 7 });
  ok('坏初评计入失败、不落新分', r.scored === 0 && r.failed === 1, JSON.stringify(r));
  ok('旧分（50 分/旧结论/旧轴）完整保留', sameOld(rowScore(301), 301));

  // 复检返回非法：保留有效初评
  resetDb();
  stats.calls = 0;
  fetchCalls = 0;
  const validInitial = topicReply({ verdict: CLEAN_VERDICT, angle: CLEAN_ANGLE, scores: { quirk: 3, reach: 3, window: 3, craft: 3, fit: 3 }, whyPrefix: '初评', modelTotal: 60 });
  const badRecheck = { ...topicReply({ verdict: '坏复检', angle: CLEAN_ANGLE, scores: { quirk: 3, reach: 3, window: 3, craft: 3, fit: 3 }, whyPrefix: '复检', modelTotal: 60 }), axes: TOPIC_KEYS.map((key) => ({ key, score: key === 'quirk' ? 0 : 3, why: '坏' })) };
  const replies = [validInitial, badRecheck, badRecheck];
  fetchHandler = async () => llmReply(replies.shift());
  const s = await scoreItem(
    { title: '复检无效保留初评的测试标题，至少六个字', summary: '摘要内容足够长，通过规则预筛没有问题。', url: 'https://example.com/item-302', sourceName: '测试源', tier: 3, role: 'media', publishedAt: new Date().toISOString() },
    'topic'
  );
  ok('坏复检后结果仍有效（保留初评 60 分）', !!s && s.total === 60 && s.axes.every((a) => a.score === 3), JSON.stringify({ total: s?.total, axes: s?.axes }));
  ok('坏复检记 null 且留下 recheck_unavailable 闸门', s?.recheck === null && s?.audit?.recheckAttempted === true && s?.basis.gates.some((g) => g.gate === 'recheck_unavailable'), JSON.stringify({ recheck: !!s?.recheck, attempted: s?.recheckAttempted, gates: s?.basis.gates.map((g) => g.gate), total: s?.total }));
  ok('坏复检的两轮尝试都有记账（1600 + 补考 3200）', fetchCalls === 3, String(fetchCalls));
}

console.log('\n[2] 游戏商店页闸门：不改规则，同时记录取值依据');
{
  resetDb();
  stats.calls = 0;
  fetchHandler = async () =>
    llmReply({
      axes: GAME_KEYS.map((key) => ({ key, score: 5 })),
      verdict: '未发售；Steam 页面可加入愿望单',
      angle: '缺 Demo 评价',
      against: '只有官方简介',
      games: ['测试作品'],
    });
  const s = await scoreItem(
    {
      title: '测试作品商店页',
      summary: '只有官方简介',
      url: 'https://store.steampowered.com/app/123456',
      sourceName: 'Steam 商店',
      tier: 1,
      role: 'platform',
      facts: '外部事实：Steam 页面为《测试作品》；尚未发售',
      storePage: true,
    },
    'game'
  );
  ok('品质闸门后总分仍为 55', s?.total === 55, String(s?.total));
  ok('初评记录原始 100 分与最终 55 分', s?.initial.total === 100 && s.audit.final.total === 55);
  ok('闸门依据写入 gates', s?.basis.gates.some((g) => g.gate === 'store_page_quality_cap') && s.basis.gates.some((g) => g.gate === 'quality_floor'));
  ok('游戏提示版本有效', /^game@[0-9a-f]{12}$/.test(s?.promptVersion ?? '') && promptVersionFor('game') === s?.promptVersion);
}

console.log('\n[3] redo 失败：不预删旧评分，原值完整保留');
{
  resetDb();
  stats.calls = 0;
  seedItem(101, '失败场景的测试标题，至少六个字');
  fetchHandler = async () =>
    llmReply({
      axes: TOPIC_KEYS.map((key) => ({ key, score: 3, why: '新' })),
      verdict: '',
      angle: CLEAN_ANGLE,
      against: '新反方',
      games: [],
    });
  const before = rowScore(101);
  const r = await scorePending({ radar: 'topic', redo: true, limit: 1, days: 7 });
  const after = rowScore(101);
  ok('失败计数 1、成功 0', r.scored === 0 && r.failed === 1, JSON.stringify(r));
  ok('失败后旧分（含结论/时间/轴）原样保留', sameOld(after, 101) && after.axes_json === before.axes_json && after.games_json === before.games_json);
}

console.log('\n[4] redo 超时：重试耗尽后保留原值');
{
  resetDb();
  stats.calls = 0;
  seedItem(102, '超时场景的测试标题，至少六个字');
  const before = rowScore(102);
  fetchCalls = 0;
  fetchHandler = async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  const realSetTimeout = globalThis.setTimeout;
  // 快进 llm.ts 的重试退避，只验证业务行为，不真的等待。
  globalThis.setTimeout = ((fn) => {
    queueMicrotask(fn);
    return 0;
  });
  let r;
  try {
    r = await scorePending({ radar: 'topic', redo: true, limit: 1, days: 7 });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  const after = rowScore(102);
  ok('超时后失败计数 1', r.scored === 0 && r.failed === 1, JSON.stringify(r));
  ok('超时走了初始+2 次重试', fetchCalls === 3, String(fetchCalls));
  ok('超时后旧分原样保留', sameOld(after, 102) && after.axes_json === before.axes_json);
}

console.log('\n[5] redo 限额：BudgetExceeded 中途停止，旧分保留');
{
  resetDb();
  stats.calls = 0;
  seedItem(103, '限额场景的测试标题，至少六个字');
  const before = rowScore(103);
  fetchCalls = 0;
  process.env.LLM_MAX_CALLS_PER_RUN = '0';
  fetchHandler = async () => {
    throw new Error('限额场景不应发起请求');
  };
  let r;
  try {
    r = await scorePending({ radar: 'topic', redo: true, limit: 1, days: 7 });
  } finally {
    process.env.LLM_MAX_CALLS_PER_RUN = '1000';
  }
  const after = rowScore(103);
  ok('限额中断不发起调用', fetchCalls === 0, String(fetchCalls));
  ok('限额中断后旧分原样保留', r.scored === 0 && sameOld(after, 103) && after.axes_json === before.axes_json);
}

console.log('\n[6] redo 部分成功：成功条目原子替换，限额中断的条目保留旧值');
{
  resetDb();
  stats.calls = 0;
  seedItem(201, '第一条成功替换的测试标题，至少六个字', 50, 0);
  seedItem(202, '第二条限额中断的测试标题，至少六个字', 50, -1000);
  process.env.LLM_MAX_CALLS_PER_RUN = '1';
  fetchHandler = async () =>
    llmReply(
      topicReply({
        verdict: CLEAN_VERDICT,
        angle: CLEAN_ANGLE,
        scores: { quirk: 2, reach: 2, window: 2, craft: 2, fit: 2 },
        whyPrefix: '新',
        modelTotal: 40,
      })
    );
  let r;
  try {
    r = await scorePending({ radar: 'topic', redo: true, limit: 2, days: 7 });
  } finally {
    process.env.LLM_MAX_CALLS_PER_RUN = '1000';
  }
  const first = rowScore(201);
  const second = rowScore(202);
  ok('一成一停', r.scored === 1 && r.failed === 0, JSON.stringify(r));
  ok('成功条目已替换为新分 40', first && first.total === 40 && first.verdict === CLEAN_VERDICT && first.scored_at !== '2026-01-01T00:00:00.000Z');
  ok('限额中断条目保留旧分 50', sameOld(second, 202));
}

console.log('\n[7] 逐条校验：信息不全的模型结果不能覆盖旧评分');
{
  resetDb();
  stats.calls = 0;
  seedItem(106, '校验失败场景的测试标题，至少六个字');
  const before = rowScore(106);
  fetchHandler = async () =>
    llmReply({
      axes: [{ key: 'quirk', score: 4, why: '只有一根轴' }],
      verdict: CLEAN_VERDICT,
      angle: CLEAN_ANGLE,
      against: '反方',
      games: [],
    });
  const r = await scorePending({ radar: 'topic', redo: true, limit: 1, days: 7 });
  const after = rowScore(106);
  ok('缺轴结果按失败处理', r.scored === 0 && r.failed === 1, JSON.stringify(r));
  ok('校验失败后旧分不变', sameOld(after, 106) && after.axes_json === before.axes_json);
}

console.log('\n[8] redo 成功：逐条原子替换，DB 与 board 保留完整审计 JSON');
{
  resetDb();
  stats.calls = 0;
  seedItem(105, '成功替换并保留审计的测试标题，至少六个字');
  let oldDuringScoring = null;
  let calls = 0;
  fetchHandler = async () => {
    calls++;
    if (calls === 1) {
      oldDuringScoring = q('SELECT total FROM scores WHERE item_id = 105')[0]?.total ?? null;
      return llmReply(
        topicReply({
          verdict: CLEAN_VERDICT,
          angle: CLEAN_ANGLE,
          scores: { quirk: 3, reach: 3, window: 3, craft: 3, fit: 3 },
          whyPrefix: '初评',
          modelTotal: 88,
        })
      );
    }
    return llmReply(
      topicReply({
        verdict: '复评结论不同但以初评输出为准',
        angle: CLEAN_ANGLE,
        against: '复评反方',
        scores: { quirk: 5, reach: 2, window: 3, craft: 3, fit: 2 },
        whyPrefix: '复评',
        modelTotal: 62,
      })
    );
  };
  const r = await scorePending({ radar: 'topic', redo: true, limit: 1, days: 7 });
  const row = rowScore(105);
  let stored = null;
  try {
    stored = JSON.parse(row.axes_json);
  } catch {
    stored = null;
  }
  const audit = Array.isArray(stored) ? stored[0]?.audit : null;
  ok('成功计数 1', r.scored === 1 && r.failed === 0, JSON.stringify(r));
  ok('打分期间旧分仍在库中（未预删）', oldDuringScoring === 50, String(oldDuringScoring));
  ok('新评分替换旧分：总分 61 / 判语 / 时间更新', row.total === 61 && row.verdict === CLEAN_VERDICT && row.scored_at !== '2026-01-01T00:00:00.000Z');
  ok('axes_json 保持旧数组格式（5 根轴）', Array.isArray(stored) && stored.length === 5 && stored.every((a) => typeof a.key === 'string' && typeof a.score === 'number'));
  ok('axes_json 内嵌初评/复评各轴与总分', audit?.initial?.total === 60 && audit?.recheck?.total === 62 && audit?.recheck?.axes?.find((a) => a.key === 'quirk')?.score === 5);
  ok('axes_json 内嵌取值依据与提示版本', audit?.promptVersion === promptVersionFor('topic') && audit?.basis?.why?.quirk === '初评-quirk' && audit?.basis?.weights?.quirk === 0.25 && audit?.final?.total === 61);
  const b = board('topic', { days: 7, limit: 10, onlyPassing: false });
  const hit = b.find((e) => e.item_id === 105);
  ok('board 返回纯 axes（不把 audit 挂在轴上）', !!hit && hit.axes.length === 5 && !('audit' in hit.axes[0]));
  ok('board/导出 JSON 暴露 initial/recheck/promptVersion/basis', hit?.initial?.total === 60 && hit?.recheck?.total === 62 && hit?.promptVersion === promptVersionFor('topic') && hit?.basis?.why?.quirk === '初评-quirk');
}

console.log('\n[9] 采集失败：不沿用上一次成功的 yield_count');
{
  resetDb();
  exec(
    `INSERT INTO sources (id,name,role,region,type,url,tier,enabled,interval_min,yield_count,fail_streak)
     VALUES ('bad-json-src','坏 URL JSON 源','media','cn','json','not a url',2,1,60,42,0)`
  );
  fetchHandler = async () => {
    throw new Error('坏 URL 不应发起网络请求');
  };
  let r;
  const beforeFetch = fetchCalls;
  try {
    r = await collect(false, 'bad-json-src');
  } catch (e) {
    r = { error: String(e) };
  }
  const row = q('SELECT yield_count, fail_streak, last_fetch_at FROM sources WHERE id = ?', 'bad-json-src')[0];
  ok('坏 URL 源记为失败', r.failed === 1 && r.ok === 0 && r.sources === 1, JSON.stringify(r));
  ok('未发起网络请求', fetchCalls === beforeFetch);
  ok('失败后 yield_count 清零、连败 +1', row?.yield_count === 0 && row?.fail_streak === 1 && !!row?.last_fetch_at, JSON.stringify(row));

  exec(
    `INSERT INTO sources (id,name,role,region,type,url,tier,enabled,interval_min,yield_count,fail_streak,headers_json)
     VALUES ('throw-src','抛错源','media','cn','json','https://example.com/feed',2,1,60,37,0,'not-json')`
  );
  let r2;
  try {
    r2 = await collect(false, 'throw-src');
  } catch (e) {
    r2 = { error: String(e) };
  }
  const row2 = q('SELECT yield_count, fail_streak FROM sources WHERE id = ?', 'throw-src')[0];
  ok('异常分支同样清零 yield_count', r2.failed === 1 && row2?.yield_count === 0 && row2?.fail_streak === 1, JSON.stringify({ r2, row2 }));
}

await new Promise((resolve) => setTimeout(resolve, 0));
try {
  closeDb();
} catch {
  /* 已关闭 */
}
rmSync(DATA_DIR, { recursive: true, force: true });

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
