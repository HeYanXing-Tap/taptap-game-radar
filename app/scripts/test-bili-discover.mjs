#!/usr/bin/env node
/**
 * bili-discover 自测：跑一次真实抓取 + 校验 titleCandidates 的规则。
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-bili-discover.mjs
 *
 * 只打印，不写库、不调模型；断言失败时以退出码 1 结束。
 */
import { discoverVideos, titleCandidates } from '../src/bili-discover.ts';

let failed = 0;

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`  ${mark} ${label}`);
  console.log(`       实际: ${JSON.stringify(actual)}`);
  if (!ok) console.log(`       期望: ${JSON.stringify(expected)}`);
}

const pad = (s, n) => {
  const w = [...String(s)].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  return String(s) + ' '.repeat(Math.max(0, n - w));
};
const wan = (n) => `${(n / 10000).toFixed(1)}万`;

console.log('=== 1) discoverVideos({ days: 30, perKeyword: 20, minPlays: 20000 }) ===');
const t0 = Date.now();
const videos = await discoverVideos({ days: 30, perKeyword: 20, minPlays: 20000 });
const cost = ((Date.now() - t0) / 1000).toFixed(1);

console.log(`拿到 ${videos.length} 条，耗时 ${cost}s`);
console.log('');
console.log(`  ${pad('#', 3)} ${pad('plays', 9)} ${pad('publishedAt', 22)} ${pad('author', 16)} title`);
videos.slice(0, 8).forEach((v, i) => {
  console.log(
    `  ${pad(i + 1, 3)} ${pad(wan(v.plays), 9)} ${pad(v.publishedAt ?? '(null)', 22)} ${pad(v.author.slice(0, 8), 16)} ${v.title.slice(0, 44)}`
  );
});

// 结果自检：字段形状 / 时间窗 / 播放下限 / bvid 唯一
console.log('');
const shapeOk = videos.every(
  (v) =>
    typeof v.bvid === 'string' &&
    typeof v.title === 'string' &&
    typeof v.url === 'string' &&
    typeof v.author === 'string' &&
    typeof v.plays === 'number' &&
    (v.publishedAt === null || typeof v.publishedAt === 'string') &&
    typeof v.description === 'string' &&
    typeof v.tag === 'string'
);
check('字段形状符合 BiliVideo', shapeOk, true);
check('bvid 唯一', new Set(videos.map((v) => v.bvid)).size, videos.length);
check('全部 ≥ minPlays(20000)', videos.every((v) => v.plays >= 20000), true);
const cutoff = Date.now() - 30 * 86400 * 1000 - 60 * 1000;
check(
  '全部在 30 天窗口内',
  videos.every((v) => v.publishedAt && new Date(v.publishedAt).getTime() >= cutoff),
  true
);
check('按播放量降序', videos.every((v, i) => i === 0 || videos[i - 1].plays >= v.plays), true);

console.log('');
console.log('=== 2) titleCandidates ===');
console.log('');
console.log('  规范示例：');
const cases = [
  ['【4K中字】《拾光修复》实况 EP1：这游戏太治愈了', ['拾光修复']],
  ['这游戏我玩了三天，太逆天了', []],
  ['推荐5款steam独立游戏', []],
  ['《全军出鸡：鸡械绿洲自走棋》试玩', ['全军出鸡：鸡械绿洲自走棋', '全军出鸡']],
  // 方括号只放画质标签时不能当名字；放真英文片名时要认出来
  ['【4K中字】这游戏太治愈了', []],
  ['重生后，小狗开启了复仇计划！【Storyteller】新内容！', ['Storyteller']],
];
for (const [title, expected] of cases) {
  check(title, titleCandidates(title), expected);
}

console.log('');
console.log('  真实标题（从上面抓取结果里取 5 条）：');
for (const v of videos.slice(0, 5)) {
  console.log(`  - ${v.title.slice(0, 60)}`);
  console.log(`      → ${JSON.stringify(titleCandidates(v.title))}`);
}

console.log('');
console.log(failed === 0 ? '全部通过' : `${failed} 项断言失败`);
process.exit(failed === 0 ? 0 : 1);
