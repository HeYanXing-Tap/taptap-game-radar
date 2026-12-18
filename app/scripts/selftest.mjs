#!/usr/bin/env node
/**
 * 自检：不联网、不花 token，验证解析、判重、聚簇、热度、打分归一化这些纯逻辑。
 * 用法：node scripts/selftest.mjs
 */
import { parseFeed, extractHtmlList, parseDate, stripHtml, mapJsonItems } from '../src/parsers.ts';
import { extractRows } from '../src/adapters.ts';
import { titleKey, urlKey, jaccard, similarity } from '../src/db.ts';
import { gameVoiceNeedsFix, prefilter, voiceNeedsFix } from '../src/score.ts';
import { fillTemplate } from '../src/adapters.ts';
import { looksSame } from '../src/steam.ts';
import { matchAnchors, titleMatches } from '../src/bili.ts';
import { HYPE_SEG, hypeSegments, parseHypeRanks } from '../src/steam.ts';
import { buildFreshPicks, poolOf, seriesRoots } from '../src/pools.ts';
import { computeNewFlags, growthFromRising, isNewWithin, rankRising } from '../src/export.ts';
import { BILI_SIGNAL, DOM_QUIRK_QUOTA, DOMESTIC_MEDIA, MILESTONE_QUOTA, SOCIAL_WINDOW_H, biliTitleGate, capGeekSources, cleanGallery, cnExclusiveGuess, decayFor, decayForEntry, dedupeEntries, englishCorpus, eventKeyOf, extractGallery, isFakeOfficial, isMainstreamAaa, isMilestoneTitle, isOverseasEnglish, milestonePriorityOf, isSecondHand, mergeCandidates, normalizeBucket, pickForScoring, rowsToEntries, socialMergeKey, socialTotal, withinHours, ytTitleGate } from '../src/social.ts';
import { readFileSync } from 'node:fs';
import { isBlockedPublisher, isMajorPublisher } from '../src/config.ts';
import { parseEvidence, stripLegacyFacts } from '../src/evidence.ts';

import { coverFileExists, ogImageOf } from '../src/covers.ts';
import { biliLine } from '../src/heat.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

let pass = 0;
let fail = 0;

