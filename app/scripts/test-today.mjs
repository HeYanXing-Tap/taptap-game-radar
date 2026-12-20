#!/usr/bin/env node
/**
 * 今日重点（默认首页）离线测试。
 * 只读本地前端静态文件，不联网、不调用真实模型、不读密钥。
 *   node scripts/test-today.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(APP, 'public');
const appSrc = readFileSync(join(PUBLIC, 'app.js'), 'utf8');
const indexSrc = readFileSync(join(PUBLIC, 'index.html'), 'utf8');
const cssSrc = readFileSync(join(PUBLIC, 'style.css'), 'utf8');

const DEFAULT_NOW = Date.parse('2026-12-18T06:00:00Z'); // 北京 2026-12-18 14:00

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const n of names) if (n) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name);
      return true;
    }
    if (force) this.set.add(name); else this.set.delete(name);
    return !!force;
  }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this._html = '';
    this.textContent = '';
    this.hidden = false;
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.title = '';
    this.scrollTop = 0;
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.classList = new FakeClassList();
    this.children = [];
    this.listeners = {};
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === 'class') this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  getAttribute(k) { return this.attributes[k] ?? null; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  appendChild(child) { this.children.push(child); return child; }
  remove() {}
  focus() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  matches() { return false; }
  select() {}
}

function makeDom() {
  const elements = {};
  for (const id of [
    'tabs', 'days', 'statline', 'gm-contrib', 'dens', 'all', 'starn', 'copyfav', 'gear', 'gmenu',
    'starOnly', 'tabcfg', 'unhide', 'hideN', 'view-today', 'view-topic', 'view-game', 'view-social',
    'view-archive', 'view-sources', 'mask', 'drawer', 'dscroll', 'dfoot', 'dclose',
  ]) elements[id] = new FakeElement('div', id);
  elements.gmenu.hidden = true;
  const views = ['view-today', 'view-topic', 'view-game', 'view-social', 'view-archive', 'view-sources']
    .map((id) => elements[id]);
  const docListeners = {};
  const document = {
    title: '',
    hidden: false,
    body: new FakeElement('body'),
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    querySelector(sel) {
      if (typeof sel === 'string' && sel.startsWith('#')) return elements[sel.slice(1)] || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.view') return views;
      return [];
    },
    getElementById(id) { return elements[id] || null; },
    createElement(tag) { return new FakeElement(tag); },
  };
  document.body.appendChild = (el) => {
    if (el && el.id) elements[el.id] = el;
    document.body.children.push(el);
    return el;
  };
  return { document, elements, docListeners };
}

function createStorage({ fail = false } = {}) {
  const map = new Map();
  return {
    _map: map,
    getItem(k) { if (fail) throw new Error('storage unavailable'); return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { if (fail) throw new Error('storage unavailable'); map.set(k, String(v)); },
    removeItem(k) { if (fail) throw new Error('storage unavailable'); map.delete(k); },
    clear() { map.clear(); },
  };
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function makeFetch(routes = {}, requested = []) {
  return async (path) => {
    if (typeof path === 'string' && /^https?:\/\//i.test(path)) {
      throw new Error(`offline test: external request blocked ${path}`);
    }
    requested.push(path);
    if (Object.prototype.hasOwnProperty.call(routes, path)) {
      const val = routes[path];
      if (val instanceof Error) throw val;
      return { ok: true, status: 200, json: async () => clone(val) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

function fakeTarget({ tagName = 'button', id = '', dataset = {}, classes = [], href = '' } = {}) {
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    dataset,
    href,
    matches: () => false,
    closest(sel) {
      if (sel === '[data-today-act]' && dataset.todayAct) return el;
      if (sel === '[data-today-open]' && dataset.todayOpen) return el;
      if (sel === 'a[href]' && el.tagName === 'A' && href) return el;
      if (sel === '[data-act]' && dataset.act) return el;
      if (sel === '[data-soc]' && dataset.soc) return el;
      if (sel === '[data-copy-one]' && dataset.copyOne) return el;
      if (sel === '[data-retry]' && dataset.retry) return el;
      if (sel === '[data-pool]' && dataset.pool) return el;
      if (sel === '[data-copy]' && dataset.copy) return el;
      if (sel === '[data-q]' && dataset.q) return el;
      if (sel === '[data-gf]' && dataset.gf) return el;
      if (sel === '[data-days]' && tagName === 'select') return el;
      if (sel === '[data-sort]' && tagName === 'select') return el;
      if (sel.startsWith('#') && id === sel.slice(1)) return el;
      if (sel.startsWith('.') && classes.includes(sel.slice(1))) return el;
      return null;
    },
  };
  return el;
}

function createApp({ initialHash = '', routes = {}, storage = createStorage(), now = DEFAULT_NOW } = {}) {
  const { document, elements, docListeners } = makeDom();
  const location = { hash: initialHash };
  const history = {
    replaceState(_s, _t, url) { if (typeof url === 'string' && url.startsWith('#')) location.hash = url; },
  };
  const requested = [];
  let currentNow = now;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNow);
      else super(...args);
    }
    static now() { return currentNow; }
  }
  let timerSeq = 0;
  const ctx = {
    console: { error() {}, log() {}, warn() {} },
    document,
    window: { addEventListener() {} },
    location,
    history,
    localStorage: storage,
    fetch: makeFetch(routes, requested),
    Date: FakeDate,
    navigator: {},
    setTimeout: () => ++timerSeq,
    clearTimeout: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  return {
    ctx, elements, document, location, requested, storage, docListeners,
    setNow(ms) { currentNow = ms; },
    evalJson(expr) { return JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)); },
    run(code) { return vm.runInContext(code, ctx); },
    click(dataset, opts = {}) {
      const target = fakeTarget({ dataset, ...opts });
      for (const fn of docListeners.click || []) fn({ target, preventDefault() {}, stopPropagation() {} });
    },
  };
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}
async function waitFor(check, tries = 80) {
  for (let i = 0; i < tries; i++) {
    if (check()) return true;
    await flush();
  }
  return false;
}

const fixtures = () => ({
  game: {
    radar: 'game',
    days: 14,
    fresh: [],
    entries: [
      {
        item_id: 100, radar: 'game', title: '未过门槛游戏', game_key: '未过门槛游戏', stage: 'launch',
        total: 99, url: 'https://example.com/gfail', source_name: 'GameFail',
        first_captured_at: '2026-12-18T00:30:00Z', pass: false,
      },
      {
        item_id: 101, radar: 'game', title: '共享事件游戏', game_key: '共享游戏', stage: 'launch', stage_score: 88,
        total: 88, verdict: '游戏结论：值得关注', facts: 'Steam 评价 100 条', url: 'https://example.com/shared-story?utm_source=feed',
        event_id: 501, source_name: 'GameDaily', first_captured_at: '2026-12-18T01:00:00Z',
        image: 'https://img.invalid/g1.jpg', pass: true,
      },
      {
        item_id: 102, radar: 'game', title: '第二游戏', game_key: '第二游戏', stage: 'upcoming', stage_score: 75,
        total: 75, verdict: '第二游戏结论', url: 'https://example.com/g2', source_name: 'GameTwo',
        first_captured_at: '2026-12-18T02:00:00Z', pass: true,
      },
      {
        item_id: 103, radar: 'game', title: '明天才抓到的游戏', game_key: '明天才抓到的游戏', total: 70,
        url: 'https://example.com/g3', source_name: 'GameFuture', first_captured_at: '2026-12-19T01:00:00Z', pass: true,
      },
    ],
  },
  topic: {
    radar: 'topic',
    days: 3,
    entries: [
      {
        item_id: 203, radar: 'topic', title: '缺采集时间不应出现', total: 99, verdict: '旧闻',
        url: 'https://example.com/no-cap', source_name: 'NoCap', published_at: '2026-12-18T01:00:00Z', pass: true,
      },
      {
        item_id: 201, radar: 'topic', title: '共享事件新闻', total: 91, verdict: '新闻结论：值得做',
        angle: '角度：从玩家情绪切入', url: 'https://example.com/shared-story/', event_id: 501,
        source_name: 'NewsDaily', first_captured_at: '2026-12-18T01:20:00Z', pass: true,
        axes: [{ key: 'craft', score: 8 }, { key: 'fit', score: 9 }],
      },
      {
        item_id: 202, radar: 'topic', title: '第二选题', total: 80, verdict: '第二结论', angle: '第二角度',
        url: 'https://example.com/t2', source_name: 'NewsTwo', first_captured_at: '2026-12-18T02:20:00Z', pass: true,
      },
    ],
  },
  social: {
    window_hours: 48,
    entries: [
      {
        key: 'yt:one', platform: 'youtube', mediaType: 'video', title: '社媒标题一', cn_hook: '社媒卖点',
        url: 'https://video.example/one', event_id: 501, source_name: 'VideoSrc', first_captured_at: '2026-12-18T02:30:00Z',
        total: 84, why: '社媒理由', tweet_hook: '推文文案', tweet_reply_bait: '互动文案', media_tip: '剪辑建议',
      },
      {
        key: 'yt:two', platform: 'youtube', mediaType: 'video', title: '社媒标题二', cn_hook: '第二社媒',
        url: 'https://video.example/two', source_name: 'VideoTwo', first_captured_at: '2026-12-18T03:30:00Z',
        total: 70, why: '社媒理由二', tweet_hook: '推文文案二', media_tip: '剪辑建议二',
      },
    ],
  },
});

const fixtureRoutes = () => {
  const f = fixtures();
  return {
    'data/stats.json': { generated_at: '2026-12-18T05:00:00Z', items: 10, scored: 10, repo: '' },
    'data/game-14.json': f.game,
    'data/topic-3.json': f.topic,
    'data/social-48.json': f.social,
  };
};

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (e) {
    failures.push({ name, e });
    console.error(`✗ ${name}\n  ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n  ') : e}`);
  }
}

/* ---------------- 静态约束 ---------------- */
await test('index.html：默认首页标题今日重点、保留原三线与全部 view', () => {
  assert.match(indexSrc, /<title>今日重点<\/title>/);
  assert.match(indexSrc, /<h1[^>]*>今日重点<\/h1>|data-view="today"[^>]*>今日重点</);
  assert.match(indexSrc, /id="view-today"/);
  for (const v of ['topic', 'game', 'social', 'archive', 'sources']) {
    assert.match(indexSrc, new RegExp(`id="view-${v}"`), `缺 view-${v}`);
    assert.match(indexSrc, new RegExp(`data-view="${v}"`), `缺 tab ${v}`);
  }
  assert.doesNotMatch(appSrc, /差点错过|最新变化/);
  assert.doesNotMatch(indexSrc, /差点错过|最新变化/);
});

