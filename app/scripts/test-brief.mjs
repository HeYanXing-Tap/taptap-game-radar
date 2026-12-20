#!/usr/bin/env node
/**
 * 早报分池边界离线自测（不联网、不调用模型/飞书、不读写真实数据库）。
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-brief.mjs
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = 0;
function check(label, cond, detail = '') {
  if (!cond) failed++;
  const mark = cond ? 'PASS' : 'FAIL';
  console.log(`  ${mark} ${label}${!cond && detail ? ` — ${detail}` : ''}`);
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(`${label}（期望 ${e}，实际 ${a}）`, a === e);
}

// 让 db.ts 使用临时目录，测试不碰真实 radar.db，也不读取任何密钥
const tempData = mkdtempSync(join(tmpdir(), 'brief-test-db-'));
const tempExport = mkdtempSync(join(tmpdir(), 'brief-test-export-'));
process.env.RADAR_DATA_DIR = tempData;

try {
  const notify = await import('../src/notify.ts');
  const pools = await import('../src/pools.ts');
  const steam = await import('../src/steam.ts');
  const { DEFAULT_LIMITS } = notify;

  // ---------- 早报：先剔历史与重复，再每合格池保一、按原优先补 ----------
  console.log('\n[早报·重点游戏选择]');
  const mkGame = (stage, name, score) => ({
    stage,
    game_key: name,
    stage_score: score,
    url: `https://example.com/${name}`,
    verdict: `why ${name}`,
  });
  const gameEntries = [
    mkGame('upcoming', 'U1', 90),
    mkGame('upcoming', 'U2', 80),
    mkGame('upcoming', 'U3', 70),
    mkGame('launch', 'L1', 85),
    mkGame('launch', 'L2', 75),
    mkGame('launch', 'L3', 65),
    mkGame('surge', 'S1', 82),
    mkGame('surge', 'S2', 72),
    mkGame('surge', 'S3', 62),
  ];
  const freshEntries = [
    mkGame('fresh', 'F1', 60),
    mkGame('fresh', 'F2', 50),
    mkGame('fresh', 'F3', 40),
  ];
  const topicEntries = [
    { item_id: 1, title: 'T1', url: 'https://t/1', verdict: 'v1', source_name: 'S', display_score: 80, pass: true },
    { item_id: 2, title: 'T2', url: 'https://t/2', verdict: 'v2', source_name: 'S', display_score: 70, pass: true },
  ];
  const socialEntries = [
    { key: 's1', url: 'https://s/1', cn_hook: 'S1', decayed: 80, bucket: 'geek', platform: 'bilibili' },
  ];
  writeFileSync(join(tempExport, 'topic-1.json'), JSON.stringify({ entries: topicEntries }));
  writeFileSync(
    join(tempExport, 'game-14.json'),
    JSON.stringify({ entries: gameEntries, fresh: freshEntries })
  );
  writeFileSync(join(tempExport, 'social-48.json'), JSON.stringify({ entries: socialEntries }));

  const allData = notify.loadModuleData(tempExport);
  check('loadModuleData 默认保留全部候选（12 条）', allData.game.length === 12, String(allData.game.length));
  const cappedData = notify.loadModuleData(tempExport, 2);
  check('loadModuleData 显式 perStage=2 仍按池截断（8 条）', cappedData.game.length === 8, String(cappedData.game.length));

  const allSub = { name: '', email: 'a@b.c', enabled: true, topic: true, game: true, social: true };
  const noSent = { topic: new Set(), game: new Set(), social: new Set() };
  const sections0 = notify.composeSections(allSub, allData, noSent, DEFAULT_LIMITS);
  const game0 = sections0.find((s) => s.module === 'game')?.items || [];
  eq(
    '总量 6；四个池子先各保一，余下按原优先补（U1,U2,L1,L2,S1,F1）',
    game0.map((x) => x.key),
    [
      'game:upcoming:U1',
      'game:upcoming:U2',
      'game:launch:L1',
      'game:launch:L2',
      'game:surge:S1',
      'game:fresh:F1',
    ]
  );
  const countByStage = (items) => {
    const counts = {};
    for (const it of items) {
      const stage = /^game:([^:]+):/.exec(it.key)?.[1] || it.stage || '(none)';
      counts[stage] = (counts[stage] || 0) + 1;
    }
    return counts;
  };
  const c0 = countByStage(game0);
  check(
    '每池最多 2、总 6、四个合格池都有货',
    game0.length === 6 &&
      Object.values(c0).every((n) => n <= 2) &&
      ['upcoming', 'launch', 'surge', 'fresh'].every((s) => (c0[s] || 0) >= 1),
    JSON.stringify(c0)
  );

  const sentTop = { topic: new Set(), game: new Set(['game:upcoming:U1']), social: new Set() };
  const game1 = notify.composeSections(allSub, allData, sentTop, DEFAULT_LIMITS).find((s) => s.module === 'game')?.items || [];
  eq(
    '先剔历史再从同池补位（U1 已发 → U2,U3 顶上）',
    game1.map((x) => x.key),
    [
      'game:upcoming:U2',
      'game:upcoming:U3',
      'game:launch:L1',
      'game:launch:L2',
      'game:surge:S1',
      'game:fresh:F1',
    ]
  );

  const sentWholePool = {
    topic: new Set(),
    game: new Set(['game:upcoming:U1', 'game:upcoming:U2']),
    social: new Set(),
  };
  const game2 = notify.composeSections(allSub, allData, sentWholePool, DEFAULT_LIMITS).find((s) => s.module === 'game')?.items || [];
  eq(
    '某池历史发空后由 U3 保底，其余池照常保一/补齐',
    game2.map((x) => x.key),
    [
      'game:upcoming:U3',
      'game:launch:L1',
      'game:launch:L2',
      'game:surge:S1',
      'game:surge:S2',
      'game:fresh:F1',
    ]
  );

  const sentEmptyPool = {
    topic: new Set(),
    game: new Set(['game:upcoming:U1', 'game:upcoming:U2', 'game:upcoming:U3']),
    social: new Set(),
  };
  const game3 = notify.composeSections(allSub, allData, sentEmptyPool, DEFAULT_LIMITS).find((s) => s.module === 'game')?.items || [];
  check(
    '整池已发空就不占名额（只剩 L/S/F 三池，最多 6 条）',
    game3.length === 6 &&
      game3.every((x) => !x.key.startsWith('game:upcoming:')) &&
      ['launch', 'surge', 'fresh'].every((s) => (countByStage(game3)[s] || 0) >= 1),
    game3.map((x) => x.key).join(',')
  );

  // 同一款游戏跨池/同池重复只保留优先的一条；跨阶段历史也算已发
  const dupItems = [
    { key: 'game:launch:Dup', module: 'game', title: 'Dup', url: 'https://d', line: '', meta: '首发 · 99 分', score: 99, stage: 'launch' },
    { key: 'game:upcoming:Dup', module: 'game', title: 'Dup', url: 'https://d', line: '', meta: '抢跑 · 90 分', score: 90, stage: 'upcoming' },
    { key: 'game:upcoming:Dup', module: 'game', title: 'Dup', url: 'https://d', line: '', meta: '抢跑 · 80 分', score: 80, stage: 'upcoming' },
    { key: 'game:launch:Old', module: 'game', title: 'Old', url: 'https://o', line: '', meta: '首发 · 70 分', score: 70, stage: 'launch' },
    { key: 'game:launch:New', module: 'game', title: 'New', url: 'https://n', line: '', meta: '首发 · 60 分', score: 60, stage: 'launch' },
  ];
  const dupData = { topic: [], social: [], game: dupItems };
  const dupSent = {
    topic: new Set(),
    game: new Set(['game:upcoming:Old']),
    social: new Set(),
  };
  const dupGame = notify.composeSections(allSub, dupData, dupSent, DEFAULT_LIMITS).find((s) => s.module === 'game')?.items || [];
  eq(
    '当前重复与跨池历史都剔掉，且同一游戏只留优先池的一条',
    dupGame.map((x) => x.key),
    ['game:upcoming:Dup', 'game:launch:New']
  );

  // 订阅偏好保留：没勾重点游戏就不出现，只勾重点游戏就只有重点游戏
  const onlyGame = notify.composeSections(
    { ...allSub, topic: false, social: false },
    allData,
    noSent,
    DEFAULT_LIMITS
  );
  check(
    '只勾重点游戏 → 只有 game 栏',
    onlyGame.length === 1 && onlyGame[0].module === 'game' && onlyGame[0].items.length === 6,
    JSON.stringify(onlyGame.map((s) => s.module))
  );
  const noGame = notify.composeSections(
    { ...allSub, game: false },
    allData,
    noSent,
    DEFAULT_LIMITS
  );
  check(
    '没勾重点游戏 → 不出现 game 栏（选题/推特照常）',
    noGame.length === 2 && noGame.every((s) => s.module !== 'game') && noGame.map((s) => s.module).join(',') === 'topic,social',
    JSON.stringify(noGame.map((s) => s.module))
  );
  const nothingSub = notify.composeSections(
    { ...allSub, topic: false, game: false, social: false },
    allData,
    noSent,
    DEFAULT_LIMITS
  );
  check('三个栏目都没勾 → 空卡片内容', nothingSub.length === 0);

  // 每池上限参数与总量上限参数仍然生效
  const capOne = notify.composeSections(allSub, allData, noSent, { ...DEFAULT_LIMITS, game: 6, game_per_stage: 1 })
    .find((s) => s.module === 'game')?.items || [];
  eq(
    'game_per_stage=1 → 每池 1 条共 4 条',
    capOne.map((x) => x.key),
    ['game:upcoming:U1', 'game:launch:L1', 'game:surge:S1', 'game:fresh:F1']
  );
  const capTotal = notify.composeSections(allSub, allData, noSent, { ...DEFAULT_LIMITS, game: 2 })
    .find((s) => s.module === 'game')?.items || [];
  check(
    'game 总量上限小于池数时不超上限',
    capTotal.length === 2,
    String(capTotal.length)
  );

  // ---------- 分池边界：首发 0–14（含当天）、黑马 15–180、未知日期不冒充未发售 ----------
  console.log('\n[分池边界]');
  const baseGame = {
    item_id: 7,
    radar: 'game',
    total: 60,
    verdict: '',
    angle: null,
    against: null,
    games: ['边界作'],
    axes: [],
    title: '边界作',
    url: 'https://example.com/b',
    summary: null,
    image: null,
    published_at: new Date().toISOString(),
    source_name: '3DM',
    tier: 2,
    role: 'media',
    event_id: null,
    event_sources: 2,
    rank: null,
    event_heat: null,
    scored_at: '',
    stage_label: null,
    publishers: ['Some Indie Studio'],
    appid: 123,
  };
  const ageFacts = (age, reviews = 500, rate = 92) =>
    `外部事实：Steam 页面为《边界作》；已上线 ${age} 天；累计评价数：${reviews}；好评率：${rate}%`;
  const biliSignal = '｜B站近 14 天 2 条相关视频，播放中位数 0.5 万';

  const day0 = pools.poolOf({ ...baseGame, facts: ageFacts(0) });
  check('上线 0 天（当天）进首发池', day0?.stage === 'launch', JSON.stringify(day0?.stage));
  check('首发当天徽标/由头仍写明首发 0 天', day0?.stage_label === '首发 0 天' && /首发 0 天/.test(day0?.pool_why || ''), `${day0?.stage_label} / ${day0?.pool_why}`);
  const day1 = pools.poolOf({ ...baseGame, facts: ageFacts(1) });
  check('上线 1 天进首发池', day1?.stage === 'launch');
  const day14 = pools.poolOf({ ...baseGame, facts: ageFacts(14) });
  check('上线 14 天仍在首发池', day14?.stage === 'launch' && /新鲜度 -14/.test(day14?.pool_why || ''), day14?.stage_label);
  const day15Plain = pools.poolOf({ ...baseGame, facts: ageFacts(15) });
  check('上线 15 天不再进首发（无起量信号 → 不入池）', day15Plain === null, JSON.stringify(day15Plain?.stage));
  const day15 = pools.poolOf({ ...baseGame, facts: `${ageFacts(15)}${biliSignal}` });
  check('上线 15 天有起量信号进黑马池', day15?.stage === 'surge');
  const day180 = pools.poolOf({ ...baseGame, facts: `${ageFacts(180)}${biliSignal}` });
  check('上线 180 天仍在黑马池', day180?.stage === 'surge');
  const day181 = pools.poolOf({ ...baseGame, facts: `${ageFacts(181)}${biliSignal}` });
  check('上线 181 天出池', day181 === null);

  const unknownFacts = steam.factsLine({
    query: '未知日作',
    matched: '未知日作',
    appid: '456',
    releaseDate: null,
    comingSoon: false,
    reviews: null,
    priceYuan: null,
    publishers: [],
    fetchedAt: new Date().toISOString(),
  });
  check('Steam 缺发售日不写「尚未发售/即将推出」', !/尚未发售|即将推出/.test(unknownFacts), unknownFacts);
  check('Steam 缺发售日明确写出发售日期未知', /发售日期未知/.test(unknownFacts), unknownFacts);
  const unknownEntry = {
    ...baseGame,
    stage_label: '尚未发售',
    facts: `${unknownFacts}${biliSignal}｜Steam 热门即将推出第 3 名`,
  };
  const unknownPool = pools.poolOf(unknownEntry);
  check('未知发售日期即使有热度/榜单也不进抢跑池', unknownPool === null, JSON.stringify(unknownPool?.stage));
  check('未知发售日期徽标不冒充尚未发售', unknownEntry.stage_label === '发售日期未知', String(unknownEntry.stage_label));

  const comingFacts = steam.factsLine({
    query: '未发售作',
    matched: '未发售作',
    appid: '789',
    releaseDate: null,
    comingSoon: true,
    reviews: null,
    priceYuan: null,
    publishers: [],
    fetchedAt: new Date().toISOString(),
  });
  check('Steam 明确 comingSoon 才写「尚未发售（页面显示即将推出）」', /尚未发售（页面显示即将推出）/.test(comingFacts), comingFacts);
  const comingPool = pools.poolOf({
    ...baseGame,
    facts: `${comingFacts}｜Steam 热门即将推出第 3 名`,
  });
  check('明确 comingSoon + 榜单 → 抢跑池', comingPool?.stage === 'upcoming' && comingPool?.stage_label === '尚未发售', JSON.stringify(comingPool?.stage));

  const releasedIso = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10) + 'T00:00:00.000Z';
  const releasedFacts = steam.factsLine({
    query: '已发售作',
    matched: '已发售作',
    appid: '790',
    releaseDate: releasedIso,
    comingSoon: false,
    reviews: 100,
    priceYuan: null,
    publishers: [],
    fetchedAt: new Date().toISOString(),
  });
  check('Steam 已发售事实写发售日与已上线天数', /发售日 \d{4}-\d{2}-\d{2}（已上线 \d+ 天）/.test(releasedFacts) && !/尚未发售/.test(releasedFacts), releasedFacts);

  console.log('\n[Steam 阶段与日期]');
  const mkFacts = (over = {}) => ({
    query: 'X',
    matched: 'X',
    appid: '1',
    releaseDate: null,
    comingSoon: false,
    reviews: null,
    priceYuan: null,
    fetchedAt: new Date().toISOString(),
    ...over,
  });
  check('无 appid → unknown', steam.stageOf(mkFacts({ appid: null })) === 'unknown');
  check('comingSoon 无日期 → coming', steam.stageOf(mkFacts({ comingSoon: true })) === 'coming');
  check('非 comingSoon 且无日期 → unknown（不是 coming）', steam.stageOf(mkFacts({ comingSoon: false, releaseDate: null })) === 'unknown');
  const todayIso = new Date().toISOString();
  check('ageDays 当天为 0', steam.ageDays(mkFacts({ releaseDate: todayIso })) === 0);
  check('stageOf 当天 = launch', steam.stageOf(mkFacts({ releaseDate: todayIso })) === 'launch');
  const d14 = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const d15 = new Date(Date.now() - 15 * 86_400_000).toISOString();
  check('stageOf 14 天 = launch', steam.stageOf(mkFacts({ releaseDate: d14 })) === 'launch', String(steam.ageDays(mkFacts({ releaseDate: d14 }))));
  check('stageOf 15 天 = new（不再首发）', steam.stageOf(mkFacts({ releaseDate: d15 })) === 'new', String(steam.ageDays(mkFacts({ releaseDate: d15 }))));
  const future = new Date(Date.now() + 86_400_000).toISOString();
  check('未来发售日但 comingSoon=false 不冒充首发', steam.stageOf(mkFacts({ releaseDate: future })) === 'unknown');
} finally {
  rmSync(tempData, { recursive: true, force: true });
  rmSync(tempExport, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
