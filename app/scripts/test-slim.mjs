#!/usr/bin/env node
/**
 * 今日重点「瘦身」离线回归：不联网、不调用模型/飞书、不读密钥、不碰真实数据库。
 * 覆盖：默认路由、旧顶栏收藏仅首页隐藏、卡片去副描述与按钮移位、
 * 中文标题优先/日文原名回退、缺失时间、跨午夜清缓存拉新、主要操作可用。
 *   node --disable-warning=ExperimentalWarning scripts/test-slim.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(APP, 'public');
const appSrc = readFileSync(join(PUBLIC, 'app.js'), 'utf8');
const cssSrc = readFileSync(join(PUBLIC, 'style.css'), 'utf8');
const indexSrc = readFileSync(join(PUBLIC, 'index.html'), 'utf8');

const DAY1 = Date.parse('2026-12-18T06:00:00Z'); // 北京 2026-12-18 14:00
const DAY2 = Date.parse('2026-12-19T06:00:00Z');
const DAY3 = Date.parse('2026-12-20T06:00:00Z');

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

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function makeFetch(routes, requested) {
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
      if (sel === '[data-retry]' && dataset.retry) return el;
      if (sel === '[data-act]' && dataset.act) return el;
      if (sel === '[data-soc]' && dataset.soc) return el;
      if (sel === '[data-copy-one]' && dataset.copyOne) return el;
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

function createApp({ initialHash = '', routes = {}, storage = createStorage(), now = DAY1 } = {}) {
  const { document, elements, docListeners } = makeDom();
  const location = { hash: initialHash };
  const history = {
    replaceState(_s, _t, url) { if (typeof url === 'string' && url.startsWith('#')) location.hash = url; },
  };
  const requested = [];
  const windowListeners = {};
  const timers = new Map();
  let timerSeq = 0;
  let currentNow = now;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNow);
      else super(...args);
    }
    static now() { return currentNow; }
  }
  const ctx = {
    console: { error() {}, log() {}, warn() {} },
    document,
    window: {
      addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
    },
    location,
    history,
    localStorage: storage,
    fetch: makeFetch(routes, requested),
    Date: FakeDate,
    navigator: {},
    setTimeout(fn, delay) {
      const id = ++timerSeq;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.createContext(ctx);
  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  return {
    ctx, elements, document, location, requested, storage, docListeners, windowListeners, timers, routes,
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
async function waitFor(check, tries = 100) {
  for (let i = 0; i < tries; i++) {
    if (check()) return true;
    await flush();
  }
  return false;
}

function routesForDay(day) {
  const cap = day === 1 ? '2026-12-18T01:00:00Z' : day === 2 ? '2026-12-19T01:00:00Z' : '2026-12-20T01:00:00Z';
  const label = day === 1 ? '一日' : day === 2 ? '二日' : '三日';
  return {
    'data/stats.json': { generated_at: cap, items: 10, scored: 10, repo: '' },
    'data/mustknow.json': [],
    'data/hot.json': [],
    'data/game-14.json': {
      entries: [{
        item_id: 11, radar: 'game', title: '《塞尔达传说》新作公布', game_key: 'ゼルダの伝説',
        games: ['ゼルダの伝説'], stage: 'fresh', stage_score: 88, total: 88,
        verdict: 'GAME_VERDICT_SECRET', angle: '可以考虑这样写：从玩家反应写起',
        summary: 'GAME_SUMMARY_SECRET', url: 'https://example.com/game', source_name: 'GameSrc',
        first_captured_at: cap, pass: true,
      }],
      fresh: [],
    },
    'data/topic-3.json': {
      entries: [{
        item_id: 21, radar: 'topic', title: 'ゼルダ新作', title_zh: `${label}中文选题标题`,
        total: 90, verdict: 'TOPIC_VERDICT_SECRET', angle: '可以考虑这样写：从情怀切入',
        summary: 'TOPIC_SUMMARY_SECRET', against: 'TOPIC_RISK_SECRET', url: 'https://example.com/topic',
        source_name: 'TopicSrc', first_captured_at: cap, pass: true,
      }],
    },
    'data/social-48.json': {
      entries: [{
        key: `soc:${day}`, platform: 'youtube', title: 'Social Original', cn_hook: `${label}社媒中文卖点`,
        total: 80, why: 'SOCIAL_WHY_SECRET', tweet_hook: 'SOCIAL_TWEET_SECRET',
        media_tip: 'SOCIAL_TIP_SECRET', url: 'https://example.com/soc',
        first_captured_at: cap,
      }],
    },
  };
}

const passed = [];
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed.push(name);
    console.log(`✓ ${name}`);
  } catch (e) {
    failures.push({ name, e });
    console.error(`✗ ${name}\n  ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n  ') : e}`);
  }
}

/* ---------------- 静态约束 ---------------- */
await test('静态：首页隐藏旧收藏样式、卡片无副描述、默认标题今日重点', () => {
  assert.match(cssSrc, /body\.view-today\s+#starOnly[\s\S]*body\.view-today\s+#copyfav/);
  assert.match(cssSrc, /\.today-card-foot\b/);
  assert.doesNotMatch(cssSrc, /\.today-card-sum\b/);
  assert.doesNotMatch(appSrc, /todaySummaryOf|today-card-sum/);
  assert.match(indexSrc, /<title>今日重点<\/title>/);
  assert.match(indexSrc, /data-view="today"[^>]*>今日重点/);
});

/* ---------------- 默认路由 / 纯函数 ---------------- */
const pure = createApp({ initialHash: '#today', routes: routesForDay(1) });

await test('默认路由：无 hash 进今日重点，旧 Tab 顺序也能兜回 today', async () => {
  assert.equal(pure.run("sanitizeTabs(['game','topic'])[0]"), 'today');
  const app = createApp({ initialHash: '', routes: routesForDay(1) });
  const ok = await waitFor(() => app.elements['view-today'].innerHTML.includes('today-card'));
  assert.ok(ok);
  assert.equal(app.location.hash, '#today');
  assert.equal(app.run('state.view'), 'today');
  assert.equal(app.document.title, '今日重点');
  assert.ok(app.elements['view-today'].innerHTML.includes('<h1 class="today-title">今日重点</h1>'));
  app.run("switchView('not-a-route')");
  await flush();
  assert.equal(app.run('state.view'), 'today');
  assert.equal(app.location.hash, '#today');
});

await test('标题：优先准确中文名，日文原名回退中文稿件标题/切入句', () => {
  const t = (code) => pure.run(`todayTitleOf(${code})`);
  assert.equal(t("'game', { game_key: 'ゼルダの伝説', name_cn: '塞尔达传说', title: 'ゼルダ新作' }"), '塞尔达传说');
  assert.equal(t("'game', { game_key: 'ゼルダの伝説', title: '《塞尔达》新作公布' }"), '《塞尔达》新作公布');
  assert.equal(t("'game', { game_key: 'ゼルダの伝説', title: 'ゼルダ新作発表', angle: '可以考虑这样写：从怀旧切入。' }"), '从怀旧切入');
  assert.equal(t("'game', { game_key: 'ゼルダの伝説', games: ['ゼルダの伝説'], title: 'ゼルダ新作', verdict: '任天堂公布新作' }"), '任天堂公布新作');
  assert.equal(t("'topic', { title: 'ゼルダ新作', title_zh: '塞尔达传说新作中文标题' }"), '塞尔达传说新作中文标题');
  assert.equal(t("'social', { cn_hook: '中文卖点', title: 'ゼルダ' }"), '中文卖点');
  assert.equal(t("'game', { game_key: '共享游戏', title: '共享事件游戏' }"), '共享游戏');
});

await test('缺失时间：不出现 NaN/undefined/采集字样，仍渲染简洁卡片', () => {
  assert.equal(pure.run(`todayTimeText(undefined)`), '');
  assert.equal(pure.run(`todayTimeText(null)`), '');
  assert.equal(pure.run(`todayTimeText('bad-date')`), '');
  assert.equal(pure.run(`todayCapturedToday({}, ${DAY1})`), false);
  const card = pure.run(`todayCardHtml({
    id: 'topic:9', lines: ['topic'],
    origins: [{ line: 'topic', id: 'topic:9', row: {
      title: '无时间无摘要', total: 60, url: 'https://example.com/x',
      verdict: 'DETAIL_ONLY_VERDICT', summary: 'DETAIL_ONLY_SUMMARY', angle: 'DETAIL_ONLY_ANGLE',
    } }],
  })`);
  assert.match(card, /无时间无摘要/);
  assert.match(card, /<p class="today-fact">DETAIL_ONLY_VERDICT<\/p>/, '卡片上要有一句标题之外的有效事实');
  assert.ok(!card.includes('DETAIL_ONLY_SUMMARY') && !card.includes('DETAIL_ONLY_ANGLE'), '摘要/角度留在抽屉，卡片不摊开');
  assert.ok(!/undefined|NaN|Invalid|采集/.test(card), card);
  assert.match(card, /data-today-act="fav"/);
  assert.doesNotMatch(card, /data-today-act="(read|skip)"/, '已读/跳过仍在详情抽屉');
  assert.match(card, /data-captured=""/);
  const drawer = pure.run(`todayDrawerHtml({
    id: 'topic:9', lines: ['topic'],
    origins: [{ line: 'topic', id: 'topic:9', row: {
      title: '无时间无摘要', total: 60, url: 'https://example.com/x',
      verdict: 'DETAIL_ONLY_VERDICT', summary: 'DETAIL_ONLY_SUMMARY', angle: 'DETAIL_ONLY_ANGLE',
    } }],
  })`);
  assert.ok(!/首次采集|undefined|NaN|Invalid/.test(drawer), drawer);
  assert.match(drawer, /DETAIL_ONLY_VERDICT/);
  assert.match(drawer, /DETAIL_ONLY_SUMMARY/);
  assert.match(drawer, /DETAIL_ONLY_ANGLE/);
  assert.ok(!drawer.includes('class="today-ev-title"'), '单条原文详情不应重复标题');
  assert.match(drawer, /打开原文 ↗/);
});

/* ---------------- 首页渲染 / 旧收藏隐藏 / 卡片瘦身 ---------------- */
const routes = routesForDay(1);
const app = createApp({ initialHash: '', routes });
const ready = await waitFor(() => app.elements['view-today'].innerHTML.includes('today-card'));
await app.run('renderToday()');

await test('首页：旧顶栏收藏隐藏，切回原榜恢复，我的清单保留', async () => {
  assert.ok(ready);
  assert.ok(app.document.body.classList.contains('view-today'));
  assert.equal(app.elements.starOnly.hidden, true);
  assert.equal(app.elements.copyfav.hidden, true);
  // 即使原榜有收藏，首页也不露「复制收藏」
  app.run("localStorage.setItem('radar.flags.v1', JSON.stringify({ 'star:99': 1 })); refreshStarCount();");
  assert.equal(app.elements.copyfav.hidden, true);
  await app.run("switchView('topic')");
  await flush();
  assert.equal(app.document.body.classList.contains('view-today'), false);
  assert.equal(app.elements.starOnly.hidden, false);
  assert.equal(app.elements.copyfav.hidden, false);
  await app.run("switchView('today')");
  await flush();
  assert.equal(app.elements.starOnly.hidden, true);
  assert.equal(app.elements.copyfav.hidden, true);
  assert.match(app.elements['view-today'].innerHTML, /data-today-act="mine"/);
});

await test('卡片：无副描述、按钮移到底部操作行、中文标题正确且无日文假名', () => {
  const html = app.elements['view-today'].innerHTML;
  assert.equal((html.match(/class="today-card"/g) || []).length, 3);
  assert.ok(!html.includes('today-card-sum'));
  assert.ok(!/GAME_SUMMARY_SECRET|TOPIC_SUMMARY_SECRET|TOPIC_RISK_SECRET|SOCIAL_TWEET_SECRET|SOCIAL_TIP_SECRET/.test(html));
  assert.ok(!html.includes('ゼルダ'), '卡片不应显示日文原名');
  assert.match(html, /《塞尔达传说》新作公布/);
  assert.match(html, /一日中文选题标题/);
  assert.match(html, /一日社媒中文卖点/);
  // 现在卡片必须有一句有效事实（<p class="today-fact">），而摘要/角度/风险仍在抽屉里
  assert.match(html, /class="today-fact"/);
  // 卡片只带一句有效事实（verdict / why），摘要、角度、风险、推文草稿仍在抽屉里
  assert.ok(!/GAME_SUMMARY_SECRET|TOPIC_SUMMARY_SECRET|TOPIC_RISK_SECRET|SOCIAL_TWEET_SECRET|SOCIAL_TIP_SECRET/.test(html));
  // 卡片底栏只留 来源 + 原文 + ☆（已读/跳过在抽屉）
  const card = html.slice(html.indexOf('<article class="today-card"'), html.indexOf('</article>') + 10);
  assert.match(card, /today-card-foot[\s\S]*today-foot-src[\s\S]*today-orig-link[\s\S]*data-today-act="fav"/);
  assert.doesNotMatch(card, /data-today-act="(read|skip)"/);
});

await test('详情保留副描述/证据，并保留日文原名；单条不重复标题', async () => {
  const gid = app.run("Array.from(TODAY_GROUPS.keys()).find((k) => k.startsWith('game:'))");
  assert.ok(gid);
  app.click({ todayOpen: gid });
  await flush();
  assert.ok(app.elements.drawer.classList.contains('today-mode'));
  const body = app.elements.dscroll.innerHTML;
  assert.match(body, /ゼルダの伝説/);
  assert.match(body, /原名/);
  assert.match(body, /GAME_VERDICT_SECRET/);
  assert.match(body, /GAME_SUMMARY_SECRET/);
  assert.match(body, /从玩家反应写起/);
  assert.match(body, /打开原文 ↗/);
  assert.ok(!body.includes('class="today-ev-title"'), '单条原文详情标题已在上方，不重复展示');
  assert.match(app.elements.dfoot.innerHTML, /data-today-act="fav"/);
  assert.match(app.elements.dfoot.innerHTML, /data-today-act="read"/);
  assert.match(app.elements.dfoot.innerHTML, /data-today-act="skip"/);
});

await test('多原文合并：该线卡片只展示自己那一篇，其它原文进抽屉且标题去重', () => {
  const group = `{
    id: 'game:1|topic:2', lines: ['game', 'topic'],
    origins: [
      { line: 'game', id: 'game:1', row: { game_key: '同名标题', url: 'https://example.com/1' } },
      { line: 'topic', id: 'topic:2', row: { title: '同名标题', url: 'https://example.com/2' } },
      { line: 'topic', id: 'topic:3', row: { title: '另一篇标题', url: 'https://example.com/3' } },
    ],
  }`;
  const card = pure.run(`todayCardHtml(${group}, { line: 'game', index: 0 })`);
  assert.equal((card.match(/class="today-card-title"/g) || []).length, 1);
  assert.match(card, /同名标题/);
  assert.ok(!card.includes('另一篇标题'), '卡片只展示该线主原文');
  const drawer = pure.run(`todayDrawerHtml(${group})`);
  assert.match(drawer, /另一篇标题/);
  assert.ok(!drawer.includes('重点新闻 · 同名标题'));
});

/* ---------------- 交互：主要操作可用 ---------------- */
await test('主要操作：卡片收藏写入我的清单，撤销可用', async () => {
  const gid = app.run("Array.from(TODAY_GROUPS.keys()).find((k) => k.startsWith('topic:'))");
  assert.ok(gid);
  app.click({ todayAct: 'fav', group: gid });
  await flush();
  assert.ok(JSON.parse(app.storage.getItem('radar.today.fav.v1'))[gid]);
  await app.run('renderToday()');
  assert.match(app.elements['view-today'].innerHTML, /class="today-star on"/);
  app.click({ todayAct: 'mine' });
  await flush();
  await app.run('renderToday()');
  assert.match(app.elements['view-today'].innerHTML, /我的清单/);
  app.click({ todayAct: 'undo' });
  await flush();
  await app.run('renderToday()');
  assert.ok(!JSON.parse(app.storage.getItem('radar.today.fav.v1') || '{}')[gid]);
  app.run('state.todayMine = false');
});

/* ---------------- 跨午夜重置缓存拉新 ---------------- */
await test('跨午夜：定时器到点清缓存重拉，新一天稿件出现、旧缓存不沿用', async () => {
  const nightRoutes = routesForDay(1);
  const night = createApp({ initialHash: '#today', routes: nightRoutes, now: DAY1 });
  const ok = await waitFor(() => night.elements['view-today'].innerHTML.includes('一日中文选题标题'));
  assert.ok(ok);
  const beforeTopic = night.requested.filter((p) => p === 'data/topic-3.json').length;
  assert.ok(beforeTopic >= 1);
  // 跨到北京次日；服务端数据换成新一天
  night.setNow(DAY2);
  Object.assign(nightRoutes, routesForDay(2));
  // 触发午夜 rollover 定时器（初始渲染时排的那个）
  const rollover = [...night.timers.values()].find((t) => t.delay > 60_000);
  assert.ok(rollover, '应已排好跨午夜定时器');
  rollover.fn();
  const arrived = await waitFor(() => night.elements['view-today'].innerHTML.includes('二日中文选题标题'));
  assert.ok(arrived, night.elements['view-today'].innerHTML);
  const afterTopic = night.requested.filter((p) => p === 'data/topic-3.json').length;
  assert.ok(afterTopic > beforeTopic, `跨午夜应重新请求（${beforeTopic} -> ${afterTopic}）`);
  const html = night.elements['view-today'].innerHTML;
  assert.ok(!html.includes('一日中文选题标题'));
  assert.match(html, /二日中文选题标题/);
  assert.match(html, /二日社媒中文卖点/);
  assert.match(html, /《塞尔达传说》新作公布/);
  const day = JSON.parse(night.storage.getItem('radar.today.v1'));
  assert.equal(day.date, '2026-12-19');
  assert.deepEqual(day.read, []);
  assert.deepEqual(day.skipped, []);
  // 回来后焦点事件再次跨日也能拉新
  night.setNow(DAY3);
  Object.assign(nightRoutes, routesForDay(3));
  for (const fn of night.windowListeners.focus || []) fn();
  const arrived3 = await waitFor(() => night.elements['view-today'].innerHTML.includes('三日中文选题标题'));
  assert.ok(arrived3, night.elements['view-today'].innerHTML);
});

/* ---------------- 结果 ---------------- */
console.log(`\n${passed.length} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(`- ${f.name}: ${f.e.message}`);
  process.exitCode = 1;
}