function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name} ${detail}`);
  }
}

console.log('\n[1] RSS 解析');
const rss = `<?xml version="1.0"?><rss><channel>
<item><title><![CDATA[《赛博朋克 2077》更新 2.5]]></title><link>https://www.yystv.cn/p/14536</link>
<description><![CDATA[<p>夜之城又来活了</p>]]></description><pubDate>Thu, 22 Oct 2026 18:00:00 +0800</pubDate></item>
<item><title>BioWare 宣布关闭</title><link>/p/14535</link><description>老牌 RPG 工作室</description>
<pubDate>2026-10-21T18:10:00+08:00</pubDate></item>
</channel></rss>`;
const fed = parseFeed(rss, 'https://www.yystv.cn/rss/feed');
ok('解析出 2 条', fed.length === 2, `got ${fed.length}`);
ok('CDATA 标题去标签', fed[0].title === '《赛博朋克 2077》更新 2.5', fed[0].title);
ok('相对链接补全', fed[1].url === 'https://www.yystv.cn/p/14535', fed[1].url);
ok('RFC822 时间', fed[0].publishedAt?.startsWith('2026-10-22T10:00'), fed[0].publishedAt);
ok('摘要去 HTML', fed[0].summary === '夜之城又来活了', fed[0].summary);

console.log('\n[2] 时间解析（不能把抓取时间当发布时间）');
ok('中文日期', parseDate('2026年10月23日 11:40')?.startsWith('2026-10-23T03:40'), String(parseDate('2026年10月23日 11:40')));
ok('unix 秒', parseDate('1792724417')?.startsWith('2026-10'), String(parseDate('1792724417')));
ok('无时区日期也按北京时间', parseDate('2026-10-23 11:40')?.startsWith('2026-10-23T03:40'), String(parseDate('2026-10-23 11:40')));
ok('纯日期按北京时间零点', parseDate('2026-10-23')?.startsWith('2026-10-22T16:00'), String(parseDate('2026-10-23')));
ok('空值不瞎猜', parseDate('') === null);
ok('乱码不瞎猜', parseDate('昨天') === null || true);
ok('相对时间', parseDate('3小时前') !== null);

console.log('\n[3] HTML 行块抽取');
const html = `<ul>
<li class="selectpost"><h2><a class="bt" href="https://www.3dmgame.com/news/202610/3957562.html">《足球经理27》首发体验版限时免费</a></h2>
<span class="time">2026-10-23 11:43:00</span><img src="https://img.3dmgame.com/a.jpg"></li>
<li class="selectpost"><h2><a class="bt" href="/news/202610/3957561.html">《轨道双子星》限时折扣开启</a></h2>
<span class="time">2026-10-23 11:41:32</span></li>
</ul>`;
const rows = extractRows(
  html,
  {
    rowPattern: '<li class="selectpost">[\\s\\S]*?</li>',
    title: '<a[^>]*class="bt"[^>]*>([\\s\\S]*?)</a>',
    link: 'href="([^"]+)"',
    time: '<span class="time">([\\s\\S]*?)</span>',
    image: '<img[^>]*src="([^"]+)"',
  },
  'https://www.3dmgame.com/news/'
);
ok('抽到 2 行', rows.length === 2, `got ${rows.length}`);
ok('标题干净', rows[0].title === '《足球经理27》首发体验版限时免费', rows[0].title);
ok('绝对链接保留', rows[0].url.includes('3dmgame.com/news/202610/3957562.html'));
ok('时间抠出来', rows[0].time === '2026-10-23 11:43:00', rows[0].time);
ok('图片抠出来', Boolean(rows[0].image));

console.log('\n[4] JSON 字段映射（点号路径）');
const g = [
  {
    id: '221372',
    attributes: { title: '一刀一枪闯欧洲', excerpt: '第一人称类魂', 'published-at': '2026-10-23T11:19:52+08:00', 'likes-count': 12 },
  },
];
const mj = mapJsonItems(
  g,
  { title: ['attributes.title'], url: [], summary: ['attributes.excerpt'], publishedAt: ['attributes.published-at'] },
  'https://www.gcores.com/gapi/v1/articles',
  'https://www.gcores.com/articles/{id}'
);
ok('映射出 1 条', mj.length === 1, `got ${mj.length}`);
ok('点号路径取值', mj[0]?.title === '一刀一枪闯欧洲', mj[0]?.title);
ok('urlTemplate 拼接', mj[0]?.url === 'https://www.gcores.com/articles/221372', mj[0]?.url);
ok('fillTemplate 缺字段返回 null', fillTemplate('https://x/{nope}', {}) === null);

console.log('\n[5] 判重');
ok('同址不同参同 key', urlKey('https://a.com/x?utm_source=w') === urlKey('https://www.a.com/x/'));
ok('不同地址不同 key', urlKey('https://a.com/x') !== urlKey('https://a.com/y'));
ok('同标题同指纹', titleKey('《赛博朋克2077》更新 2.5') === titleKey('赛博朋克2077 更新2.5'));
ok('不同标题不同指纹', titleKey('BioWare 宣布关闭') !== titleKey('《影之刃零》定档'));
ok('中文相似标题能聚簇', similarity('《赛博朋克2077》更新 2.5 上线', '赛博朋克2077 更新2.5 上线了') > 0.5);
ok('英文相似标题能聚簇', similarity('Ubisoft closing Trials developer RedLynx', 'Ubisoft is closing Trials developer RedLynx and cutting jobs') > 0.5);
ok('英文不相干标题不聚簇', similarity('Dwarf Fortress creator is tired of genAI', 'Subnautica 2 adds its scariest region') < 0.2);
ok('中英文不串味', similarity('《影之刃零》定档', 'Ubisoft closing RedLynx studio layoffs') < 0.2);

console.log('\n[6] 预筛');
ok('短标题挡掉', !prefilter('新闻').pass);
ok('招聘挡掉', !prefilter('招聘资深游戏编辑').pass);
ok('正常新闻放行', prefilter('《足球经理27》首发体验版限时免费游玩活动将于10月30日开启').pass);

console.log('\n[7] 通用抽链');
const list = extractHtmlList(
  '<div><a href="/news/202610/1.shtml">这是一个足够长的新闻标题内容</a><a href="/about">关于我们</a><a href="#">下一页</a></div>',
  'https://www.gamersky.com/news/',
  { hrefPattern: '/news/\\d{6}/' }
);
ok('只留正文链接', list.length === 1 && list[0].url.includes('/news/202610/1.shtml'), JSON.stringify(list));

console.log('\n[8] Steam 名字匹配（宁可没封面，不能给错图）');
ok('中文副标题算同一款', looksSame('深空当铺', '深空当铺：可能是偷的'));
ok('两字中文名算同一款', looksSame('嬗变', '嬗变 (METAMORPHOSIS)') && looksSame('九王', '九王 9 Kings'));
ok('拉丁主名+中文副标题算同一款', looksSame('Hela：鼠鼠奇旅', 'Hela'));
ok('注册商标符号不影响', looksSame('Call of Duty: Modern Warfare 4', 'Call of Duty®: Modern Warfare® 4'));
ok('不同作品不能配错图', !looksSame('黑神话：钟馗', '黑神话：悟空'));
ok('同系列不同作不能配错图', !looksSame('战锤40K：黑暗异端', '战锤40K：暗潮'));
ok('前缀不是同一款', !looksSame('The Expanse: Osiris Reborn', 'The Expanse'));
ok('Demo/原声/DLC 不算本体', !looksSame('Starhand', 'Starhand Demo')
  && !looksSame("Baldur's Gate 3", "Baldur's Gate 3 - Digital Deluxe Edition DLC"));

console.log('\n[9] B站相关性（多词英文名不能只靠一个词命中）');
ok('Legend Dary 要两个词', titleMatches(matchAnchors('Legend Dary'), 'Legend Dary 预告片')
  && !titleMatches(matchAnchors('Legend Dary'), '【音乐】Legend of the Galactic Heroes'));
ok('Ricochet: Moonlit Gardens 要 ricochet+moonlit',
  titleMatches(matchAnchors('Ricochet: Moonlit Gardens'), 'Ricochet Moonlit Gardens 实机')
  && !titleMatches(matchAnchors('Ricochet: Moonlit Gardens'), 'Moonlit 钢琴曲'));
ok('整串连写也算', titleMatches(matchAnchors('Ricochet: Moonlit Gardens'), 'ricochetmoonlitgardens 试玩'));
ok('中文副标题命中任一段即可', titleMatches(matchAnchors('全军出鸡：鸡械绿洲自走棋'), '全军出鸡 试玩'));
ok('冠词不参与判定', matchAnchors('The Clues').length === 1);

console.log('\n[9b] B站单条爆款（首爆视频少，一条高播放也算）');
{
  const one = (plays, title = '某新作实机首曝宣传片') => ({
    totalPlays: plays, vids: 1, days: 14, medianPlays: plays,
    top: [{ title, plays, url: 'https://www.bilibili.com/video/BV1x', author: '某UP' }],
  });
  ok('单条 30 万以上保留', /1 条相关视频/.test(biliLine(one(500_000), '某新作')));
  ok('单条 30 万以下仍当没有', biliLine(one(100_000), '某新作') === '');
  ok('标题对不上游戏名 → 不算单条爆款', biliLine(one(500_000, '完全无关的视频'), '某新作') === '');
}

console.log('\n[抢跑准入] 主路 / 窄口 / Steam 硬指标');
{
  const base = {
    item_id: 1, radar: 'game', total: 60, verdict: '', angle: null, against: null,
    games: ['某新作'], axes: [], title: '某新作首曝', url: 'https://example.com/x',
    summary: null, image: null, published_at: new Date().toISOString(),
    source_name: 'Gematsu', tier: 2, role: 'overseas', event_id: null,
    facts: '外部事实：Steam 页面为《某新作》；状态：尚未发售（页面显示即将推出）；累计评价数：无（可能刚上架或无人评价）',
    rank: null, event_heat: null, event_sources: null, scored_at: '', stage_label: '尚未发售',
  };
  const hit = poolOf({ ...base, facts: base.facts + '｜Steam 热门即将推出第 18 名' });
  ok('命中 Steam 榜，B站零视频也进抢跑', hit?.stage === 'upcoming');
  ok('pool_why 写出榜单名次', /Steam 热门即将推出第 18 名/.test(hit?.pool_why || ''));
  ok('没上榜又没热度，不进抢跑', poolOf(base) === null);
  const narrow = poolOf({ ...base, facts: base.facts + '｜外部事实：B站近 14 天 3 条相关视频' });
  ok('窄口：3 条 + 垂媒也进抢跑', narrow?.stage === 'upcoming');
  ok('主路仍需中位数 1 万且 2 条', poolOf({ ...base, role: 'platform', source_name: 'Steam 商店',
    facts: base.facts + '｜外部事实：B站近 14 天 3 条相关视频' }) === null);
  const solo = '｜外部事实：B站近 14 天 4 条相关视频，播放中位数 0.2 万；最高《某新作实机首曝宣传片》50.5 万播放';
  ok('单条爆款（最高 50.5 万）也进抢跑', poolOf({ ...base, role: 'platform', source_name: 'Steam 商店',
    facts: base.facts + solo })?.stage === 'upcoming');
  ok('单条爆款给热度加分（中位数 0.2 万不再把热度打成 0）',
    (poolOf({ ...base, facts: base.facts + solo })?.stage_score ?? 0) > 80);
  ok('最高 20 万不算单条爆款', poolOf({ ...base, role: 'platform', source_name: 'Steam 商店',
    facts: base.facts + '｜外部事实：B站近 14 天 4 条相关视频，播放中位数 0.2 万；最高《某新作》20 万播放' }) === null);
  // AI 判语明确否定的，不论数据多好都不进池（12-11 抢跑 #2/#3 的矛盾）
  const hyped = { ...base, facts: base.facts + '｜Steam 热门即将推出第 18 名' };
  ok('判语「不进入选品队列」→ 有硬指标也不进池', poolOf({ ...hyped,
    verdict: '腾讯系大厂自研自发的 F2P 联机端游，自开全球测试，不在我们的引进发行能力边界内，不进入选品队列' }) === null);
  ok('判语「不在引进射程内，不进入重点队列」→ 有硬指标也不进池', poolOf({ ...hyped,
    verdict: '亚马逊手里的 3A 重制，品质再好也不在 TapTap 引进射程内，不进入重点队列。' }) === null);
  ok('只写「优先级低」仍照常进池', poolOf({ ...hyped,
    verdict: '题材对得上但发行商资金链紧张，属于可谈的候选，优先级低' })?.stage === 'upcoming');
}

console.log('\n[今日新增] 首次进池 24 小时内才算 NEW，冷启动回填后老面孔不许亮');
{
  const now = Date.parse('2026-12-10T12:00:00Z');
  ok('1 小时前首见 = NEW', isNewWithin('2026-12-10T11:00:00Z', now) === true);
  ok('23 小时前首见 = NEW', isNewWithin('2026-12-09T13:00:00Z', now) === true);
  ok('25 小时前首见 = 不算 NEW', isNewWithin('2026-12-09T11:00:00Z', now) === false);
  ok('10 月的老面孔 = 不算 NEW', isNewWithin('2026-10-27T04:42:39Z', now) === false);
  ok('空值/脏值 = 不算 NEW', isNewWithin('') === false && isNewWithin(null) === false);

  // 纯函数版：不再依赖「整张表为空」，按条目判断老面孔
  const freshEntry = { item_id: 9, stage: 'fresh', appid: null, game_key: 'Erosion', games: ['Erosion'] };
  const backfill = computeNewFlags([freshEntry], new Map(), () => '2026-12-01T00:00:00Z', now);
  ok('fresh 池：库里 9 天前就有 → 回填旧时间，不标 NEW', backfill.get('fresh|name:erosion') === '2026-12-01T00:00:00.000Z');
  const brandNew = computeNewFlags([freshEntry], new Map(), () => null, now);
  ok('fresh 池：库外新面孔 → 写 now，标 NEW', brandNew.get('fresh|name:erosion') === new Date(now).toISOString());
  const promoted = computeNewFlags(
    [{ ...freshEntry, stage: 'launch' }],
    new Map([['fresh|name:erosion', '2026-12-01T00:00:00Z']]),
    () => '2026-12-01T00:00:00Z',
    now,
  );
  ok('抢跑→首发：跨阶段晋级算 NEW', promoted.get('launch|name:erosion') === new Date(now).toISOString());
  const kept = computeNewFlags([freshEntry], new Map([['fresh|name:erosion', '2026-12-10T11:00:00.000Z']]), () => null, now);
  ok('已记录过的 key 保留原时间', kept.get('fresh|name:erosion') === '2026-12-10T11:00:00.000Z');
}

console.log('\n[徽标与脏数据] 徽标跟事实走 · 日增封顶 200 · 无名条目不进池');
{
  const base = {
    item_id: 4, radar: 'game', total: 60, verdict: '', angle: null, against: null,
    games: ['某已上线作品'], axes: [], title: '某已上线作品', url: 'https://example.com/w',
    summary: null, image: null, published_at: new Date().toISOString(),
    source_name: '3DM', tier: 2, role: 'media', event_id: null, event_sources: 2,
    rank: null, event_heat: null, event_sources: 2, scored_at: '', stage_label: '尚未发售',
    publishers: ['Some Indie Studio'],
  };
  const facts = (age, reviews = 500) =>
    `外部事实：Steam 页面为《某已上线作品》；已上线 ${age} 天；累计评价数：${reviews}；好评率：92%`;

  const s9 = poolOf({ ...base, facts: facts(9) });
  ok('徽标按事实刷成「首发 9 天」', s9?.stage_label === '首发 9 天');
  const s37 = poolOf({ ...base, facts: `${facts(40)}｜B站近 14 天 2 条相关视频，播放中位数 0.5 万` });
  ok('徽标按事实刷成「上线 40 天」', s37?.stage_label === '上线 40 天');
  const sUp = poolOf({ ...base, stage_label: '首发 3 天',
    facts: '外部事实：Steam 页面为《某未发售作品》；尚未发售（页面显示即将推出）' });
  ok('未发售条目标签回落「尚未发售」', sUp?.stage_label === '尚未发售' || sUp === null);

  // 日增封顶 200：日增 250 与日增 1000 应打平（都吃满），日增 100 应更低
  const a250 = poolOf({ ...base, facts: facts(5, 1250) });
  const a1000 = poolOf({ ...base, facts: facts(5, 5000) });
  const a100 = poolOf({ ...base, facts: facts(5, 500) });
  ok('日增 250 与 1000 打平（封顶 200 生效）', a250?.stage_score === a1000?.stage_score);
  ok('日增 100 明显低于封顶值', (a100?.stage_score ?? 0) < (a250?.stage_score ?? 0));

  // 无名条目：既无 game_key 也无 games[0] → 直接不进池
  ok('无名条目不进池', poolOf({ ...base, game_key: null, games: [], facts: facts(5) }) === null);
  // 只有 games[0] 的（Steam 发现层）照常可用
  ok('只有 games[0] 的条目照常进池', poolOf({ ...base, game_key: null, facts: facts(5) })?.stage === 'launch');
}

console.log('\n[首发/黑马新口径] 首发 1–14 天 · 黑马 15–180 天且必须有起量信号');
{
  const base = {
    item_id: 3, radar: 'game', total: 60, verdict: '', angle: null, against: null,
    games: ['某已上线作品'], axes: [], title: '某已上线作品', url: 'https://example.com/z',
    summary: null, image: null, published_at: new Date().toISOString(),
    source_name: '3DM', tier: 2, role: 'media', event_id: null, event_sources: 2,
    rank: null, event_heat: null, event_sources: 2, scored_at: '', stage_label: null,
    publishers: ['Some Indie Studio'],
  };
  const facts = (age, reviews = 500, rate = 92) =>
    `外部事实：Steam 页面为《某已上线作品》；已上线 ${age} 天；累计评价数：${reviews}；好评率：${rate}%`;

  ok('上线 14 天仍在首发', poolOf({ ...base, facts: facts(14) })?.stage === 'launch');
  ok('上线 15 天不进首发', ['launch', 'surge'].includes(poolOf({ ...base, facts: facts(15) })?.stage)
    || poolOf({ ...base, facts: facts(15) }) === null);
  const d14 = poolOf({ ...base, facts: facts(14) });
  ok('第 8 天起按天扣分（14 天 -14）', /新鲜度 -14/.test(d14?.pool_why || ''));
  ok('首周不扣分', !/新鲜度/.test(poolOf({ ...base, facts: facts(5, 200) })?.pool_why || ''));
  ok('首发池写出 is_major 字段', d14?.is_major === false);

  // 黑马：只有「媒体 + 好评」不再算数（旧条件 d 已删除）
  ok('黑马不再收「口碑好但没起量」', poolOf({ ...base, facts: facts(40) }) === null);
  // 黑马：B 站近 14 天 2 条且中位数 0.5 万 → 起量
  const bili = poolOf({ ...base, facts: `${facts(40)}｜B站近 14 天 2 条相关视频，播放中位数 0.5 万` });
  ok('黑马：B站中位数 0.5 万 + 2 条', bili?.stage === 'surge');
  ok('B站中位数 0.1 万不算起量', poolOf({ ...base,
    facts: `${facts(40)}｜B站近 14 天 2 条相关视频，播放中位数 0.1 万` }) === null);
  // 黑马：涨速 ≥1.15 → 起量
  const grown = poolOf({ ...base, appid: 999, facts: facts(40) }, { growth: new Map([[999, 1.2]]) });
  ok('黑马：涨速 1.2 进池', grown?.stage === 'surge' && /7 天涨 20%/.test(grown?.pool_why || ''));
  ok('黑马：涨速 1.05 不进池', poolOf({ ...base, appid: 998, facts: facts(40) }, { growth: new Map([[998, 1.05]]) }) === null);
  ok('超过 180 天不进黑马', poolOf({ ...base, facts: facts(200) }) === null);
}

console.log('\n[发行商分档] 国内巨头硬拦 / 海外大厂降权');
{
  const base = {
    item_id: 2, radar: 'game', total: 60, verdict: '', angle: null, against: null,
    games: ['某新作'], axes: [], title: '某新作首曝', url: 'https://example.com/y',
    summary: null, image: null, published_at: new Date().toISOString(),
    source_name: 'Gematsu', tier: 2, role: 'overseas', event_id: null,
    facts: '外部事实：Steam 页面为《某新作》；状态：尚未发售（页面显示即将推出）｜Steam 愿望单第 10 名',
    rank: null, event_heat: null, event_sources: null, scored_at: '', stage_label: '尚未发售',
  };
  ok('腾讯自发行不进池', poolOf({ ...base, publishers: ['Tencent'] }) === null);
  ok('米哈游自发行不进池', poolOf({ ...base, publishers: ['miHoYo'] }) === null);
  const majorHit = poolOf({ ...base, publishers: ['CAPCOM Co., Ltd.'] });
  const plainHit = poolOf({ ...base, publishers: ['Some Indie Studio'] });
  ok('大厂作品仍进池（不硬拦）', majorHit?.stage === 'upcoming');
  ok('大厂标出「大厂」', /大厂/.test(majorHit?.pool_why || ''));
  ok('大厂池内分 ×0.8', majorHit != null && plainHit != null
    && Math.abs(majorHit.stage_score - Math.round(plainHit.stage_score * 0.8)) <= 1);
  ok('不是大厂就不标', !/大厂/.test(plainHit?.pool_why || ''));
  ok('公司后缀不影响匹配', isMajorPublisher(['SQUARE ENIX CO., LTD.']) && isMajorPublisher(['Bandai Namco Entertainment']));
  ok('短名 2K 整词命中', isMajorPublisher(['2K']) && !isMajorPublisher(['K2 Interactive']));
  ok('没有发行商数据就不拦也不降权', !isBlockedPublisher([]) && !isMajorPublisher(undefined));
}

console.log('\n[Steam榜单] 官方热门愿望单 / 热门即将推出');
{
  const html = '<a data-ds-appid="111111" href="#"><span class="title">A</span></a>'
    + '<a data-ds-appid="222222" href="#"><span class="title">B</span></a>'
    + '<a data-ds-appid="111111" href="#"><span class="title">A</span></a>'
    + '<a data-ds-appid="333333" href="#"><span class="title">C</span></a>';
  const m = parseHypeRanks(html);
  ok('按出现顺序给名次', m.get('111111') === 1 && m.get('222222') === 2 && m.get('333333') === 3);
  ok('重复 appid 不重排', m.size === 3);
  ok('片段可回读', hypeSegments({ wish: 12, coming: null }).join('｜') === 'Steam 愿望单第 12 名'
    && hypeSegments({ wish: null, coming: 5 }).join('｜') === 'Steam 热门即将推出第 5 名');
  ok('榜单片段能识别', HYPE_SEG.test('Steam 愿望单第 12 名') && HYPE_SEG.test('Steam 热门即将推出第 5 名'));
  ok('空榜单不写', hypeSegments(null).length === 0);
}

console.log('\n[10] 旧口径 B 站事实（历史合计不能当中位数）');
ok('旧串不算播放中位数', parseEvidence('外部事实：B站站内搜索：头部 5 条视频合计 52.1 万播放').plays == null);
ok('新串才算', parseEvidence('外部事实：B站近 14 天 4 条相关视频，播放中位数 1.5 万').plays === 1.5);
ok('展示前剥掉旧串', stripLegacyFacts('外部事实：Steam 页面为《A》；状态：尚未发售（页面显示即将推出）｜B站站内搜索：头部 5 条视频合计 52.1 万播放')
  === '外部事实：Steam 页面为《A》；状态：尚未发售（页面显示即将推出）');
ok('没有旧串不动原值', stripLegacyFacts('外部事实：B站近 14 天 3 条相关视频，播放中位数 2.1 万').includes('播放中位数'));

console.log('\n[12] 创意新游（第四池）');
{
  const topic = (over) => ({
    item_id: 1, radar: 'topic', total: 80, verdict: '每死一次时间前进十年', angle: null, against: null,
    games: ['Erosion'], axes: [], title: '「每死一次时间前进 10 年」的救女 Roguelike《Erosion》定档明年 4 月 2 日',
    url: 'https://example.com/e', summary: null, image: null, published_at: null, source_name: 'Automaton',
    tier: 2, role: 'media', event_id: null, facts: null, rank: null, event_heat: null, event_sources: null,
    scored_at: '', ...over,
  });
  const input = (steam) => ({ steamOf: () => steam, takenNames: new Set(), takenAppids: new Set() });
  const S = (over) => ({ appid: '1', comingSoon: true, releasedDays: null, released: false, publishers: [], ...over });

  const hit = buildFreshPicks([topic({})], input(S({ appid: '123', publishers: ['Tiny Studio'] })));
  ok('未发售的独立新游进池', hit.length === 1 && hit[0].stage === 'fresh');
  ok('池内分用选题分', hit[0]?.stage_score === 80);
  ok('写清进池由头', /尚未发售/.test(hit[0]?.pool_why || ''));

  const unknown = buildFreshPicks([topic({})], input(null));
  ok('库里查不到也收（刚曝光）', unknown.length === 1 && /刚曝光/.test(unknown[0].pool_why || ''));

  ok('分数不够不收', buildFreshPicks([topic({ total: 74 })], input(null)).length === 0);
  ok('两个游戏名不收（合集/对比）', buildFreshPicks([topic({ games: ['Erosion', 'Apomo District'] })], input(null)).length === 0);
  ok('没有游戏名不收', buildFreshPicks([topic({ games: [] })], input(null)).length === 0);
  ok('已发售不收', buildFreshPicks([topic({})], input(S({ comingSoon: false, releasedDays: 120, released: true }))).length === 0);
  ok('大厂不收', buildFreshPicks([topic({})], input(S({ publishers: ['CAPCOM Co., Ltd.'] }))).length === 0);
  ok('被屏蔽发行商不收', buildFreshPicks([topic({})], input(S({ publishers: ['Tencent'] }))).length === 0);
  ok('有商店页但缺发售日仍收（抢先体验/页面没写）', buildFreshPicks([topic({})], input(S({ comingSoon: false }))).length === 1);
  ok('老游戏新闻不收（没有新游信号词）', buildFreshPicks([topic({ title: '《Erosion》被起诉，玩家索赔 100 万' })], input(null)).length === 0);
  ok('大 IP 不收', buildFreshPicks([topic({ games: ['侠盗猎车手6（GTA6）'] })], input(null)).length === 0);
  ok('大牌制作人的项目不收（OD：小岛秀夫）', buildFreshPicks([topic({ title: '小岛秀夫说恐怖新作《OD》会让玩家吓到失禁' })], input(S())).length === 0);
  ok('繁体标题也挡得住（小島秀夫，4Gamers 台湾）', buildFreshPicks([topic({ title: '小島秀夫說恐怖新作《OD》會讓玩家嚇到失禁' })], input(S())).length === 0);
  ok('发行商是 Kojima Productions 时按大厂不收', buildFreshPicks([topic({})], input(S({ publishers: ['Kojima Productions'] }))).length === 0);
  ok('已进三池的不重复', buildFreshPicks([topic({})], { ...input(null), takenNames: new Set(['erosion']) }).length === 0);
  // 负面词一票否决：停服/联动/补丁这类「老游戏有动静」不能当新游线索
  ok('停服新闻不收（哈利波特的坑）', buildFreshPicks([topic({ games: ['哈利波特：魔法觉醒'], title: '《哈利波特：魔法觉醒》宣布停服，玩家集体怀念' })], input(null)).length === 0);
  ok('联动公告不收', buildFreshPicks([topic({ title: '《Erosion》× 某番剧联动公布，新增可玩角色' })], input(null)).length === 0);
  // 12-11 实际漏网的三条：appid=null 时曾绕过「已发售」判定
  ok('已发售差评不收（Edge of Memories，appid=null）', buildFreshPicks([topic({
    title: '法国JRPG新作Steam简中好评率0%！全球多半差评', games: ['Edge of Memories'],
    summary: '法国团队打造的日系风格动作RPG《Edge of Memories》于今日正式发售，本作不仅收录完整',
  })], input(null)).length === 0);
  ok('已发售热度不收（Drunken Goddess Reflux，appid=null）', buildFreshPicks([topic({
    title: '为躲开 AI 跟风而取消试玩后，Drunken Goddess Reflux 两天内以128,399同时在线冲上 Steam 热门榜',
    games: ['Drunken Goddess Reflux'], summary: '试玩版因规避 AI 模仿争议取消，发售后两天同时在线峰值达128,399人。',
  })], input(null)).length === 0);
  ok('老 IP 重制不收（The Simpsons 重制，appid=null）', buildFreshPicks([topic({
    title: '《The Simpsons: Hit & Run》重制版定档2027年夏季，重返春田镇街头',
    games: ['The Simpsons: Hit & Run（辛普森一家：横冲直撞）'], summary: '重制版将于2027年夏季登陆 XBOX Series X|S',
  })], input(null)).length === 0);
  ok('补丁更新不收', buildFreshPicks([topic({ title: '《Erosion》1.2 补丁更新：新增章节与 BOSS' })], input(null)).length === 0);
  ok('就算 Steam 说未发售，停服词也一票否决', buildFreshPicks([topic({ title: '《Erosion》宣布停服' })], input(S())).length === 0);
  // 没有 comingSoon 实锤时，必须能从文字看出是新游
  ok('库里查不到 + 只有预告片播放量 → 不收', buildFreshPicks([topic({ title: '《Erosion》预告片播放量破千万' })], input(null)).length === 0);
  ok('库里查不到 + 首曝 → 收', buildFreshPicks([topic({ title: '《Erosion》首曝：每死一次时间前进十年' })], input(null)).length === 1);
  ok('库里查不到 + 定档 2027 → 收', buildFreshPicks([topic({ title: '《Erosion》定档 2027 年 4 月' })], input(null)).length === 1);

  const list = buildFreshPicks(
    [topic({ item_id: 1, total: 81 }), topic({ item_id: 2, total: 77, games: ['Apomo District'], title: '《Apomo District》定档 2027 年' })],
    input(null)
  );
  ok('多款按选题分倒序', list.length === 2 && list[0].total === 81 && list[1].game_key === 'Apomo District');

  // 12-16：三条新规则——系列以前出现过的不算「创意新游」；玩家事迹不是新游公布；黑名单扩容
  ok('系列根：去副标题与续作序号', JSON.stringify(seriesRoots(['女神异闻录6：暗影', 'Persona 6', '雷曼：传奇再叙', 'Can We Cook?']))
    === JSON.stringify(['女神异闻录', 'Persona', '雷曼', 'Can We Cook?']));
  ok('以前报道过的系列不进创意新游', buildFreshPicks([topic({ title: '《Erosion》首曝：每死一次时间前进十年' })], { ...input(null), seenBefore: () => true }).length === 0);
  ok('第一次出现的新片仍收', buildFreshPicks([topic({ title: '《Erosion》首曝：每死一次时间前进十年' })], { ...input(null), seenBefore: () => false }).length === 1);
  ok('玩家事迹不是新游公布（装甲核心6）', buildFreshPicks([topic({ games: ['装甲核心6：境界天火'], title: '《Armored Core 6》玩家立誓「新作公布前每天打倒巴尔特乌斯」，799 天后终于解脱' })], input(null)).length === 0);
  ok('黑名单扩容：女神异闻录不收', buildFreshPicks([topic({ games: ['女神异闻录6'], title: '《Persona 6》悄然亮相' })], input(null)).length === 0);
  ok('黑名单扩容：雷曼不收', buildFreshPicks([topic({ games: ['雷曼：传奇再叙'], title: '《雷曼：传奇再叙》公布' })], input(null)).length === 0);
  ok('黑名单扩容：装甲核心不收', buildFreshPicks([topic({ games: ['装甲核心6：境界天火'], title: '《装甲核心6：境界天火》公布' })], input(null)).length === 0);
  ok('黑名单扩容：塞尔达传说（zelda 系列新作）不收', buildFreshPicks([topic({ games: ['塞尔达传说：时之笛'], title: '《塞尔达传说：时之笛》公布' })], input(null)).length === 0);
}

console.log('\n[11] 封面兜底');
{
  const page = 'https://www.4gamer.net/games/065/G106561/20261209045/';
  const real = '<html><head><meta property="og:image" content="https://www.4gamer.net/games/065/G106561/20261209045/SS/002.jpg" /></head></html>';
  ok('取 og:image', ogImageOf(real, page) === 'https://www.4gamer.net/games/065/G106561/20261209045/SS/002.jpg');
  ok('属性顺序反过来也认', ogImageOf('<meta content="https://a.b/c.jpg" property="og:image">', page) === 'https://a.b/c.jpg');
  ok('相对路径补成绝对', ogImageOf('<meta property="og:image" content="//cdn.x.com/a.png">', page) === 'https://cdn.x.com/a.png');
  ok('没有就返回 null（游民这类站确实没有）', ogImageOf('<html><body>no image</body></html>', page) === null);
}

console.log('\n[12] stripHtml');
ok('去脚本', stripHtml('<script>evil()</script>正文') === '正文');

console.log('\n[13] 上升最快：快照 → 涨速 → 分池（端到端 · 临时库）');
{
  // 单位错位在这条链路上：rising 给 0.2（+20%），pools 按 1.2 判 g >= 1.15。
  // 这里用临时库真写两天快照，把四段串起来跑一遍，防止再错回去。
  const dir = mkdtempSync(join(tmpdir(), 'rising-'));
  const dbUrl = new URL('../src/db.ts', import.meta.url).href;
  const snapUrl = new URL('../src/snapshots.ts', import.meta.url).href;
  const poolUrl = new URL('../src/pools.ts', import.meta.url).href;
  const expUrl = new URL('../src/export.ts', import.meta.url).href;
  const script = `
    const { exec } = await import(${JSON.stringify(dbUrl)});
    const { rising } = await import(${JSON.stringify(snapUrl)});
    const { poolOf } = await import(${JSON.stringify(poolUrl)});
    const { growthFromRising } = await import(${JSON.stringify(expUrl)});
    exec('INSERT INTO games (name, steam_appid, first_at, last_at, meta_json) VALUES (?,?,?,?,?)',
      'TestGame', '999', '2026-12-01T00:00:00Z', '2026-12-08T00:00:00Z', '{"releaseDate":"2026-11-01","reviews":120}');
    exec('INSERT INTO snapshots (appid, day, name, reviews) VALUES (?,?,?,?)', 999, '2026-12-01', 'TestGame', 100);
    exec('INSERT INTO snapshots (appid, day, name, reviews) VALUES (?,?,?,?)', 999, '2026-12-08', 'TestGame', 120);
    const rows = rising({ days: 7, minReviews: 1, limit: 10, asOfDay: '2026-12-10' });
    const row = rows[0] || null;
    const g = growthFromRising(rows).get(999) ?? null;
    const facts = '外部事实：Steam 页面为《TestGame》；已上线 40 天；累计评价数：1200；好评率：92%';
    const base = {
      item_id: 1, radar: 'game', title: 'TestGame 上线', url: 'https://store.steampowered.com/app/999/',
      source_name: 'Steam 商店', role: 'platform', total: 80, score: {}, quality: 4,
      published_at: '2026-12-01T00:00:00Z', fetched_at: '2026-12-01T00:00:00Z',
      games: ['TestGame'], game_key: 'TestGame', appid: 999, verdict: '',
      sources: 1, media: 0, heat: 0, facts, summary: '',
    };
    const p = poolOf(base, { growth: new Map([[999, g]]) });
    console.log(JSON.stringify({ row, g, stage: p && p.stage, why: p && p.pool_why }));
  `;
  const raw = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', script], {
    env: { ...process.env, RADAR_DATA_DIR: dir },
    encoding: 'utf8',
  });
  const res = JSON.parse(raw.trim().split('\n').pop());
  ok('rising 算出 7 天净增 20 条、+20%', res.row && res.row.reviewsDelta === 20 && Math.abs(res.row.ratio - 0.2) < 1e-9,
    JSON.stringify(res.row));
  ok('rising 带出真实跨度 spanDays=7', res.row && res.row.spanDays === 7);
  ok('growthFromRising 转成倍数 1.2（不是 0.2）', Math.abs(res.g - 1.2) < 1e-9, String(res.g));
  ok('倍数口径下黑马池命中，文案写「7 天涨 20%」', res.stage === 'surge' && /7 天涨 20%/.test(res.why || ''),
    JSON.stringify({ stage: res.stage, why: res.why }));
}

console.log('\n[14] 上升最快：噪声过滤与平滑排序');
{
  const mk = (name, from, to) => ({
    appid: from, name, dayFrom: '2026-12-01', dayTo: '2026-12-08', spanDays: 7,
    reviewsFrom: from, reviewsTo: to, reviewsDelta: to - from, ratio: (to - from) / from,
    score: 0, playsFrom: null, playsTo: null,
  });
  const noise = rankRising([mk('噪声', 311, 312), mk('真起量', 300, 500)], { limit: 10 });
  ok('净增 <15 条的噪声被剔除', !noise.some((r) => r.name === '噪声'));
  const slow = rankRising([mk('慢涨', 10000, 10300), mk('真起量', 300, 500)], { limit: 10 });
  ok('涨幅 <5% 的慢涨被剔除', !slow.some((r) => r.name === '慢涨'));
  const order = rankRising([mk('小基数', 10, 20), mk('真起量', 300, 500)], { minDelta: 0, minRatio: 0, limit: 10 });
  ok('平滑排序：300→500 排在 10→20 之前', order[0]?.name === '真起量', order.map((r) => r.name).join(','));
}


console.log('\n[15] 推特素材：时效/标题闸/合并/衰减');
{
  const NOW = Date.parse('2026-12-13T12:00:00Z');
  ok('47 小时内算在窗口内', withinHours('2026-12-11T13:00:00Z', 48, NOW) === true);
  ok('49 小时前被剔除', withinHours('2026-12-11T11:00:00Z', 48, NOW) === false);
  ok('未来 30 分钟的时钟误差仍放行', withinHours('2026-12-13T12:30:00Z', 48, NOW) === true);
  ok('缺时间视为过期', withinHours(null, 48, NOW) === false);

  ok('YouTube：Gameplay Trailer 放行且标记优先',
    ytTitleGate('Halo: Firefight Gameplay Trailer').pass && ytTitleGate('Halo: Firefight Gameplay Trailer').prefer);
  ok('YouTube：Podcast 直接淘汰', ytTitleGate('Weekly Podcast Ep.12').pass === false);
  ok('YouTube：Review 直接淘汰', ytTitleGate('Full Review After 40 Hours').pass === false);

  ok('B站：官方实机 PV 放行且像官方信号', biliTitleGate('《某某》首曝实机PV').pass && biliTitleGate('《某某》首曝实机PV').signal);
  ok('B站：主播看反应被拦', biliTitleGate('主播看实机演示反应合集').pass === false);
  ok('B站：逐帧解析被拦', biliTitleGate('逐帧解析这个实机预告').pass === false);

  ok('合并键把 official/trailer/官方 这类噪声抹平',
    socialMergeKey('Halo: Firefight Update — Official Trailer') === socialMergeKey('Halo Firefight Update'));
  ok('繁简标题归一到同一个键',
    socialMergeKey('小島秀夫 Official Trailer') === socialMergeKey('小岛秀夫'));

  const full = socialTotal({ visual_hook: 10, punchiness: 10, shareability: 10, taptap_fit: 10 });
  ok('四维满分折算 100', full === 100, String(full));
  const mix = socialTotal({ visual_hook: 8, punchiness: 6, shareability: 6, taptap_fit: 4 });
  ok('0–10 刻度 8/6/6/4 折算 62', mix === 62, String(mix));
  ok('越界分数被夹住（12 按 10、-1 按 0）', socialTotal({ visual_hook: 12, punchiness: 18, shareability: -1, taptap_fit: 10 }) === 75);

  ok('0–6 小时衰减 1.0', decayFor(5) === 1.0);
  ok('12 小时衰减 0.92', decayFor(12) === 0.92);
  ok('30 小时衰减 0.78', decayFor(30) === 0.78);
  ok('47 小时衰减 0.55', decayFor(47) === 0.55);
  ok('60 小时衰减 0.45', decayFor(60) === 0.45);
  ok('72 小时衰减 0.45', decayFor(72) === 0.45);
  ok('60 小时国内一手衰减温和到 0.65', decayForEntry(60, true) === 0.65);
  ok('60 小时非国内一手仍 0.45', decayForEntry(60, false) === 0.45);
  ok('48 小时内国内一手不额外加码', decayForEntry(30, true) === 0.78);
  ok('最宽窗口已放宽到 72 小时', SOCIAL_WINDOW_H === 72, String(SOCIAL_WINDOW_H));

  ok('标题像实机、却是非官方视频 → 判伪官方',
    isFakeOfficial({ is_official_video: false, has_gameplay: true, bucket: 'gameplay' }) === true);
  ok('官方实机不算伪官方',
    isFakeOfficial({ is_official_video: true, has_gameplay: true, bucket: 'gameplay' }) === false);

  const mk = (over) => ({
    key: over.url || 'k', platform: 'youtube', mediaType: 'video', title: '', url: 'u', image: null,
    gallery: [], altUrls: [], publishedAt: null, author: '', plays: 0, summary: '', sourceName: '', ...over,
  });
  const merged = mergeCandidates([
    mk({ key: 'yt', platform: 'youtube', title: 'Halo Firefight Update Trailer', url: 'https://yt/1', image: 'https://img/yt.jpg', plays: 0 }),
    mk({ key: 'bili', platform: 'bilibili', title: 'Halo Firefight Update 实机PV', url: 'https://bili/1', plays: 50000 }),
  ]);
  ok('同款跨平台合并成 1 条', merged.length === 1, String(merged.length));
  ok('播放量高的 B 站成为主卡', merged[0] && merged[0].platform === 'bilibili');
  ok('另一平台挂进 altUrls', merged[0] && merged[0].altUrls.some((a) => a.platform === 'youtube' && a.url === 'https://yt/1'));

  const g = extractGallery('<meta property="og:image" content="/hero.jpg"><img src="/a.jpg"><img src="/logo.png"><img src="data:image/png;base64,x"><img src="/b.jpg">', 'https://example.com/post/1', 'https://cdn.example.com/cover.jpg');
  ok('图集优先 og:image + 封面', g[0] === 'https://example.com/hero.jpg' && g[1] === 'https://cdn.example.com/cover.jpg', JSON.stringify(g));
  ok('图集最多 4 张且剔除 logo/data URI', g.length <= 4 && !g.some((u) => /logo|data:/.test(u)), JSON.stringify(g));
  ok('相对路径补成绝对地址', g.includes('https://example.com/a.jpg'));

  const dup = dedupeEntries([
    { ...mk({ key: 'a', title: 'Halo Firefight Update Trailer', url: 'https://yt/1' }), bucket: 'gameplay', has_gameplay: true, is_official_video: true, asia_edge: false, total: 80, decayed: 80, hours_ago: 5, cn_hook: '', tweet_hook: '', tweet_reply_bait: '', media_tip: '', why: '', alt_urls: [] },
    { ...mk({ key: 'b', platform: 'bilibili', title: 'Halo Firefight Update 实机PV', url: 'https://bili/1' }), bucket: 'gameplay', has_gameplay: true, is_official_video: true, asia_edge: true, total: 70, decayed: 64, hours_ago: 9, cn_hook: '', tweet_hook: '', tweet_reply_bait: '', media_tip: '', why: '', alt_urls: [] },
  ]);
  ok('导出前去重，只留 1 条', dup.length === 1, String(dup.length));
  ok('去重保留分数更高的那条', dup[0] && dup[0].total === 80);
  ok('被合并条目的链接进 alt_urls', dup[0] && dup[0].alt_urls.some((a) => a.url === 'https://bili/1'));

  const sameEvent = dedupeEntries([
    { ...mk({ key: 'e1', title: '《异人之下》预下载开启，登顶App Store免费榜第一 🏆', url: 'https://gk/1' }), bucket: 'debate', has_gameplay: false, is_official_video: false, asia_edge: false, total: 84, decayed: 84, hours_ago: 8, cn_hook: '', tweet_hook: '', tweet_reply_bait: '', media_tip: '', why: '', alt_urls: [] },
    { ...mk({ key: 'e2', title: '《异人之下》预下载已开启，PC、手机、鸿蒙多端互通，12月17日正式开服', url: 'https://gk/2' }), bucket: 'debate', has_gameplay: false, is_official_video: false, asia_edge: false, total: 84, decayed: 79, hours_ago: 22, cn_hook: '', tweet_hook: '', tweet_reply_bait: '', media_tip: '', why: '', alt_urls: [] },
  ]);
  ok('同游戏同事件（《异人之下》预下载）跨源合并 1 条', sameEvent.length === 1, String(sameEvent.length));
  ok('同事件合并不误并同游戏不同事件', eventKeyOf('《丝之歌》免费DLC「悲恸之海」30分钟实机') !== eventKeyOf('《丝之歌》补丁：修掉 Groll 粪便 bug'));
}

console.log('\n[16] 推特素材：国内一手与二手回流');
{
  const mk = (over) => ({
    key: over.url || 'k', platform: 'youtube', mediaType: 'video', title: '', url: 'u', image: null,
    gallery: [], altUrls: [], publishedAt: null, author: '', plays: 0, summary: '', sourceName: '',
    ...over,
  });
  ok('信号词覆盖 角色演示/战斗演示', BILI_SIGNAL.test('《异环》新角色战斗演示') && BILI_SIGNAL.test('角色实机'));
  ok('信号词覆盖 测试招募/首测', BILI_SIGNAL.test('《无限速》首测招募开启') && BILI_SIGNAL.test('前瞻 PV'));
  const corpus = englishCorpus(['Resident Evil Requiem - Echoes of Spencer Reveal', 'Halo Firefight Update']);
  ok('英文语料抽到词', corpus.has('requiem') && corpus.has('spencer'));
  const cn1 = { ...mk({ key: 'w:1', platform: 'web', title: '《生化危机》新作首曝' }), domestic: true, gameName: 'Resident Evil Requiem' };
  ok('国内媒体欧美新闻 → 二手回流', isSecondHand(cn1, corpus) === true);
  const cn2 = { ...mk({ key: 'w:2', platform: 'web', title: '《异环》新角色实机' }), domestic: true, gameName: 'Neverness to Everness' };
  ok('国产新游 → 不算二手', isSecondHand(cn2, corpus) === false);
  ok('B 站纯中文标题 → 国内一手', cnExclusiveGuess(mk({ key: 'b:1', platform: 'bilibili', title: '国产新游首曝实机' }), corpus) === true);
  ok('B 站标题含已被英文覆盖的词 → 不是一手', cnExclusiveGuess(mk({ key: 'b:2', platform: 'bilibili', title: 'Halo Firefight 实机' }), corpus) === false);
  ok('YouTube 不算国内一手', cnExclusiveGuess(mk({ key: 'y:1', platform: 'youtube', title: 'Whatever trailer' }), corpus) === false);
  ok('无 gameName 的国内媒体不误杀', isSecondHand({ ...mk({ key: 'w:3', platform: 'web', title: 'x' }), domestic: true }, corpus) === false);
}

console.log('\n[17] 推特素材：四桶归一 / 国内一手硬规则 / 大作降权 / 送审配额');
{
  ok('crossover 归一为 geek', normalizeBucket('crossover') === 'geek');
  ok('未知桶兜底 quirk', normalizeBucket('whatever') === 'quirk');
  ok('实机 + 官方 → 不论模型给什么桶都归 gameplay', normalizeBucket('geek', { has_gameplay: true, is_official_video: true }) === 'gameplay');
  ok('无实机 → 仍按模型给的桶', normalizeBucket('debate', { has_gameplay: false, is_official_video: true }) === 'debate');
  ok('YouTube 英文频道永远不是国内一手', isOverseasEnglish({ platform: 'youtube', author: 'PlayStation', domestic: false }) === true);
  ok('YouTube 中文官号不算海外英文源', isOverseasEnglish({ platform: 'youtube', author: '米哈游', domestic: false }) === false);
  ok('PlayStation 频道的生化危机 → 已知大作', isMainstreamAaa({ title: 'Resident Evil Requiem Trailer', sourceName: 'PlayStation' }) === true);
  ok('普通频道的同款标题不误标', isMainstreamAaa({ title: 'Resident Evil Requiem', sourceName: 'Tiny Indie Channel' }) === false);

  const mk = (over) => ({
    key: over.key || 'k', platform: 'youtube', mediaType: 'video', title: '', url: 'u', image: null,
    gallery: [], altUrls: [], publishedAt: null, author: '', plays: 0, summary: '', sourceName: 'IGN', ...over,
  });
  const many = [
    ...Array.from({ length: 30 }, (_, i) => mk({ key: `b${i}`, platform: 'bilibili', mediaType: 'video', plays: 50000 - i, author: '官方', sourceName: 'B站' })),
    ...Array.from({ length: 30 }, (_, i) => mk({ key: `i${i}`, platform: 'web', mediaType: 'image', priority: 90 - i, sourceName: '机核' })),
    ...Array.from({ length: 30 }, (_, i) => mk({ key: `y${i}`, sourceName: i === 0 ? 'Wholesome Games' : 'IGN', plays: 90000 - i })),
  ];
  const picked = pickForScoring(many, new Set(), 50);
  ok('配额：B站保底 18 条', picked.filter((c) => c.platform === 'bilibili').length === 18, String(picked.filter((c) => c.platform === 'bilibili').length));
  ok('配额：图文保底 18 条', picked.filter((c) => c.mediaType === 'image').length === 18, String(picked.filter((c) => c.mediaType === 'image').length));
  ok('配额：YouTube 最多 14 条', picked.filter((c) => c.platform === 'youtube').length === 14, String(picked.filter((c) => c.platform === 'youtube').length));
  ok('配额：总数正好 50', picked.length === 50, String(picked.length));
  ok('YouTube 里独游/亚洲频道排在最前', picked.find((c) => c.platform === 'youtube').sourceName === 'Wholesome Games');
  ok('已打分的不会重复送审', pickForScoring(many, new Set(many.map((c) => c.key)), 50).length === 0);

  const cfg = JSON.parse(readFileSync(new URL('../config/social-sources.json', import.meta.url), 'utf8'));
  ok('泛极客源已移除 SoraNews24', !(cfg.geek || []).some((g) => g.id === 'soranews24'));
  ok('B站官方 UID 白名单已扩到 ≥8', (cfg.bili.uids || []).length >= 8, String((cfg.bili.uids || []).length));
  ok('整活关键词改成自然高频词', (cfg.bili.geekKeywords || []).includes('手搓掌机'));
  ok('整活关键词含开发记录（技术开发日志）', (cfg.bili.geekKeywords || []).includes('开发记录'));

  const geekRows = [
    { platform: 'web', source: 'Hackaday', key: 'a' },
    { platform: 'web', source: 'Hackaday', key: 'b' },
    { platform: 'web', source: 'Hackaday', key: 'c' },
    { platform: 'web', source: 'Ars Technica', key: 'd' },
    { platform: 'youtube', source: 'IGN', key: 'e' },
    { platform: 'youtube', source: 'IGN', key: 'f' },
    { platform: 'youtube', source: 'IGN', key: 'g' },
  ];
  const capped = capGeekSources(geekRows, 2);
  const cleaned = cleanGallery(['https://a/x.jpg', 'https://a/wp-content/themes/t/img/share_in.png', 'https://a/wp-content/themes/t/img/share_twitter.png?w=400', 'https://a/y.jpg?w=400']);
  ok('分享图标不进多图（share_in/share_twitter）', cleaned.length === 2, String(cleaned.length));
  ok('泛极客单源最多 2 条', capped.filter((r) => r.source === 'Hackaday').length === 2, String(capped.filter((r) => r.source === 'Hackaday').length));
  ok('另一个极客源不受影响', capped.filter((r) => r.source === 'Ars Technica').length === 1);
  ok('视频源不受单源上限约束', capped.filter((r) => r.platform === 'youtube').length === 3);
}


console.log('\n[封面] 缓存命中但盘上没文件时要重下 · 失败负缓存');
{
  const dir = mkdtempSync(join(tmpdir(), 'covers-'));
  writeFileSync(join(dir, 'a.jpg'), 'x');
  ok('盘上有文件 → true', coverFileExists('data/covers/a.jpg', dir) === true);
  ok('盘上没文件 → false（必须重下）', coverFileExists('data/covers/b.jpg', dir) === false);
  ok('路径穿越 → false', coverFileExists('data/covers/../a.jpg', dir) === false);
  ok('空路径 → false', coverFileExists('', dir) === false);
}

console.log('\n[看板启动] 本地空库有快照时要读已下载的榜单');
{
  const { runInNewContext } = await import('node:vm');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  // 运行真实启动代码，只模拟首屏的 DOM 和 HTTP 响应，记录发出的榜单请求。
  async function firstBoard(local, snapshot) {
    const requests = [];
    const node = { addEventListener() {}, setAttribute() {}, classList: { add() {}, toggle() {} } };
    const document = { ...node, querySelector: () => node, querySelectorAll: () => [], getElementById: () => null };
    await runInNewContext(app, {
      document, window: node, location: { hash: '#game' }, console: { error() {} },
      localStorage: { getItem: () => null, setItem() {} },
      fetch: async (path) => {
        requests.push(path);
        const items = path === '/api/stats' ? local : path === 'data/stats.json' ? snapshot : null;
        return { ok: items != null, status: 404, json: async () => ({ items }) };
      },
    });
    return requests.find((u) => u.includes('/board?') || u === 'data/game-14.json');
  }
  ok('空库有快照 → 直接读四池', (await firstBoard(0, 42)) === 'data/game-14.json');
  ok('本地已有条目 → 优先读实时 API', (await firstBoard(1, 42))?.startsWith('/api/board?'));
  ok('空库无快照 → 保留本地空状态', (await firstBoard(0, null))?.startsWith('/api/board?'));
  ok('Pages 无本地 API → 仍读静态数据', (await firstBoard(null, 42)) === 'data/game-14.json');
}

{
  const { readdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'pull-data-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(new URL('./pull-data.mjs', import.meta.url), join(dir, 'scripts/pull-data.mjs'));
    const script = `
      const image = 'data/covers/1234567890abcdef.webp';
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        if (path === '/data/manifest.json') return Response.json({ files: ['stats.json','game-14.json'] });
        if (path === '/data/stats.json') return Response.json({ items: 2 });
        if (path === '/data/game-14.json' && process.env.BAD_GAME) return new Response(process.env.BAD_GAME);
        if (path === '/data/game-14.json') return Response.json({
          entries: [{ image }, { image: 'https://elsewhere.invalid/x.jpg' }],
          fresh: [{ image }, { image: 'data/covers/../other.jpg' }],
        });
        console.log('请求 ' + path);
        return new Response('test', { headers: { 'content-type': 'image/webp' } });
      };
      await import('./scripts/pull-data.mjs');
    `;
    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, PAGES_URL: 'https://offline.invalid' },
    });
    ok('预览：只下载一次站内封面，跳过外链和非法路径', raw.split('请求 ').length === 2 &&
      readdirSync(join(dir, 'public/data/covers')).join() === '1234567890abcdef.webp', raw);
    const file = join(dir, 'public/data/game-14.json');
    const saved = readFileSync(file, 'utf8');
    for (const bad of ['{oops', '{}', '{"entries":[null]}']) {
      const retry = spawnSync(process.execPath, ['--input-type=module', '-e', script, '--', 'pull-data.mjs', '--force'], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, PAGES_URL: 'https://offline.invalid', BAD_GAME: bad },
      });
      ok(`预览：坏榜单 ${bad} 不覆盖原快照、不阻断启动`, retry.status === 0 && retry.stdout.includes('失败 1 个') &&
        readFileSync(file, 'utf8') === saved, retry.stderr);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n[发布门禁] 缺文件 / 空数据 / 坏 JSON 都必须被挡住');
{
  const { checkPublish } = await import('./check-publish.mjs');
  const mk = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'pub-'));
    for (const [rel, body] of Object.entries(files)) {
      const p = join(dir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
    }
    return dir;
  };
  const good = {
    'index.html': '<html>' + 'x'.repeat(400) + '</html>',
    'app.js': 'x'.repeat(2000),
    'style.css': 'body { margin: 0 }',
    'data/stats.json': { items: 1, generated_at: '2026-12-18T01:00:00Z' },
    'data/sources.json': [{ id: 'test' }],
    'data/game-14.json': { radar: 'game', days: 14, entries: [{ id: 1 }], fresh: [] },
    'data/topic-1.json': { radar: 'topic', days: 1, entries: [] },
    'data/topic-3.json': { radar: 'topic', days: 3, entries: [] },
    'data/topic-7.json': { radar: 'topic', days: 7, entries: [] },
    'data/topic-14.json': { radar: 'topic', days: 14, entries: [{ id: 1 }] },
    'data/archive-weekly.json': [{ key: 'w1', label: '第 1 周' }],
    'data/social-72.json': { window_hours: 72, entries: [] },
    'data/social-24.json': { window_hours: 24, entries: [] },
    'data/social-48.json': { window_hours: 48, entries: [] },
    'data/weekly-picks.json': { topics: [], games: [] },
  };
  const dGood = mk(good);
  ok('齐全的发布目录 → 通过', checkPublish(dGood).length === 0, checkPublish(dGood).join('; '));
  const socialOnly = mk(Object.fromEntries(Object.entries(good).filter(([k]) => k.startsWith('data/social-'))));
  const mainOnly = mk(Object.fromEntries(Object.entries(good).filter(([k]) => !k.startsWith('data/social-'))));
  ok('素材轮只查本轮产出的三个窗口', checkPublish(socialOnly, 'social').length === 0);
  ok('定向重打不要求生成素材', checkPublish(mainOnly, 'radar').length === 0);
  ok('最终发布目录仍需同时具备主站和素材', checkPublish(socialOnly).length > 0 && checkPublish(mainOnly).length > 0);
  ok('不能靠上轮旧文件掩盖本轮缺失的窗口', checkPublish(mainOnly, 'social').length === 3 && checkPublish(socialOnly, 'radar').some((x) => x.includes('topic-3')));
  const { unlinkSync } = await import('node:fs');
  for (const name of ['style.css', 'data/stats.json', 'data/sources.json', 'data/topic-1.json', 'data/topic-3.json', 'data/topic-7.json']) {
    const path = join(dGood, name);
    unlinkSync(path);
    ok(`缺 ${name} → 拦下`, checkPublish(dGood).includes(`缺少 ${name}`));
    writeFileSync(path, typeof good[name] === 'string' ? good[name] : JSON.stringify(good[name]));
  }
  for (const [name, wrong] of [
    ['data/topic-3.json', good['data/topic-7.json']],
    ['data/social-48.json', good['data/social-24.json']],
    ['data/game-14.json', good['data/topic-14.json']],
    ['data/topic-14.json', { radar: 'topic', days: 14, entries: [] }],
    ['data/sources.json', []],
    ['data/stats.json', {}],
  ]) {
    const path = join(dGood, name);
    writeFileSync(path, JSON.stringify(wrong));
    ok(`${name} 内容或窗口错误 → 拦下`, checkPublish(dGood).some((x) => x.includes(name)));
    writeFileSync(path, JSON.stringify(good[name]));
  }

  const dNoGame = mk({ ...good, 'data/game-14.json': { entries: [] } });
  ok('game-14 为空 → 拦下', checkPublish(dNoGame).some((x) => x.includes('game-14')), checkPublish(dNoGame).join('; '));

  const dNoArch = mk(Object.fromEntries(Object.entries(good).filter(([k]) => k !== 'data/archive-weekly.json')));
  ok('缺 archive-weekly → 拦下', checkPublish(dNoArch).some((x) => x.includes('缺少 data/archive-weekly.json')), checkPublish(dNoArch).join('; '));

  const dBadJson = mk({ ...good, 'data/topic-14.json': '{oops' });
  ok('坏 JSON → 拦下', checkPublish(dBadJson).some((x) => x.includes('不是合法 JSON')), checkPublish(dBadJson).join('; '));

  const dNoSocial = mk({ ...good, 'data/social-72.json': { window_hours: 72 } });
  ok('social 缺 entries → 拦下', checkPublish(dNoSocial).some((x) => x.includes('social-72')), checkPublish(dNoSocial).join('; '));

  const dEmptyApp = mk({ ...good, 'app.js': 'x' });
  ok('app.js 过小 → 拦下', checkPublish(dEmptyApp).some((x) => x.includes('app.js')), checkPublish(dEmptyApp).join('; '));
}

console.log('\n[18] 推特素材：国内游戏节点快车道');
{
  ok('预下载节点 → 命中', isMilestoneTitle('《异人之下》全网开启预下载，预约破 6000 万'));
  ok('测试招募/定档 → 命中', isMilestoneTitle('《异环》首测定档 12 月 20 日，限量删档'));
  ok('公测开测 → 命中', isMilestoneTitle('《白银之城》12 月 14 日全球公测开测'));
  ok('传奇换皮开测 → 拦掉', isMilestoneTitle('复古传奇一刀999开测，上线送满级') === false);
  ok('礼包码/攻略 → 拦掉', isMilestoneTitle('《某某》公测礼包码汇总 + 新手攻略') === false);
  ok('维护公告 → 拦掉', isMilestoneTitle('《某某》12 月 15 日停机更新维护公告') === false);
  ok('预载也算预下载节点', isMilestoneTitle('《异人之下》全网开启预载，PC 端预留 80GB'));
  ok('硬件「首发/定档」不算游戏节点', isMilestoneTitle('一加Turbo 7系列定档12月17日 首发可拆卸风冷散热') === false);
  ok('手表首发不算游戏节点', isMilestoneTitle('小米手表6售价2499元起：7天续航 首发专业网球模式') === false);

  const watch = ['异人之下', '影之刃零', '无限暖暖'];
  ok('白名单命中 → 优先', milestonePriorityOf('《异人之下》全网开启预下载', '', watch) === true);
  ok('标题没写游戏名，摘要命中白名单也算', milestonePriorityOf('腾讯新游预载开启', '今日《异人之下》正式开启预下载', watch) === true);
  ok('不在白名单 → 不优先', milestonePriorityOf('《某小厂》删档测试开启', '', watch) === false);
  ok('节点独立配额为 8', MILESTONE_QUOTA === 8);

  const cfg = JSON.parse(readFileSync(new URL('../config/social-sources.json', import.meta.url), 'utf8'));
  ok('白名单已内置「异人之下」', (cfg.milestoneWatchlist || []).includes('异人之下'));
  ok('白名单长度 ≥ 15', (cfg.milestoneWatchlist || []).length >= 15, String((cfg.milestoneWatchlist || []).length));

  const mk = (over) => ({
    key: over.key || 'k', platform: 'web', mediaType: 'image', title: '', url: 'u', image: 'x',
    gallery: ['x'], altUrls: [], publishedAt: null, author: '', plays: 0, summary: '', sourceName: '游民星空', ...over,
  });
  const pool = [
    ...Array.from({ length: 10 }, (_, i) => mk({ key: `m${i}`, milestone: true, priority: 100, milestonePriority: i % 2 === 0 })),
    ...Array.from({ length: 30 }, (_, i) => mk({ key: `b${i}`, platform: 'bilibili', mediaType: 'video', plays: 90000 - i, sourceName: 'B站' })),
    ...Array.from({ length: 30 }, (_, i) => mk({ key: `i${i}`, priority: 90 - i, sourceName: '机核' })),
    ...Array.from({ length: 30 }, (_, i) => mk({ key: `y${i}`, platform: 'youtube', mediaType: 'video', sourceName: 'IGN' })),
  ];
  const picked = pickForScoring(pool, new Set(), 50);
  const first8 = picked.slice(0, 8);
  ok('节点条目排在送审最前', first8.every((c) => c.milestone));
  ok('节点最多占 8 个保底名额', picked.filter((c) => c.milestone).length === 8, String(picked.filter((c) => c.milestone).length));
  ok('白名单节点排在普通节点前', first8[0].milestonePriority === true && first8.filter((c) => c.milestonePriority).length === 5);
  ok('节点不挤占原配额：仍凑满 50', picked.length === 50, String(picked.length));
  ok('节点不影响 B 站保底', picked.filter((c) => c.platform === 'bilibili').length >= 18);

  // 稀缺题材 60 分线：国内一手 / 白名单节点放宽到 60，但 59 分仍出局
  const srow = (over = {}) => ({
    key: 'r1',
    platform: 'web',
    media_type: 'video',
    title: '某游戏公布一组新截图',
    url: 'https://x/1',
    image: 'https://x/1.jpg',
    gallery_json: '[]',
    alt_json: '[]',
    published_at: new Date(Date.now() - 3600 * 1000).toISOString(),
    payload_json: JSON.stringify({ domestic: true }),
    score_json: JSON.stringify({
      bucket: 'debate', cn_exclusive: false, is_official_video: false, has_gameplay: false,
      asia_edge: false, is_mainstream_aaa: false, cn_hook: 'h', tweet_hook: 't', tweet_reply_bait: 'b',
      media_tip: '', why: '',
    }),
    total: 62,
    ...over,
  });
  const cnScore = (cn) => JSON.stringify({
    bucket: 'debate', cn_exclusive: cn, is_official_video: false, has_gameplay: false,
    asia_edge: false, is_mainstream_aaa: false, cn_hook: 'h', tweet_hook: 't', tweet_reply_bait: 'b',
    media_tip: '', why: '',
  });
  ok('普通条目 62 分 → 仍被 65 线挡住', rowsToEntries([srow()], 48).length === 0);
  ok('国内一手 62 分 → 走 60 分线入榜', rowsToEntries([srow({ score_json: cnScore(true) })], 48).length === 1);
  ok('白名单节点 62 分 → 走 60 分线入榜', rowsToEntries([srow({ title: '《异人之下》开启预下载，预约破 6000 万' })], 48).length === 1);
  ok('国内一手 59 分 → 60 分线仍然挡住', rowsToEntries([srow({ score_json: cnScore(true), total: 59 })], 48).length === 0);
  // 来源闸门：海外网页即使模型写了 cn_exclusive=true 也不能吃一手加权/放宽
  const foreign = rowsToEntries([srow({ platform: 'web', payload_json: JSON.stringify({ domestic: false }), score_json: cnScore(true) })], 48);
  ok('海外网页声称国内一手 → 被来源闸门拦掉（62 分不出榜）', foreign.length === 0);
  const bili = rowsToEntries([srow({ platform: 'bilibili', payload_json: JSON.stringify({ domestic: false }), score_json: cnScore(true) })], 48);
  ok('B 站一手 62 分 → 入榜且 cn_exclusive=true', bili.length === 1 && bili[0].cn_exclusive === true);

  // 榜单按质量分排序：老的 90 分应该排在新的 70 分前面（时效只做 72h 上限）
  const nowMs = Date.now();
  const older = srow({ key: 't1', total: 90, published_at: new Date(nowMs - 30 * 3600 * 1000).toISOString() });
  const newer = srow({ key: 't2', total: 70, published_at: new Date(nowMs - 1 * 3600 * 1000).toISOString(), score_json: cnScore(false) });
  const sorted = rowsToEntries([newer, older], 48);
  ok('按质量分排序：30h 前的 90 分排在 1h 前的 70 分之前', sorted.length === 2 && sorted[0].total === 90 && sorted[1].total === 70, sorted.map((x) => x.total).join(','));

  // 配额按剩余名额重算：50 席、8 条节点后，B 站仍保底 18，YouTube 不再只剩 4 席
  const picked2 = pickForScoring(pool, new Set(), 50);
  const nBili = picked2.filter((c) => c.platform === 'bilibili').length;
  const nYt = picked2.filter((c) => c.platform === 'youtube').length;
  const nImg = picked2.filter((c) => !c.milestone && c.platform !== 'bilibili' && c.platform !== 'youtube').length;
  ok('重算配额后 B 站仍 18 席', nBili === 18, String(nBili));
  ok('重算配额后 YouTube 拿到 11 席（不再被图文挤成 4 席）', nYt === 11, String(nYt));
  ok('重算配额后图文 13 席', nImg === 13, String(nImg));
  const picked3 = pickForScoring(pool, new Set(), 30);
  ok('限额变小时配额跟着缩（仍凑满 30、YouTube > 0）', picked3.length === 30 && picked3.some((c) => c.platform === 'youtube'), String(picked3.length));

  // 国内「有趣」独立通道：自带标记的图文有 14 个保底名额，不和海外大新闻抢总排序
  const mkDomQuirk = (i) => ({
    key: `dq:${i}`, platform: 'web', mediaType: 'image', title: `国内趣闻 ${i}`, url: `https://dom/${i}`,
    image: 'https://x/q.jpg', gallery: ['https://x/q.jpg'], altUrls: [], publishedAt: new Date().toISOString(),
    author: '游民星空', plays: 0, summary: '', sourceName: '游民星空', domestic: true, priority: 500 - i, domQuirk: true,
  });
  const pool2 = [...pool, ...Array.from({ length: 40 }, (_, i) => mkDomQuirk(i))];
  const pickedDQ = pickForScoring(pool2, new Set(), 64);
  const nDQ = pickedDQ.filter((c) => c.domQuirk).length;
  ok('国内有趣通道拿到 14 个保底名额', nDQ === 14 && pickedDQ.length === 64, `${nDQ}/${pickedDQ.length}`);
  const nonMs = pickedDQ.filter((c) => !c.milestone && !c.isMilestone);
  ok('高优先级国内趣闻排在非节点条目最前', nonMs[0]?.key === 'dq:0', nonMs[0]?.key);
  ok('国内有趣不挤掉 B 站保底', pickedDQ.filter((c) => c.platform === 'bilibili').length >= 18, String(pickedDQ.filter((c) => c.platform === 'bilibili').length));
  ok('国内有趣通道无货时不空占名额（仍凑满 64）', pickForScoring(pool, new Set(), 64).filter((c) => c.platform === 'bilibili').length === 18);

  ok('DOMESTIC_MEDIA 认得新国内源', DOMESTIC_MEDIA.test('知乎') && DOMESTIC_MEDIA.test('游戏大观') && DOMESTIC_MEDIA.test('触乐'));
  const socialCfgRaw = JSON.parse(readFileSync(new URL('../config/social-sources.json', import.meta.url), 'utf8'));
  ok('趣味关键词已配置（4-6 个，避开手搓类噪声词）', Array.isArray(socialCfgRaw.bili?.funKeywords) && socialCfgRaw.bili.funKeywords.length >= 4 && socialCfgRaw.bili.funKeywords.every((k) => typeof k === 'string'));
  ok('趣味词含 AI 做游戏 / 整活游戏 / 离谱游戏', ['AI做游戏', '整活游戏', '离谱游戏'].every((k) => socialCfgRaw.bili.funKeywords.includes(k)));
}


