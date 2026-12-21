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
      if ((sel === '[data-today-tab]' || sel === '.today-tab[data-today-tab]') && dataset.todayTab) return el;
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
  assert.equal(groups.length, 4, '三线候选各自成组：G1 合并 + 3 条第二候选');
  assert.deepEqual(groups[0].lines, ['game', 'topic', 'social']);
  assert.equal(groups[0].origins.length, 3);
  assert.deepEqual(groups[0].origins.map((o) => o.title), ['共享游戏', '共享事件新闻', '社媒卖点']);

  // 现在每线最多取 3 条：第二候选应在后面的组里，而不是被丢掉
  const rest = groups.slice(1).map((g) => g.origins[0].title);
  assert.deepEqual(rest, ['第二游戏', '第二选题', '第二社媒']);
  assert.ok(!groups[0].origins.some((o) => o.title === '第二游戏'));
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

await test('3×3：每线最多 3 条、合计最多 9；跨榜折叠后空位由本线下一条补上', () => {
  const out = pure.evalJson(`(() => {
    const now = ${DEFAULT_NOW};
    const mk = (line, i, extra = {}) => line === 'game'
      ? { item_id: i, title: '游戏' + i, game_key: '游戏' + i, url: 'https://g.test/' + i, first_captured_at: '2026-12-18T01:00:00Z', pass: true, total: 80, ...extra }
      : line === 'topic'
        ? { item_id: i, title: '新闻' + i, url: 'https://t.test/' + i, first_captured_at: '2026-12-18T01:00:00Z', pass: true, total: 80, ...extra }
        : { key: 's' + i, cn_hook: '素材' + i, title: '素材' + i, url: 'https://s.test/' + i, first_captured_at: '2026-12-18T01:00:00Z', ...extra };
    const rows = { game: [1,2,3,4].map((i) => mk('game', i)), topic: [11,12,13,14].map((i) => mk('topic', i)), social: [21,22,23,24].map((i) => mk('social', i)) };
    const day = { date: '2026-12-18', read: [], skipped: [], undo: [] };
    const board = todayBoardFor(rows, day, now);
    // 1) 一条跨榜共用：topic 第 2 条与 game 第 1 条同链接
    const rows2 = JSON.parse(JSON.stringify(rows));
    rows2.topic[1] = { ...rows2.topic[1], url: rows2.game[0].url };
    const b2 = todayBoardFor(rows2, day, now);
    return {
      total: board.groups.length,
      per: Object.fromEntries(Object.entries(board.byLine).map(([k, v]) => [k, v.length])),
      // 2) all 视图：topic 首条折叠 → 应仍能补满 3 条
      foldPer: Object.fromEntries(Object.entries(b2.byLine).map(([k, v]) => [k, v.length])),
      foldIds: b2.byLine.game.map((g) => g.id),
      dupInBoard: (() => { const ids = board.groups.map((g) => g.id); return ids.length !== new Set(ids).size; })(),
    };
  })()`);
  assert.equal(out.total, 9);
  assert.deepEqual(out.per, { game: 3, topic: 3, social: 3 });
  assert.deepEqual(out.foldPer, { game: 3, topic: 3, social: 3 }, '被折叠的线要顺延补满 3 条');
  assert.equal(out.dupInBoard, false, '同一 group 在所有列里只出现一次');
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

await test('全部视图：三列各最多 3 条，跨榜折叠只显示一张，原线空位用下一条补上', async () => {
  const html = app.elements['view-today'].innerHTML;
  assert.equal((html.match(/class="today-card"/g) || []).length, 4, 'G1 折叠 + 第二游戏 + 第二选题 + 第二社媒');
  assert.equal((html.match(/class="today-col /g) || []).length, 3);
  assert.match(html, /today-col game/);
  assert.match(html, /today-col topic/);
  assert.match(html, /today-col social/);
  assert.match(html, /data-captured="2026-12-18T01:00:00Z"/);
  // 标题 + 有效事实 + 分数 + 原文 + 收藏都在卡上
  assert.match(html, /游戏结论：值得关注/);
  assert.match(html, /today-score">88</);
  assert.match(html, /class="today-orig-link"[^>]*href="https:\/\/example\.com\/shared-story\?utm_source=feed"[^>]*>原文 ↗</);
  assert.match(html, /class="today-star"/);
  assert.doesNotMatch(html, /缺采集时间不应出现/);
  assert.doesNotMatch(html, /明天才抓到的游戏/);
  // 全部视图中：G1 只出现一次（在游戏列），所以新闻列直排第二选题
  assert.equal(html.split('data-today-open="game:101|topic:201|social:yt:one"').length - 1, 1);
  assert.doesNotMatch(html, /共享事件新闻/, '折叠后的新闻同一题不再重复展示标题');
  assert.doesNotMatch(html, /社媒卖点/);
});

await test('分线切换：新闻/素材各自的前三条（含与其它线共用的那道）', async () => {
  app.click({ todayTab: 'topic' });
  await flush();
  await app.run('renderToday()');
  let html = app.elements['view-today'].innerHTML;
  assert.match(html, /today-grid single/);
  assert.equal((html.match(/class="today-col /g) || []).length, 1);
  assert.match(html, /共享事件新闻/);
  assert.match(html, /第二选题/);
  assert.doesNotMatch(html, /第二游戏/);
  app.click({ todayTab: 'social' });
  await flush();
  await app.run('renderToday()');
  html = app.elements['view-today'].innerHTML;
  assert.match(html, /社媒卖点/);
  assert.match(html, /第二社媒/);
  assert.doesNotMatch(html, /第二选题/);
  app.click({ todayTab: 'all' });
  await flush();
  await app.run('renderToday()');
  assert.equal((app.elements['view-today'].innerHTML.match(/class="today-card"/g) || []).length, 4);
});

await test('今日卡片上图下文：有图用 16:9 懒加载封面，无图用文字封面；分数在封面左上；三条同构', async () => {
  const out = pure.evalJson(`(() => {
    const now = ${DEFAULT_NOW};
    const row = (i) => ({ item_id: i, title: '图' + i, game_key: '图' + i, url: 'https://g.test/' + i, source_name: '来源' + i, first_captured_at: '2026-12-18T01:00:00Z', pass: true, total: 88 - i, image: 'https://img.test/' + i + '.jpg', verdict: '事实' + i });
    const rows = { game: [row(1), row(2), { ...row(3), image: '' }], topic: [], social: [] };
    const day = { date: '2026-12-18', read: [], skipped: [], undo: [] };
    const board = todayBoardFor(rows, day, now);
    return board.byLine.game.map((g) => todayCardHtml(g, { line: 'game' }));
  })()`);
  assert.equal(out.length, 3);
  for (let i = 0; i < out.length; i++) {
    const n = i + 1;
    assert.match(out[i], /today-cover/, '有封面区');
    assert.match(out[i], new RegExp('today-card-title">图' + n + '<'), '标题');
    assert.match(out[i], new RegExp('today-fact">事实' + n + '</p>'), '有效摘要');
    assert.match(out[i], new RegExp('today-score">' + (87 - i) + '<'), '分数');
    assert.match(out[i], new RegExp('today-foot-src">来源' + n + '<'), '来源');
    assert.ok(out[i].includes('today-orig-link') && out[i].includes('href="https://g.test/' + n + '"'), '原文链接');
    assert.ok(out[i].includes('data-today-act="fav"'), '收藏');
    assert.ok(out[i].includes('today-card-foot'));
    assert.ok(/today-cover[\s\S]*today-score[\s\S]*today-body[\s\S]*today-card-title/.test(out[i]), '分数在封面左上、正文跟在封面之后');
  }
  // 前两条有图：16:9 懒加载、不带 referrer
  for (let i = 0; i < 2; i++) {
    assert.ok(out[i].includes('<img src="https://img.test/' + (i + 1) + '.jpg"'), '有图就出图');
    assert.ok(out[i].includes('loading="lazy"') && out[i].includes('referrerpolicy="no-referrer"'));
    assert.ok(!/today-cover tc-text/.test(out[i]), '有图不加文字封面 class');
  }
  // 第 3 条无图：来源 + 标题文字封面，不出 img、不出背景图
  assert.ok(out[2].includes('today-cover tc-text'));
  assert.ok(!/<img/.test(out[2]));
  assert.ok(out[2].includes('tc-fb"><span class="tc-src">来源3</span><span class="tc-title">图3</span>'));
  // 三条结构完全一致：首条没有多出的包裹层 / class（没有首条专属分支）
  const norm = (h, n, sc) => h.replace(/<img [^>]*\/>\s*/g, '').replace(/\n[ \t]+\n/g, '\n').replace(new RegExp('图' + n, 'g'), '图X').replace(new RegExp('事实' + n, 'g'), '事实X').replace(new RegExp('来源' + n, 'g'), '来源X').replace(new RegExp('game:' + n, 'g'), 'game:X').replace(new RegExp('g\\.test/' + n, 'g'), 'g.test/N').replace(new RegExp('img\\.test/' + n, 'g'), 'img.test/N').replace(new RegExp('>' + sc + '<', 'g'), '>NN<');
  assert.equal(norm(out[0], 1, 87), norm(out[1], 2, 86));
  const third = norm(out[2], 3, 85).replace('today-cover tc-text', 'today-cover');
  assert.equal(norm(out[1], 2, 86), third, '无图版只多一个 tc-text class，其余同构');
  assert.ok(out[0].includes('image') === false, '卡片 HTML 不重复携带 image 字段名');
  assert.ok(/today-cover/.test(cssSrc) && /aspect-ratio:\s*16\s*\/\s*9/.test(cssSrc), 'CSS 有 16:9 封面');
  assert.ok(!/today-thumb/.test(cssSrc), 'CSS 不留旧的 today-thumb 规则');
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


/* 真实事件分发：按 DOM 树（元素 + 祖先 + closest 语义）触发 document 上的 click 监听。 */
function domChain(tag, dataset = {}, classes = [], parent = null, href = '') {
  const el = { tagName: tag.toUpperCase(), dataset, classes, href, parent };
  el.matches = (sel) => {
    if (sel === '.today-tab[data-today-tab]') return classes.includes('today-tab') && !!dataset.todayTab;
    if (sel === '[data-today-tab]') return !!dataset.todayTab;
    if (sel === '[data-today-act]') return !!dataset.todayAct;
    if (sel === '[data-today-open]') return !!dataset.todayOpen;
    if (sel === 'a[href]') return el.tagName === 'A' && !!href;
    return false;
  };
  el.closest = (sel) => { let n = el; while (n) { if (n.matches && n.matches(sel)) return n; n = n.parent || null; } return null; };
  return el;
}
function dispatchDomClick(a, target) {
  for (const fn of a.docListeners.click || []) fn({ target, preventDefault() {}, stopPropagation() {} });
}

await test('真实事件分发：点卡片正文不被 .today-grid[data-today-tab] 劫持；详情含图、星标/原文/分线各自独立', async () => {
  const a = createApp({ initialHash: '#today', routes: fixtureRoutes() });
  assert.ok(await waitFor(() => a.elements['view-today'].innerHTML.includes('today-card')));
  await a.run('renderToday()');
  const gid = a.run(`Array.from(TODAY_GROUPS.keys()).find(k => k.includes('game:101'))`) || a.run('Array.from(TODAY_GROUPS.keys())[0]');
  assert.ok(gid);
  const grid = domChain('div', { todayTab: 'all' }, ['today-grid']);
  const article = domChain('article', { todayOpen: gid, todayLines: 'game' }, ['today-card'], grid);
  const title = domChain('h3', {}, ['today-card-title'], article);
  const tabBefore = a.run('state.todayTab');

  // 1) 点标题正文：应打开详情（修复前会命中 grid 的 data-today-tab=all 并提前 return）
  dispatchDomClick(a, title);
  await flush();
  assert.equal(a.run('state.todayTab'), tabBefore, '点正文不应切分线');
  assert.ok(a.elements.drawer.classList.contains('on'), '点卡片正文应打开详情');
  assert.ok(a.elements.drawer.classList.contains('today-mode'));
  assert.ok(await waitFor(() => /<img/.test(a.elements.dscroll.innerHTML) && a.elements.dscroll.innerHTML.includes('img.invalid/g1.jpg')), '详情里有图时展示图片');
  assert.match(a.elements.dscroll.innerHTML, /游戏结论：值得关注/);
  a.run('closeDrawer()');

  // 2) 点星标：只收藏，不再被 tab 分支拦截
  const star = domChain('button', { todayAct: 'fav', group: gid }, ['today-star'], article);
  dispatchDomClick(a, star);
  await flush();
  const favs = JSON.parse(a.storage.getItem('radar.today.fav.v1') || '{}');
  assert.ok(favs[gid], '星标应写入收藏');
  assert.ok(!a.elements.drawer.classList.contains('on'), '收藏不打开详情');
  assert.match(a.elements['view-today'].innerHTML, /class="today-star on"/);

  // 3) 点原文：不打开详情、不切分线（应由浏览器导航）
  const link = domChain('a', {}, ['today-orig-link'], article, 'https://example.com/shared-story?utm_source=feed');
  const linkText = domChain('span', {}, [], link);
  dispatchDomClick(a, linkText);
  await flush();
  assert.ok(!a.elements.drawer.classList.contains('on'), '原文链接不应打开详情');
  assert.equal(a.run('state.todayTab'), tabBefore);

  // 4) 分线按钮：真正带 .today-tab 的按钮点击才切分线
  const tab = domChain('button', { todayTab: 'topic' }, ['today-tab']);
  dispatchDomClick(a, tab);
  await flush();
  assert.equal(a.run('state.todayTab'), 'topic');
  await a.run('renderToday()');
  assert.match(a.elements['view-today'].innerHTML, /today-grid single/);
  assert.equal((a.elements['view-today'].innerHTML.match(/class="today-col /g) || []).length, 1);
  assert.match(a.elements['view-today'].innerHTML, /today-col topic/);
});

await test('收藏只写 localStorage，出现在我的清单；撤销恢复', async () => {
  const gid = app.run(`Array.from(TODAY_GROUPS.keys())[0]`);
  app.click({ todayAct: 'fav', group: gid });
  await flush();
  await app.run('renderToday()');
  const favs = JSON.parse(app.storage.getItem('radar.today.fav.v1'));
  assert.ok(favs[gid]);
  assert.equal(favs[gid].origins.length, 3);
  assert.match(app.elements['view-today'].innerHTML, /class="today-star on"/);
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
  assert.doesNotMatch(app.elements['view-today'].innerHTML, /class="today-star on"/);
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
  assert.equal((back.match(/class="today-card"/g) || []).length, 4);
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
  assert.doesNotMatch(nextHtml, /class="today-blank"/);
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
  const ok = await waitFor(() => partial.elements['view-today'].innerHTML.includes('today-empty'));
  await partial.run('renderToday()');
  assert.ok(ok);
  const html = partial.elements['view-today'].innerHTML;
  assert.equal((html.match(/class="today-card"/g) || []).length, 0);
  assert.equal((html.match(/class="today-empty"/g) || []).length, 1, '没料就明说，不凑数也不画空卡');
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
  assert.match(html, /第二选题/);
  assert.doesNotMatch(html, /today-col social/);
  assert.doesNotMatch(html, /社媒卖点/);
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
  assert.match(failing.elements['view-today'].innerHTML, /class="today-star on"/);
  failing.click({ todayAct: 'skip', group: gid });
  await flush();
  await failing.run('renderToday()');
  assert.match(failing.elements['view-today'].innerHTML, /第二游戏/);
  failing.click({ todayAct: 'undo' });
  await flush();
  await failing.run('renderToday()');
  assert.match(failing.elements['view-today'].innerHTML, /共享游戏/);
});


await test('有效事实：素材带真实播放量与平台；游戏带发售状态；复述标题的摘要不用', async () => {
  const a = createApp({ initialHash: '', routes: {} });
  const f1 = a.run(`todayFactOf('social', { title: '某游戏新预告', cn_hook: '某游戏新预告', platform: 'bilibili', plays: 20182, why: '某游戏新预告' })`);
  assert.match(f1, /B站/);
  assert.match(f1, /2\.0 万/);
  assert.ok(!/^某游戏新预告/.test(f1));
  const f2 = a.run(`todayFactOf('game', { game_key: '某游戏', title: '某游戏公布', verdict: '玩家期待已久', stage_label: '尚未发售' })`);
  assert.match(f2, /尚未发售/);
  const f3 = a.run(`todayFactOf('topic', { title: '《某游戏》公布', verdict: '《某游戏》公布', summary: '官方同时放出了实机演示和发售窗口' })`);
  assert.match(f3, /实机演示/);
  const f4 = a.run(`todayFactOf('social', { title: '某游戏新预告', platform: 'youtube', plays: 3200, why: '预告片里的变身画面' })`);
  assert.match(f4, /YouTube/);
  assert.match(f4, /3200 播放/);
});

await test('游戏有效事实：内部 stage 不外露，优先平台/发售，缺则从摘要补一句', async () => {
  const a = createApp({ initialHash: '', routes: {} });
  const freshRow = a.run(`todayFactOf('game', { game_key: '星际小店', title: '《星际小店》正式公布', verdict: '五人小团队做的太空模拟经营', summary: '《星际小店》预计 2027 年登陆 Steam 与 Switch。', stage: 'fresh', stage_label: '' })`);
  assert.ok(!/\bfresh\b/.test(freshRow), '不能出现内部字段 fresh：' + freshRow);
  assert.match(freshRow, /创意新游/);
  assert.match(freshRow, /Steam/);
  assert.match(freshRow, /2027/);
  const withRelease = a.run(`todayFactOf('game', { game_key: '某游戏', title: '某游戏新作', verdict: '经典世界观回归，将于 2026 年 8 月 20 日登陆 PS5 与 PC', summary: '其他', stage: 'upcoming' })`);
  assert.match(withRelease, /PS5/);
  const onlyStage = a.run(`todayFactOf('game', { game_key: '某游戏', title: '某游戏公布', verdict: '玩家期待已久', stage: 'surge' })`);
  assert.match(onlyStage, /黑马/);
  assert.ok(!/surge/.test(onlyStage));
});

/* ---------------- PR #5 评审返修回归 ---------------- */
await test('PR#5 #2: 本地今日游戏的 game 线走 /api/game-doc（四池+fresh），不再用 /api/board 旧门槛', async () => {
  const f = fixtures();
  const t = '2026-12-18T02:00:00Z';
  const a = createApp({
    initialHash: '#today',
    routes: {
      '/api/stats': { generated_at: '2026-12-18T05:00:00Z', items: 10, scored: 10 },
      '/api/game-doc': {
        radar: 'game', days: 14,
        fresh: [{ item_id: 151, radar: 'game', title: '创意池新游', game_key: '创意池新游', stage: 'fresh', stage_score: 77, total: 77, verdict: '创意池结论', url: 'https://example.com/fresh1', source_name: 'Fresh', first_captured_at: t, pass: true }],
        entries: [{ item_id: 152, radar: 'game', title: '四池入选游戏', game_key: '四池入选游戏', stage: 'launch', stage_score: 66, total: 66, verdict: '四池结论', url: 'https://example.com/pool1', source_name: 'Pool', first_captured_at: t, pass: true }],
      },
      '/api/board?radar=topic&days=3&limit=40&all=0': { radar: 'topic', days: 3, entries: f.topic.entries },
      '/api/board?radar=game&days=14&limit=40&all=0': { radar: 'game', days: 14, fresh: [], entries: [{ item_id: 153, radar: 'game', title: '旧门槛漏进来', game_key: '旧门槛', total: 60, url: 'https://example.com/decoy', first_captured_at: t, pass: true }] },
      'data/social-48.json': f.social,
    },
  });
  const ok = await waitFor(() => a.elements['view-today'].innerHTML.includes('创意池新游'));
  await a.run('renderToday()');
  const html = a.elements['view-today'].innerHTML;
  assert.ok(ok, '本地今日页应渲染出创意池条目');
  assert.match(html, /四池入选游戏/);
  assert.doesNotMatch(html, /旧门槛漏进来/, '不能走 /api/board 的旧门槛结果');
  assert.ok(a.requested.includes('/api/game-doc'), '应请求 /api/game-doc，实际：' + a.requested.join(' '));
  assert.ok(!a.requested.some((p) => p.includes('/api/board?radar=game')), '不应再请求 game 的 /api/board');
});

await test('PR#5 #6: 配额满但 localStorage 旧值仍可读时，写入内存后读取以内存为准', async () => {
  const base = createStorage();
  base.setItem('radar.today.fav.v1', JSON.stringify({ old: { id: 'old', origins: [] } }));
  let quotaFull = true;
  const st = {
    getItem(k) { return base.getItem(k); },
    setItem(k, v) { if (quotaFull) throw new Error('QuotaExceededError'); base.setItem(k, v); },
    removeItem(k) { base.removeItem(k); },
  };
  const a = createApp({ initialHash: '', storage: st });
  assert.ok(a.evalJson('todayFavs()').old, '初始应读到 localStorage 的旧收藏');
  const saved = a.run(`todaySaveFavs({ fresh: { id: 'fresh', origins: [] } })`);
  assert.equal(saved, false, '写入应失败并落到内存');
  const got = a.evalJson('todayFavs()');
  assert.ok(got.fresh && !got.old, '内存中的新值应盖过 localStorage 旧值: ' + JSON.stringify(got));
  quotaFull = false;
  assert.ok(a.evalJson('todayFavs()').fresh, '配额恢复后仍应读内存里的新值，直到成功落盘');
});

await test('PR#5 #7: 紧凑模式隐藏 ncard 的摘要与角度（.nv/.nangle），保留旧 .row 规则', () => {
  const i = cssSrc.indexOf('body.compact .row .v');
  assert.ok(i >= 0, 'CSS 需有 body.compact .row .v');
  const seg = cssSrc.slice(i, cssSrc.indexOf('}', i) + 1);
  assert.match(seg, /body\.compact \.ncard \.nv/);
  assert.match(seg, /body\.compact \.ncard \.nangle/);
  assert.match(seg, /display:\s*none/);
});

await test('PR#5 #10: 同一候选同时连到多个已有组时合并所有组，不再重复占位', () => {
  const a = createApp({ initialHash: '', routes: {} });
  const out = a.evalJson(`todayGroupPicks([
    { line: 'game', lineLabel: '游戏', id: 'g:a', row: { title: '游戏 A' }, links: ['https://example.com/a'], events: [] },
    { line: 'game', lineLabel: '游戏', id: 'g:b', row: { title: '游戏 B' }, links: ['https://example.com/b'], events: [] },
    { line: 'social', lineLabel: '推特素材', id: 's:ab', row: { title: '社媒把 A/B 串起来' }, links: ['https://example.com/a', 'https://example.com/b'], events: [] },
  ])`);
  assert.equal(out.length, 1, 'A、B 与社媒应合成一组，实际组数 ' + out.length);
  assert.equal(out[0].origins.length, 3);
  assert.equal(JSON.stringify([...out[0].lines].sort()), JSON.stringify(['game', 'social']));
  assert.ok(out[0].origins.some((o) => o.id === 'g:a') && out[0].origins.some((o) => o.id === 'g:b') && out[0].origins.some((o) => o.id === 's:ab'));
});

await test('PR#5 #11: 收藏按已有出处匹配，跨榜加出处/顺序变化仍是一颗星，再点移除旧快照', () => {
  const a = createApp({ initialHash: '', routes: {} });
  const first = a.evalJson(`(() => {
    const oldGroup = { id: 'g1|t1', lines: ['game', 'topic'], origins: [
      { line: 'game', id: 'g1', row: { title: '某游戏', url: 'https://example.com/a', source_name: 'S', stage: 'launch', total: 70 } },
      { line: 'topic', id: 't1', row: { title: '某游戏公布', url: 'https://example.com/t', source_name: 'T' } } ] };
    todaySaveFavs({ [oldGroup.id]: todaySnapshot(oldGroup) });
    const newGroup = { id: 't1|s9|g1', lines: ['topic', 'social', 'game'], origins: [
      { line: 'topic', id: 't1', row: { title: '某游戏公布', url: 'https://example.com/t', source_name: 'T' } },
      { line: 'social', id: 's9', row: { title: '某游戏新预告', url: 'https://example.com/s', source_name: 'X' } },
      { line: 'game', id: 'g1', row: { title: '某游戏', url: 'https://example.com/a', source_name: 'S', stage: 'launch', total: 70 } } ] };
    globalThis.__newGroup = newGroup;
    const hit = todayFavEntryFor(newGroup, todayFavs());
    const card = todayCardHtml(newGroup, { favs: todayFavs() });
    return { hitKey: hit && hit[0], on: /class="today-star on"/.test(card), pressed: card.includes('aria-pressed="true"'), count: Object.keys(todayFavs()).length };
  })()`);
  assert.equal(first.hitKey, 'g1|t1', '应按共享原文 ID 命中旧收藏键');
  assert.ok(first.on && first.pressed, '新 id 的卡片应显示为已收藏');
  assert.equal(first.count, 1);
  const after = a.evalJson(`(() => { todayApplyAction('fav', globalThis.__newGroup.id, { group: globalThis.__newGroup }); return todayFavs(); })()`);
  assert.equal(Object.keys(after).length, 0, '再点收藏应移除旧键快照，而不是新增一份');
});

await test('PR#5 二审 #2: A、B 分别收藏后合并一张，取消一次清空全部匹配并熄星；撤销一次恢复整批原键与快照，不误删无关收藏', () => {
  const a = createApp({ initialHash: '', routes: {} });
  const before = a.evalJson(`(() => {
    const gA = { id: 'gA', lines: ['game'], origins: [{ line: 'game', id: 'gA', row: { title: '游戏 A', url: 'https://example.com/a', source_name: 'S' } }] };
    const gB = { id: 'tB', lines: ['topic'], origins: [{ line: 'topic', id: 'tB', row: { title: '选题 B', url: 'https://example.com/b', source_name: 'T' } }] };
    const gU = { id: 'u1', lines: ['social'], origins: [{ line: 'social', id: 'u1', row: { title: '无关', url: 'https://example.com/u', source_name: 'X' } }] };
    todaySaveFavs({
      [gA.id]: todaySnapshot(gA),
      [gB.id]: todaySnapshot(gB),
      [gU.id]: todaySnapshot(gU),
    });
    globalThis.__merged = { id: 'gA|tB', lines: ['game', 'topic'], origins: [gA.origins[0], gB.origins[0]] };
    return todayFavs();
  })()`);
  assert.deepEqual(Object.keys(before).sort(), ['gA', 'tB', 'u1']);

  const removed = a.evalJson(`(() => {
    todayApplyAction('fav', globalThis.__merged.id, { group: globalThis.__merged });
    const after = todayFavs();
    const card = todayCardHtml(globalThis.__merged, { favs: after });
    return { keys: Object.keys(after), starOn: /class="today-star on"/.test(card), pressed: card.includes('aria-pressed="true"') };
  })()`);
  assert.deepEqual(removed.keys, ['u1'], '应一次清掉 A、B 两条匹配收藏，只留无关收藏');
  assert.ok(!removed.starOn && !removed.pressed, '合并卡的星标必须熄灭');
  assert.ok(a.evalJson('todayFavs()')['u1'], '无关收藏必须原样保留');

  const undone = a.evalJson(`(() => { todayApplyAction('undo'); return { favs: todayFavs(), undoLeft: (todayDayState(Date.now()).undo || []).length }; })()`);
  const canonFavs = (o) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
  assert.equal(canonFavs(undone.favs), canonFavs(before), '撤销一次应恢复整批原键与原快照');
  assert.equal(undone.undoLeft, 0);
  const still = a.evalJson(`(() => { const card = todayCardHtml(globalThis.__merged, { favs: todayFavs() }); return /class="today-star on"/.test(card); })()`);
  assert.ok(still, '恢复后合并卡重新显示已收藏');
});

await test('PR#5 二审 #2b: 旧版单键撤销记录（{id,snapshot}）仍能恢复；撤销不误删无关收藏', () => {
  const a = createApp({ initialHash: '', routes: {} });
  const ok = a.evalJson(`(() => {
    const g = { id: 'old1', lines: ['game'], origins: [{ line: 'game', id: 'old1', row: { title: '旧记录', url: 'https://example.com/old', source_name: 'S' } }] };
    const snap = todaySnapshot(g);
    todaySaveFavs({ unrelated: todaySnapshot({ id: 'unrelated', lines: ['topic'], origins: [{ line: 'topic', id: 'unrelated', row: { title: '无关', url: 'https://example.com/un', source_name: 'T' } }] }) });
    const day = todayDayState(Date.now());
    todayPushUndo(day, { type: 'fav', op: 'remove', id: 'old1', snapshot: snap });
    todayJsonSet(TODAY_DAY_KEY, day);
    todayApplyAction('undo');
    const favs = todayFavs();
    return { old: !!favs.old1, oldId: favs.old1 && favs.old1.id, unrelated: !!favs.unrelated, n: Object.keys(favs).length };
  })()`);
  assert.ok(ok.old && ok.oldId === 'old1', '旧单键记录应恢复');
  assert.ok(ok.unrelated, '无关收藏不得被误删');
  assert.equal(ok.n, 2);
});

await test('新闻卡首条不再渲染 nangle 写作建议，摘要/复制/收藏操作/原文链接都在', () => {
  const a = createApp({ initialHash: '', routes: {} });
  const html = a.run(`card({item_id:701,title:'新闻标题A',url:'https://example.com/news-a',source_name:'来源A',total:81,verdict:'一句摘要',angle:'可以考虑这样写：从这里切入',published_at:'2026-12-19T02:00:00.000Z'},true,true,null,'topic')`);
  assert.ok(/class="ncard /.test(html), '仍输出新闻卡');
  assert.ok(!html.includes('nangle'), '不再输出 nangle 写作建议');
  assert.ok(!html.includes('可以考虑这样写'), '角度写作建议不再进列表卡');
  assert.ok(html.includes('class="nv"') && html.includes('一句摘要'), '摘要保留');
  assert.ok(html.includes('data-copy-one="topic"'), '复制按钮保留');
  assert.ok(html.includes('data-act="star"') && html.includes('data-act="hide"'), '星标/隐藏操作保留');
  assert.ok(html.includes('href="https://example.com/news-a"'), '原文链接保留');
  assert.ok(html.includes('aria-label="打开新闻详情：新闻标题A"'), 'aria-label 带标题');
});

await test('新闻无图/图裂的文字封面不重复标题，评分与操作仍在', () => {
  const a = createApp({ initialHash: '', routes: {} });
  const html = a.run(`card({item_id:702,title:'没有配图的新闻',url:'https://example.com/news-b',source_name:'来源B',total:73,verdict:'摘要B',published_at:'2026-12-19T02:00:00.000Z'},true,true,null,'topic')`);
  const ci = html.indexOf('<div class="ncover');
  const bi = html.indexOf('<div class="nbody"');
  assert.ok(ci >= 0 && bi > ci, '应有封面区和正文区');
  const cover = html.slice(ci, bi);
  assert.ok(cover.includes('tc-text'), '无图使用文字封面');
  assert.ok(!cover.includes('tc-title'), '文字封面不再重复标题');
  const visible = html.replace(/<[^>]*>/g, ' ');
  assert.equal((visible.match(/没有配图的新闻/g) || []).length, 1, '整张卡可见标题只出现一次');
  assert.ok(html.includes('aria-label="打开新闻详情：没有配图的新闻"'), 'aria-label 带标题');
  assert.ok(html.includes('class="nscore">73<'), '评分保留');
  assert.ok(html.includes('data-act="star"') && html.includes('data-act="hide"') && html.includes('class="copybtn"'), '评分与操作仍在');
});



await test('新闻卡 aria-label 带转义后的标题：引号 / 尖括号 / & 不跳出属性', () => {
  const a = createApp({ initialHash: '', routes: {} });
  const html = a.run(`card({item_id:703,title:'A "B" <i>&</i> \\'C\\'',url:'https://example.com/news-c',source_name:'来源C',total:66,verdict:'摘要C',published_at:'2026-12-19T02:00:00.000Z'},true,false,null,'topic')`);
  assert.ok(html.includes('aria-label="打开新闻详情：A &quot;B&quot; &lt;i&gt;&amp;&lt;/i&gt; &#39;C&#39;"'), '引号/尖括号/& 都被转义');
  assert.ok(!html.includes('aria-label="打开新闻详情：A "'), '标题里的引号没有提前结束属性');
});

/* ---------- 新闻详情抽屉：真实点击链（摘要/空白/标题链接/复制/星标/忽略） ---------- */
function newsNode(tag, dataset = {}, classes = [], parent = null, href = '') {
  const el = { tagName: tag.toUpperCase(), dataset, classes, href, parent, classList: { contains: (c) => classes.includes(c) } };
  el.matches = (sel) => sel.split(',').map((x) => x.trim()).some((x) => {
    if (!x) return false;
    if (x === 'a') return el.tagName === 'A';
    if (x === 'button') return el.tagName === 'BUTTON';
    if (x === 'input') return el.tagName === 'INPUT';
    if (x === 'select') return el.tagName === 'SELECT';
    if (x === 'textarea') return el.tagName === 'TEXTAREA';
    if (x === 'a[href]') return el.tagName === 'A' && !!href;
    if (x === '[data-act]') return 'act' in dataset;
    if (x === '[data-copy-one]') return 'copyOne' in dataset;
    if (x === '[data-soc]') return 'soc' in dataset;
    if (x === '[data-pool]') return 'pool' in dataset;
    if (x === '[data-today-tab]') return 'todayTab' in dataset;
    if (x === '[data-today-act]') return 'todayAct' in dataset;
    if (x === '[data-today-open]') return 'todayOpen' in dataset;
    if (x.startsWith('.')) return classes.includes(x.slice(1));
    if (x.startsWith('#')) return el.id === x.slice(1);
    return false;
  });
  el.closest = (sel) => { let n = el; while (n) { if (n.matches && n.matches(sel)) return n; n = n.parent || null; } return null; };
  return el;
}

function newsTree(id) {
  const sid = String(id);
  const article = newsNode('article', { id: sid }, ['ncard']);
  const ncover = newsNode('div', {}, ['ncover'], article);
  const star = newsNode('button', { act: 'star', id: sid }, ['act', 'star'], ncover);
  const hide = newsNode('button', { act: 'hide', id: sid }, ['act', 'hide'], ncover);
  const nbody = newsNode('div', {}, ['nbody'], article);
  const ntitle = newsNode('h3', {}, ['ntitle'], nbody);
  const titleLink = newsNode('a', {}, [], ntitle, 'https://example.com/shared-story/');
  const nv = newsNode('p', {}, ['nv'], nbody);
  const nm = newsNode('div', {}, ['nm'], nbody);
  const nfoot = newsNode('div', {}, ['nfoot'], nbody);
  const copy = newsNode('button', { copyOne: 'topic', id: sid }, ['copybtn'], nfoot);
  return { article, star, hide, titleLink, nv, nm, copy };
}

function dispatchKey(a, key, target) {
  for (const fn of a.docListeners.keydown || []) fn({ key, target, preventDefault() {}, stopPropagation() {} });
}

await test('新闻卡点摘要/空白打开详情抽屉：完整 angle、标题摘要与原文；链接/复制/星标/忽略各自独立', async () => {
  const routes = { ...fixtureRoutes(), 'data/mustknow.json': [], 'data/hot.json': [] };
  const a = createApp({ initialHash: '#topic', routes });
  assert.ok(await waitFor(() => a.elements['view-topic'].innerHTML.includes('class="ncard ')), '选题页应渲染新闻卡');
  const html0 = a.elements['view-topic'].innerHTML;
  assert.ok(/class="ncard [^"]*" data-id="201" tabindex="0" role="button"/.test(html0), '新闻卡可键盘聚焦');
  assert.ok(a.run('NEWS_ENTRIES.get("201")?.title') === '共享事件新闻', '新闻条目登记进详情 map');
  assert.ok(a.run('!NEWS_ENTRIES.has("101")'), '游戏条目不进新闻 map');

  const t = newsTree(201);
  // 1) 点摘要 .nv → 打开新闻详情抽屉
  dispatchDomClick(a, t.nv);
  await flush();
  assert.ok(a.elements.drawer.classList.contains('on'), '点 .nv 应打开抽屉');
  assert.ok(!a.elements.drawer.classList.contains('soc-mode') && !a.elements.drawer.classList.contains('today-mode'));
  const body = a.elements.dscroll.innerHTML;
  assert.ok(body.includes('共享事件新闻'), '抽屉含完整标题');
  assert.ok(body.includes('新闻结论：值得做'), '抽屉含摘要');
  assert.ok(body.includes('角度：从玩家情绪切入'), '抽屉含完整 angle');
  assert.ok(body.includes('写作建议'), 'angle 用可读小标题');
  assert.ok(a.elements.dfoot.innerHTML.includes('https://example.com/shared-story/'), '抽屉底部有原文');
  assert.ok(a.elements.dfoot.innerHTML.includes('打开原文'));

  // 2) 点遮罩关闭
  const mask = newsNode('div', {});
  mask.id = 'mask';
  dispatchDomClick(a, mask);
  await flush();
  assert.ok(!a.elements.drawer.classList.contains('on'), '点遮罩应关闭抽屉');

  // 3) 点空白（.nm 元信息条）也能再打开；Esc 关闭
  dispatchDomClick(a, t.nm);
  await flush();
  assert.ok(a.elements.drawer.classList.contains('on'), '点空白应打开抽屉');
  dispatchKey(a, 'Escape', { matches: () => false, closest: () => null });
  await flush();
  assert.ok(!a.elements.drawer.classList.contains('on'), 'Esc 应关闭抽屉');

  // 4) 键盘 Enter 聚焦卡片也能打开
  dispatchKey(a, 'Enter', t.article);
  await flush();
  assert.ok(a.elements.drawer.classList.contains('on'), '键盘 Enter 应打开抽屉');
  a.run('closeDrawer()');
  assert.ok(!a.elements.drawer.classList.contains('on'));

  // 5) 点标题链接：不打开抽屉（交给浏览器跳原文）
  dispatchDomClick(a, t.titleLink);
  await flush();
  assert.ok(!a.elements.drawer.classList.contains('on'), '标题原文链接不应打开抽屉');
  assert.equal(a.location.hash, '#topic', '点击不应切榜');

  // 6) 复制：只复制，不打开抽屉，文本含题/角度/链接
  const copied = [];
  a.ctx.navigator.clipboard = { writeText: async (txt) => { copied.push(txt); } };
  dispatchDomClick(a, t.copy);
  await flush();
  await flush();
  assert.equal(copied.length, 1, '复制按钮应写入剪贴板');
  assert.ok(copied[0].includes('共享事件新闻') && copied[0].includes('角度：从玩家情绪切入') && copied[0].includes('https://example.com/shared-story/'));
  assert.ok(!a.elements.drawer.classList.contains('on'), '复制不应打开抽屉');

  // 7) 星标：独立写入 localStorage，不打开抽屉
  dispatchDomClick(a, t.star);
  await flush();
  await flush();
  const flags1 = JSON.parse(a.storage.getItem('radar.flags.v1') || '{}');
  assert.equal(flags1['star:201'], 1, '星标写入 flags');
  assert.ok(!a.elements.drawer.classList.contains('on'), '星标不应打开抽屉');

  // 8) 忽略：只隐藏该卡，不打开抽屉
  dispatchDomClick(a, t.hide);
  await flush();
  await flush();
  const flags2 = JSON.parse(a.storage.getItem('radar.flags.v1') || '{}');
  assert.equal(flags2['hide:201'], 1, '忽略写入 flags');
  assert.ok(await waitFor(() => !a.elements['view-topic'].innerHTML.includes('共享事件新闻')), '忽略后该卡不再渲染');
  assert.ok(!a.elements.drawer.classList.contains('on'), '忽略不应打开抽屉');
  assert.equal(a.run('state.view'), 'topic', '仍留在重点新闻榜');
});

await test('新闻详情抽屉不劫持游戏抽屉：topic 视图里点游戏 id 不会打开任何抽屉', async () => {
  const a = createApp({ initialHash: '', routes: {} });
  const out = a.run(`(() => { openDrawer(101, null, 'game'); const opened = $('#drawer').classList.contains('on'); if (opened) closeDrawer(); return { opened, hasGame: GAME_ENTRIES.has('101'), hasNews: NEWS_ENTRIES.size }; })()`);
  assert.equal(out.opened, false);
  assert.equal(out.hasGame, false);
  assert.equal(out.hasNews, 0);
});


/* ---------- 跨榜同 ID：按卡片类型明确路由；无图新闻抽屉不重复标题 ---------- */
await test('跨榜同 ID：先看游戏再点新闻，鼠标 / Enter / 空格都按卡片类型打开正确详情；无图抽屉标题不重复', async () => {
  const f = fixtures();
  f.game.entries.push({
    item_id: 301, radar: 'game', title: '同号游戏', game_key: '同号游戏', stage: 'launch', stage_score: 88,
    total: 88, verdict: '游戏结论：不串台', facts: 'Steam 评价 100 条', url: 'https://example.com/g-same',
    source_name: 'GameSrc', first_captured_at: '2026-12-18T01:00:00Z', pass: true, image: '',
  });
  f.topic.entries.push({
    item_id: 301, radar: 'topic', title: '同号新闻', total: 91, verdict: '新闻结论：值得做',
    angle: '角度：讲清两个榜的区别', url: 'https://example.com/n-same', source_name: 'NewsSrc',
    first_captured_at: '2026-12-18T01:20:00Z', pass: true,
  });
  const routes = {
    ...fixtureRoutes(), 'data/game-14.json': f.game, 'data/topic-3.json': f.topic,
    'data/mustknow.json': [], 'data/hot.json': [],
  };
  const a = createApp({ initialHash: '#game', routes });
  assert.ok(await waitFor(() => a.elements['view-game'].innerHTML.includes('data-id="301"')), '游戏榜应渲染同号游戏卡');

  // 游戏卡：鼠标点空白 → 游戏详情
  const gameCard = newsNode('article', { id: '301' }, ['gc'], null);
  dispatchDomClick(a, gameCard);
  await flush();
  assert.ok(a.elements.drawer.classList.contains('on'));
  let d = a.elements.dscroll.innerHTML;
  assert.ok(d.includes('同号游戏') && d.includes('游戏结论：不串台'), '点游戏卡应开游戏详情');
  assert.ok(!d.includes('同号新闻'), '游戏详情不应串到新闻');
  a.run('closeDrawer()');

  // 切到新闻榜（GAME_ENTRIES 还在），点同 ID 新闻的摘要 → 新闻详情
  a.run('switchView("topic")');
  assert.ok(await waitFor(() => a.elements['view-topic'].innerHTML.includes('data-id="301"')), '新闻榜应渲染同号新闻卡');
  assert.ok(a.run('GAME_ENTRIES.has("301") && NEWS_ENTRIES.has("301")'), '同 ID 同时存在于两张 map');
  const ns = newsTree(301);
  dispatchDomClick(a, ns.nv);
  await flush();
  d = a.elements.dscroll.innerHTML;
  assert.ok(d.includes('同号新闻') && d.includes('角度：讲清两个榜的区别'), '点新闻摘要应开新闻详情');
  assert.ok(!d.includes('同号游戏'), '新闻详情不应串到游戏');
  // 无图新闻详情：dph 用来源占位，不重复标题
  assert.ok(d.includes('<span class="dph">NewsSrc</span>'), '无图封面用来源，不用标题重复占位');
  assert.equal((d.match(/同号新闻/g) || []).length, 1, '无图新闻详情标题只出现一次');
  a.run('closeDrawer()');

  // 键盘 Enter / 空格 在新闻卡上也开新闻详情
  for (const key of ['Enter', ' ']) {
    dispatchKey(a, key, ns.article);
    await flush();
    d = a.elements.dscroll.innerHTML;
    assert.ok(a.elements.drawer.classList.contains('on') && d.includes('同号新闻') && !d.includes('同号游戏'), `${key} 在新闻卡应开新闻详情`);
    a.run('closeDrawer()');
  }

  // 回到游戏榜，键盘 Enter 在游戏卡上开游戏详情
  a.run('switchView("game")');
  assert.ok(await waitFor(() => a.elements['view-game'].innerHTML.includes('data-id="301"')));
  dispatchKey(a, 'Enter', gameCard);
  await flush();
  d = a.elements.dscroll.innerHTML;
  assert.ok(d.includes('同号游戏') && !d.includes('同号新闻'), 'Enter 在游戏卡应开游戏详情');
  a.run('closeDrawer()');
});

/* ---------------- 结果 ---------------- */
console.log(`\n${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(`- ${f.name}: ${f.e.message}`);
  process.exitCode = 1;
}