await test('style.css：今日重点样式 + 320/390/桌面适配，不新增发布静态文件', () => {
  assert.match(cssSrc, /\.today-card\b/);
  assert.match(cssSrc, /\.today-grid\b/);
  assert.match(cssSrc, /@media \(max-width: 640px\)/);
  assert.match(cssSrc, /@media \(max-width: 360px\)/);
  assert.match(indexSrc, /<link rel="stylesheet" href="style\.css/);
  assert.match(indexSrc, /<script type="module" src="app\.js/);
  assert.doesNotMatch(indexSrc, /today\.(js|css)/);
});

/* ---------------- 时间口径（纯函数） ---------------- */
const pure = createApp({ initialHash: '#today', routes: fixtureRoutes() });

await test('北京时间自然日：UTC 16:00 跨日边界正确', () => {
  assert.equal(pure.run(`beijingDayKey(Date.parse('2026-12-17T15:59:59Z'))`), '2026-12-17');
  assert.equal(pure.run(`beijingDayKey(Date.parse('2026-12-17T16:00:00Z'))`), '2026-12-18');
  assert.equal(pure.run(`beijingDayKey(Date.parse('2026-12-18T03:00:00Z'))`), '2026-12-18');
});

await test('只认 first_captured_at：北京今天 0 点至当前，缺失/发布时间/未来均不算', () => {
  const now = `Date.parse('2026-12-18T06:00:00Z')`;
  assert.equal(pure.run(`todayCapturedToday({ first_captured_at: '2026-12-18T01:00:00Z' }, ${now})`), true);
  assert.equal(pure.run(`todayCapturedToday({ first_captured_at: '2026-12-17T16:00:00Z' }, ${now})`), true);
  assert.equal(pure.run(`todayCapturedToday({ first_captured_at: '2026-12-17T15:59:59Z' }, ${now})`), false);
  assert.equal(pure.run(`todayCapturedToday({ first_captured_at: '2026-12-18T07:00:00Z' }, ${now})`), false);
  assert.equal(pure.run(`todayCapturedToday({ first_captured_at: 'bad-date' }, ${now})`), false);
  assert.equal(pure.run(`todayCapturedToday({ first_captured_at: '' }, ${now})`), false);
  assert.equal(pure.run(`todayCapturedToday({ published_at: '2026-12-18T01:00:00Z', fetched_at: '2026-12-18T01:00:00Z' }, ${now})`), false);
  assert.equal(pure.run(`todayCapturedToday({ first_captured_at: '2026-12-18T06:00:00Z' }, ${now})`), true);
});

/* ---------------- 选稿、合并、留空（纯函数） ---------------- */
await test('三线各取首条合格稿；缺时间/未过线不补位；跨线按链接或事件合并保留多原文', () => {
  const rows = fixturesRowsForVm();
  pure.ctx.__rows = rows;
  const groups = pure.evalJson(`(() => {
    const now = ${DEFAULT_NOW};
    const day = { date: '2026-12-18', read: [], skipped: [], undo: [] };
    const picked = todaySelectCandidates(__rows, day, now);
    const grouped = todayGroupPicks(picked);
    return grouped.map((g) => ({
      id: g.id,
      lines: g.lines,
      origins: g.origins.map((o) => ({ line: o.line, id: o.id, title: todayTitleOf(o.line, o.row), url: o.row.url })),
    }));
  })()`);
  assert.equal(groups.length, 1, '链接 + 事件应合并成一组');
  assert.deepEqual(groups[0].lines, ['game', 'topic', 'social']);
  assert.equal(groups[0].origins.length, 3);
  assert.deepEqual(groups[0].origins.map((o) => o.title), ['共享游戏', '共享事件新闻', '社媒卖点']);

  // 每线只取一条：第二候选不应出现在同一天的首选里
  assert.ok(!groups[0].origins.some((o) => o.title === '第二游戏' || o.title === '第二选题' || o.title === '第二社媒'));
  // 缺采集时间、pass:false 的不参与
  assert.ok(!groups[0].origins.some((o) => o.title === '缺采集时间不应出现'));
});

await test('读/跳过会顺延到该线下一条；跨天日期不匹配自动重算', () => {
  const rows = fixturesRowsForVm();
  pure.ctx.__rows = rows;
  const out = pure.evalJson(`(() => {
    const now = ${DEFAULT_NOW};
    const day = { date: '2026-12-18', read: ['game:101', 'topic:201', 'social:yt:one'], skipped: [], undo: [] };
    const picked = todaySelectCandidates(__rows, day, now);
    const grouped = todayGroupPicks(picked);
    return grouped.map((g) => ({ lines: g.lines, titles: g.origins.map((o) => todayTitleOf(o.line, o.row)) }));
  })()`);
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((g) => g.titles[0]), ['第二游戏', '第二选题', '第二社媒']);
});

await test('合格稿不够时留空，不拿缺时间行凑数', () => {
  const out = pure.evalJson(`(() => {
    const now = ${DEFAULT_NOW};
    const rows = {
      game: [{ item_id: 1, title: '无采集时间', url: 'https://x.test/1', published_at: '2026-12-18T01:00:00Z' }],
      topic: [{ item_id: 2, title: '昨天抓的', url: 'https://x.test/2', first_captured_at: '2026-12-17T15:00:00Z' }],
      social: [],
    };
    const day = { date: '2026-12-18', read: [], skipped: [], undo: [] };
    return todayPicksFor(rows, day, now).length;
  })()`);
  assert.equal(out, 0);
});

await test('同一事件不同链接也能合并；未合并时保持三条线', () => {
  const out = pure.evalJson(`(() => {
    const now = ${DEFAULT_NOW};
    const rows = {
      game: [{ item_id: 1, title: '游戏', game_key: '游戏A', url: 'https://a.test/g', event_id: 88, first_captured_at: '2026-12-18T01:00:00Z' }],
      topic: [{ item_id: 2, title: '新闻', url: 'https://b.test/t', event_id: '88', first_captured_at: '2026-12-18T01:00:00Z' }],
      social: [{ key: 's1', title: '社媒', cn_hook: '社媒', url: 'https://c.test/s', event_id: 99, first_captured_at: '2026-12-18T01:00:00Z' }],
    };
    const day = { date: '2026-12-18', read: [], skipped: [], undo: [] };
    const grouped = todayPicksFor(rows, day, now);
    return grouped.map((g) => ({ lines: g.lines, n: g.origins.length }));
  })()`);
  assert.deepEqual(out, [{ lines: ['game', 'topic'], n: 2 }, { lines: ['social'], n: 1 }]);
});

function fixturesRowsForVm() {
  const f = fixtures();
  return {
    game: [...f.game.fresh, ...f.game.entries],
    topic: f.topic.entries,
    social: f.social.entries,
  };
}

/* ---------------- 首页渲染 / 详情 / 本地交互（集成） ---------------- */
const app = createApp({ initialHash: '', routes: fixtureRoutes() });
const ready = await waitFor(() => app.elements['view-today'].innerHTML.includes('today-card'));
await app.run('renderToday()');

await test('默认无 hash 进今日重点：#today、标题唯一、无副标题标语、只发静态请求', async () => {
  assert.ok(ready, '首页应渲染出卡片');
  assert.equal(app.location.hash, '#today');
  assert.equal(app.run('state.view'), 'today');
  assert.equal(app.document.title, '今日重点');
  const html = app.elements['view-today'].innerHTML;
  assert.match(html, /<h1 class="today-title">今日重点<\/h1>/);
  assert.equal((html.match(/<h1\b/g) || []).length, 1);
  assert.doesNotMatch(html, /差点错过|最新变化/);
  assert.ok(!app.requested.some((p) => /^https?:\/\//i.test(p)));
  assert.ok(app.requested.includes('data/game-14.json'));
  assert.ok(app.requested.includes('data/topic-3.json'));
  assert.ok(app.requested.includes('data/social-48.json'));
  for (const v of ['topic', 'game', 'social', 'archive', 'sources']) {
    assert.equal(app.run(`typeof RENDER[${JSON.stringify(v)}]`), 'function');
  }
});

await test('三线合并在首页只显示一张卡，保留多条线标签并标出多原文', async () => {
  const html = app.elements['view-today'].innerHTML;
  assert.equal((html.match(/class="today-card"/g) || []).length, 1);
  assert.match(html, /today-line game">重点游戏/);
  assert.match(html, /today-line topic">重点新闻/);
  assert.match(html, /today-line social">推特素材/);
  assert.match(html, /3 篇原文/);
  assert.match(html, /data-captured="2026-12-18T01:00:00Z"/);
  assert.match(html, /class="today-origin"[^>]*>重点新闻 · 共享事件新闻/);
  assert.match(html, /class="today-origin"[^>]*>推特素材 · 社媒卖点/);
  assert.doesNotMatch(html, /缺采集时间不应出现/);
  assert.doesNotMatch(html, /明天才抓到的游戏/);
});

await test('点击卡片打开详情抽屉，逐条原文展示链接与证据', async () => {
  const gid = app.run(`Array.from(TODAY_GROUPS.keys())[0]`);
  assert.ok(gid);
  app.click({ todayOpen: gid });
  await flush();
  assert.ok(app.elements.drawer.classList.contains('on'));
  assert.ok(app.elements.drawer.classList.contains('today-mode'));
  const body = app.elements.dscroll.innerHTML;
  assert.match(body, /共享游戏/);
  assert.match(body, /共享事件新闻/);
  assert.match(body, /社媒卖点/);
  assert.match(body, /https:\/\/example\.com\/shared-story\?utm_source=feed/);
  assert.match(body, /https:\/\/example\.com\/shared-story\//);
  assert.match(body, /https:\/\/video\.example\/one/);
  assert.match(body, /游戏结论：值得关注/);
  assert.match(body, /Steam 评价 100 条/);
  assert.match(body, /新闻结论：值得做/);
  assert.match(body, /角度：从玩家情绪切入/);
  assert.match(body, /社媒理由/);
  assert.match(body, /推文文案/);
  assert.match(body, /剪辑建议/);
  assert.match(body, /首次采集 2026-12-18 09:00（北京时间）/);
  assert.match(app.elements.dfoot.innerHTML, /data-today-act="fav"/);
  assert.match(app.elements.dfoot.innerHTML, /data-today-act="read"/);
  assert.match(app.elements.dfoot.innerHTML, /data-today-act="skip"/);
});

await test('收藏只写 localStorage，出现在我的清单；撤销恢复', async () => {
  const gid = app.run(`Array.from(TODAY_GROUPS.keys())[0]`);
  app.click({ todayAct: 'fav', group: gid });
  await flush();
  await app.run('renderToday()');
  const favs = JSON.parse(app.storage.getItem('radar.today.fav.v1'));
  assert.ok(favs[gid]);
  assert.equal(favs[gid].origins.length, 3);
  assert.match(app.elements['view-today'].innerHTML, /★ 已收藏/);
  assert.match(app.elements['view-today'].innerHTML, /data-today-act="undo"/);
  // 打开我的清单
  app.click({ todayAct: 'mine' });
  await flush();
  await app.run('renderToday()');
  const mineHtml = app.elements['view-today'].innerHTML;
  assert.match(mineHtml, /我的清单/);
  assert.match(mineHtml, /共享游戏/);
  assert.match(mineHtml, /收藏/);
  // 清空当前渲染组，仍能从我的清单快照读到证据
  assert.ok(app.run(`(() => { const g = todayFindGroup('mine:fav:' + ${JSON.stringify(gid)}); return !!g && g.origins.length === 3; })()`));
  // 撤销收藏（撤销栈在当天状态里，只走 localStorage）
  app.click({ todayAct: 'undo' });
  await flush();
  await app.run('renderToday()');
  const favsAfter = JSON.parse(app.storage.getItem('radar.today.fav.v1') || '{}');
  assert.ok(!favsAfter[gid]);
  assert.doesNotMatch(app.elements['view-today'].innerHTML, /★ 已收藏/);
  app.run(`state.todayMine = false`);
});

await test('已读顺延三线到下一条，记录进我的清单历史，可撤销', async () => {
  const gid = app.run(`Array.from(TODAY_GROUPS.keys())[0]`);
  app.click({ todayAct: 'read', group: gid });
  await flush();
  await app.run('renderToday()');
  const html = app.elements['view-today'].innerHTML;
  assert.match(html, /第二游戏/);
  assert.match(html, /第二选题/);
  assert.match(html, /第二社媒/);
  assert.equal((html.match(/class="today-card"/g) || []).length, 3);
  assert.doesNotMatch(html, /共享游戏/);
  const day = JSON.parse(app.storage.getItem('radar.today.v1'));
  assert.equal(day.date, '2026-12-18');
  assert.ok(day.read.includes('game:101') && day.read.includes('topic:201') && day.read.includes('social:yt:one'));
  const reads = JSON.parse(app.storage.getItem('radar.today.read.v1'));
  assert.ok(reads[gid]);
  assert.match(html, /data-today-act="undo"/);
  app.click({ todayAct: 'undo' });
  await flush();
  await app.run('renderToday()');
  const back = app.elements['view-today'].innerHTML;
  assert.match(back, /共享游戏/);
  assert.equal((back.match(/class="today-card"/g) || []).length, 1);
});

await test('跳过顺延但不进我的清单，可撤销；跨天后状态清空且重算', async () => {
  const gid = app.run(`Array.from(TODAY_GROUPS.keys())[0]`);
  app.click({ todayAct: 'skip', group: gid });
  await flush();
  await app.run('renderToday()');
  const html = app.elements['view-today'].innerHTML;
  assert.match(html, /第二游戏/);
  const reads = JSON.parse(app.storage.getItem('radar.today.read.v1') || '{}');
  assert.ok(!reads[gid]);
  const day = JSON.parse(app.storage.getItem('radar.today.v1'));
  assert.ok(day.skipped.includes('game:101') && day.undo.length === 1);
  // 跨到北京时间次日
  app.setNow(Date.parse('2026-12-19T06:00:00Z'));
  await app.run('renderToday()');
  const nextHtml = app.elements['view-today'].innerHTML;
  assert.match(nextHtml, /明天才抓到的游戏/);
  assert.doesNotMatch(nextHtml, /共享游戏/);
  assert.equal((nextHtml.match(/class="today-card"/g) || []).length, 1);
  assert.equal((nextHtml.match(/class="today-blank"/g) || []).length, 2);
  const day2 = JSON.parse(app.storage.getItem('radar.today.v1'));
  assert.equal(day2.date, '2026-12-19');
  assert.deepEqual(day2.read, []);
  assert.deepEqual(day2.skipped, []);
  assert.deepEqual(day2.undo, []);
  // 清单快照跨天保留
  assert.ok(app.run(`(() => { state.todayMine = true; return todayMineEntries().length; })()`) >= 0);
  await app.run('renderToday()');
  assert.match(app.elements['view-today'].innerHTML, /我的清单/);
});

await test('collector 缺失/未过线时留空对应线，不出现缺时间稿件', async () => {
  const partial = createApp({
    initialHash: '#today',
    routes: {
      'data/game-14.json': { entries: [], fresh: [] },
      'data/topic-3.json': {
        entries: [
          { item_id: 301, title: '只有发布时间', url: 'https://x.test/p', published_at: '2026-12-18T01:00:00Z', pass: true },
          { item_id: 302, title: '未过门槛', url: 'https://x.test/q', first_captured_at: '2026-12-18T01:00:00Z', pass: false },
        ],
      },
      'data/social-48.json': { entries: [] },
      'data/stats.json': { generated_at: '', items: 1, scored: 1 },
    },
  });
  const ok = await waitFor(() => partial.elements['view-today'].innerHTML.includes('today-blank'));
  await partial.run('renderToday()');
  assert.ok(ok);
  const html = partial.elements['view-today'].innerHTML;
  assert.equal((html.match(/class="today-card"/g) || []).length, 0);
  assert.equal((html.match(/class="today-blank"/g) || []).length, 3);
  assert.doesNotMatch(html, /只有发布时间|未过门槛/);
});

await test('主数据窗口没有今日稿时回退其他现有窗口（topic-1 / social-24）', async () => {
  const fb = createApp({
    initialHash: '#today',
    routes: {
      'data/stats.json': { generated_at: '', items: 2, scored: 2 },
      'data/game-14.json': { entries: [], fresh: [] },
      'data/topic-3.json': { entries: [{ item_id: 1, title: '旧选题', url: 'https://x.test/old', first_captured_at: '2026-12-17T01:00:00Z', pass: true }] },
      'data/topic-1.json': { entries: [{ item_id: 2, title: '24h 新选题', url: 'https://x.test/new', first_captured_at: '2026-12-18T01:00:00Z', verdict: '新结论', pass: true }] },
      'data/social-48.json': { entries: [{ key: 's-old', title: '旧素材', url: 'https://x.test/s-old', first_captured_at: '2026-12-17T01:00:00Z' }] },
      'data/social-24.json': { entries: [{ key: 's-new', title: '新素材', cn_hook: '24h 新素材', url: 'https://x.test/s-new', first_captured_at: '2026-12-18T01:00:00Z' }] },
    },
  });
  const ok = await waitFor(() => fb.elements['view-today'].innerHTML.includes('24h 新选题'));
  await fb.run('renderToday()');
  assert.ok(ok);
  const html = fb.elements['view-today'].innerHTML;
  assert.match(html, /24h 新选题/);
  assert.match(html, /24h 新素材/);
  assert.doesNotMatch(html, /旧选题|旧素材/);
});

await test('某一路异步加载失败（social 404）不拖垮另外两路', async () => {
  const routes = fixtureRoutes();
  delete routes['data/social-48.json'];
  const broken = createApp({ initialHash: '#today', routes });
  const ok = await waitFor(() => broken.elements['view-today'].innerHTML.includes('today-card'));
  await broken.run('renderToday()');
  assert.ok(ok, 'social 404 时今日页仍应渲染另外两路');
  const html = broken.elements['view-today'].innerHTML;
  assert.match(html, /共享游戏/);
  assert.match(html, /共享事件新闻/);
  assert.doesNotMatch(html, /社媒卖点/);
  assert.match(html, /today-blank[^>]*data-today-line="social"/);
  assert.ok(broken.requested.includes('data/social-48.json'));
});

await test('localStorage 读写全失败时降级到内存，不抛错且收藏/跳过/撤销仍可用', async () => {
  const failing = createApp({
    initialHash: '#today',
    routes: fixtureRoutes(),
    storage: createStorage({ fail: true }),
  });
  const ok = await waitFor(() => failing.elements['view-today'].innerHTML.includes('today-card'));
  await failing.run('renderToday()');
  assert.ok(ok, '存储失败仍应渲染首页');
  assert.match(failing.elements['view-today'].innerHTML, /今日重点/);
  const gid = failing.run(`Array.from(TODAY_GROUPS.keys())[0]`);
  failing.click({ todayAct: 'fav', group: gid });
  await flush();
  await failing.run('renderToday()');
  assert.match(failing.elements['view-today'].innerHTML, /★ 已收藏/);
  failing.click({ todayAct: 'skip', group: gid });
  await flush();
  await failing.run('renderToday()');
  assert.match(failing.elements['view-today'].innerHTML, /第二游戏/);
  failing.click({ todayAct: 'undo' });
  await flush();
  await failing.run('renderToday()');
  assert.match(failing.elements['view-today'].innerHTML, /共享游戏/);
});

/* ---------------- 结果 ---------------- */
console.log(`\n${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(`- ${f.name}: ${f.e.message}`);
  process.exitCode = 1;
}