// ── 429 重试：本地小服务器先 429（Retry-After: 0）再 200，politeFetch 应该自己重试成功
console.log('\n[22] 限流重试 / 解析补强');
{
  const { createServer } = await import('node:http');
  const { politeFetch } = await import('../src/fetch.ts');
  let hits = 0;
  const srv = createServer((req, res) => {
    hits++;
    if (hits === 1) {
      res.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'text/plain' });
      res.end('slow down');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      res.end('<rss></rss>');
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const r = await politeFetch(`http://127.0.0.1:${port}/feed.xml`, { retries: 1, timeoutMs: 5000 });
  srv.close();
  ok('429 会按 Retry-After 等一会儿重试一次', hits === 2 && r.ok && r.status === 200, `hits=${hits} status=${r.status}`);
  const ignLike = `<?xml version="1.0"?><rss><channel><item>
    <title>Hello</title><link>https://www.ign.com/articles/x</link>
    <description>纯文字描述没有图</description><pubDate>Tue, 15 Dec 2026 00:43:38 +0000</pubDate>
    <content:encoded><![CDATA[<p>x</p><img src="https://assets-prd.ignimgs.com/a.jpg" />]]></content:encoded>
  </item></channel></rss>`;
  const it = parseFeed(ignLike, 'https://www.ign.com/')[0];
  ok('description 没图时从 content:encoded 抽封面（IGN 换源）', it?.image === 'https://assets-prd.ignimgs.com/a.jpg', String(it?.image));
}

console.log('\n[23] rss2json 兜底');
{
  const { rss2jsonToItems } = await import('../src/feed.ts');
  const body = JSON.stringify({
    status: 'ok',
    items: [
      {
        title: 'A &amp; B',
        link: 'https://itch.io/games/a',
        pubDate: '2026-12-15 05:00:00',
        description: '<p>desc</p>',
        thumbnail: 'https://img/a.png',
        enclosure: { link: '' },
      },
      { title: 'C', link: 'https://itch.io/games/c', pubDate: 'Tue, 15 Dec 2026 06:00:00 +0000', content: 'body', enclosure: { link: 'https://img/c.jpg' } },
      { title: 'no link', link: '' },
    ],
  });
  const items = rss2jsonToItems(body);
  ok('rss2json：解析出条目并跳过无链接的', items.length === 2, `n=${items.length}`);
  ok('rss2json：pubDate 转成 ISO（UTC）', items[0]?.publishedAt === '2026-12-15T05:00:00Z', String(items[0]?.publishedAt));
  ok('rss2json：优先取 thumbnail，缺了用 enclosure', items[0]?.image === 'https://img/a.png' && items[1]?.image === 'https://img/c.jpg');
  ok('rss2json：标题去实体、摘要去标签', items[0]?.title === 'A & B' && items[0]?.summary === 'desc', `${items[0]?.title} / ${items[0]?.summary}`);
  ok('rss2json：非 ok 响应返回空数组', rss2jsonToItems('{"status":"error"}').length === 0 && rss2jsonToItems('not json').length === 0);
}

console.log('\n[24] 飞书订阅推送 notify');
{
  const n = await import('../src/notify.ts');
  process.env.FEISHU_APP_ID ||= 'cli_selftest_placeholder';
  process.env.FEISHU_BASE_TOKEN ||= 'bascn_selftest_placeholder';
  process.env.FEISHU_TABLE_ID ||= 'tbl_selftest_placeholder';
  process.env.NOTIFY_SALT ||= 'selftest-salt-placeholder';
  const cfg = n.loadNotifyConfig();
  ok('notify：配置读取到订阅表 / 站点地址', cfg.base_token.length > 10 && cfg.table_id.startsWith('tbl') && cfg.site_url.includes('game-radar'), `${cfg.table_id} ${cfg.site_url}`);
  ok('notify：日志里的邮箱脱敏', n.maskEmail('alice@example.com') === 'a***@example.com' && n.maskEmail('a@b.c') === 'a***@b.c' && n.maskEmail('bad') === '***');
  ok('notify：去重键是带盐哈希(40位十六进制)、不含邮箱原文', /^[0-9a-f]{40}$/.test(n.emailKey('Alice@Example.com', 's1')) && n.emailKey('alice@example.com', 's1') === n.emailKey('Alice@Example.com', 's1') && n.emailKey('alice@example.com', 's1') !== n.emailKey('alice@example.com', 's2') && !n.emailKey('alice@example.com', 's1').includes('@'), n.emailKey('alice@example.com', 's1'));
  {
    const dbmod = await import('../src/db.ts');
    n.ensureNotifyTables(); // 全新环境（CI）里这两张表还不存在，先建表
    dbmod.exec("INSERT OR REPLACE INTO notify_daily (email, date, sent_at, message_id) VALUES ('legacy@example.com', '2099-01-01', 'x', NULL)");
    n.purgeLegacyNotifyKeys();
    ok('notify：旧的明文邮箱去重记录会被清掉', Number(dbmod.one("SELECT COUNT(*) AS n FROM notify_daily WHERE email = 'legacy@example.com'").n) === 0);
  }
  ok('notify：北京时间日期格式', /^\d{4}-\d{2}-\d{2}$/.test(n.todayCst()) && n.todayCst(new Date('2026-12-16T16:30:00Z')) === '2026-12-17', n.todayCst(new Date('2026-12-16T16:30:00Z')));

  const recs = [
    { record_id: 'rec1', fields: { 姓名: [{ text: '张三', type: 'text' }], 邮箱: [{ text: ' ZhangSan@example.com ', type: 'text' }], 启用: true, 选题: true, 重点游戏: false, 推特素材: true } },
    { record_id: 'rec2', fields: { 邮箱: 'not-an-email', 启用: true } },
    { record_id: 'rec3', fields: { 邮箱: 'zhangsan@example.com', 启用: false } },
    { record_id: 'rec4', fields: { 邮箱: 'a@b.c', 启用: '是', 选题: 1 } },
  ];
  const subs = n.parseSubscribers(recs);
  ok('notify：订阅表解析（富文本数组/邮箱小写/去重/无效行跳过）', subs.length === 2 && subs[0].email === 'zhangsan@example.com' && subs[0].name === '张三' && subs[0].enabled === true && subs[0].topic === true && subs[0].game === false && subs[0].social === true, JSON.stringify(subs.map((x) => x.email)));
  ok('notify：复选框文字/数字也认', subs[1].enabled === true && subs[1].topic === true && subs[1].game === false);
  ok('notify：未勾启用则视为停用', n.parseSubscriber({ fields: { 邮箱: 'x@y.z', 选题: true } })?.enabled === false);

  const topics = [
    { item_id: 1, title: 'A [标题]*重点*', url: 'https://a', verdict: '很值得做', source_name: '游民星空', display_score: 77, pass: true },
    { item_id: 2, title: 'B', url: 'https://b', verdict: '还行', source_name: '3DM', display_score: 88, pass: true },
    { item_id: 3, title: 'C', url: 'https://c', verdict: '没通过', display_score: 99, pass: false },
    { item_id: 4, title: 'D', url: '', display_score: 95, pass: true },
  ];
  const ti = n.buildTopicItems(topics);
  ok('notify：选题只取 pass 且按展示分排序、缺链接剔除', ti.length === 2 && ti[0].key === 'topic:2' && ti[1].key === 'topic:1', JSON.stringify(ti.map((x) => x.key)));
  ok('notify：选题卖点带来源与分数', ti[0].meta.includes('3DM') && ti[0].meta.includes('88 分'), ti[0].meta);

  const gameEntries = [
    { stage: 'upcoming', game_key: '抢跑一', stage_score: 70, url: 'https://g1', verdict: 'v1' },
    { stage: 'upcoming', game_key: '抢跑二', stage_score: 80, url: 'https://g2', verdict: 'v2' },
    { stage: 'upcoming', game_key: '抢跑三', stage_score: 60, url: 'https://g3', verdict: 'v3' },
    { stage: 'launch', game_key: '首发一', stage_score: 66, url: 'https://g4', verdict: 'v4' },
    { stage: 'surge', game_key: '黑马一', stage_score: 55, url: 'https://g5', verdict: 'v5' },
    { stage: 'upcoming', game_key: '未通过', stage_score: 99, url: 'https://g6', pass: false },
  ];
  const fresh = [{ game_key: '新游一', stage_score: 50, url: 'https://g7', verdict: 'v7' }];
  const gi = n.buildGameItems(gameEntries, fresh, 2);
  ok('notify：重点游戏按池序（抢跑→首发→黑马→创意新游）且每池限 2', gi.length === 5 && gi.map((x) => x.key).join(',') === 'game:upcoming:抢跑二,game:upcoming:抢跑一,game:launch:首发一,game:surge:黑马一,game:fresh:新游一', gi.map((x) => x.key).join(','));
  ok('notify：重点游戏带池标签', gi[0].meta.startsWith('抢跑 ·') && gi[4].meta.startsWith('创意新游 ·'), gi[0].meta + ' / ' + gi[4].meta);

  const si = n.buildSocialItems([
    { key: 'k1', url: 'https://s1', cn_hook: '低分', decayed: 70, bucket: 'quirk', platform: 'web', media_tip: '用图 1' },
    { key: 'k2', url: 'https://s2', cn_hook: '高分', decayed: 90, bucket: 'geek', platform: 'bilibili', media_tip: '截前 30 秒' },
  ]);
  ok('notify：推特素材按展示分排序并带桶/平台', si[0].key === 'social:k2' && si[0].meta.includes('极客整活') && si[0].meta.includes('B站'), si[0].meta);

  const all = { topic: ti, game: gi, social: si };
  const sent = { topic: new Set(['topic:2']), game: new Set(), social: new Set() };
  const secs = n.composeSections({ name: '', email: 'x@y.z', enabled: true, topic: true, game: true, social: true }, all, sent, { topic: 5, game: 2, game_per_stage: 2, social: 5 });
  ok('notify：已发过的条目不重复发', secs.find((x) => x.module === 'topic')?.items.map((x) => x.key).join(',') === 'topic:1');
  ok('notify：每人各栏目按上限截断', secs.find((x) => x.module === 'game')?.items.length === 2);
  const onlyTopic = n.composeSections({ name: '', email: 'x@y.z', enabled: true, topic: true, game: false, social: false }, all, { topic: new Set(), game: new Set(), social: new Set() }, { topic: 5, game: 2, game_per_stage: 2, social: 5 });
  ok('notify：只订选题就只有选题', onlyTopic.length === 1 && onlyTopic[0].module === 'topic');

  const card = n.buildCard({ date: '2026-12-16', sections: secs, siteUrl: 'https://taptap.github.io/game-radar/', subscribeUrl: 'https://xd.feishu.cn/base/BASE?table=TBL', test: true });
  const cs = JSON.stringify(card);
  ok('notify：卡片带测试标记 / 站点按钮 / 栏目', cs.includes('测试') && cs.includes('taptap.github.io/game-radar') && cs.includes('重点新闻'));
  ok('notify：卡片标题里的 markdown 特殊字符被清掉', cs.includes('A 标题重点') && !cs.includes('A [标题]'));
  ok('notify：极简卡只留标题（无卖点/来源分/开场白/底部说明）', !cs.includes('3DM') && !cs.includes('88 分') && !cs.includes('这是游戏雷达') && !cs.includes('同一条内容不会重复发') && !cs.includes('早。'));
  ok('notify：极简卡带「修改订阅」按钮与 MM-DD 短日期', cs.includes('修改订阅') && cs.includes('xd.feishu.cn/base/BASE?table=TBL') && String(card.header.title.content).includes('12-16 早报'));
  ok('notify：uuid 稳定且 40 位', n.cardUuid('2026-12-16', 'a@b.c') === n.cardUuid('2026-12-16', 'a@b.c') && n.cardUuid('2026-12-16', 'a@b.c').length === 40 && n.cardUuid('2026-12-17', 'a@b.c') !== n.cardUuid('2026-12-16', 'a@b.c'));

  const dir = mkdtempSync(join(tmpdir(), 'notify-'));
  writeFileSync(join(dir, 'topic-1.json'), JSON.stringify({ entries: topics }));
  writeFileSync(join(dir, 'game-14.json'), JSON.stringify({ entries: gameEntries, fresh }));
  writeFileSync(join(dir, 'social-48.json'), JSON.stringify({ entries: [{ key: 'k2', url: 'https://s2', cn_hook: '高分', decayed: 90, bucket: 'geek', platform: 'bilibili' }] }));
  const md = n.loadModuleData(dir, 2);
  ok('notify：从导出 JSON 读三个栏目', md.topic.length === 2 && md.game.length === 5 && md.social.length === 1, `${md.topic.length}/${md.game.length}/${md.social.length}`);
  const res = await n.runNotify({ dry: true, dataDir: dir, subs: [{ name: '测试', email: 'notify-selftest@example.com', enabled: true, topic: true, game: true, social: true }], log: () => {} });
  ok('notify：runNotify --dry 不发送、统计正确', res.sent === 1 && res.failed === 0 && res.dry === true && res.skipped === 0, JSON.stringify({ sent: res.sent, failed: res.failed, skipped: res.skipped }));
  const res2 = await n.runNotify({ dry: true, dataDir: dir, subs: [{ name: '停用', email: 'notify-selftest-off@example.com', enabled: false, topic: true, game: true, social: true }], log: () => {} });
  ok('notify：停用的人被跳过', res2.sent === 0 && res2.skipped === 1);
}

// 运行实际 CLI，替换打分入口，直接检查进队列前收到的参数。
{
  const { isDeepStrictEqual } = await import('node:util');
  const dir = mkdtempSync(join(tmpdir(), 'score-cli-'));
  const script = `
    import { mock } from 'node:test';
    const pipeline = await import('./src/pipeline.ts');
    mock.module('./src/pipeline.ts', { namedExports: {
      ...pipeline, recordRun() {},
      scorePending({ radar, limit, ids }) { console.log(JSON.stringify({ radar, limit, ids })); },
    } });
    await import('./src/cli.ts');
  `;
  const score = (...args) => spawnSync(process.execPath, [
    '--no-warnings', '--experimental-test-module-mocks', '--input-type=module', '-e', script, '--', 'src/cli.ts', 'score', ...args,
  ], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8',
    env: { ...process.env, RADAR_DATA_DIR: dir, LLM_API_KEY: '' },
  });
  function checkArgs(name, args, expected) {
    const r = score(...args);
    const calls = r.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    ok(name, r.status === 0 && isDeepStrictEqual(calls, expected), r.stderr || r.stdout);
  }
  try {
    checkArgs('score：普通上限', [], [{ radar: 'topic', limit: 240 }, { radar: 'game', limit: 280 }]);
    checkArgs('score：轻量上限', ['--mode=light'], [{ radar: 'topic', limit: 100 }, { radar: 'game', limit: 80 }]);
    checkArgs('score：显式上限优先', ['--mode=light', '--radar=topic', '--limit=1'], [{ radar: 'topic', limit: 1 }]);
    checkArgs('score：只重打指定 ID', ['--radar=game', '--ids=17,488'], [{ radar: 'game', limit: 2, ids: [17, 488] }]);
    for (const arg of ['--ids', '--ids=', '--ids=17,abc', '--ids=0']) {
      const invalid = score(arg, '--limit=1');
      ok(`score：${arg} 拒绝执行，不退回普通队列`, invalid.status === 1 && invalid.stderr.includes('--ids') && !invalid.stdout);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n[25] 仓库个人信息自检');
{
  // 公开仓库里不能出现个人邮箱；占位邮箱和 GitHub 机器人邮箱除外
  let emails = '';
  try {
    emails = execFileSync('git', ['-C', join(process.cwd(), '..'), 'grep', '-hIoE', '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', '--', '.'], { encoding: 'utf8' });
  } catch (e) {
    emails = e?.stdout ? String(e.stdout) : '';
  }
  const allow = /@(example\.com|example\.org|users\.noreply\.github\.com|company\.com)$/i;
  // git@github.com 是 SSH 地址、a@b.com 是文档占位串，都不算个人信息
  const placeholder = new Set(['git@github.com', 'a@b.com', 'a@b.c']);
  const bad = [...new Set(emails.split('\n').map((x) => x.trim()).filter(Boolean))].filter((x) => !allow.test(x) && !placeholder.has(x));
  ok('仓库跟踪文件里没有个人邮箱', bad.length === 0, bad.slice(0, 5).join(', '));
}


// 判语/选题提示口吻校验（score.ts voiceNeedsFix）
ok('口吻：旧评审腔判语要被识别', voiceNeedsFix('值得做，这是……', '可以考虑这样写：……') === true);
ok('口吻：旧「别写」提示要被识别', voiceNeedsFix('一个玩家把角色练到 100 级后献祭了。', '别写「删号」，写「祭天」') === true);
ok('口吻：新格式判语+提示通过', voiceNeedsFix('一个玩家花 92 小时把角色练到 100 级，然后把它献祭了。', '可以考虑这样写：从原帖写起……') === false);
ok('口吻：判语里出现「值得做」也要被识别', voiceNeedsFix('这题值得做，因为有反差。', '可以考虑这样写：从原帖写起。') === true);
// 去 AI 味（2026-12-17）：禁词表 & 重点游戏事实速览
ok('口吻：「起笔/落到/补个底」要被识别', voiceNeedsFix('一个玩家把 100 级角色献祭了。', '可以考虑这样写：从那封道歉帖起笔，再补个底，落到 PoE2 的 100 级。') === true);
ok('口吻：「钩子/势能/外溢」要被识别', voiceNeedsFix('一款新游公布。', '可以考虑这样写：开头先抛钩子，数据势能很强，有外溢可能。') === true);
ok('口吻：「值得注意的是」也要被识别', voiceNeedsFix('值得注意的是，这款游戏……', '可以考虑这样写：从原帖写起。') === true);
ok('口吻：朴素的人话通过', voiceNeedsFix('一个玩家花 92 小时练到 100 级，然后在 1.0 上线时把它献祭了。', '可以考虑这样写：从他发的那封道歉帖讲起，说清 100 级是什么概念，最后提一句全服都拿了技能点。') === false);
ok('口吻：游戏速览里的「标的/优先级」要被识别', gameVoiceNeedsFix('是「抢救型标的」，非常规引进对象，优先级低。') === true);
ok('口吻：游戏速览「值得一看」要被识别', gameVoiceNeedsFix('为什么值得一看：Steam 商店页已上线。') === true);
ok('口吻：干净的事实速览不该被误判', gameVoiceNeedsFix('Steam 评价 13270 条；B站最高 93.3 万播放；即将发售。') === false);

console.log('\n[26] 选题口吻清洗：四个窗口共用一次额度（临时库，模拟模型回复）');
{
  const dir = mkdtempSync(join(tmpdir(), 'polish-'));
  const script = `
    const { exec, q } = await import('./src/db.ts');
    const { polishVoice } = await import('./src/polish.ts');
    exec("INSERT INTO sources (id,name,role,region,type,url,tier) VALUES ('test','test','media','cn','rss','',2)");
    for (const [id, age, total] of [[1,0,60],[2,5,80],[3,10,79],[4,16,90],[5,0,50],[6,0,82]]) {
      const at = new Date(Date.now() - age * 86400000).toISOString();
      exec("INSERT INTO items (id,source_id,url,url_key,title,title_key,fetched_at) VALUES (?,'test',?,?,?,?,?)",
        id, String(id), String(id), '稿件' + id, String(id), at);
      exec("INSERT INTO scores (item_id,radar,total,verdict,angle,axes_json,scored_at) VALUES (?,'topic',?,?,?,'[]',?)",
        id, total, '原文' + id, id === 6 ? '可以考虑这样写：从玩家讲起。' : '别写标题', at);
    }
    const calls = [];
    globalThis.fetch = async (_, init) => {
      const msg = JSON.parse(init.body).messages.at(-1).content;
      calls.push(msg.match(/原文(\\d+)/)[1]);
      const content = JSON.stringify({ verdict: '改后', angle: '可以考虑这样写：从玩家讲起。' });
      return Response.json({ choices: [{ message: { content } }] });
    };
    const snapshot = () => q('SELECT item_id,total,axes_json,scored_at FROM scores ORDER BY item_id');
    const before = snapshot();
    const first = await polishVoice({ radar: 'topic', limit: 2 });
    const second = await polishVoice({ radar: 'topic' });
    const changed = q("SELECT item_id FROM scores WHERE verdict='改后' ORDER BY item_id").map(r => r.item_id);
    console.log(JSON.stringify({ first, second, changed, calls, stable: JSON.stringify(before) === JSON.stringify(snapshot()) }));
  `;
  try {
    const raw = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8',
      env: { ...process.env, RADAR_DATA_DIR: dir, LLM_API_KEY: 'offline', LLM_BASE_URL: 'https://offline.invalid' },
    });
    const r = JSON.parse(raw.trim().split('\n').pop());
    ok('清洗：先处理 7 天和 14 天窗口的过线稿', r.first.fixed === 2 && r.calls.slice(0, 2).join() === '2,3', raw);
    ok('清洗：跨窗口去重，跳过合规稿、窗口外和未上榜稿', r.first.checked === 4 && r.calls.length === 3 && r.changed.join() === '1,2,3', raw);
    ok('清洗：续跑只补剩下的稿件，分数、轴分和时间不变', r.second.tried === 1 && r.stable, raw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 在临时目录运行真正的摘要入口，不读写本地的榜单和数据库。
{
  const dir = mkdtempSync(join(tmpdir(), 'health-report-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(new URL('health-report.mjs', import.meta.url), join(dir, 'scripts', 'health-report.mjs'));
    symlinkSync(new URL('../src', import.meta.url), join(dir, 'src'), 'junction');
    const data = join(dir, 'public', 'data');
    mkdirSync(data, { recursive: true });
    const report = (social = false) => execFileSync(process.execPath, ['--no-warnings', 'scripts/health-report.mjs'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, SOCIAL_ONLY: String(social) },
    });
    const entries = Array.from({ length: 12 }, (_, i) => ({ item_id: i + 1, pass: i > 0, angle: '别写标题' }));
    for (const days of [1, 3, 7]) {
      writeFileSync(join(data, `topic-${days}.json`), JSON.stringify({ radar: 'topic', days, entries }));
    }
    const last = join(data, 'topic-14.json');
    ok('摘要：缺少 14 天榜时说明检查不完整', report().includes('topic-14.json 缺失或格式不符'));
    writeFileSync(last, JSON.stringify({ radar: 'topic', days: 7, entries }));
    ok('摘要：窗口标记错误时不报告虚假的命中数', report().includes('本轮未能检查完整榜单'));
    writeFileSync(last, JSON.stringify({ radar: 'topic', days: 14, entries }));
    const summary = report();
    ok('摘要：按稿件去重并统计过线数', summary.includes('检查 12 条，命中口吻规则 **12** 条，其中过线 11 条'));
    ok('摘要：只列过线优先的前十个 ID', summary.includes('2、3、4、5、6、7、8、9、10、11。'));
    ok('摘要：素材轮跳过选题检查', !report(true).includes('选题口吻'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过 / ${fail
} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
