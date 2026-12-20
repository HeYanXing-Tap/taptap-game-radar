#!/usr/bin/env node
/**
 * social 发现/影子实验离线测试：不联网、不读真实数据库/密钥、不调模型或飞书、不写线上。
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-discovery.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), 'discovery-test-'));
const tempData = join(temp, 'data');
process.env.RADAR_DATA_DIR = tempData;
process.env.LLM_API_KEY = '';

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
function eq(label, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(`${label}（期望 ${e}，实际 ${a}）`, a === e);
}

const NOW = Date.parse('2026-12-18T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
const mk = (over) => ({
  key: over.key || `k:${over.title || ''}`,
  platform: 'bilibili',
  mediaType: 'video',
  title: '',
  url: 'https://www.bilibili.com/video/BV0000000001',
  image: null,
  gallery: ['https://i0.hdslb.com/demo.jpg'],
  altUrls: [],
  publishedAt: ago(2),
  author: 'UP主',
  plays: 0,
  summary: '',
  sourceName: 'B站搜索·实机演示',
  ...over,
});

let social;
try {
  social = await import('../src/social.ts');

  console.log('\n[1] B 站自制开发日志：二次过滤误杀与安全噪音');
  const devlog = mk({
    key: 'bili:BVDEVLOG0001',
    title: '我辞职后自制了一款独立游戏｜开发日志 01',
    url: 'https://www.bilibili.com/video/BVDEVLOG0001',
    author: '小岛陈',
    plays: 3000,
    sourceName: 'B站整活·开发记录',
    hint: 'crossover',
    summary: '分享自制游戏开发日志',
  });
  eq('采集支线识别为 geek', social.biliBranchOf(devlog), 'geek');
  check('旧 biliTitleGate 会因「自制」拦掉开发日志', social.biliTitleGate(devlog.title).pass === false);
  check('geek/fun 白名单放行开发日志（不含硬噪音）', social.biliBranchWhitelisted(devlog) === true);
  check('识别为二次过滤误杀', social.isBiliDoubleFilterFalseKill(devlog) === true);
  check('影子第二道闸门放行', social.biliShadowSecondGatePass(devlog) === true);
  const dangerous = { ...devlog, key: 'bili:BVNOISE002', title: '主播看自制游戏开发日志' };
  check('主播看/反应类硬噪音不被白名单放行', social.biliBranchWhitelisted(dangerous) === false);
  check('硬噪音不算二次过滤误杀', social.isBiliDoubleFilterFalseKill(dangerous) === false);
  check('硬噪音影子第二道仍拦截', social.biliShadowSecondGatePass(dangerous) === false);
  const fakeDevlog = { ...devlog, key: 'bili:BVFAKE0001', title: '自制游戏开发日志（假）' };
  check('（假）不被白名单放行', social.biliBranchWhitelisted(fakeDevlog) === false && social.isBiliDoubleFilterFalseKill(fakeDevlog) === false);
  const searchMade = mk({ key: 'bili:BVSEARCH01', title: '自制游戏开发日志', sourceName: 'B站搜索·开发记录' });
  check('非 geek/fun 支线不误算成二次过滤误杀', social.isBiliDoubleFilterFalseKill(searchMade) === false);
  check('非白名单支线的标题闸门仍拦截', social.biliTitleGate(searchMade.title).pass === false);

  console.log('\n[2] 来源证据分类：开发者原文 / 国内少见待核 / 国内原创，首见不称独家');
  const corpus = social.englishCorpus(['Halo Firefight Update Trailer']);
  const ctx = { corpus, watchlist: ['异环'] };
  const official = social.classifySourceEvidence(
    { platform: 'bilibili', title: '《原神》新角色实机演示', author: '原神', sourceName: '原神（官方号）' },
    ctx,
  );
  eq('B 站官方号 → 开发者原文', [official.kind, official.label], ['developer_original', '开发者原文']);
  const devlogEvidence = social.classifySourceEvidence(devlog, ctx);
  eq('B 站自制开发日志 → 开发者原文', [devlogEvidence.kind, devlogEvidence.label], ['developer_original', '开发者原文']);

  const genericBili = { platform: 'bilibili', title: '《星海边境》首曝实机PV', author: '某UP', sourceName: 'B站搜索·实机演示' };
  check('旧启发式仍把纯中文 B 站标题判国内一手（线上口径未改）', social.cnExclusiveGuess(genericBili, corpus) === true);
  const rare = social.classifySourceEvidence(genericBili, ctx);
  eq('纯中文 B 站标题不再自动叫独家 → 国内少见待核', [rare.kind, rare.label], ['cn_rare_pending', '国内少见待核']);
  check('普适：首见不称独家（exclusiveClaim=false 且标签不含独家）', rare.exclusiveClaim === false && !rare.label.includes('独家'));

  const cnOriginal = social.classifySourceEvidence(
    { platform: 'web', title: '国产新游《星海边境》测试招募开启', author: '机核', sourceName: '机核', domestic: true, summary: '国产开放世界新游' },
    ctx,
  );
  eq('国产原创信号 → 国内原创', [cnOriginal.kind, cnOriginal.label], ['cn_original', '国内原创']);
  const watchOriginal = social.classifySourceEvidence(
    { platform: 'web', title: '《异环》新测试招募开启', author: '游研社', sourceName: '游研社', domestic: true, summary: '幻塔工作室新作' },
    ctx,
  );
  eq('命中重点关注国产新游 → 国内原创', [watchOriginal.kind, watchOriginal.label], ['cn_original', '国内原创']);
  const selfMade = social.classifySourceEvidence(
    { platform: 'bilibili', title: '我手搓了一台掌机', author: '手工UP', sourceName: 'B站整活·手搓掌机' },
    ctx,
  );
  eq('B 站自制/手搓原创内容 → 国内原创', [selfMade.kind, selfMade.label], ['cn_original', '国内原创']);

  const secondhand = social.classifySourceEvidence(
    { platform: 'web', title: '《光环：Firefight》更新说明', author: '游民星空', sourceName: '游民星空', domestic: true, gameName: 'Halo Firefight' },
    ctx,
  );
  eq('英文源已覆盖的国内媒体 → 二手/已覆盖', [secondhand.kind, secondhand.label], ['second_hand', '二手/已覆盖']);
  const biliCovered = social.classifySourceEvidence(
    { platform: 'bilibili', title: 'Halo Firefight 实机', author: '搬运号', sourceName: 'B站搜索·实机演示' },
    ctx,
  );
  eq('B 站标题含英文池已覆盖词 → 二手/已覆盖', [biliCovered.kind, biliCovered.label], ['second_hand', '二手/已覆盖']);
  const yt = social.classifySourceEvidence(
    { platform: 'youtube', title: 'Halo Firefight Update Trailer', author: 'IGN', sourceName: 'IGN' },
    ctx,
  );
  eq('海外英文源 → 海外源', [yt.kind, yt.label], ['overseas', '海外源']);
  const allEvidence = [official, devlogEvidence, rare, cnOriginal, watchOriginal, selfMade, secondhand, biliCovered, yt];
  check('所有证据标签都不称独家且 exclusiveClaim=false', allEvidence.every((e) => e.exclusiveClaim === false && !e.label.includes('独家')));

  console.log('\n[3] 低热度新游戏候选：只列候选，保留安全/噪音过滤');
  const lowFreshest = mk({ key: 'bili:BVNEWGAME001', title: '《星海边境》首曝实机PV', plays: 3200, publishedAt: ago(2) });
  const oldLow = mk({
    key: 'bili:BVNEWGAME002',
    title: '《深空旅人》独立游戏实机演示',
    plays: 8000,
    publishedAt: ago(24),
  });
  const devlogLow = devlog;
  const hot = mk({ key: 'bili:BVHOT00001', title: '《热门新游》首曝实机PV', plays: 58000, publishedAt: ago(2) });
  const tooLowPlays = mk({ key: 'bili:BVTINY0001', title: '《星海边境》首曝实机PV', plays: 100, publishedAt: ago(2) });
  const noiseReaction = mk({ key: 'bili:BVNOISE001', title: '主播看《星海边境》实机PV反应', plays: 9000, publishedAt: ago(2) });
  const noiseScam = mk({ key: 'bili:BVMILESTONE', title: '《星海边境》传奇一刀999公测', plays: 9000, publishedAt: ago(2) });
  const noiseFake = mk({ key: 'bili:BVFAKE02', title: '《星海边境》同人实机演示（假）', plays: 9000, publishedAt: ago(2) });
  const noiseDevlog = mk({
    key: 'bili:BVNOISE002',
    title: '主播看自制游戏开发日志',
    plays: 2000,
    sourceName: 'B站整活·开发记录',
    hint: 'crossover',
  });
  const oldWindow = mk({ key: 'bili:BVOLD00001', title: '《星海边境》首曝实机PV', plays: 6000, publishedAt: ago(80) });
  const nonNew = mk({ key: 'bili:BVUPDATE01', title: '《某游戏》版本更新公告', plays: 5000 });
  const fakeScore = mk({
    key: 'bili:BVFAKE03',
    title: '《星海边境》实机演示',
    plays: 3000,
    is_official_video: false,
    has_gameplay: true,
    bucket: 'gameplay',
  });
  const lowList = [lowFreshest, oldLow, devlogLow, hot, tooLowPlays, noiseReaction, noiseScam, noiseFake, noiseDevlog, oldWindow, nonNew, fakeScore];
  const low = social.findLowHeatNewGameCandidates(lowList, { now: NOW, minPlays: 500, corpus, watchlist: ['异环'] });
  const lowKeys = low.list.map((x) => x.key).sort();
  eq('候选恰好 3 条（新游低热、24h 低热、开发日志低热）', lowKeys, ['bili:BVDEVLOG0001', 'bili:BVNEWGAME001', 'bili:BVNEWGAME002']);
  const freshHit = low.list.find((x) => x.key === 'bili:BVNEWGAME001');
  eq('新游 fresh 门槛 10000，仅差 6800', [freshHit?.branch, freshHit?.requiredPlays, freshHit?.gapPlays, freshHit?.ageHours], ['search', 10000, 6800, 2]);
  eq('fresh 候选证据为国内少见待核', freshHit?.evidence.kind, 'cn_rare_pending');
  const oldHit = low.list.find((x) => x.key === 'bili:BVNEWGAME002');
  eq('24h 搜索门槛 30000，仅差 22000', [oldHit?.requiredPlays, oldHit?.gapPlays], [30000, 22000]);
  const devlogHit = low.list.find((x) => x.key === 'bili:BVDEVLOG0001');
  eq('开发日志低热候选走 geek 门槛 15000，证据=开发者原文', [devlogHit?.branch, devlogHit?.requiredPlays, devlogHit?.evidence.kind], ['geek', 15000, 'developer_original']);
  check('开发日志低热候选同时被识别为二次过滤误杀', social.isBiliDoubleFilterFalseKill(devlogHit.candidate) === true);
  const reasonOf = (key) => low.excluded.find((x) => x.key === key)?.reason || '';
  check('主播看反应被硬噪音拦掉', reasonOf('bili:BVNOISE001') === 'B 站二创/噪音', reasonOf('bili:BVNOISE001'));
  check('换皮/私服节点词被拦掉', reasonOf('bili:BVMILESTONE') === '节点垃圾/换皮私服', reasonOf('bili:BVMILESTONE'));
  check('同人（假）被硬噪音拦掉', reasonOf('bili:BVFAKE02') === 'B 站二创/噪音', reasonOf('bili:BVFAKE02'));
  check('主播看开发日志不被白名单放行', reasonOf('bili:BVNOISE002') === 'B 站二创/噪音', reasonOf('bili:BVNOISE002'));
  check('超 72h 窗口被拦掉', reasonOf('bili:BVOLD00001') === '超过窗口', reasonOf('bili:BVOLD00001'));
  check('无新游/节点信号被拦掉', reasonOf('bili:BVUPDATE01') === '缺少新游/节点信号', reasonOf('bili:BVUPDATE01'));
  check('播放低于候选下限被拦掉', reasonOf('bili:BVTINY0001').includes('500'), reasonOf('bili:BVTINY0001'));
  check('伪官方实机被拦掉', reasonOf('bili:BVFAKE03') === '伪官方实机', reasonOf('bili:BVFAKE03'));
  check('已达播放门槛的不算低热候选', reasonOf('bili:BVHOT00001') === '播放已达门槛', reasonOf('bili:BVHOT00001'));

  console.log('\n[4] 线上入选口径/数量未改回放保护');
  const rowBase = {
    key: 'bili:BVNEWGAME001',
    platform: 'bilibili',
    media_type: 'video',
    title: '《星海边境》首曝实机PV',
    url: 'https://www.bilibili.com/video/BVNEWGAME001',
    image: null,
    gallery_json: '["https://i0.hdslb.com/demo.jpg"]',
    alt_json: '[]',
    published_at: ago(2),
    payload_json: JSON.stringify(lowFreshest),
    score_json: JSON.stringify({
      bucket: 'debate',
      has_gameplay: false,
      is_official_video: false,
      asia_edge: false,
      cn_exclusive: true,
      visual_hook: 4,
      punchiness: 4,
      shareability: 4,
      taptap_fit: 4,
      why: 'test',
      cn_hook: 'x',
      tweet_hook: 'x',
      tweet_reply_bait: 'x',
      media_tip: 'x',
    }),
    total: 62,
  };
  const onlineOld = social.rowsToEntries([rowBase], social.SOCIAL_WINDOW_H, NOW);
  check('线上旧口径：cn_exclusive=true + 62 分仍按 60 分档入选', onlineOld.length === 1 && onlineOld[0].cn_exclusive === true);
  check('线上旧口径：国内一手 1.1 加权不变（62 → decayed 68.2）', Math.abs((onlineOld[0]?.decayed ?? 0) - 68.2) < 0.001, String(onlineOld[0]?.decayed));
  const onlineNoEx = social.rowsToEntries([
    { ...rowBase, score_json: rowBase.score_json.replace('"cn_exclusive":true', '"cn_exclusive":false') },
  ], social.SOCIAL_WINDOW_H, NOW);
  check('线上旧口径：非一手 62 分低于 65 仍不入选', onlineNoEx.length === 0);

  console.log('\n[5] 离线影子脚本：内置样本运行 + 来源分类 + 候选/安全过滤');
  const env = { PATH: process.env.PATH || '', RADAR_DATA_DIR: join(temp, 'child-data'), LLM_API_KEY: '' };
  const shadowScript = join(APP_ROOT, 'scripts', 'shadow-discovery.mjs');
  const runShadow = (args) =>
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', shadowScript, ...args], {
      cwd: APP_ROOT,
      encoding: 'utf8',
      env,
    });
  const builtinJson = JSON.parse(runShadow(['--json', '--now=2026-12-18T12:00:00Z']));
  check('内置样本模式与 online_unchanged 标记', builtinJson.mode === 'shadow' && builtinJson.online_unchanged === true);
  check('内置样本识别至少 1 条二次过滤误杀', builtinJson.double_filter_false_kills.length >= 1);
  const falseKill = builtinJson.double_filter_false_kills.find((x) => x.title.includes('开发日志 01'));
  check('误杀条目是开发日志且证据=开发者原文', Boolean(falseKill) && falseKill.is_devlog === true && falseKill.evidence.kind === 'developer_original');
  check('硬噪音主播看开发日志不进入误杀名单', !builtinJson.double_filter_false_kills.some((x) => x.title.includes('主播看')));
  const builtinLabels = builtinJson.summary.evidence_labels;
  check('来源证据覆盖 开发者原文/国内原创/国内少见待核', (builtinLabels['开发者原文'] || 0) > 0 && (builtinLabels['国内原创'] || 0) > 0 && (builtinLabels['国内少见待核'] || 0) > 0, JSON.stringify(builtinLabels));
  check('来源证据覆盖 二手/已覆盖/海外源', (builtinLabels['二手/已覆盖'] || 0) > 0 && (builtinLabels['海外源'] || 0) > 0, JSON.stringify(builtinLabels));
  check('所有证据输出均不称独家', builtinJson.evidence_classification.every((x) => !x.evidence.label.includes('独家') && x.evidence.exclusiveClaim === false));
  const starDiff = builtinJson.evidence_changes.find((x) => x.title === '《星海边境》首曝实机PV');
  check('国内一手误标：旧 true → 国内少见待核（首见不称独家）', Boolean(starDiff) && starDiff.old_cn_exclusive === true && starDiff.mislabeled === true && starDiff.evidence.kind === 'cn_rare_pending');
  check('噪音条目不进入证据差异列表', !builtinJson.evidence_changes.some((x) => /主播看|传奇一刀999|同人实机/.test(x.title)));
  check('内置样本低热候选包含 3 条且均低于门槛', builtinJson.low_heat_candidates.length === 3 && builtinJson.low_heat_candidates.every((x) => x.plays < x.required_plays));
  check('低热候选包含开发日志（旧状态=二次过滤拦截）', builtinJson.low_heat_candidates.some((x) => x.key === 'bili:BVDEVLOG0001' && x.old_status === 'dropped_second_filter' && x.required_plays === 15000));
  check('噪音条目不进入低热候选', !builtinJson.low_heat_candidates.some((x) => /主播看|传奇一刀999|同人实机/.test(x.title)));
  check('安全噪音过滤保留并输出', builtinJson.summary.safety_noise_excluded >= 4 && builtinJson.safety_noise_excluded.some((x) => x.title.includes('主播看《星海边境》')));
  const builtinHuman = runShadow(['--now=2026-12-18T12:00:00Z']);
  check('人类可读输出含关键分区', ['二次过滤误杀', '首见不称独家', '开发者原文', '国内少见待核', '国内原创', '低热度新游戏候选', '安全 / 噪音过滤保留'].every((k) => builtinHuman.includes(k)));

  console.log('\n[6] 导出 JSON 回放：social-*.json entries 与 rows');
  const exportPath = join(temp, 'social-48.json');
  const entryBase = {
    mediaType: 'video',
    image: null,
    gallery: ['https://i0.hdslb.com/demo.jpg'],
    altUrls: [],
    alt_urls: [],
    author: '某UP',
    plays: 3200,
    summary: '',
    sourceName: 'B站搜索·实机演示',
    bucket: 'debate',
    has_gameplay: false,
    is_official_video: false,
    asia_edge: false,
    is_mainstream_aaa: false,
    reply_note: '',
    total: 62,
    decayed: 68.2,
    hours_ago: 2,
    cn_hook: 'x',
    tweet_hook: 'x',
    tweet_reply_bait: 'x',
    media_tip: 'x',
    why: 'x',
  };
  const exportFixture = {
    generated_at: '2026-12-18T12:00:00Z',
    window_hours: 48,
    entries: [
      {
        ...entryBase,
        key: 'bili:BVNEWGAME001',
        platform: 'bilibili',
        title: '《星海边境》首曝实机PV',
        url: 'https://www.bilibili.com/video/BVNEWGAME001',
        publishedAt: ago(2),
        published_at: ago(2),
        cn_exclusive: true,
      },
      {
        ...entryBase,
        key: 'bili:BVOFFICIAL01',
        platform: 'bilibili',
        title: '《原神》新角色实机演示',
        url: 'https://www.bilibili.com/video/BVOFFICIAL01',
        author: '原神',
        sourceName: '原神（官方号）',
        publishedAt: ago(5),
        published_at: ago(5),
        plays: 50000,
        cn_exclusive: true,
        total: 80,
        decayed: 80,
        hours_ago: 5,
      },
      {
        ...entryBase,
        key: 'yt:halo01',
        platform: 'youtube',
        title: 'Halo Firefight Update Trailer',
        url: 'https://www.youtube.com/watch?v=halo01',
        author: 'IGN',
        sourceName: 'IGN',
        publishedAt: ago(3),
        published_at: ago(3),
        plays: 0,
        cn_exclusive: false,
        total: 90,
      },
      {
        ...entryBase,
        key: 'web:cn-second-1',
        platform: 'web',
        mediaType: 'image',
        title: '《光环：Firefight》更新说明',
        url: 'https://www.gamersky.com/news/3',
        author: '游民星空',
        sourceName: '游民星空',
        domestic: true,
        gameName: 'Halo Firefight',
        publishedAt: ago(4),
        published_at: ago(4),
        plays: 0,
        cn_exclusive: false,
        total: 70,
      },
    ],
  };
  writeFileSync(exportPath, JSON.stringify(exportFixture));
  const replay = JSON.parse(runShadow([`--input=${exportPath}`, '--json']));
  eq('回放导出的 entries 条数与旧条目数', [replay.summary.candidates, replay.summary.old_entries], [4, 4]);
  check('回放来源指向输入文件', replay.source === resolve(exportPath));
  const replayLabels = replay.evidence_labels;
  check('回放证据覆盖 5 类', ['开发者原文', '国内少见待核', '二手/已覆盖', '海外源'].every((k) => (replayLabels[k] || 0) > 0), JSON.stringify(replayLabels));
  const replayStar = replay.evidence_changes.find((x) => x.key === 'bili:BVNEWGAME001');
  check('回放识别旧 cn_exclusive=true 误标', Boolean(replayStar) && replayStar.old_cn_exclusive === true && replayStar.evidence.kind === 'cn_rare_pending' && replayStar.mislabeled === true);
  check('回放提示 62 分撤销一手假设会掉出 65 分线', replayStar?.impact?.would_drop_if_boost_removed === true && replayStar?.impact?.old_threshold === 60 && replayStar?.impact?.shadow_threshold === 65);
  const replayOfficial = replay.evidence_classification.find((x) => x.key === 'bili:BVOFFICIAL01');
  eq('回放官方号为开发者原文', [replayOfficial?.evidence.kind, replayOfficial?.evidence.label], ['developer_original', '开发者原文']);
  const replaySecond = replay.evidence_classification.find((x) => x.key === 'web:cn-second-1');
  eq('回放国内二手为二手/已覆盖', replaySecond?.evidence.kind, 'second_hand');
  const replayYt = replay.evidence_classification.find((x) => x.key === 'yt:halo01');
  eq('回放海外英文源为海外源', replayYt?.evidence.kind, 'overseas');
  const replayLow = replay.low_heat_candidates.find((x) => x.key === 'bili:BVNEWGAME001');
  check('回放低热候选识别导出内低热新游条目', Boolean(replayLow) && replayLow.plays === 3200 && replayLow.required_plays === 10000 && replayLow.old_status === 'in_old_export');

  // DB 行导出回放：{ rows: SocialRow[] }，一条已评分 + 一条未评分
  const rowsPath = join(temp, 'rows.json');
  const scoredRow = {
    ...rowBase,
    key: 'bili:BVNEWGAME001',
    payload_json: JSON.stringify({ ...lowFreshest, key: 'bili:BVNEWGAME001', publishedAt: ago(2) }),
    score_json: JSON.stringify({
      bucket: 'debate',
      has_gameplay: false,
      is_official_video: false,
      asia_edge: false,
      cn_exclusive: true,
      visual_hook: 4,
      punchiness: 4,
      shareability: 4,
      taptap_fit: 4,
      why: 'x',
      cn_hook: 'x',
      tweet_hook: 'x',
      tweet_reply_bait: 'x',
      media_tip: 'x',
    }),
    total: 62,
    published_at: ago(2),
  };
  const unscoredRow = {
    ...rowBase,
    key: 'bili:BVNEWGAME002',
    title: '《深空旅人》独立游戏实机演示',
    url: 'https://www.bilibili.com/video/BVNEWGAME002',
    payload_json: JSON.stringify({ ...oldLow, publishedAt: ago(24) }),
    score_json: null,
    total: null,
    published_at: ago(24),
  };
  writeFileSync(rowsPath, JSON.stringify({ rows: [scoredRow, unscoredRow] }));
  const rowReplay = JSON.parse(runShadow([`--input=${rowsPath}`, '--json', '--now=2026-12-18T12:00:00Z']));
  eq('行回放旧导出只含已评分且过线条目', rowReplay.summary.old_entries, 1);
  eq('行回放候选包含已评分与未评分两条', rowReplay.summary.candidates, 2);
  const rowStar = rowReplay.evidence_changes.find((x) => x.key === 'bili:BVNEWGAME001');
  check('行回放保留旧 cn_exclusive=true 误标与 62 分掉线提示', rowStar?.mislabeled === true && rowStar?.impact?.would_drop_if_boost_removed === true);
  check('行回放低热候选包含旧榜内与漏掉的新游', rowReplay.low_heat_candidates.some((x) => x.key === 'bili:BVNEWGAME001' && x.old_status === 'in_old_export') && rowReplay.low_heat_candidates.some((x) => x.key === 'bili:BVNEWGAME002' && x.old_status === 'dropped_play_floor'));

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
  if (failed > 0) process.exitCode = 1;
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  try {
    rmSync(temp, { recursive: true, force: true });
  } catch {
    /* 清理失败不掩盖断言结果 */
  }
}
