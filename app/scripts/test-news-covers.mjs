#!/usr/bin/env node
/**
 * 新闻封面离线回归（不联网、不调模型、不碰真实雷达库）：
 *   [1] og:image / twitter:image 解析（属性顺序、name/property、:src/:url、&amp;、相对路径）
 *   [2] fillMissingCovers：正/负缓存命中不占新请求名额（max 只数真正联网的条目）
 *   [3] fillMissingCovers：并发上限生效（concurrency）
 *   [4] applyCachedCovers：已有图不覆盖；本地文件缺了才按缓存重贴
 *   [5] topicWindow 四个窗口（1/3/7/14 天）只读 covers 缓存、绝不联网，已有图不覆盖
 *   [7] 跨两轮冷启动：保留 DB、换空工作目录，从 gh-pages 已发布封面恢复后，旧图不重抓、新图继续补、缺文件能重试
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-news-covers.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, cpSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const work = mkdtempSync(join(tmpdir(), 'radar-news-covers-'));
process.env.RADAR_DATA_DIR = join(work, 'data');
// covers.ts 里的 COVER_DIR 是相对 cwd 的 'public/data/covers'，切到临时目录避免污染仓库。
process.chdir(work);

let fetchCalls = [];
let mockFetch = async (u) => {
  fetchCalls.push(String(u));
  throw new Error('offline test blocked fetch: ' + u);
};
globalThis.fetch = async (u, init) => mockFetch(String(u), init);

const { ogImageOf, applyCachedCovers, fillMissingCovers } = await import('../src/covers.ts');
const { exec, q } = await import('../src/db.ts');
const { topicWindow } = await import('../src/export.ts');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

const page = 'https://news.test/a/story.html';

// ---- [1] og / twitter 解析 ----
console.log('\n[1] og:image / twitter:image 解析');
check('标准 og:image:', ogImageOf('<meta property="og:image" content="https://cdn.test/a.jpg">', page) === 'https://cdn.test/a.jpg');
check('属性反序 + 单引号', ogImageOf("<meta content='https://cdn.test/b.jpg' property='og:image'>", page) === 'https://cdn.test/b.jpg');
check('name="twitter:image" + 相对路径', ogImageOf('<meta name="twitter:image" content="/img/c.png">', page) === 'https://news.test/img/c.png');
check('property="twitter:image"', ogImageOf('<meta property="twitter:image" content="https://cdn.test/d.jpg">', page) === 'https://cdn.test/d.jpg');
check('twitter:image:src', ogImageOf('<meta name="twitter:image:src" content="https://cdn.test/e.jpg">', page) === 'https://cdn.test/e.jpg');
check('og:image:secure_url', ogImageOf('<meta property="og:image:secure_url" content="https://cdn.test/f.jpg">', page) === 'https://cdn.test/f.jpg');
check('og:image:url', ogImageOf('<meta property="og:image:url" content="https://cdn.test/g.jpg">', page) === 'https://cdn.test/g.jpg');
check('&amp; 解码', ogImageOf('<meta property="og:image" content="https://cdn.test/h.jpg?a=1&amp;b=2">', page) === 'https://cdn.test/h.jpg?a=1&b=2');
check('og 优先于 twitter', ogImageOf('<meta name="twitter:image" content="https://cdn.test/tw-.jpg"><meta property="og:image" content="https://cdn.test/og.jpg">', page) === 'https://cdn.test/og.jpg');
check('大写标签与属性名', ogImageOf('<META PROPERTY="og:image" CONTENT="https://cdn.test/i.jpg">', page) === 'https://cdn.test/i.jpg');
check('换行/多空格属性', ogImageOf('<meta\n  property="og:image"\n  content="https://cdn.test/j.jpg" />', page) === 'https://cdn.test/j.jpg');
check('无图返回 null', ogImageOf('<html><head><title>x</title></head></html>', page) === null);
check('非 http(s) 的图地址不采用', ogImageOf('<meta property="og:image" content="javascript:alert(1)">', page) === null);

// 后面测缓存用的表
exec('CREATE TABLE IF NOT EXISTS covers (url TEXT PRIMARY KEY, path TEXT NOT NULL, fetched_at TEXT NOT NULL)');
exec('CREATE TABLE IF NOT EXISTS cover_fail (url TEXT PRIMARY KEY, at TEXT NOT NULL)');
mkdirSync('public/data/covers', { recursive: true });
const nowIso = () => new Date().toISOString();

// ---- [2] 正/负缓存不占新请求名额 ----
console.log('\n[2] fillMissingCovers：正/负缓存不占新请求名额');
{
  const A = 'https://news.test/a';
  const B = 'https://news.test/b';
  const C = 'https://news.test/c';
  const D = 'https://news.test/d';
  writeFileSync('public/data/covers/aaa.jpg', Buffer.from([1, 2, 3]));
  exec('INSERT OR REPLACE INTO covers (url, path, fetched_at) VALUES (?, ?, ?)', A, 'data/covers/aaa.jpg', nowIso());
  exec('INSERT OR REPLACE INTO cover_fail (url, at) VALUES (?, ?)', B, nowIso());

  fetchCalls = [];
  mockFetch = async (u) => {
    fetchCalls.push(u);
    if (u === C) return new Response('<html><head><meta property="og:image" content="/img/c.jpg"></head></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    if (u === 'https://news.test/img/c.jpg') return new Response(Buffer.from([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/png' } });
    throw new Error('unexpected fetch: ' + u);
  };

  const entries = [{ url: A }, { url: B }, { url: C }, { url: D }];
  const n = await fillMissingCovers(entries, { max: 1, concurrency: 1 });
  check('返回值 = 2（1 个正缓存 + 1 个新抓）', n === 2, 'n=' + n);
  check('正缓存命中即时贴图', entries[0].image === 'data/covers/aaa.jpg', String(entries[0].image));
  check('负缓存命中跳过、不贴图', entries[1].image === undefined, String(entries[1].image));
  check('新抓到的条目贴了 data/covers/ 路径', !!entries[2].image && entries[2].image.startsWith('data/covers/'), String(entries[2].image));
  check('预算外的条目没被联网', entries[3].image === undefined, String(entries[3].image));
  check('只对未缓存的 C 联网：页面 + 图片共 2 次', fetchCalls.length === 2 && fetchCalls[0] === C && fetchCalls[1] === 'https://news.test/img/c.jpg', JSON.stringify(fetchCalls));
  check('没有碰负缓存 B 或超预算的 D', !fetchCalls.some((u) => u.includes('/b') || u.includes('/d')), JSON.stringify(fetchCalls));
  check('新图落盘且写入 covers 表', !!entries[2].image && existsSync(join(work, 'public', entries[2].image)) && q('SELECT path FROM covers WHERE url = ?', C)[0]?.path === entries[2].image);
  check('失败表里没有 C（成功会清负缓存）', q('SELECT COUNT(*) AS n FROM cover_fail WHERE url = ?', C)[0].n === 0);
}

// ---- [3] 并发上限 ----
console.log('\n[3] fillMissingCovers：并发上限（concurrency=2）');
{
  const pages = [1, 2, 3, 4].map((i) => `https://news.test/c${i}`);
  let active = 0;
  let maxActive = 0;
  const seen = [];
  mockFetch = async (u) => {
    seen.push(u);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 25));
    active--;
    if (pages.includes(u)) {
      const img = `https://news.test/cimg/${u.slice(-1)}.jpg`;
      return new Response(`<meta property="og:image" content="${img}">`, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u.includes('/cimg/')) return new Response(Buffer.from([9, 9, 9]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    throw new Error('unexpected fetch: ' + u);
  };
  const entries = pages.map((url) => ({ url }));
  const n = await fillMissingCovers(entries, { max: 4, concurrency: 2 });
  check('4 条全部补上', n === 4 && entries.every((e) => !!e.image), 'n=' + n);
  check('并发被限制在 2（没有串行也没有放大）', maxActive === 2, 'maxActive=' + maxActive);
  check('4 个页面各只抓一次', pages.every((p) => seen.filter((u) => u === p).length === 1), JSON.stringify(seen));
}

// ---- [4] applyCachedCovers：不覆盖已有图 ----
console.log('\n[4] applyCachedCovers：已有图不覆盖、缺文件才重贴');
{
  const A = 'https://news.test/a';
  const C = 'https://news.test/c';
  const E = 'https://news.test/e-none';
  const cPath = q('SELECT path FROM covers WHERE url = ?', C)[0]?.path;
  const aPath = q('SELECT path FROM covers WHERE url = ?', A)[0]?.path;
  const es = [
    { url: A, image: 'https://remote.test/keep.jpg' }, // 远程图不覆盖
    { url: A, image: aPath },                          // 本地图还在
    { url: C, image: 'data/covers/missing.jpg' },      // 本地图缺了 → 按缓存重贴
    { url: E },                                        // 没缓存 → 保持空
    { url: A },                                        // 空图 → 贴缓存
  ];
  const n = applyCachedCovers(es);
  check('远程图不被覆盖', es[0].image === 'https://remote.test/keep.jpg', String(es[0].image));
  check('已有本地图保持原路径', es[1].image === aPath, String(es[1].image));
  check('本地文件缺失时按 covers 重贴', es[2].image === cPath && cPath !== 'data/covers/missing.jpg', String(es[2].image));
  check('没缓存的不乱贴', es[3].image === undefined, String(es[3].image));
  check('空图贴缓存', es[4].image === aPath, String(es[4].image));
  check('返回贴图数 = 2', n === 2, 'n=' + n);
}

// ---- [5] topicWindow 四窗口只读缓存、不联网 ----
console.log('\n[5] topicWindow(1/3/7/14) 只读 covers 缓存、绝不联网');
{
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  exec("INSERT INTO sources (id,name,role,region,type,url,tier,enabled) VALUES ('s1','测试媒体','media','cn','rss','https://example.test/feed',1,1)");
  const items = [
    { id: 101, age: 12 * 3600_000, url: 'https://news.test/t1', image: 'https://remote.test/orig.jpg' },
    { id: 102, age: 2 * 86400_000, url: 'https://news.test/t2', image: null },
    { id: 103, age: 5 * 86400_000, url: 'https://news.test/t3', image: null },
    { id: 104, age: 10 * 86400_000, url: 'https://news.test/t4', image: null },
  ];
  const cached = {};
  for (const it of items) {
    exec(
      `INSERT INTO items (id,source_id,url,url_key,title,title_key,summary,fetched_at,published_at,image,topic_only)
       VALUES (?, 's1', ?, ?, ?, ?, '摘要', ?, ?, ?, 0)`,
      it.id, it.url, 'k' + it.id, '选题' + it.id, 'tk' + it.id, iso(it.age), iso(it.age), it.image
    );
    exec(
      `INSERT INTO scores (item_id,radar,total,verdict,angle,facts,scored_at,axes_json,games_json,against)
       VALUES (?, 'topic', 85, '一句结论', '可以考虑这样写：角度', '', ?, '[]', NULL, '')`,
      it.id, iso(it.age)
    );
  }
  // 给 102/103/104 预置 covers 缓存；101 故意也有缓存行，但它已有远程图 → 不该被覆盖。
  for (const it of items) {
    const rel = `data/covers/t${it.id}.jpg`;
    writeFileSync(join(work, 'public', rel), Buffer.from([7, 7, 7]));
    exec('INSERT OR REPLACE INTO covers (url, path, fetched_at) VALUES (?, ?, ?)', it.url, rel, nowIso());
    cached[it.id] = rel;
  }
  fetchCalls = [];
  const w1 = topicWindow(1);
  const w3 = topicWindow(3);
  const w7 = topicWindow(7);
  const w14 = topicWindow(14);
  const ids = (w) => w.map((e) => e.item_id).sort().join(',');
  check('1 天窗口只含 12h 那条', ids(w1) === '101', ids(w1));
  check('3 天窗口含 101/102', ids(w3) === '101,102', ids(w3));
  check('7 天窗口含 101/102/103', ids(w7) === '101,102,103', ids(w7));
  check('14 天窗口含 101..104', ids(w14) === '101,102,103,104', ids(w14));
  check('已有远程图不被缓存覆盖', w14.find((e) => e.item_id === 101)?.image === 'https://remote.test/orig.jpg', String(w14.find((e) => e.item_id === 101)?.image));
  check('3 天窗口的 102 读到缓存图', w3.find((e) => e.item_id === 102)?.image === cached[102], String(w3.find((e) => e.item_id === 102)?.image));
  check('7 天窗口的 103 读到缓存图', w7.find((e) => e.item_id === 103)?.image === cached[103], String(w7.find((e) => e.item_id === 103)?.image));
  check('14 天窗口的 104 读到缓存图', w14.find((e) => e.item_id === 104)?.image === cached[104], String(w14.find((e) => e.item_id === 104)?.image));
  check('四个窗口都只读缓存，没有发起任何联网', fetchCalls.length === 0, 'calls=' + fetchCalls.length);
}


// ---- [6] prefetchExportMedia 调用方级：前 12 条不可抓，第 13 条照样补 ----
console.log('\n[6] prefetchExportMedia：不可抓的前 12 条不占名额，第 13 条照样补图');
{
  const { prefetchExportMedia } = await import('../src/export.ts');
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const age = 36 * 3600_000;
  // 前 12 条：6 条负缓存 + 6 条 SKIP_HOSTS 页面，分数故意更高（排序在前 12）。
  const blocked = [];
  for (let i = 0; i < 12; i++) {
    const id = 201 + i;
    const url = i < 6 ? `https://news.test/n${id}` : `https://www.youtube.com/watch?v=news${id}`;
    blocked.push({ id, url });
    exec(
      `INSERT INTO items (id,source_id,url,url_key,title,title_key,summary,fetched_at,published_at,image,topic_only)
       VALUES (?, 's1', ?, ?, ?, ?, '摘要', ?, ?, NULL, 0)`,
      id, url, 'nk' + id, '新闻选题' + id, 'ntk' + id, iso(age), iso(age)
    );
    exec(
      `INSERT INTO scores (item_id,radar,total,verdict,angle,facts,scored_at,axes_json,games_json,against)
       VALUES (?, 'topic', 92, '一句结论', '', '', ?, '[]', NULL, '')`,
      id, iso(age)
    );
    if (i < 6) exec('INSERT OR REPLACE INTO cover_fail (url, at) VALUES (?, ?)', url, nowIso());
  }
  const target = { id: 213, url: 'https://news.test/need-cover-13' };
  exec(
    `INSERT INTO items (id,source_id,url,url_key,title,title_key,summary,fetched_at,published_at,image,topic_only)
     VALUES (?, 's1', ?, ?, ?, ?, '摘要', ?, ?, NULL, 0)`,
    target.id, target.url, 'nk213', '新闻选题213', 'ntk213', iso(age), iso(age)
  );
  exec(
    `INSERT INTO scores (item_id,radar,total,verdict,angle,facts,scored_at,axes_json,games_json,against)
     VALUES (?, 'topic', 80, '一句结论', '', '', ?, '[]', NULL, '')`,
    target.id, iso(age)
  );

  fetchCalls = [];
  mockFetch = async (u) => {
    fetchCalls.push(u);
    if (u === target.url) return new Response('<html><head><meta property="og:image" content="/img/target.jpg"></head></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    if (u === 'https://news.test/img/target.jpg') return new Response(Buffer.from([5, 5, 5]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    throw new Error('unexpected fetch: ' + u);
  };

  const total = await prefetchExportMedia();
  const row = q('SELECT path FROM covers WHERE url = ?', target.url)[0];
  check('只抓了第 13 条（页面 + 图 = 2 次）', fetchCalls.length === 2 && fetchCalls[0] === target.url && fetchCalls[1] === 'https://news.test/img/target.jpg', JSON.stringify(fetchCalls));
  check('第 13 条补上了封面并写入 covers 表', !!row?.path && existsSync(join(work, 'public', row.path)));
  check('前 12 条一条都没被请求', !blocked.some((b) => fetchCalls.some((u) => u.includes('n' + b.id))), JSON.stringify(fetchCalls));
  check('返回值含这条新闻封面（1）', total === 1, 'total=' + total);
}


// ---- [7] 跨两轮冷启动：保留 DB、换空工作目录、恢复已发布封面 ----
console.log('\n[7] 跨两轮冷启动：同 DB、空工作目录 → 恢复已发布封面，旧图不重抓、新图继续补、缺文件重试');
{
  const { restorePublishedCovers } = await import('../src/covers.ts');
  const old1 = 'https://news.test/two/old1';
  const old2 = 'https://news.test/two/old2';
  const new1 = 'https://news.test/two/new1';
  const outside = join(work, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.jpg'), Buffer.from([6, 6, 6, 6]));

  // —— 第 1 轮：空工作目录（DB 已由上面的用例建好，继续沿用）——
  const round1 = join(work, 'round1');
  mkdirSync(round1, { recursive: true });
  process.chdir(round1);
  mockFetch = async (u) => {
    fetchCalls.push(u);
    for (const [page, img, bytes] of [[old1, 'https://img.test/old1.jpg', [1, 1, 1]], [old2, 'https://img.test/old2.jpg', [2, 2, 2]]]) {
      if (u === page) return new Response(`<meta property="og:image" content="${img}">`, { status: 200, headers: { 'content-type': 'text/html' } });
      if (u === img) return new Response(Buffer.from(bytes), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    throw new Error('unexpected fetch: ' + u);
  };
  fetchCalls = [];
  const e1 = [{ url: old1 }, { url: old2 }];
  const n1 = await fillMissingCovers(e1, { max: 2, concurrency: 2 });
  check('第 1 轮两张新图都补上并落盘', n1 === 2 && e1.every((e) => e.image && existsSync(join(round1, 'public', e.image))), 'n1=' + n1);
  const rel1 = e1[0].image.replace(/^data\/covers\//, '');
  const rel2 = e1[1].image.replace(/^data\/covers\//, '');

  // —— 模拟 gh-pages 发布：把第 1 轮的封面拷到「已发布」目录，并掺入不该恢复的产物 ——
  const published = join(work, 'published');
  mkdirSync(join(published, 'data'), { recursive: true });
  cpSync(join(round1, 'public', 'data', 'covers'), join(published, 'data', 'covers'), { recursive: true });
  const pubCovers = join(published, 'data', 'covers');
  writeFileSync(join(pubCovers, 'topic-3.json'), '{"not":"a cover"}');
  writeFileSync(join(pubCovers, 'index.html'), '<html></html>');
  writeFileSync(join(pubCovers, 'evil.jpg'), Buffer.from([1]));
  writeFileSync(join(pubCovers, '0123456789abcdeg.png'), Buffer.from([1]));   // 非 hex 的名字
  symlinkSync(join(outside, 'secret.jpg'), join(pubCovers, 'ffffffffffffffff.jpg'));  // 合规名字的软链
  symlinkSync(pubCovers, join(work, 'published-link'));                              // 源目录本身是软链

  // —— 第 2 轮：全新空工作目录（DB 还是同一个 radar.db）——
  const round2 = join(work, 'round2');
  mkdirSync(round2, { recursive: true });
  process.chdir(round2);
  const r2 = restorePublishedCovers(pubCovers, 'public/data/covers');
  check('只复制 2 张已发布封面，其余产物/坏名字跳过', r2.copied === 2 && r2.skipped >= 5, JSON.stringify(r2));
  check('旧图文件恢复到了新工作目录', existsSync(join(round2, 'public/data/covers', rel1)) && existsSync(join(round2, 'public/data/covers', rel2)));
  check('JSON / HTML 等其它产物不恢复', !existsSync(join(round2, 'public/data/covers/topic-3.json')) && !existsSync(join(round2, 'public/data/covers/index.html')));
  check('软链不复制（合规名字的 ffff… 也不落盘）', !existsSync(join(round2, 'public/data/covers/ffffffffffffffff.jpg')));
  check('坏名字（非 16 位 hex）不复制', !existsSync(join(round2, 'public/data/covers/0123456789abcdeg.png')) && !existsSync(join(round2, 'public/data/covers/evil.jpg')));
  const viaLink = restorePublishedCovers(join(work, 'published-link'), join(work, 'via-link-dest'));
  check('源目录本身是软链则拒绝恢复', viaLink.copied === 0 && !existsSync(join(work, 'via-link-dest')));
  const missingSrc = restorePublishedCovers(join(work, 'no-such-gh-pages'), join(work, 'missing-src-dest'));
  check('源目录不存在时安全降级（0，不抛错）', missingSrc.copied === 0 && missingSrc.skipped === 0, JSON.stringify(missingSrc));

  // 已有同名文件不覆盖
  const keepDir = join(work, 'keep-dest');
  mkdirSync(keepDir, { recursive: true });
  writeFileSync(join(keepDir, rel2), 'KEEP');
  const rKeep = restorePublishedCovers(pubCovers, keepDir);
  check('已存在同名文件不覆盖', readFileSync(join(keepDir, rel2), 'utf8') === 'KEEP' && rKeep.copied === 1, JSON.stringify(rKeep));

  // —— 第 2 轮预取：old2 的图已经恢复 → 绝不再请求；old1 的文件真缺 → 重试；new1 是新图 → 继续补 ——
  rmSync(join(round2, 'public/data/covers', rel1));
  fetchCalls = [];
  mockFetch = async (u) => {
    fetchCalls.push(u);
    if (u === old1) return new Response('<meta property="og:image" content="https://img.test/old1.jpg">', { status: 200, headers: { 'content-type': 'text/html' } });
    if (u === 'https://img.test/old1.jpg') return new Response(Buffer.from([1, 1, 1]), { status: 200, headers: { 'content-type': 'image/png' } });
    if (u === new1) return new Response('<meta property="og:image" content="https://img.test/new1.jpg">', { status: 200, headers: { 'content-type': 'text/html' } });
    if (u === 'https://img.test/new1.jpg') return new Response(Buffer.from([3, 3, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    throw new Error('unexpected fetch: ' + u);
  };
  const e2 = [{ url: old1 }, { url: old2 }, { url: new1 }];
  const n2 = await fillMissingCovers(e2, { max: 12, concurrency: 2 });
  check('已恢复的 old2 一次都没重抓', !fetchCalls.some((u) => u.includes('two/old2') || u.includes('img.test/old2')), JSON.stringify(fetchCalls));
  check('old2 仍贴上本地已恢复的图', e2[1].image === 'data/covers/' + rel2 && e2[1].image === e1[1].image, String(e2[1].image));
  check('old1 文件真缺 → 重新请求并补回', e2[0].image === 'data/covers/' + rel1 && fetchCalls.filter((u) => u.includes('two/old1')).length === 1, JSON.stringify(fetchCalls));
  check('new1 新图继续补上', !!e2[2].image && existsSync(join(round2, 'public', e2[2].image)), String(e2[2].image));
  check('本轮只抓了 old1 与 new1（各页面+图），共 4 次请求', fetchCalls.length === 4, JSON.stringify(fetchCalls));
  process.chdir(work);
}

rmSync(work, { recursive: true, force: true });
console.log('\n' + passed + ' 通过 / ' + failed + ' 失败');
process.exit(failed ? 1 : 0);
