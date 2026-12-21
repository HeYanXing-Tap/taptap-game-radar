const $ = (s, el = document) => el.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 外链只放行 http(s) 与站内相对路径：来源数据是外部的，esc() 只挡引号不挡 javascript: 协议
function safeUrl(u) {
  const v = String(u ?? '').trim();
  if (/^https?:\/\//i.test(v) || v.startsWith('/') || v.startsWith('./')) return v;
  return '';
}

const AXIS_LABEL = {
  quirk: '谈资',
  reach: '外溢',
  window: '时机',
  craft: '可做',
  fit: '匹配',
  quality: '品质',
  category: '品类',
  business: '商业',
  momentum: '势能',
  landing: '落地',
};

function relTime(iso) {
  if (!iso) return '时间未知';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '时间未知';
  const min = Math.floor((Date.now() - d.getTime()) / 60000);
  if (min < 0) return d.toLocaleDateString('zh-CN');
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const days = Math.floor(h / 24);
  return days < 30 ? `${days} 天前` : d.toLocaleDateString('zh-CN');
}

const DEFAULT_DAYS = { topic: 3, game: 14 };
const DAY_TEXT = { 1: '近 24 小时', 3: '近 3 天', 7: '近 7 天', 14: '近 14 天' };
// Tab 的默认顺序：默认首页「今日重点」在前，原三线与存档/信源保留。顺序可以在「Tab 顺序」里改，记在本机。
const DEFAULT_TABS = ['today', 'game', 'topic', 'social', 'archive', 'sources'];
const TAB_LABEL = { today: '今日重点', topic: '重点新闻', game: '重点游戏', social: '推特素材', archive: '存档', sources: '信源' };
function sanitizeTabs(list) {
  const seen = new Set();
  const out = [];
  for (const v of Array.isArray(list) ? list : []) {
    if (TAB_LABEL[v] && !seen.has(v)) { seen.add(v); out.push(v); }
  }
  // 新首页是默认入口：旧版本存下来的 Tab 顺序里还没有 today 时放到最前，
  // 已手动排过序的用户保持其顺序。
  if (!seen.has('today')) { seen.add('today'); out.unshift('today'); }
  for (const v of DEFAULT_TABS) if (!seen.has(v)) out.push(v);
  return out;
}
const state = {
  view: 'today', days: 3, all: false, cache: new Map(), static: false, mustknow: null,
  // 今日重点：静态行缓存、清单面板开关、当天渲染日期（跨天检查用）
  todayRows: null, todayLoading: null, todayMine: false, todayDay: '',
  // 重点游戏的池子筛选（all / upcoming / launch / surge / fresh）
  pool: 'all',
  // 选题默认只放 15 条，展开才全量
  topicOpen: false,
  // 只看收藏（标星）
  starOnly: false,
  // 即时搜索（两个雷达各存一份，切 tab 不互相干扰）
  q: '',
  // 选题排序：new 最新发布（默认）/ score 综合推荐 / quirk 乐子优先 / hot 全网大事
  sort: 'new',
  // 重点游戏快捷过滤
  hideMajor: false, wishOnly: false, biliOnly: false,
  // 视图密度：标准 / 紧凑
  compact: false,
  // Tab 先后顺序（用户可改，存 localStorage）
  tabOrder: DEFAULT_TABS.slice(),
  // 推特素材：独立工具栏（窗口是 12/24/48 小时，不是天数）
  socWin: 48, socBucket: 'all', socGameplay: false, socCn: false, socHideAaa: true, socHideDone: false,
  socQ: '', socDraft: {}, socData: null, socLoading: false,
};
// 这些偏好只是「这台机器的显示习惯」，丢了不影响数据
const PREF_KEY = 'radar.prefs.v1';
function prefsAll() { try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}'); } catch { return {}; } }
function prefsSet(patch) {
  try { localStorage.setItem(PREF_KEY, JSON.stringify({ ...prefsAll(), ...patch })); } catch {}
}
{ // 启动时把上次的偏好装回来
  const p = prefsAll();
  // 默认排序从「综合推荐」改成「最新发布」：老机器上存着的旧默认值顺手迁一次
  let sortMigrated = '';
  try { sortMigrated = localStorage.getItem('radar.sortv2') || ''; } catch {}
  if (!sortMigrated) {
    if (p.sort === 'score') p.sort = 'new';
    try { localStorage.setItem('radar.sortv2', '1'); } catch {}
  }
  if (p.sort) state.sort = String(p.sort);
  state.compact = !!p.compact;
  state.tabOrder = sanitizeTabs(p.tabs);
  const hashView = String((typeof location !== 'undefined' && location.hash) || '').replace(/^#/, '');
  state.view = TAB_LABEL[hashView] ? hashView : 'today';
  if (state.compact) document.body.classList.add('compact');
  try { document.body.classList.toggle('view-today', state.view === 'today'); } catch {}
  // 静态 HTML 里的兜底顺序是「重点游戏 → 重点新闻」，但用户改过顺序时必须**首帧就按他的来**。
  // 原来要等 detectMode() 那个异步探测回来才重绘 Tab，于是先闪一下旧顺序再跳——
  // 看着像「点进去是新闻在前，过一下才变游戏在前」。这里同步画一次，异步回来再画一次（内容一样）。
  renderTabs();
}

/** 按当前顺序重绘 Tab（顺序、高亮都从 state 来，避免两处真相） */
function renderTabs() {
  const nav = $('#tabs');
  if (!nav) return;
  nav.innerHTML = state.tabOrder
    .map((v) => `<button data-view="${v}"${state.view === v ? ' class="on"' : ''}>${TAB_LABEL[v]}</button>`)
    .join('');
}

/** 「Tab 顺序」面板：↑↓ 调整，存本机 */
function openTabPanel() {
  let m = $('#tabpanel');
  if (!m) {
    m = document.createElement('div');
    m.id = 'tabpanel';
    m.className = 'copypanel tabpanel';
    document.body.appendChild(m);
  }
  const last = state.tabOrder.length - 1;
  m.innerHTML = `<div class="cp-box">
    <div class="cp-head">调整先后顺序：默认「重点游戏」在最前。顺序只记在这台机器上。</div>
    <div class="tp-list">${state.tabOrder.map((v, i) => `
      <div class="tp-row" data-tabkey="${v}">
        <span class="tp-name">${TAB_LABEL[v]}</span>
        <span class="tp-btns">
          <button class="dbtn tp-btn" type="button" data-tabmove="-1" ${i === 0 ? 'disabled' : ''} aria-label="上移">↑</button>
          <button class="dbtn tp-btn" type="button" data-tabmove="1" ${i === last ? 'disabled' : ''} aria-label="下移">↓</button>
        </span>
      </div>`).join('')}</div>
    <div class="cp-foot">
      <button class="dbtn" type="button" data-tabreset>恢复默认</button>
      <button class="dbtn primary" type="button" data-tabclose>完成</button>
    </div>
  </div>`;
  m.classList.add('on');
}

/** 轻盈的「已复制」提示：固定底部居中，1.2 秒自动消失 */
let toastTimer = 0;
function toast(msg) {
  let t = $('#toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    t.className = 'toast';
    t.setAttribute('role', 'status');
    t.setAttribute('aria-live', 'polite');
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 1200);
}

/** 剪贴板：优先 async API，旧浏览器/非 https 退回 execCommand；都不行就弹面板让人手动复制 */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) return true;
  } catch {}
  showCopyPanel(text);
  return false;
}

/** 浏览器不给写剪贴板时（file:// 或权限被拒），把内容摊开让人自己按 ⌘C */
function showCopyPanel(text) {
  let m = $('#copypanel');
  if (!m) {
    m = document.createElement('div');
    m.id = 'copypanel';
    m.className = 'copypanel';
    m.innerHTML = `<div class="cp-box">
      <div class="cp-head">浏览器不让自动复制，内容已选中，按 <b>⌘C</b> / <b>Ctrl+C</b> 复制</div>
      <textarea class="cp-ta" readonly></textarea>
      <div class="cp-foot"><button class="dbtn" type="button" data-cp-close>关闭</button></div>
    </div>`;
    document.body.appendChild(m);
  }
  const ta = m.querySelector('.cp-ta');
  ta.value = text;
  m.classList.add('on');
  setTimeout(() => { ta.focus(); ta.select(); }, 30);
}

/**
 * 本地工作台状态：标星与隐藏都只存在这台浏览器里，不上传、不进库。
 * 键格式 `star:<item_id>` / `hide:<item_id>`，一个对象装两种，便于一次读写。
 */
const FLAG_KEY = 'radar.flags.v1';
function flagsAll() {
  try { return JSON.parse(localStorage.getItem(FLAG_KEY) || '{}'); } catch { return {}; }
}
function flagGet(kind, id) { return !!flagsAll()[`${kind}:${id}`]; }
function flagToggle(kind, id) {
  const f = flagsAll();
  const k = `${kind}:${id}`;
  if (f[k]) delete f[k]; else f[k] = 1;
  try { localStorage.setItem(FLAG_KEY, JSON.stringify(f)); } catch {}
  return !!f[k];
}
function flagsClear(kind) {
  const f = flagsAll();
  for (const k of Object.keys(f)) if (k.startsWith(`${kind}:`)) delete f[k];
  try { localStorage.setItem(FLAG_KEY, JSON.stringify(f)); } catch {}
}

/**
 * 收藏的「快照」：条目会滚出时间窗、被大厂/热度等筛选踢掉，但收藏不该因此消失。
 * 键 `${radar}:${item_id}`，值就是标星当时的整条数据（统计数、摘要、链接都在）。
 * 计数仍以 FLAG_KEY 的 star 为准，这里只负责「跨窗找回」与「复制收藏」。
 */
const STAR_KEY = 'radar.stars.v1';
function starsAll() {
  try { return JSON.parse(localStorage.getItem(STAR_KEY) || '{}'); } catch { return {}; }
}
function starRemember(radar, item) {
  if (!item || !item.item_id) return;
  const all = starsAll();
  all[`${radar}:${item.item_id}`] = item;
  try { localStorage.setItem(STAR_KEY, JSON.stringify(all)); } catch {}
}
function starForget(radar, id) {
  const all = starsAll();
  delete all[`${radar}:${id}`];
  try { localStorage.setItem(STAR_KEY, JSON.stringify(all)); } catch {}
}
function starExtras(radar, known) {
  const out = [];
  const seen = new Set(known.map((e) => String(e.item_id)));
  for (const [k, item] of Object.entries(starsAll())) {
    const [r, id] = k.split(':');
    if (r !== radar || !item || seen.has(String(item.item_id || id))) continue;
    if (!flagGet('star', item.item_id)) continue;
    out.push(item);
  }
  return out;
}

async function api(path) {
  let r;
  try {
    // 静态数据带 ?v= 时间戳（每次发布变），可以让浏览器正常缓存；
    // 本地 /api/* 是实时数据，仍然 no-store。
    r = await fetch(path, state.static ? undefined : { cache: 'no-store' });
  } catch (e) {
    console.error(`[radar] 网络请求失败：${path}`, e);
    throw new Error(`网络请求失败：${path}`);
  }
  if (!r.ok) {
    console.error(`[radar] 数据加载失败：HTTP ${r.status} ${path}`);
    throw new Error(`HTTP ${r.status}：${path}`);
  }
  try {
    return await r.json();
  } catch (e) {
    console.error(`[radar] JSON 解析失败：${path}`, e);
    throw new Error(`数据格式错误：${path}`);
  }
}

// 静态数据在同一个会话里不会变：缓存的是 Promise，切 Tab / 开抽屉不再重复拉 2MB 的存档与日报。
const apiMemo = new Map();
function apiCached(path) {
  if (!apiMemo.has(path)) {
    const p = api(path).catch((err) => { apiMemo.delete(path); throw err; });
    apiMemo.set(path, p);
  }
  return apiMemo.get(path);
}

// 失败了就明说，别让人对着「载入中…」等下去；按钮原地重试，不刷新页面。
function failBox(el, err, retry) {
  const msg = err && err.message ? err.message : String(err);
  console.error('[radar] 页面数据加载失败：', msg);
  el.innerHTML = `<div class="empty fail">数据加载失败<span class="fail-sub">${esc(msg)}</span><button type="button" class="retrybtn" data-retry="${esc(retry)}">点击重试</button></div>`;
}

/**
 * 两种运行方式：
 *  - 本地：有 node 服务，走 /api/*
 *  - 静态：部署在 GitHub Pages 之类的地方，走预先生成的 /data/*.json
 * npm start 首次运行时也会建一个空库，优先展示已经下载的静态榜单。
 */
async function detectMode() {
  try {
    const local = await api('/api/stats');
    const snapshot = local.items === 0 ? await apiCached(DATA('stats')).catch(() => null) : null;
    state.static = snapshot?.items > 0;
  } catch {
    state.static = true;
  }
}

// 相对路径：本地服务在根目录、GitHub Pages 在 /game-radar/ 子路径，两种都能用
const DATA = (name) => `data/${name}.json`;

async function getStats() {
  return state.static ? apiCached(DATA('stats')) : api('/api/stats');
}

/**
 * ⚙ 菜单里的「共创反馈 / 提信源」：地址来自 stats.json 的 repo 字段
 * （导出时由 RADAR_REPO / GITHUB_REPOSITORY 注入），代码里不写死任何个人仓库。
 */
function wireContrib(repo) {
  const a = document.getElementById('gm-contrib');
  if (!a || !repo) return;
  a.href = `https://github.com/${repo}/issues/new/choose`;
  a.hidden = false;
}

async function getBoard(radar, days, all) {
  if (state.static) {
    // 重点游戏按作品池排行，与天数无关：只发布 game-14.json 一份（以前 4 个窗口内容重复）。
    const file = radar === 'game' ? 'game-14' : `${radar}-${days}`;
    const d = await api(DATA(file));
    return all ? d : { ...d, entries: d.entries };
  }
  return api(`/api/board?radar=${radar}&days=${days}&limit=40&all=${all ? 1 : 0}`);
}

async function getGameFocus() {
  if (state.gfocus) return state.gfocus;
  try {
    const rows = state.static
      ? await apiCached(DATA('game-focus'))
      : await api('/api/game-focus');
    if (Array.isArray(rows)) {
      state.gfocus = rows;
      return rows;
    }
  } catch {}
  return [];
}

async function getMustKnow() {
  if (state.mustknow) return state.mustknow;
  try {
    const rows = await apiCached(DATA('mustknow'));
    if (Array.isArray(rows) && rows.length) {
      state.mustknow = rows;
      return rows;
    }
  } catch {}
  // 静态文件拿不到时退回热度榜，至少不会空着
  const hot = await getHot();
  return hot.filter((h) => h.sources >= 3).slice(0, 8);
}

async function getHot() {
  return state.static ? apiCached(DATA('hot')) : api('/api/hot');
}

async function getDigests() {
  return state.static ? apiCached(DATA('digests')) : api('/api/digests');
}

async function getDigest(date) {
  if (!state.static) return api(`/api/digest?date=${date}`);
  const history = await apiCached(DATA('digest-history'));
  return history.find((h) => h.date === date) ?? history[0] ?? { date, markdown: '' };
}

async function getSources() {
  return state.static ? api(DATA('sources')) : api('/api/sources');
}

async function loadStats() {
  try {
    const s = await getStats();
    const when = s.generated_at
      ? new Date(s.generated_at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    wireContrib(s.repo);
    // 让人一眼知道「这页什么时候会变」，而不是靠猜。长说明放 title，顶栏只留短文案。
    const st = $('#statline');
    if (when && st) {
      st.textContent = `${when} 更新`;
      st.title = `每天 06:00 与 17:00 自动抓取与打分（北京时间）；本次数据生成于 ${when}`;
    }
  } catch {}
}

/** 重点游戏的状态标签：分数说「值不值得谈」，这个说「还来不来得及」。 */
function stageClass(label) {
  if (!label) return '';
  if (label === '尚未发售') return 'st-coming';
  if (label.indexOf('首发') === 0) return 'st-launch';
  if (label.indexOf('上线') === 0) return 'st-age';
  return 'st-miss';
}

/** 卡片配图：Steam 商店页的截图就是实机画面，优先用；
 *  没有 Steam 页的（国产自研、未上架）退回原文配图。
 *  两边都不用 capsule 封面——那是宣传物料，看不出游戏长什么样。 */
// 封面优先级：实机截图 > 资讯配图 > Steam 头图。
// 创意新游大多还没上架（没有实机图），RSS 来源也常常不带配图，
// 这时只要有 appid 就补一张 Steam 头图，别让整张卡空着。
const steamHeader = (e) => (e.appid ? `https://cdn.cloudflare.steamstatic.com/steam/apps/${e.appid}/header.jpg` : null);
const cardImage = (e) => e.shot || e.image || steamHeader(e) || null;
const nameOf = (e) => e.game_key || (e.games && e.games[0]) || e.title || '';
const poolScoreOf = (e) => Math.round(e.stage_score != null ? e.stage_score : e.total ?? 0);

/** 小工具：给编辑器用的两行文本，粘到群里就能用 */
function copyTopicText(e) {
  return `【${e.total}分】${e.title}\n角度：${e.angle || cleanVerdict(e.verdict) || '—'}\n链接：${e.url}`;
}
function copyGameText(e) {
  const link = e.appid ? `https://store.steampowered.com/app/${e.appid}/` : e.url;
  const pool = POOL_LABEL[e.stage] || '未进池';
  // 创意新游没有证据分，卖点就是那条选题标题；verdict 为空时用它兜底更像一句人话
  const fact = e.stage === 'fresh' ? e.title || cleanVerdict(e.verdict) || '—' : cleanVerdict(e.verdict) || '—';
  return `【${pool} ${poolScoreOf(e)}分】${nameOf(e)}\n事实：${fact}\n链接：${link}`;
}

/** 搜索：标题、摘要、游戏名、判语、发行商、事实，空格分词全部命中才算 */
function matchQuery(e, q) {
  if (!q) return true;
  const hay = [
    e.title, e.title_zh, e.summary, e.summary_zh, e.verdict, e.angle,
    e.facts, e.pool_why, e.source_name,
    ...(e.games || []), ...(e.publishers || []),
  ].filter(Boolean).join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}
const quirkOf = (e) => ((e.axes || []).find((a) => a.key === 'quirk')?.score ?? 0);
const hotOf = (e) => e.event_sources ?? 0;
const timeOf = (e) => Date.parse(e.published_at || e.fetched_at || 0) || 0;
const hypeOf = (e) => /Steam (?:愿望单|热门即将推出)第/.test(`${e.facts || ''} ${e.pool_why || ''}`);
// 「有 B 站热度」看中位数 ≥0.5 万：只写「N 条相关」的老口径没有量级，挡不住 0.1 万播放的杂音
const biliOf = (e) => {
  const m = /播放中位数\s*([\d.]+)\s*万/.exec(e.facts || '');
  return m ? Number(m[1]) >= 0.5 : false;
};
// 优先用后端统一的 is_major（四池都有），旧数据退回文本判断
const majorOf = (e) => e.is_major === true || /大厂/.test(`${e.pool_why || ''} ${(e.publishers || []).join(' ')}`);
const newOf = (e) => e.is_new === true;

function sortTopics(list, sort) {
  const arr = [...list];
  if (sort === 'new') arr.sort((a, b) => timeOf(b) - timeOf(a));
  else if (sort === 'quirk') arr.sort((a, b) => quirkOf(b) - quirkOf(a) || (b.total ?? 0) - (a.total ?? 0));
  else if (sort === 'hot') arr.sort((a, b) => hotOf(b) - hotOf(a) || (b.display_score ?? 0) - (a.display_score ?? 0));
  else arr.sort((a, b) => (b.display_score ?? 0) - (a.display_score ?? 0));
  return arr;
}

const SORTS = [['score', '综合推荐'], ['new', '最新发布'], ['quirk', '乐子优先'], ['hot', '全网大事']];

/** 收藏数量：把缓存里所有榜单扫一遍，去重后计数 */
function starCount() {
  // 以 localStorage 为准：收藏过的条目可能已经掉出当前时间窗，不该因此消失
  const f = flagsAll();
  let n = 0;
  for (const k of Object.keys(f)) if (k.startsWith('star:')) n++;
  return n;
}
/** 本地隐藏了多少条：菜单里的「恢复已隐藏」徽标与禁用态用 */
function hideCount() {
  const f = flagsAll();
  let n = 0;
  for (const k of Object.keys(f)) if (k.startsWith('hide:')) n++;
  return n;
}
function updateHideBadge() {
  const n = hideCount();
  const badge = $('#hideN');
  const btn = $('#unhide');
  if (badge) { badge.textContent = String(n); badge.hidden = n === 0; }
  if (btn) {
    btn.disabled = n === 0;
    btn.classList.toggle('off', n === 0);
    btn.title = n ? `把本地隐藏过的 ${n} 条全部放回来` : '还没有隐藏过任何条目';
  }
}
function refreshStarCount() {
  const n = starCount();
  const sn = $('#starn');
  if (sn) sn.textContent = String(n);
  // 今日重点有自己的「我的清单」，旧顶栏收藏入口只在原榜显示
  const onToday = state.view === 'today';
  const t = $('#copyfav');
  if (t) t.hidden = n === 0 || onToday;
  const so = $('#starOnly');
  if (so) {
    so.hidden = onToday;
    so.classList.toggle('on', state.starOnly);
    so.setAttribute('aria-pressed', state.starOnly ? 'true' : 'false');
  }
  updateHideBadge();
}

/** 收藏清单：跨两个雷达汇总成 Markdown，开会直接粘 */
async function copyFavorites() {
  const [tb, gb] = await Promise.all([
    getBoard('topic', state.days, state.all).catch(() => null),
    getBoard('game', state.days, state.all).catch(() => null),
  ]);
  // 当前窗口里有就取最新字段，滚出去了就用标星时的快照（见 STAR_KEY 注释）。
  const tmap = new Map((tb?.entries || []).map((e) => [String(e.item_id), e]));
  const gmap = new Map((gb?.entries || []).map((e) => [String(e.item_id), e]));
  const snaps = Object.entries(starsAll());
  const ts = [];
  const gs = [];
  for (const [k, snap] of snaps) {
    if (!snap || !flagGet('star', snap.item_id)) continue;
    const [radar] = k.split(':');
    if (radar === 'topic') ts.push(tmap.get(String(snap.item_id)) || snap);
    else if (radar === 'game') gs.push(gmap.get(String(snap.item_id)) || snap);
  }
  // 兼容没有快照的老收藏：窗口里标过星的也收进来（按 id 去重）
  const have = new Set([...ts.map((e) => String(e.item_id)), ...gs.map((e) => String(e.item_id))]);
  for (const e of tb?.entries || []) if (flagGet('star', e.item_id) && !have.has(String(e.item_id))) ts.push(e);
  for (const e of gb?.entries || []) if (flagGet('star', e.item_id) && !have.has(String(e.item_id))) gs.push(e);
  ts.sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
  if (!ts.length && !gs.length) { toast('还没有收藏，先点 ☆'); return; }
  const md = [`# 重点新闻收藏 · ${new Date().toLocaleDateString('zh-CN')}`, ''];
  if (ts.length) {
    md.push(`## 重点新闻 ${ts.length} 条`, '');
    for (const e of ts) md.push(`- 【${e.total}分】${e.title}${e.angle ? `｜角度：${e.angle}` : ''}（${e.url}）`);
    md.push('');
  }
  if (gs.length) {
    md.push(`## 重点游戏 ${gs.length} 款`, '');
    for (const e of gs) {
      const link = e.appid ? `https://store.steampowered.com/app/${e.appid}/` : e.url;
      md.push(`- 【${POOL_LABEL[e.stage] || '未进池'} ${poolScoreOf(e)}分】${nameOf(e)}${cleanVerdict(e.verdict) ? `｜${cleanVerdict(e.verdict)}` : ''}（${link}）`);
    }
  }
  const ok = await copyText(md.join('\n'));
  toast(ok ? `已复制 ${ts.length + gs.length} 条收藏` : '复制失败，请手动选择文本');
}

// 老版本提示词会把「为什么值得看一眼：」这类引语抄进结论，新分数已剥掉，
// 这里再兜一层，保证旧数据也不会把引语当前缀印出来。
const cleanVerdict = (v) => {
  const cleaned = String(v || '').replace(/^(为什么值得看一眼|值得看一眼的事实|值得看一眼|结论|一句话结论|事实|本条事实)\s*[：:]\s*/, '');
  // 零值和缺失不占位数：评价 0 条 / 暂无 X / 无开发组信息 / 未披露 …
  const drop = /评价\s*0\s*条|暂无|无[\u4e00-\u9fa5]{0,6}(信息|数据|履历|评测|评价)|未披露|未标注|未公布|未知|0\s*万播放|0\s*播放|几乎没人拍/;
  const parts = cleaned.split(/[；;]/).map((x) => x.trim()).filter((x) => x && !drop.test(x));
  return parts.join('；') || cleaned;
};

function card(e, passing, lead, prevSrc, radar, ctx = {}) {
  // 重点游戏是封面卡片网格，和选题的横向条目不是同一种东西，分开写。
  if (radar === 'game') return gameCard(e, ctx);
  const starred = flagGet('star', e.item_id);
  const hidden = flagGet('hide', e.item_id);
  const high = (e.total ?? 0) >= 80;
  const cls = [passing ? 'pass' : 'fail', lead ? 'lead' : '', starred ? 'starred' : '', hidden ? 'ishidden' : '', high ? 'high' : '']
    .join(' ').replace(/\s+/g, ' ').trim();
  const tierBadge = e.tier === 3 ? '<span class="tier3">一手</span>' : '';
  const heat = e.event_sources > 1 ? `<span>${e.event_sources} 源在说</span>` : '';
  const alsoN = (e.also ?? 1) - 1;
  const also = alsoN > 0 ? `<span class="also">同事件另有 ${alsoN} 篇</span>` : '';
  const watchTag = e.watch ? '<span class="watchtag">编辑部圈过</span>' : '';
  const headline = e.title;
  const img = cardImage(e) || '';
  const source = e.source_name || '';
  const num = Math.round(e.total ?? 0);
  const time = e.published_at ? relTime(e.published_at) : e.rank ? `榜 #${e.rank}` : '时间未知';
  return `
  <article class="ncard ${cls}" data-id="${e.item_id}" tabindex="0" role="button" aria-label="打开新闻详情：${esc(headline)}">
    <div class="ncover${img ? '' : ' tc-text'}">
      ${img ? `<img src="${esc(img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('tc-text');this.remove()" />` : ''}
      <span class="tc-fb"><span class="tc-src">${esc(source || '新闻')}</span></span>
      <span class="nscore">${num}</span>
      <span class="nacts">
        <button class="act star${starred ? ' on' : ''}" data-act="star" data-id="${e.item_id}" title="${starred ? '取消标星' : '标星，待跟进'}">${starred ? '★' : '☆'}</button>
        <button class="act hide" data-act="hide" data-id="${e.item_id}" title="忽略，本地隐藏">×</button>
      </span>
    </div>
    <div class="nbody">
      <h3 class="ntitle"><a href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener">${esc(headline)}</a></h3>
      ${cleanVerdict(e.verdict) ? `<p class="nv">${esc(cleanVerdict(e.verdict))}</p>` : ''}
      <div class="nm">
        ${watchTag}
        ${source && source !== prevSrc ? `<span class="src">${esc(source)}${tierBadge}</span>` : ''}
        <span>${time}</span>${heat}${also}
      </div>
      <div class="nfoot">
        <button class="copybtn" data-copy-one="topic" data-id="${e.item_id}" title="复制这条重点新闻：分数＋角度＋链接">复制</button>
      </div>
    </div>
  </article>`;
}

/** 三池的中文名：抽屉里要有个和卡片上读得出来的标签 */
const POOL_LABEL = { upcoming: '抢跑', launch: '首发', surge: '黑马' };
/** item_id → 条目。抽屉按 id 回取数据，不用把整条 JSON 塞进 DOM 属性里 */
const GAME_ENTRIES = new Map();
/** 重点新闻条目：ncard 点摘要/空白也要能打开同一个抽屉，按 id 回取 */
const NEWS_ENTRIES = new Map();
// 复制按钮只拿到 id，完整字段（角度、事实、appid）在这里回取
const COPY_MAP = new Map();

/**
 * 抽屉内容分四段：是什么 → 事实摘要 → 还缺什么 → 原始外部数据。
 * 卡片只有三行摘要，这里才是「这款到底什么情况」的完整版。
 */
function drawerHtml(e, rank) {
  const img = cardImage(e);
  const isFresh = e.stage === 'fresh';
  // 创意新游的作品名在 game_key 上（games[0] 有时是模型抽的别名）
  const name = (isFresh && e.game_key) || (e.games && e.games[0]) || e.title || '';
  // 创意新游没有 Steam/B 站事实，verdict 是「编辑部选题判断」、angle 是「可写角度」，
  // 两者都不是外部事实，标题必须跟着换，否则看起来像把选题结论当成 Steam 数据。
  const sum = isFresh ? String(e.summary || e.title || '') : cleanVerdict(e.verdict);
  const angle = String(e.angle || '').trim();
  const facts = isFresh ? '' : String(e.facts || '').trim();
  const score = e.stage_score != null ? `${Math.round(e.stage_score)} 分` : '';
  const rankTxt = rank != null ? `池内 #${rank}` : '';
  const chips = [
    POOL_LABEL[e.stage] ? `<span class="dchip pool">${esc(POOL_LABEL[e.stage])}池</span>` : '',
    rankTxt ? `<span class="dchip rank">${esc(rankTxt)}</span>` : '',
    score ? `<span class="dchip">${esc(score)}</span>` : '',
    e.stage_label && e.stage_label !== 'Steam 查不到' ? `<span class="dchip">${esc(e.stage_label)}</span>` : '',
  ]
    .filter(Boolean)
    .join('');
  // facts 是「｜」拼起来的几段外部事实，拆成条目比一整段好读
  const factLines = facts.split('｜').map((x) => x.trim()).filter(Boolean);

  return {
    body:
      `<div class="dcover${img ? '' : ' nocover'}">` +
      (img
        ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer"
            data-fallback="${esc(e.image || '')}"
            onerror="const f=this.dataset.fallback,p=this.parentNode;if(f&&this.src!==f){this.src=f}else{p.classList.add('nocover');this.remove();if(!p.querySelector('.gnc')){const s=document.createElement('span');s.className='gnc';s.textContent='NO COVER';p.appendChild(s)}}" />`
        : '') +
      `<span class="dph">${esc(name)}</span></div>` +
      `<div class="dhead"><h2>${esc(name)}</h2><div class="dmeta">${chips}</div></div>` +
      (sum
        ? `<div class="dsec"><h4>${isFresh ? '游戏简介' : '事实摘要'}</h4><p>${esc(sum)}</p></div>`
        : '') +
      (isFresh && e.verdict
        ? `<div class="dsec"><h4>编辑部选题判断</h4><p>${esc(cleanVerdict(e.verdict) || e.verdict)}</p></div>`
        : '') +
      (angle ? `<div class="dsec angle"><h4>${isFresh ? '可写角度' : '待核查 / 缺失项'}</h4><p>${esc(angle)}</p></div>` : '') +
      (factLines.length
        ? `<div class="dsec"><h4>原始外部数据</h4><div class="dfacts"><ul>${factLines
            .map((l) => `<li>${esc(l)}</li>`)
            .join('')}</ul></div></div>`
        : '') +
      `<div class="dsec" style="padding-bottom:22px"></div>`,
    foot: [
      e.url
        ? `<a class="dbtn primary" href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener">${isFresh ? '打开原资讯' : '打开原文'}</a>`
        : '',
      e.appid
        ? `<a class="dbtn" href="https://store.steampowered.com/app/${esc(String(e.appid))}/" target="_blank" rel="noopener">Steam 商店页</a>`
        : '',
    ]
      .filter(Boolean)
      .join(''),
  };
}

/** 重点新闻的抽屉内容：标题、摘要、完整 angle（写作建议）与原文入口。 */
function newsDrawerHtml(e) {
  const img = cardImage(e);
  const title = String(e.title || '');
  const sum = cleanVerdict(e.verdict);
  const angle = String(e.angle || '').trim();
  const score = e.total != null ? `${Math.round(e.total)} 分` : '';
  const when = e.published_at ? relTime(e.published_at) : '';
  const chips = [
    e.source_name ? `<span class="dchip">${esc(e.source_name)}</span>` : '',
    score ? `<span class="dchip">${esc(score)}</span>` : '',
    when ? `<span class="dchip">${esc(when)}</span>` : '',
  ].filter(Boolean).join('');
  return {
    body:
      `<div class="dcover${img ? '' : ' nocover'}">` +
      (img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('nocover');this.remove()" />` : '') +
      `<span class="dph">${esc(e.source_name || '暂无封面')}</span></div>` +
      `<div class="dhead"><h2>${esc(title)}</h2><div class="dmeta">${chips}</div></div>` +
      (sum ? `<div class="dsec"><h4>摘要</h4><p>${esc(sum)}</p></div>` : '') +
      (angle ? `<div class="dsec angle"><h4>写作建议</h4><p>${esc(angle)}</p></div>` : '') +
      `<div class="dsec" style="padding-bottom:22px"></div>`,
    foot: e.url
      ? `<a class="dbtn primary" href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener">打开原文</a>`
      : '',
  };
}

function openDrawer(id, rank, kind) {
  const key = String(id);
  // 同一个 item_id 可能同时在游戏榜和新闻榜（如 36874 Family Time / 35292 Finger Parkour）。
  // 所以由调用方按「卡片类型」明确传入 kind，绝不靠先查哪个 Map 或调换顺序来猜。
  if (kind !== 'game' && kind !== 'topic') return;
  if (kind === 'game') {
    const e = GAME_ENTRIES.get(key);
    if (!e) return;
    const { body, foot } = drawerHtml(e, rank);
    $('#dscroll').innerHTML = body;
    $('#dfoot').innerHTML = foot;
    showDrawer();
    return;
  }
  // 重点新闻复用同一个抽屉：列表卡不再显示写作建议，完整 angle 只在详情里看。
  const n = NEWS_ENTRIES.get(key);
  if (!n) return;
  const { body, foot } = newsDrawerHtml(n);
  $('#dscroll').innerHTML = body;
  $('#dfoot').innerHTML = foot;
  showDrawer();
}

function closeDrawer() {
  $('#mask').classList.remove('on');
  const d = $('#drawer');
  d.classList.remove('on', 'soc-mode', 'today-mode');
  d.setAttribute('aria-hidden', 'true');
  d.setAttribute('role', 'dialog');
  d.setAttribute('aria-modal', 'true');
  document.body.classList.remove('drawer-open');
  // 关闭后把焦点还给打开它的那张卡片，键盘用户不会掉回页面顶部
  if (drawerFocusReturn && document.contains(drawerFocusReturn) && typeof drawerFocusReturn.focus === 'function') {
    try { drawerFocusReturn.focus({ preventScroll: true }); } catch {}
  }
  drawerFocusReturn = null;
}

const MK_KEY = 'radar.mkOpen';
function mkIsOpen() {
  try {
    return localStorage.getItem(MK_KEY) === '1';
  } catch {
    return false;
  }
}

function mustKnowStrip(rows) {
  if (!rows.length) return '';
  const open = mkIsOpen();
  const top = rows.filter((h) => h.sources >= 3).slice(0, 8);
  const usedIds = new Set(top.map((h) => h.event_id));
  const more = rows.filter((h) => !usedIds.has(h.event_id)).slice(0, 24);
  const PREVIEW = 4;
  const rowOf = (h, showSources) => {
    const days = Math.max(1, Math.round((new Date(h.last_at) - new Date(h.first_at)) / 86400000));
    const names = String(h.source_names || '').split(' / ').slice(0, 3).join(' / ');
    const lead = showSources ? h.sources : h.heat.toFixed(0);
    // 每家来源数不单独占一列：焦点区靠标题本身排序，数字反而是噪音。
    return `<a class="mk-row"${h.url ? ` href="${esc(safeUrl(h.url))}" target="_blank" rel="noopener"` : ''}>
        <span class="mk-t">${esc(h.title)}</span>
        <span class="mk-m">${esc(names)}${days > 1 ? ` · 已持续 ${days} 天` : ''}</span>
      </a>`;
  };
  // 收起时只露前 PREVIEW 条，展开露全部；单一来源那批只在展开后出现。
  const shown = top.slice(0, open ? top.length : PREVIEW);
  const hidden = top.length - shown.length;
  return `
  <section class="mk${open ? '' : ' mk-collapsed'}" id="mk">
    <div class="mk-grid">
      <div class="mk-left">
        <span class="mk-title">今日焦点</span>
        <span class="mk-meta">${top.length} 条</span>
        <button class="mk-toggle" type="button" id="mk-toggle" aria-expanded="${open}">
          <span class="mk-chev">${open ? '收起 ▴' : '展开 ▾'}</span>
        </button>
      </div>
      <div class="mk-body">
        ${shown.map((h) => rowOf(h, true)).join('')}
        ${open && more.length ? `<div class="mk-div">单一来源，但热度在涨</div>${more.map((h) => rowOf(h, false)).join('')}` : ''}
      </div>
    </div>
  </section>`;
}

/** 重点游戏的今日焦点：今天新抓到的标的，不看分数看新鲜度。 */
function gameFocusStrip(rows) {
  if (!rows || !rows.length) return '';
  const open = mkIsOpen();
  const PREVIEW = 4;
  const shown = rows.slice(0, open ? rows.length : PREVIEW);
  const rowOf = (e) => {
    const name = (e.games && e.games[0]) || e.title;
    const stage = e.stage_label || '';
    // 由头里已经说了「未发售／首发 N 天」时，别再重复一遍阶段标签。
    const stageOrNull = /未发售|首发/.test(e.why || '') ? null : stage;
    const meta = [e.total + ' 分', stageOrNull, e.source_name].filter(Boolean).join(' · ');
    const why = e.why ? `<span class="mk-why">${esc(e.why)}</span>` : '';
    return `<a class="mk-row"${e.url ? ` href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener"` : ''}>
        <span class="mk-t">${esc(name)}${e.fresh ? '<span class="mk-new">新</span>' : ''}</span>
        <span class="mk-v">${esc(cleanVerdict(e.verdict))}</span>
        <span class="mk-m">${why}${esc(meta)}</span>
      </a>`;
  };
  return `
  <section class="mk${open ? '' : ' mk-collapsed'}" id="mk">
    <div class="mk-grid">
      <div class="mk-left">
        <span class="mk-title">今日焦点</span>
        <span class="mk-meta">${rows.length} 条</span>
        <button class="mk-toggle" type="button" id="mk-toggle" aria-expanded="${open}">
          <span class="mk-chev">${open ? '收起 ▴' : '展开 ▾'}</span>
        </button>
      </div>
      <div class="mk-body">${shown.map(rowOf).join('')}</div>
    </div>
  </section>`;
}

/** 涨幅榜：绝对值榜被 3A 占满，评价数涨幅才是「刚起来」的信号。 */
async function getRising() {
  try {
    if (state.static) return await apiCached(DATA('rising'));
    return await api('/api/rising');
  } catch {
    return [];
  }
}

function risingStrip(rows) {
  if (!rows || !rows.length) return '';
  // 每行写清楚「近几天 · 净增几条（起点 → 终点）」：
  // 只给一个百分比，读者没法判断是 10→11 条还是 3000→3330 条。
  const rowOf = (r) => {
    const span = Number(r.spanDays) || 7;
    const delta = Number(r.reviewsDelta) || 0;
    return `<a class="ris-row" href="https://store.steampowered.com/app/${r.appid}/" target="_blank" rel="noopener">
      <span class="ris-p">+${Math.round((r.ratio || 0) * 100)}%</span>
      <span class="ris-n">${esc(r.name || '')}</span>
      <span class="ris-m">近 ${span} 天 +${delta} 条（${r.reviewsFrom} → ${r.reviewsTo}）</span>
    </a>`;
  };
  return `
  <section class="ris">
    <div class="ris-head"><span class="ris-title">上升最快</span></div>
    ${rows.slice(0, 6).map(rowOf).join('')}
  </section>`;
}

function gameCard(e, ctx = {}) {
  const starred = flagGet('star', e.item_id);
  const hidden = flagGet('hide', e.item_id);
  const img = cardImage(e);
  const name = (e.games && e.games[0]) || e.title;
  // 创意新游没有 Steam/B 站事实，旧 verdict 多是「值得做…」的判断句，
  // 换成选题标题当卖点更贴切（标题里就是那个怪点子）。
  const sum = ctx.fresh ? String(e.title || cleanVerdict(e.verdict) || '') : cleanVerdict(e.verdict);
  // 评分角标只放分数；排名挪到底栏，和「发布时间 / 更新时间」这类数字分家。
  const scoreTxt = e.stage_score != null ? String(Math.round(e.stage_score)) : null;
  const badge = scoreTxt;

  // 身份标签最多两个、绝不换行：只留「它是什么」，不留「什么时候抓的」。
  const tags = [];
  const verdictText = String(sum || '') + ' ' + String(e.title || '');
  let identity = null;
  // 年龄标签优先级最高：stage_label 已经按最新事实刷新过，而 verdict 是打分那一刻的旧文案，
  // 让它盖住年龄就会出现「事实写上线 2 天、徽标却写尚未发售」这种自相矛盾。
  if (/^(首发|上线)\s*\d+\s*天$/.test(String(e.stage_label || ''))) identity = e.stage_label;
  else if (/尚未发售|未发售/.test(String(e.stage_label || ''))) identity = '尚未发售';
  else if (/IGF/i.test(String(e.source_name || ''))) identity = 'IGF 入围';
  else if (/带\s*Demo|有\s*Demo|Demo\s*版|试玩版/i.test(verdictText)) identity = '有 Demo';
  else if (/未发售|尚未发售/.test(verdictText)) identity = '尚未发售';
  else if (e.stage_label && e.stage_label !== 'Steam 查不到') identity = e.stage_label;
  if (identity) tags.push(`<span class="stage">${esc(identity)}</span>`);
  if (ctx.fresh && e.pool_why) tags.unshift(`<span class="stage">${esc(e.pool_why)}</span>`);

  // 底栏只留来源名：重点游戏看的是「作品现在什么状态」，
  // 爬虫「3 小时前刷新」的时间戳放在这里没有任何决策价值，只会让人误以为是发售时间。
  const footL = e.source_name || '';

  return `
  <article class="gc${ctx.fresh ? ' fresh' : ''}${starred ? ' starred' : ''}${hidden ? ' ishidden' : ''}${e.is_new ? ' isnew' : ''}" data-id="${e.item_id}"${ctx.rank != null ? ` data-rank="${ctx.rank}"` : ''} tabindex="0" role="button" aria-label="打开详情：${esc(name)}">
    <div class="gcover${img ? '' : ' nocover'}">
      ${img
        ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer"
          data-fallback="${esc(e.image || '')}"
          onerror="const f=this.dataset.fallback,p=this.parentNode;if(f&&this.src!==f){this.src=f}else{p.classList.add('nocover');this.remove();if(!p.querySelector('.gnc')){const s=document.createElement('span');s.className='gnc';s.textContent='NO COVER';p.appendChild(s)}}" />`
        : ''}
      <span class="gph">${esc(name)}</span>
      ${!img ? '<span class="gnc">NO COVER</span>' : ''}
      ${e.is_new ? '<span class="gnw">今日新增</span>' : ''}
      ${badge ? `<span class="grank">${esc(badge)}</span>` : ''}
      <a class="gcink" href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener" aria-label="打开原文"></a>
      <div class="gacts">
        <button class="act star${starred ? ' on' : ''}" data-act="star" data-id="${e.item_id}" title="${starred ? '取消标星' : '标星，待跟进'}">${starred ? '★' : '☆'}</button>
        <button class="act hide" data-act="hide" data-id="${e.item_id}" title="忽略，本地隐藏">×</button>
      </div>
    </div>
    <div class="gbody">
      <h3><a href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener">${esc(name)}</a></h3>
      ${sum ? `<p class="gsum" title="${esc(sum)}">${esc(sum)}</p>` : ''}
      ${tags.length ? `<div class="gtags">${tags.slice(0, 2).join('')}</div>` : ''}
      <div class="gfoot">
        <span class="gf-l">${ctx.rank != null ? `<span class="gpos">#${ctx.rank}</span>` : ''}${esc(footL)}</span>
        ${ctx.fresh && e.appid ? `<a class="gf-steam" href="https://store.steampowered.com/app/${esc(e.appid)}" target="_blank" rel="noopener">Steam 页面</a>` : ''}
        <button class="copybtn gf-copy" data-copy-one="game" data-id="${e.item_id}" title="复制这款游戏：池子＋分数＋事实＋链接">复制</button>
      </div>
    </div>
  </article>`;
}

// 切换时间窗 / Tab 时可能同时存在两轮异步渲染；只让「最后一次发起」的那轮写 DOM。
// （旧窗口的数据晚到后写进新窗口，是这个页面上最典型的一类脏数据事故。）
let boardSeq = 0;
async function renderBoard(radar) {
  const el = $(`#view-${radar}`);
  const seq = ++boardSeq;
  const stale = () => seq !== boardSeq || state.view !== radar;
  el.innerHTML = '<div class="empty">载入中…</div>';
  const key = `${radar}-${state.days}-${state.all}`;
  let data = state.cache.get(key);
  if (!data) {
    try {
      data = await getBoard(radar, state.days, state.all);
    } catch (e) {
      if (stale()) return;
      return failBox(el, e, `board:${radar}`);
    }
    if (stale()) return;
    state.cache.set(key, data);
  }
  if (!data.entries.filter((e) => state.all || e.pass !== false).length) {
    const st = await getStats().catch(() => null);
    if (stale()) return;
    const noModel = st && typeof st.scored === 'number' && st.scored === 0;
    const mk0 = radar === 'topic' ? mustKnowStrip(await getMustKnow()) : radar === 'game' ? gameFocusStrip(await getGameFocus()) : '';
    if (stale()) return;
    el.innerHTML = noModel
      ? mk0 + `<div class="empty">
          <strong>打分层还没跑起来。</strong><br /><br />
          抓取是正常的（已经存了 ${st.items} 条资讯、归并成 ${st.events} 个事件），但还没有任何一条被模型打过分。<br /><br />
          原因通常只有一个：<b>没配模型 key</b>。在 <code>app/.env</code> 里填 <code>LLM_API_KEY</code>，然后跑一次
          <code>npm run run</code>，这一栏就会有内容了。
        </div>`
      : mk0 + `<div class="empty">
          ${state.all ? '还没有任何打分结果。' : '没有过门槛的条目。'}<br /><br />
          先跑一次 <code>npm run run</code>，或者勾上右上角的「显示未过门槛」降低标准看全量。
        </div>`;
    return;
  }
  let list = (state.all ? data.entries : data.entries.filter((e) => e.pass !== false))
    // 选题页：焦点里出现的事，下面不再重复一遍。
    // 重点游戏页不这么做——焦点只是「今天先看这几条」，三池仍然是完整清单，
    // 否则焦点吃掉的东西会让「抢跑 0 款」这种假空缺出现。
    .filter((e) => !flagGet('hide', e.item_id))
    .filter((e) => !state.starOnly || flagGet('star', e.item_id))
    // 即时搜索：两个雷达共用一套匹配，命中标题/摘要/游戏名/判语/发行商/事实
    .filter((e) => matchQuery(e, state.q));
  // 排序只对选题有意义（重点游戏有池子和名额，顺序就是池内排名，不能乱动）
  if (radar === 'topic') list = sortTopics(list, state.sort);
  else {
    if (state.hideMajor) list = list.filter((e) => !majorOf(e));
    if (state.wishOnly) list = list.filter(hypeOf);
    if (state.biliOnly) list = list.filter(biliOf);
    if (state.newOnly) list = list.filter(newOf);
  }
  // 「只看收藏」：滚出当前时间窗/被筛选踢掉的收藏，用快照补回来（否则星标数有、列表空）
  if (state.starOnly) {
    const extras = starExtras(radar, list)
      .filter((e) => !flagGet('hide', e.item_id))
      .filter((e) => matchQuery(e, state.q))
      .filter((e) => radar !== 'game' || !state.hideMajor || !majorOf(e))
      .filter((e) => radar !== 'game' || !state.wishOnly || hypeOf(e))
      .filter((e) => radar !== 'game' || !state.biliOnly || biliOf(e))
      .filter((e) => radar !== 'game' || !state.newOnly || newOf(e));
    if (extras.length) {
      list = list.concat(radar === 'topic' ? sortTopics(extras, state.sort) : extras);
    }
  }
  // 复制按钮靠 id 回取完整字段（角度、facts、appid 都只在原始条目里）
  for (const e of list) COPY_MAP.set(`${radar}:${e.item_id}`, e);

  // 上面的「今日焦点」是今天的事，下面是按天数筛的榜单——给它一个固定名字，
  // 时间窗口的开关就放在它旁边，读者不用抬头去右上角找。
  // 选题页和重点游戏页是两种判断，标题得分开说：
  //   选题＝进攻型（找蓝海，按选题价值排）；重点游戏＝防御+进攻混合（分三池）。
  // 重点游戏页没有「标题行」这一说了（工具条自己一行），这套文案只服务选题页；
  // 标题后面不再挂「按选题价值排序 · 找蓝海」这种解释性小字。
  const label = { t: '差异化选题池' };
  // 时间选择器在这里重新渲染一份，而不是把工具栏里那个 #days 挪过来：
  // 挪过来的节点活在 innerHTML 里，下一次重绘（点胶囊、标星、切 tab）就跟着没了。
  const daysSel = `<select class="bl-days" data-days>${[1, 3, 7, 14]
    .map((v) => `<option value="${v}"${state.days === v ? ' selected' : ''}>${DAY_TEXT[v]}</option>`)
    .join('')}</select>`;
  const sortSel = `<select class="sel sort" data-sort aria-label="排序方式">${SORTS.map(
    ([v, t]) => `<option value="${v}"${state.sort === v ? ' selected' : ''}>${t}</option>`
  ).join('')}</select>`;
  const head =
    radar === 'game'
      ? ''
      : `<div class="topictool">
          <input class="q" type="search" data-q="topic" value="${esc(state.q)}" placeholder="搜标题 / 摘要 / 游戏 / 判语" />
          ${sortSel}
          <span class="tcount">${list.length} 条</span>
          <span class="bl-right">${daysSel}</span>
        </div>`;
  // 重点游戏不再单独渲染「今日焦点」大框：它和抢跑池是同一批游戏，
  // 上面摆一遍、下面再摆一遍，只会让人怀疑是不是两份数据。
  const mk = radar === 'topic' ? mustKnowStrip(await getMustKnow()) : '';
  const ris = radar === 'game' ? risingStrip(await getRising()) : '';
  if (stale()) return;
  const poolHeads = {
    upcoming: { t: '抢跑', d: '未发售' },
    launch: { t: '首发', d: '上线 1–14 天' },
    surge: { t: '黑马', d: '15–180 天 · 近期起量' },
  };
  let bodyHtml;

  if (radar === 'game') {
    // 抽屉按 id 回取，先把这一屏的条目登记好（切池/换窗口都会重登）
    for (const e of list) GAME_ENTRIES.set(String(e.item_id), e);
    // 第四池「创意新游」不走作品雷达，随 game-14.json 一起下发
    const freshAll = Array.isArray(data.fresh) ? data.fresh : [];
    for (const e of freshAll) GAME_ENTRIES.set(String(e.item_id), e);
    const freshList = freshAll
      .filter((e) => (state.all || e.pass !== false) && matchQuery(e, state.q))
      .filter((e) => !state.hideMajor || !majorOf(e))
      .filter((e) => !state.wishOnly || hypeOf(e))
      .filter((e) => !state.biliOnly || biliOf(e))
      .filter((e) => !state.newOnly || newOf(e))
      .filter((e) => !state.starOnly || flagGet('star', e.item_id))
      .filter((e) => !flagGet('hide', e.item_id));
    // 只收藏里滚出去的「创意新游」：快照里 stage 为空或 fresh 的补进这一池
    if (state.starOnly) {
      const fseen = new Set(freshList.map((e) => String(e.item_id)));
      for (const e of list) {
        if (!e.stage || e.stage === 'fresh') {
          if (!fseen.has(String(e.item_id))) { freshList.push(e); fseen.add(String(e.item_id)); }
        }
      }
    }
    const byStage = { upcoming: [], launch: [], surge: [] };
    for (const e of list) if (e.stage && byStage[e.stage]) byStage[e.stage].push(e);
    const counts = {
      all: byStage.upcoming.length + byStage.launch.length + byStage.surge.length,
      upcoming: byStage.upcoming.length,
      launch: byStage.launch.length,
      surge: byStage.surge.length,
    };
    counts.fresh = freshList.length;
    counts.all += freshList.length;
    // 「今日新增」按未过滤的全量算，否则一开筛选数字就跳
    counts.new = [...list, ...freshAll].filter((e) => e.is_new === true && !flagGet('hide', e.item_id)).length;
    // 一屏只能看一个阶段时，胶囊比滚动条有用：点一下就知道今天哪一池有货。
    const pills = [
      ['all', '全部'],
      // 顺序与分区保持一致：创意新游 → 抢跑 → 首发 → 黑马
      ...(counts.fresh ? [['fresh', '创意新游']] : []),
      ['upcoming', '抢跑'],
      ['launch', '首发'],
      ['surge', '黑马'],
    ]
      .map(([k, t]) => `<button class="pill${state.pool === k ? ' on' : ''}" data-pool="${k}">${t} <span class="pn">${counts[k]}</span></button>`)
      .join('');
    const noHit = list.length
      ? ''
      : `<div class="empty">${
          state.starOnly
            ? '还没有收藏的作品。在卡片右上角点 ☆，这里就只列你标星的。'
            : '没有匹配的作品。换个关键词，或把快捷筛选取消。'
        }</div>`;
    // 本地 /api/board 不带 stage（分池是导出时才算的），这时候按平铺网格渲染，
    // 否则本地开发页会显示「三个池子全是 0 款」这种假空缺。
    const unpooled = list.length > 0 && counts.all === 0;
    // 创意新游永远占第一块：空池也留标题和一句说明，否则读者会以为这个板块被删了
    const poolKeys = ['fresh', ...Object.keys(poolHeads)];
    const stages = unpooled ? [] : state.pool === 'all' ? poolKeys : [state.pool];
    // 胶囊靠左、时间选择靠右，同一行；网格与它们共用 wrap 的左右边界，
    // 所以这里不再包白色容器，卡片直接铺在 #F4F5F7 上。
    const gf = [
      ['newOnly', `今日新增 (${counts.new || 0})`],
      ['hideMajor', '隐藏大厂'],
      ['wishOnly', 'Steam 愿望单上榜'],
      ['biliOnly', '有 B 站热度'],
    ]
      .map(([k, t]) => {
        const off = k === 'newOnly' && !counts.new ? ' disabled' : '';
        return `<label class="tg sm${off}"><input type="checkbox" data-gf="${k}"${state[k] ? ' checked' : ''}${off} />${t}</label>`;
      })
      .join('');
    // 重点游戏固定读完整数据：三池不吃时间窗口，留着「近 X 天」只会让人以为切了会影响名单
    bodyHtml =
      `<div class="gametool">${unpooled ? '' : `<div class="pills">${pills}</div>`}` +
      `<div class="gfilters">${gf}</div>` +
      `<input class="q" type="search" data-q="game" value="${esc(state.q)}" placeholder="搜游戏名 / 发行商 / 事实" /></div>` +
      (unpooled
        ? `<div class="poolhead"><span class="ph-t">全部</span><span class="ph-c">${list.length} 款</span></div>` +
          `<div class="grid">` +
          (() => { let fc = 0; return list.map((e, i) => gameCard(e, { rank: i + 1 })).join(''); })() +
          `</div>`
        : '') +
      stages
        .map((stage) => {
          if (stage === 'fresh') {
            const head = `<div class="poolhead"><span class="ph-t">创意新游</span><span class="ph-d">近 7 天曝光</span><span class="ph-c">${freshList.length} 款</span></div>`;
            if (!freshList.length) return `${head}<div class="poolempty">今天还没有刚曝光的独立新游</div>`;
            return (
              head +
              `<div class="grid">` +
              freshList.map((e, i) => gameCard(e, { fresh: true, rank: i + 1 })).join('') +
              `</div>`
            );
          }
          const rows = byStage[stage] || [];
          const h = poolHeads[stage];
          const headHtml = `<div class="poolhead"><span class="ph-t">${h.t}</span><span class="ph-d">${h.d}</span><span class="ph-c">${rows.length} 款</span></div>`;
          if (!rows.length) return `${headHtml}<div class="poolempty">今天这一池没有新标的</div>`;
          return (
            headHtml +
            `<div class="grid">` +
            // 焦点标只在每池最靠前的 1–2 款上挂：全员挂等于没标
            (() => { let fc = 0; return rows.map((e, i) => gameCard(e, { rank: i + 1 })).join(''); })() +
            `</div>`
          );
        })
        .join('');
    bodyHtml = noHit + bodyHtml;
  } else {
    // 新闻详情抽屉按 id 回取：登记当前这一屏（含「只看收藏」补进来的），与游戏各自独立。
    for (const e of list) NEWS_ENTRIES.set(String(e.item_id), e);
    // 首屏只放 15 条：再往下就是「今天第三条以后的事」，不该让人先滚屏再思考。
    const TOP = 15;
    const shown = state.topicOpen ? list : list.slice(0, TOP);
    if (!list.length) {
      bodyHtml = `<div class="empty">${
        state.starOnly
          ? '还没有收藏的条目。在条目右上角点 ☆，这里就只列你标星的。'
          : '没有匹配的条目。换个关键词，或把筛选清掉。'
      }</div>`;
    } else {
      bodyHtml = `<div class="newsgrid">${shown
        .map((e, i) => card(e, e.pass !== false, i === 0, i ? shown[i - 1].source_name : null, radar))
        .join('')}</div>`;
      const rest = list.length - shown.length;
      if (rest > 0) {
        bodyHtml += `<button class="expand" data-act="expand">展开剩余 ${rest} 条</button>`;
      }
    }
  }

  // 选题页是「一张白纸上的一条清单」，装进白卡片；重点游戏页是一堆白卡片本身，
  // 再套一层白框就是白框套白卡，所以那边直接铺在冷灰底上。
  if (stale()) return;
  el.innerHTML =
    radar === 'game'
      ? mk + ris + bodyHtml
      : mk + ris + head + bodyHtml;

}

/** 极简 markdown：够渲染我们自己生成的日报就行。 */
function md(src) {
  const lines = src.split('\n');
  const out = [];
  let inList = false;
  let mdH3 = 0;
  const inline = (s) =>
    esc(s)
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, label, url) => safeUrl(url.replace(/&amp;/g, '&')) ? `<a href="${esc(safeUrl(url.replace(/&amp;/g, '&')))}" target="_blank" rel="noopener">${label}</a>` : label)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  for (const raw of lines) {
    const l = raw.replace(/\s+$/, '');
    if (/^- /.test(l)) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${inline(l.slice(2))}</li>`);
      continue;
    }
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
    if (!l.trim()) continue;
    if (l.startsWith('### ')) { mdH3 += 1; out.push(`<h3 id="s${mdH3}">${inline(l.slice(4))}</h3>`); }
    else if (l.startsWith('## ')) out.push(`<h2>${inline(l.slice(3))}</h2>`);
    else if (l.startsWith('# ')) out.push(`<h1>${inline(l.slice(2))}</h1>`);
    else if (l.startsWith('> ')) out.push(`<blockquote>${inline(l.slice(2))}</blockquote>`);
    else if (l === '---') out.push('<hr />');
    // `<sub>` 是我们自己生成的小字注脚（来源、凭什么进池），
    // 不能让 esc() 把它转义成字面量，所以在这里脱壳后再转义内文。
    else if (/^  <sub>/.test(l)) out.push(`<div class="dsub">${inline(l.trim().replace(/^<sub>/, '').replace(/<\/sub>$/, ''))}</div>`);
    else out.push(`<p>${inline(l)}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('');
}

function poolName(k) {
  return { upcoming: '抢跑', launch: '首发', surge: '黑马' }[k] || k;
}

/**
 * 存档 = 按周复盘，不是按天翻流水账。
 *
 * 按天平铺的根本问题：一款游戏、一个话题会连着几天各占一条，
 * 一周看下来全是「GTA6 补丁 / GTA6 原声 / GTA6 销量」。
 * 所以后端（src/archive.ts）按自然周把同类条目并成一组、把三池去重，
 * 这里只负责把「一周里真正有几件事」摊开给人看。
 */
async function renderArchive() {
  const el = $('#view-archive');
  el.innerHTML = '<div class="empty">载入中…</div>';
  try {
    const weeks = await apiCached(DATA('archive-weekly'));
    const picks = await apiCached(DATA('weekly-picks')).catch(() => null);
    if (!Array.isArray(weeks) || !weeks.length) {
      el.innerHTML = '<div class="empty">还没有可复盘的存档。云端每天跑一次后这里就会有数据。</div>';
      return;
    }
    const cur = weeks.find((w) => w.key === state.week) ?? weeks[0];
    // 周切换收进右上角一个下拉：一排胶囊太占地方，也容易和顶部导航抢注意力。
    const weekSel = `<select class="sel" data-weeksel aria-label="选择复盘周">${weeks
      .map((w) => `<option value="${esc(w.key)}"${w.key === cur.key ? ' selected' : ''}>${esc(w.label)}</option>`)
      .join('')}</select>`;

    const groups = cur.topics
      .map((g, i) => {
        const rel = g.related.length
          ? `<button class="wg-more" data-more="${i}" data-n="${g.related.length}">还有 ${g.related.length} 条同类</button>
             <div class="wg-rel" id="wrel${i}" hidden>${g.related
               .map(
                 (r) =>
                   `<a class="wg-ri" href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener"><span>${esc(r.title)}</span><em>${esc(r.source)}</em></a>`
               )
               .join('')}</div>`
          : '';
        return `<article class="wg">
          <div class="wg-rank">${i + 1}</div>
          <div class="wg-body">
            <a class="wg-t" href="${esc(safeUrl(g.url))}" target="_blank" rel="noopener">${esc(g.title)}</a>
            <div class="wg-meta"><b>${g.total}</b> 分 · ${esc(g.source)} · ${esc(relTime(g.published_at))}${
              g.by === 'game' && g.game ? ` · ${esc(g.game)}` : ''
            }</div>
            ${rel}
          </div>
        </article>`;
      })
      .join('');

    const poolBlock = (k) => {
      const list = cur.games[k] ?? [];
      if (!list.length) return ''; // 本周这一池没出货就整块不渲染，别留空标题占地方
      return `<div class="wp">
        <div class="wp-h">${poolName(k)}<span>${list.length}</span></div>
        ${list
          .map((g, i) => {
            const img = g.cover || g.shot || g.image;
            const id = `arc:${cur.key}:${k}:${i}`;
            // 抽屉读的是 BoardEntry，这里拼一个同形的壳，点开就是同一套详情。
            GAME_ENTRIES.set(id, {
              item_id: id,
              title: g.name,
              games: [g.name],
              stage: g.pool,
              stage_score: g.score,
              stage_label: g.stage_label || null,
              verdict: g.verdict,
              angle: g.angle || null,
              facts: g.facts,
              url: g.url,
              image: g.cover || g.image || null,
              shot: g.cover || g.shot || null,
              appid: g.appid ?? null,
              source_name: g.source,
            });
            const pills = (g.pills || []).map((p) => `<i class="wpill">${esc(p)}</i>`).join('');
            return `<div class="wgi" data-id="${esc(id)}" data-rank="${i + 1}" role="button" tabindex="0">
              ${img ? `<img src="${esc(img)}" alt="" loading="lazy" />` : '<i class="wgi-ph"></i>'}
              <span class="wgi-b">
                <b>${esc(g.name)}</b>
                <span class="wgi-pills">${pills}${
                  g.days > 1 ? `<i class="wpill dim">上榜 ${g.days} 天</i>` : ''
                }</span>
              </span>
              <span class="wgi-s">${g.score}</span>
            </div>`;
          })
          .join('')}
      </div>`;
    };

    // 底部入口：原始 Markdown 日报，按天列出来，方便整段复制发群。
    const days = [];
    for (let t = Date.parse(`${cur.from}T12:00:00+08:00`); ; t += 86400000) {
      const d = new Date(t + 8 * 3600000).toISOString().slice(0, 10);
      if (d > cur.to) break;
      days.push(d);
    }
    // 本周还在进行中时，未来几天没有日报；本地 `/api/digest` 对不存在的日期直接 404，
    // 所以逐天兜住——一天拿不到不该让整块存档变错误页。
    const raws = await Promise.all(
      days.map(async (d) => {
        try {
          const g = await getDigest(d);
          // 静态模式下拿不到某天会回退成「最新一篇」，绝不能把 12-03 的框里塞 12-01 的正文。
          return { date: d, md: g && g.date === d ? (g.markdown ?? '') : '' };
        } catch {
          return { date: d, md: '' };
        }
      })
    );
    const rawRows = raws
      .filter((r) => r.md)
      .map(
        (r) => `<div class="wraw-row">
          <div class="wraw-h"><b>${esc(r.date)}</b><button class="mini" data-copy="${esc(r.date)}">复制 Markdown</button></div>
          <pre class="wraw-md" id="wmd-${esc(r.date)}">${esc(r.md)}</pre>
        </div>`
      )
      .join('');

    const wPool = { upcoming: '抢跑', launch: '首发', surge: '黑马' };
    const picksBlock =
      picks && (picks.topics?.length || picks.games?.length)
        ? `<section class="wpk">
            <div class="wpk-h"><b>本周精选</b><span>近 7 天 · 选题 ${picks.topics?.length || 0} · 游戏 ${picks.games?.length || 0}</span><button class="mini" data-copyweek>复制周报</button></div>
            <div class="wpk-cols">
              <div class="wpk-col"><h4>值得做的选题</h4>${
                (picks.topics || [])
                  .map((t) => `<a class="wpk-i" href="${esc(safeUrl(t.url))}" target="_blank" rel="noopener"><i>${t.total}</i><span>${esc(t.title)}</span></a>`)
                  .join('') || '<div class="empty">这一周没有过线的选题</div>'
              }</div>
              <div class="wpk-col"><h4>值得关注的游戏</h4>${
                (picks.games || [])
                  .map((g) => `<a class="wpk-i" href="${esc(safeUrl(g.url))}" target="_blank" rel="noopener"><i>${g.score}</i><span>${esc(g.name)}</span><em>${esc(wPool[g.pool] || '')}</em></a>`)
                  .join('') || '<div class="empty">这一周没有池子出货</div>'
              }</div>
            </div>
          </section>`
        : '';
    el.innerHTML = `
      ${picksBlock}
      <div class="archbar">${weekSel}</div>
      <div class="wk">
        <section class="wk-col">
          <div class="wk-head">重点新闻复盘<span>${cur.counts.groups} 组 / ${cur.counts.topics} 条</span></div>
          ${groups || '<div class="empty">这一周没有过线的重点新闻</div>'}
        </section>
        <aside class="wk-col wk-side">
          <div class="wk-head">重点游戏<span>${cur.counts.games} 款</span></div>
          ${['upcoming', 'launch', 'surge'].map(poolBlock).join('') || '<div class="empty">这一周三池没出货</div>'}
        </aside>
      </div>
      <details class="wraw">
        <summary>本周原始日报（${rawRows ? '按天，可复制发群' : '暂无'}）</summary>
        ${rawRows || '<div class="empty">这一周的日报还没生成</div>'}
      </details>`;

    const wbtn = el.querySelector('[data-copyweek]');
    if (wbtn && picks) {
      wbtn.addEventListener('click', async () => {
        const lines = ['## 本周精选（近 7 天）', '', '### 值得做的选题'];
        (picks.topics || []).forEach((t, i) =>
          lines.push(`${i + 1}. ${t.title}（${t.total} 分 · ${t.source}）${t.angle ? `\n   角度：${t.angle}` : ''}\n   ${t.url}`)
        );
        lines.push('', '### 值得关注的游戏');
        (picks.games || []).forEach((g, i) => lines.push(`${i + 1}. ${g.name}（${wPool[g.pool] || g.pool} · ${g.score} 分）\n   ${g.url}`));
        const ok = await copyText(lines.join('\n'));
        toast(ok ? '已复制周报' : '复制失败，请手动选择');
      });
    }
    el.querySelectorAll('[data-weeksel]').forEach((sel) =>
      sel.addEventListener('change', () => {
        state.week = sel.value;
        renderArchive();
      })
    );
    el.querySelectorAll('.wg-more').forEach((b) =>
      b.addEventListener('click', () => {
        const box = $(`#wrel${b.dataset.more}`);
        if (!box) return;
        box.hidden = !box.hidden;
        b.textContent = box.hidden ? `还有 ${b.dataset.n} 条同类` : '收起同类';
      })
    );
    el.querySelectorAll('[data-copy]').forEach((b) =>
      b.addEventListener('click', async () => {
        const pre = $(`#wmd-${b.dataset.copy}`);
        if (!pre) return;
        try {
          await navigator.clipboard.writeText(pre.textContent ?? '');
          b.textContent = '已复制';
        } catch {
          // 非 https / 无权限时退回选中文本，让人自己按 ⌘C
          const r = document.createRange();
          r.selectNodeContents(pre);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          b.textContent = '已选中，按 ⌘C';
        }
        setTimeout(() => (b.textContent = '复制 Markdown'), 1600);
      })
    );
  } catch (e) {
    failBox(el, e, 'archive');
  }
}

async function renderSources() {
  const el = $('#view-sources');
  el.innerHTML = '<div class="empty">载入中…</div>';
  let rows;
  try {
    rows = await getSources();
  } catch (e) {
    return failBox(el, e, 'sources');
  }
  el.innerHTML = `
    <div class="table-wrap">
    <table class="srctbl">
      <thead><tr><th>信源</th><th>角色</th><th>分级</th><th>产出</th><th>最近成功</th><th>状态</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (s) => `
          <tr>
            <td>${esc(s.name)}<br /><span style="color:var(--dim);font-size:11px;font-family:var(--mono)">${esc(s.type)} · ${esc(s.id)}</span></td>
            <td><span class="pill">${esc(s.role)}</span></td>
            <td><span class="pill ${s.tier === 3 ? 't3' : ''}">${s.tier === 3 ? '一手' : s.tier === 2 ? '准一手' : '二手'}</span></td>
            <td class="num">${s.yield_count}</td>
            <td class="num">${s.last_ok_at ? relTime(s.last_ok_at) : '—'}</td>
            <td>${
              !s.enabled
                ? '<span class="pill">已停用</span>'
                : s.fail_streak > 0
                  ? `<span class="pill bad">连败 ${s.fail_streak}</span>`
                  : '<span class="pill ok">正常</span>'
            }</td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>
    </div>`;
}

/* ------------------------------------------------------------------ 今日重点 */

// 三条线沿用原来的数据行（重点游戏 / 重点新闻 / 推特素材），首页各取一条合格稿。
const TODAY_LINES = [
  ['game', '重点游戏'],
  ['topic', '重点新闻'],
  ['social', '推特素材'],
];
const TODAY_LINE_LABEL = Object.fromEntries(TODAY_LINES);
const TODAY_TZ_OFFSET = 8 * 3600000;
const TODAY_DAY_KEY = 'radar.today.v1';
const TODAY_FAV_KEY = 'radar.today.fav.v1';
const TODAY_READ_KEY = 'radar.today.read.v1';
const TODAY_MEM = new Map();
const TODAY_GROUPS = new Map();

// localStorage 不可用（隐私模式 / 配额满 / 被禁用）时退回内存，页面功能不崩。
function todayStorageGet(key) {
  // 先看内存回退：写 localStorage 失败（配额满但旧值仍可读）时，内存里的才是最新值。
  if (TODAY_MEM.has(key)) return TODAY_MEM.get(key);
  try { return localStorage.getItem(key); } catch { return null; }
}
function todayStorageSet(key, val) {
  const text = String(val);
  try {
    localStorage.setItem(key, text);
    TODAY_MEM.delete(key);
    return true;
  } catch {
    TODAY_MEM.set(key, text);
    return false;
  }
}
function todayJsonGet(key, fallback) {
  const raw = todayStorageGet(key);
  if (raw == null) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
function todayJsonSet(key, value) {
  try { return todayStorageSet(key, JSON.stringify(value)); } catch { return false; }
}

function beijingDayKey(ts = Date.now()) {
  const n = Number(ts);
  const t = Number.isFinite(n) ? n : Date.now();
  return new Date(t + TODAY_TZ_OFFSET).toISOString().slice(0, 10);
}
function beijingDayRange(ts = Date.now()) {
  const key = beijingDayKey(ts);
  const start = Date.parse(`${key}T00:00:00+08:00`);
  return { key, start, end: start + 86400000 };
}
function todayFirstCapturedMs(row) {
  if (!row || typeof row !== 'object') return null;
  const raw = row.first_captured_at;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}
function todayCapturedToday(row, now = Date.now()) {
  const ms = todayFirstCapturedMs(row);
  if (ms == null) return false;
  const { start, end } = beijingDayRange(now);
  return ms >= start && ms <= now && ms < end;
}
function todayTimeText(iso, withDate = false) {
  if (typeof iso !== 'string' || !iso.trim()) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + TODAY_TZ_OFFSET);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  if (!withDate) return `${hh}:${mm}`;
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da} ${hh}:${mm}`;
}

// 链接合并键：忽略协议、www、尾部斜杠、锚点与常见跟踪参数。
// 不用 URL 全局对象，离线 VM / 旧浏览器也能跑。
function todayNormalizeLink(u) {
  const raw = typeof u === 'string' ? u.trim() : '';
  if (!raw) return '';
  const s = raw.replace(/#.*$/, '');
  const m = /^(?:https?:)?\/\/([^/?#]+)([^?#]*)(\?[^#]*)?$/i.exec(s);
  if (m) {
    const host = m[1].toLowerCase().replace(/^www\./, '').replace(/:(?:80|443)$/, '');
    const path = (m[2] || '').replace(/\/+$/, '') || '/';
    const q = (m[3] || '').replace(/^\?/, '').split('&').filter(Boolean)
      .map((pair) => {
        const i = pair.indexOf('=');
        return i >= 0 ? [pair.slice(0, i), pair.slice(i + 1)] : [pair, ''];
      })
      .filter(([k]) => !/^(utm_.*|fbclid|gclid|igshid|mc_cid|mc_eid|spm)$/i.test(k))
      .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    return `${host}${path}${q.length ? `?${q.map(([k, v]) => (v ? `${k}=${v}` : k)).join('&')}` : ''}`;
  }
  if (s.startsWith('/')) return s.replace(/\/+$/, '') || '/';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return '';
  return s.replace(/\/+$/, '').toLowerCase();
}
function todayRowId(line, row, fallback = 0) {
  const raw = line === 'social'
    ? (row && (row.key ?? row.item_id ?? row.url ?? row.title))
    : (row && (row.item_id ?? row.key ?? row.url ?? row.title));
  return `${line}:${raw != null && raw !== '' ? String(raw) : `idx-${fallback}`}`;
}
function todayRowLinks(row) {
  const out = new Set();
  if (!row || typeof row !== 'object') return out;
  const add = (u) => {
    const k = todayNormalizeLink(typeof u === 'string' ? u : u && typeof u === 'object' ? u.url : '');
    if (k) out.add(k);
  };
  add(row.url);
  add(row.link);
  add(row.original_url);
  for (const arr of [row.alt_urls, row.altUrls, row.links, row.original_urls, row.also_urls, row.alsoUrls]) {
    if (Array.isArray(arr)) for (const a of arr) add(a);
  }
  return out;
}
function todayRowEvents(row) {
  const out = new Set();
  if (!row || typeof row !== 'object') return out;
  for (const k of ['event_id', 'eventId', 'event', 'event_key', 'eventKey']) {
    const v = row[k];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' && typeof v !== 'number') continue;
    const key = k === 'eventId' ? 'event_id' : k === 'eventKey' ? 'event_key' : k;
    out.add(`${key}:${String(v).trim().toLowerCase()}`);
  }
  return out;
}

function todayRowsOf(line, data) {
  if (!data || typeof data !== 'object') return [];
  const take = (arr) => (Array.isArray(arr) ? arr : []);
  if (line === 'game' && !Array.isArray(data)) {
    const out = [];
    const seen = new Set();
    const add = (list) => {
      for (const row of take(list)) {
        if (!row || typeof row !== 'object') continue;
        const id = todayRowId('game', row, out.length);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(row);
      }
    };
    // 与重点游戏页的展示顺序一致：创意新游在前，再抢跑 / 首发 / 黑马
    add(data.fresh);
    add(data.entries);
    return out;
  }
  return take(Array.isArray(data) ? data : data.entries).filter((r) => r && typeof r === 'object');
}

function todayDayState(now = Date.now()) {
  const date = beijingDayKey(now);
  const raw = todayJsonGet(TODAY_DAY_KEY, null);
  let st = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  let fresh = !st || st.date !== date;
  if (fresh) st = { date, read: [], skipped: [], undo: [] };
  if (!Array.isArray(st.read)) st.read = [];
  if (!Array.isArray(st.skipped)) st.skipped = [];
  if (!Array.isArray(st.undo)) st.undo = [];
  st.read = st.read.filter((x) => typeof x === 'string');
  st.skipped = st.skipped.filter((x) => typeof x === 'string');
  if (fresh) todayJsonSet(TODAY_DAY_KEY, st);
  return st;
}

const TODAY_PER_LINE = 3;
const TODAY_LOOKAHEAD = 12;

function todaySelectCandidates(rowsByLine, dayState, now = Date.now()) {
  const read = new Set((dayState && dayState.read) || []);
  const skipped = new Set((dayState && dayState.skipped) || []);
  const picked = [];
  for (const [line] of TODAY_LINES) {
    const rows = Array.isArray(rowsByLine && rowsByLine[line]) ? rowsByLine[line] : [];
    let n = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== 'object') continue;
      if (row.pass === false) continue;
      if (!todayCapturedToday(row, now)) continue;
      const id = todayRowId(line, row, i);
      if (read.has(id) || skipped.has(id)) continue;
      picked.push({
        line,
        lineLabel: TODAY_LINE_LABEL[line] || line,
        id,
        row,
        links: todayRowLinks(row),
        events: todayRowEvents(row),
      });
      n += 1;
      if (n >= TODAY_LOOKAHEAD) break;
    }
  }
  return picked;
}
function todayGroupPicks(picks) {
  const groups = [];
  for (const p of picks) {
    const hits = groups.filter((x) =>
      [...p.links].some((k) => x.linkKeys.includes(k)) || [...p.events].some((k) => x.eventKeys.includes(k)));
    let g;
    if (!hits.length) {
      g = { id: '', lines: [], origins: [], linkKeys: [], eventKeys: [] };
      groups.push(g);
    } else {
      g = hits[0];
      // 一个候选同时连到多个已有组（如社媒原链接指 A、备用链接指 B）：全部并进一组，
      // 不能只加入第一个、让另一个组继续作为重复卡片展示。
      for (const other of hits.slice(1)) {
        for (const o of other.origins) if (!g.origins.includes(o)) g.origins.push(o);
        for (const line of other.lines) if (!g.lines.includes(line)) g.lines.push(line);
        for (const k of other.linkKeys) if (!g.linkKeys.includes(k)) g.linkKeys.push(k);
        for (const k of other.eventKeys) if (!g.eventKeys.includes(k)) g.eventKeys.push(k);
        const at = groups.indexOf(other);
        if (at >= 0) groups.splice(at, 1);
      }
    }
    g.origins.push(p);
    if (!g.lines.includes(p.line)) g.lines.push(p.line);
    for (const k of p.links) if (!g.linkKeys.includes(k)) g.linkKeys.push(k);
    for (const k of p.events) if (!g.eventKeys.includes(k)) g.eventKeys.push(k);
  }
  for (const g of groups) g.id = g.origins.map((o) => o.id).join('|');
  return groups;
}
function todayBoardFor(rowsByLine, dayState, now = Date.now()) {
  const picks = todaySelectCandidates(rowsByLine, dayState, now);
  const groups = todayGroupPicks(picks);
  const groupOf = new Map();
  for (const g of groups) for (const o of g.origins) groupOf.set(o.id, g);
  const picksOf = (line) => picks.filter((p) => p.line === line);
  const lineGroups = {};
  for (const [line] of TODAY_LINES) {
    const seen = new Set();
    const arr = [];
    for (const p of picksOf(line)) {
      const g = groupOf.get(p.id);
      if (!g || seen.has(g.id)) continue;
      seen.add(g.id);
      arr.push(g);
      if (arr.length >= TODAY_PER_LINE) break;
    }
    lineGroups[line] = arr;
  }
  const byLine = {};
  for (const [line] of TODAY_LINES) byLine[line] = [];
  const used = new Set();
  for (const [line] of TODAY_LINES) {
    for (const p of picksOf(line)) {
      if (byLine[line].length >= TODAY_PER_LINE) break;
      const g = groupOf.get(p.id);
      if (!g) continue;
      if (byLine[line].includes(g)) continue;
      if (used.has(g.id)) continue; // 跨榜同题只显示一张；空出的位由本线下一条补上
      byLine[line].push(g);
      used.add(g.id);
    }
  }
  const flat = [];
  for (const [line] of TODAY_LINES) for (const g of byLine[line]) flat.push(g);
  return { groups: flat, byLine, lineGroups };
}
function todayPicksFor(rowsByLine, dayState, now = Date.now()) {
  return todayBoardFor(rowsByLine, dayState, now).groups;
}

const TODAY_KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/;
const TODAY_HAN_RE = /[\u3400-\u9fff]/;
function todayText(v) {
  return typeof v === 'string' || typeof v === 'number'
    ? String(v).replace(/\s+/g, ' ').trim()
    : '';
}
function todayIsChinese(v) {
  const t = todayText(v);
  return !!t && TODAY_HAN_RE.test(t) && !TODAY_KANA_RE.test(t);
}
function todayHookTitle(v) {
  return todayText(v).replace(/^可以考虑这样写\s*[：:]\s*/, '').replace(/[。；;]+$/g, '').trim();
}
function todayTitleOf(line, row) {
  if (!row || typeof row !== 'object') return '';
  if (line === 'game') {
    const names = [];
    const push = (v) => {
      const s = todayText(v);
      if (s && !names.includes(s)) names.push(s);
    };
    for (const key of ['name_cn', 'game_name_cn', 'cn_name', 'game_key']) push(row[key]);
    if (Array.isArray(row.games)) for (const g of row.games) push(g);
    const rawName = names[0] || '';
    const strip = (s) => {
      const m = /^《(.+)》$/.exec(s);
      return m ? m[1].trim() : s;
    };
    const zhName = names.find(todayIsChinese);
    if (zhName) return strip(zhName);
    const article = [row.title_zh, row.title].map(todayText).find(todayIsChinese);
    if (article) return strip(article);
    const hook = [row.angle, cleanVerdict(row.verdict), row.pool_why, row.summary]
      .map((v, i) => (i === 0 ? todayHookTitle(v) : todayText(v)))
      .find(todayIsChinese);
    if (hook) return todayHookTitle(hook);
    return todayText([row.title_zh, row.title].find(Boolean)) || rawName;
  }
  if (line === 'social') {
    const candidates = [row.cn_hook, row.title_zh, row.title, row.why, row.media_tip]
      .map(todayText).filter(Boolean);
    return candidates.find(todayIsChinese) || candidates[0] || '';
  }
  const candidates = [row.title_zh, row.title].map(todayText).filter(Boolean);
  return candidates.find(todayIsChinese) || candidates[0] || '';
}
function todaySourceOf(line, row) {
  if (!row || typeof row !== 'object') return '';
  const source = row.source_name || row.sourceName || row.source || row.author;
  if (source) return String(source).trim();
  if (line === 'social') {
    if (row.platform === 'youtube') return 'YouTube';
    if (row.platform === 'bilibili') return 'B站';
    return '图文';
  }
  return '';
}
function todayScoreOf(line, row) {
  if (!row || typeof row !== 'object') return null;
  const n = line === 'game' && row.stage_score != null ? row.stage_score : row.total;
  const num = Number(n);
  return Number.isFinite(num) ? Math.round(num) : null;
}
function todayImageOf(line, row) {
  if (!row || typeof row !== 'object') return '';
  if (line === 'game' || line === 'topic') return cardImage(row) || '';
  if (line === 'social') {
    const g = socImgOf(row);
    return g[0] || '';
  }
  return '';
}
function todayReleaseInfo(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const parts = t.split(/[。；;\n｜|]/).map((x) => x.trim()).filter(Boolean);
  const hit = parts.find((p) => /(发售|上线|推出|抢先体验|Early Access|EA\b|公测|测试|定档|Steam|PlayStation|PS5|Xbox|Switch|iOS|Android|PC\b|端游|手游|主机)/i.test(p));
  return hit ? (hit.length > 56 ? hit.slice(0, 56) : hit) : '';
}
function todayFactOf(line, row) {
  if (!row || typeof row !== 'object') return '';
  const clean = (v) => todayText(v).replace(/^结论\s*[：:]\s*/, '').trim();
  const title = todayTitleOf(line, row);
  const norm = (x) => String(x || '').replace(/[\s\p{P}\p{S}]/gu, '');
  const grams = (x) => { const n = norm(x); const set = new Set(); for (let i = 0; i + 1 < n.length; i++) set.add(n.slice(i, i + 2)); return set; };
  const overlap = (x, y) => {
    const a = grams(x), b = grams(y);
    if (!a.size || !b.size) return 0;
    let hit = 0;
    for (const g of a) if (b.has(g)) hit++;
    return (2 * hit) / (a.size + b.size);
  };
  // 一句有效事实必须「标题之外」：复述标题（或高度重合）的候选直接跳过，换下一句。
  const fresh = (x) => {
    const t = clean(x);
    if (!t) return '';
    if (title && (norm(t) === norm(title) || overlap(t, title) >= 0.6)) return '';
    return t;
  };
  let out = '';
  let prefix = '';
  if (line === 'game') {
    const pool = [cleanVerdict(row.verdict), clean(row.summary)].map(clean).filter(Boolean);
    const usable = pool.map(fresh).filter(Boolean);
    // 优先拿「平台 / 发售」这一句；没有再看第一条不复述标题的摘要。
    const REL = /发售|上线|Steam|PlayStation|PS5|PS4|Xbox|Switch|iOS|Android|PC\b|抢先体验|Early Access|公测|测试|定档/i;
    out = usable.find((x) => REL.test(x)) || usable[0] || '';
    const rawStage = clean(row.stage_label);
    // 内部 stage 值（fresh/upcoming/…）不直接露给读者，翻成中文；能拿到 label 就用 label。
    const STAGE_ZH = { upcoming: '尚未发售', launch: '已发售', surge: '黑马', fresh: '创意新游' };
    const stage = rawStage || STAGE_ZH[clean(row.stage)] || '';
    // 发售 / 测试状态本身就是「有效事实」：verdict 里没说就补在最前。
    if (stage && out && !/发售|已上线|已开|测试|抢先|EA|公测|预约|创意新游/.test(out)) prefix = stage + ' · ';
    if (!out) { out = pool[0] || ''; if (stage) prefix = stage + ' · '; }
    // 裁决里没写平台 / 发售，就从摘要 / facts 里补一句现成的；不新增模型、不改原字段。
    if (out && !REL.test(out)) {
      const extra = todayReleaseInfo(clean(row.summary) + ' ' + clean(row.facts));
      if (extra && overlap(extra, title) < 0.6 && !norm(out).includes(norm(extra))) out = out + ' · ' + extra;
    }
  } else if (line === 'social') {
    const p = String(row.platform || '').toLowerCase();
    const plat = p === 'bilibili' ? 'B站' : p === 'youtube' ? 'YouTube' : p === 'web' ? '网页' : clean(row.platform);
    const plays = Number(row.plays || 0);
    const stat = plays > 0 ? `${plat || '社媒'} ${plays >= 10000 ? (plays / 10000).toFixed(1) + ' 万' : plays} 播放` : '';
    out = [clean(row.why), clean(row.media_tip), cleanVerdict(row.verdict)].map(fresh).find(Boolean) || '';
    if (stat) prefix = stat + (out ? ' · ' : '');
  } else {
    out = [cleanVerdict(row.verdict), clean(row.summary)].map(fresh).find(Boolean) || clean(row.summary) || clean(row.angle);
  }
  if (!out && line !== 'social') {
    const facts = clean(row.facts);
    if (facts) out = facts.split(/[｜|]/).map((x) => x.trim()).filter(Boolean).slice(0, 2).join(' · ');
  }
  return (prefix + out).replace(/\s+/g, ' ').trim();
}
function todayExtraLinks(row) {
  const out = [];
  const seen = new Set();
  if (!row || typeof row !== 'object') return out;
  const primary = todayNormalizeLink(row.url);
  const add = (u) => {
    const raw = typeof u === 'string' ? u : u && typeof u === 'object' ? u.url : '';
    const s = String(raw || '').trim();
    const k = todayNormalizeLink(s);
    if (!s || !k || k === primary || seen.has(k)) return;
    seen.add(k);
    out.push(s);
  };
  add(row.url_alt);
  add(row.also_url);
  for (const arr of [row.alt_urls, row.altUrls, row.links, row.original_urls, row.also_urls, row.alsoUrls]) {
    if (Array.isArray(arr)) for (const a of arr) add(a);
  }
  return out;
}

function todayFavs() {
  const v = todayJsonGet(TODAY_FAV_KEY, {});
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function todaySaveFavs(map) {
  return todayJsonSet(TODAY_FAV_KEY, map);
}
/**
 * 收藏的稳定匹配：group.id 是「全部原文 ID 按加入顺序拼接」——后续导出补一个跨榜出处、
 * 或来源顺序变化，id 就变了。这里先按 id 精确找，再退回「共享任一原文 ID」的已有收藏。
 * 返回**全部**命中的旧键：A、B 分别收藏过、之后合并成一张卡时，取消要一次清掉两条，
 * 否则删一条另一条仍命中，星标灭不掉。
 */
function todayFavEntriesFor(group, favs) {
  const map = favs || todayFavs();
  if (!group) return [];
  const out = [];
  const seen = new Set();
  const key = String(group.id || '');
  if (key && map[key]) { out.push([key, map[key]]); seen.add(key); }
  const ids = new Set((Array.isArray(group.origins) ? group.origins : []).map((o) => o && String(o.id || '')).filter(Boolean));
  if (!ids.size) return out;
  for (const k of Object.keys(map)) {
    if (seen.has(k)) continue;
    const snap = map[k];
    const origins = snap && Array.isArray(snap.origins) ? snap.origins : [];
    if (origins.some((o) => o && ids.has(String(o.id || '')))) out.push([k, snap]);
  }
  return out;
}
function todayFavEntryFor(group, favs) {
  const all = todayFavEntriesFor(group, favs);
  return all.length ? all[0] : null;
}
/** 把命中的收藏全删掉，并返回可一次撤销的批量记录（旧键 → 原快照）。 */
function todayRemoveFavHits(hits, favs) {
  const snapshots = {};
  const ids = [];
  for (const [k, snap] of hits) {
    delete favs[k];
    snapshots[k] = snap;
    ids.push(k);
  }
  return { type: 'fav', op: 'remove', ids, snapshots, id: ids[0], snapshot: snapshots[ids[0]] };
}
function todayReadLog() {
  const v = todayJsonGet(TODAY_READ_KEY, {});
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function todaySaveReadLog(map) {
  return todayJsonSet(TODAY_READ_KEY, map);
}
function todaySnapshot(group) {
  const origins = (group.origins || []).map((o) => ({ line: o.line, id: o.id, row: o.row }));
  let saved = null;
  try { saved = JSON.parse(JSON.stringify(origins)); } catch { saved = origins; }
  return {
    id: group.id,
    lines: Array.isArray(group.lines) ? group.lines.slice() : [],
    savedAt: new Date().toISOString(),
    origins: saved,
  };
}
function todaySnapshotGroup(snap) {
  if (!snap || typeof snap !== 'object' || !Array.isArray(snap.origins) || !snap.origins.length) return null;
  const origins = [];
  for (const o of snap.origins) {
    if (!o || !o.row || typeof o.row !== 'object') continue;
    const line = TODAY_LINE_LABEL[o.line] ? o.line : 'topic';
    const row = o.row;
    origins.push({
      line,
      lineLabel: TODAY_LINE_LABEL[line],
      id: String(o.id || todayRowId(line, row)),
      row,
      links: todayRowLinks(row),
      events: todayRowEvents(row),
    });
  }
  if (!origins.length) return null;
  const lines = Array.isArray(snap.lines) && snap.lines.length
    ? snap.lines.filter((l) => TODAY_LINE_LABEL[l])
    : origins.map((o) => o.line);
  return {
    id: String(snap.id || origins.map((o) => o.id).join('|')),
    lines: [...new Set(lines)],
    origins,
    snapshot: true,
  };
}
function todayMineEntries() {
  const favs = todayFavs();
  const reads = todayReadLog();
  const out = [];
  for (const [id, snap] of Object.entries(favs)) {
    const group = todaySnapshotGroup(snap);
    if (!group) continue;
    out.push({ key: `mine:fav:${id}`, id, kind: 'fav', label: '收藏', group, savedAt: String((snap && snap.savedAt) || '') });
  }
  for (const [id, snap] of Object.entries(reads)) {
    if (favs[id]) continue;
    const group = todaySnapshotGroup(snap);
    if (!group) continue;
    out.push({ key: `mine:read:${id}`, id, kind: 'read', label: '已读', group, savedAt: String((snap && snap.savedAt) || '') });
  }
  out.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  return out;
}
function todayFindGroup(id) {
  const key = String(id == null ? '' : id);
  if (!key) return null;
  if (TODAY_GROUPS.has(key)) return TODAY_GROUPS.get(key);
  if (key.startsWith('mine:fav:') || key.startsWith('mine:read:')) {
    const fav = key.startsWith('mine:fav:');
    const gid = key.slice(fav ? 'mine:fav:'.length : 'mine:read:'.length);
    const map = fav ? todayFavs() : todayReadLog();
    return todaySnapshotGroup(map[gid]);
  }
  const favs = todayFavs();
  if (favs[key]) return todaySnapshotGroup(favs[key]);
  const reads = todayReadLog();
  if (reads[key]) return todaySnapshotGroup(reads[key]);
  return null;
}
function todayPushUndo(day, entry) {
  if (!Array.isArray(day.undo)) day.undo = [];
  day.undo.push({ ...entry, at: new Date().toISOString() });
  if (day.undo.length > 20) day.undo.splice(0, day.undo.length - 20);
}
function todayUndoAction(now = Date.now()) {
  const day = todayDayState(now);
  const entry = day.undo.pop();
  if (!entry) return false;
  if (entry.type === 'fav') {
    const favs = todayFavs();
    if (entry.op === 'add') delete favs[entry.id];
    else if (entry.snapshots && typeof entry.snapshots === 'object') {
      // 新格式：一次撤销恢复整批原键与原快照（A、B 分别收藏后合并取消的情况）
      for (const [k, snap] of Object.entries(entry.snapshots)) favs[k] = snap;
    } else if (entry.snapshot) favs[entry.id] = entry.snapshot; // 旧单键撤销记录
    todaySaveFavs(favs);
  } else if (entry.type === 'read') {
    const ids = Array.isArray(entry.ids) ? entry.ids : [];
    day.read = day.read.filter((id) => !ids.includes(id));
    const readLog = todayReadLog();
    if (entry.prev) readLog[entry.id] = entry.prev;
    else delete readLog[entry.id];
    todaySaveReadLog(readLog);
  } else if (entry.type === 'skip') {
    const ids = Array.isArray(entry.ids) ? entry.ids : [];
    day.skipped = day.skipped.filter((id) => !ids.includes(id));
  } else if (entry.type === 'unread') {
    const readLog = todayReadLog();
    if (entry.snapshot) readLog[entry.id] = entry.snapshot;
    todaySaveReadLog(readLog);
    for (const id of entry.ids || []) if (!day.read.includes(id)) day.read.push(id);
  }
  todayJsonSet(TODAY_DAY_KEY, day);
  toast('已撤销');
  return true;
}
function todayApplyAction(act, groupId, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  if (act === 'undo') return todayUndoAction(now);
  const day = todayDayState(now);
  const group = opts.group || todayFindGroup(groupId);
  if (!group) return false;
  const ids = group.origins.map((o) => o.id).filter(Boolean);
  if (act === 'fav') {
    const favs = todayFavs();
    const hits = todayFavEntriesFor(group, favs);
    if (hits.length) {
      const undo = todayRemoveFavHits(hits, favs);
      todaySaveFavs(favs);
      todayPushUndo(day, undo);
      toast('已取消收藏 · 可撤销');
    } else {
      favs[group.id] = todaySnapshot(group);
      todaySaveFavs(favs);
      todayPushUndo(day, { type: 'fav', op: 'add', id: group.id });
      toast('已收藏 · 可撤销');
    }
    todayJsonSet(TODAY_DAY_KEY, day);
    return true;
  }
  if (act === 'unfav') {
    const favs = todayFavs();
    const hits = todayFavEntriesFor(group, favs);
    if (!hits.length) return false;
    const undo = todayRemoveFavHits(hits, favs);
    todaySaveFavs(favs);
    todayPushUndo(day, undo);
    todayJsonSet(TODAY_DAY_KEY, day);
    toast('已移除 · 可撤销');
    return true;
  }
  if (act === 'unread') {
    const readLog = todayReadLog();
    if (!readLog[group.id]) return false;
    const snap = readLog[group.id];
    delete readLog[group.id];
    todaySaveReadLog(readLog);
    const hadIds = day.read.filter((id) => ids.includes(id));
    day.read = day.read.filter((id) => !ids.includes(id));
    todayPushUndo(day, { type: 'unread', id: group.id, ids: hadIds, snapshot: snap });
    todayJsonSet(TODAY_DAY_KEY, day);
    toast('已移除 · 可撤销');
    return true;
  }
  if (act === 'read') {
    const readLog = todayReadLog();
    const prev = readLog[group.id] || null;
    readLog[group.id] = todaySnapshot(group);
    todaySaveReadLog(readLog);
    for (const id of ids) if (!day.read.includes(id)) day.read.push(id);
    todayPushUndo(day, { type: 'read', id: group.id, ids: ids.slice(), prev });
    todayJsonSet(TODAY_DAY_KEY, day);
    toast('已读 · 可撤销');
    return true;
  }
  if (act === 'skip') {
    for (const id of ids) if (!day.skipped.includes(id)) day.skipped.push(id);
    todayPushUndo(day, { type: 'skip', id: group.id, ids: ids.slice() });
    todayJsonSet(TODAY_DAY_KEY, day);
    toast('已跳过 · 可撤销');
    return true;
  }
  return false;
}

function todayLineBadge(line) {
  return `<span class="today-line ${esc(line)}">${esc(TODAY_LINE_LABEL[line] || line)}</span>`;
}
function todayEvidenceHtml(origin, index, opts = {}) {
  const line = origin.line;
  const row = origin.row || {};
  const title = todayTitleOf(line, row) || todaySourceOf(line, row) || '原文';
  const url = safeUrl(row.url || '');
  const source = todaySourceOf(line, row);
  const cap = todayFirstCapturedMs(row) != null ? String(row.first_captured_at).trim() : '';
  const capText = cap ? todayTimeText(cap, true) : '';
  const score = todayScoreOf(line, row);
  const img = todayImageOf(line, row);
  const pool = line === 'game' ? (POOL_LABEL[row.stage] || (row.stage === 'fresh' ? '创意新游' : '')) : '';
  const fields = [];
  const addField = (label, value) => {
    if (value == null) return;
    const text = String(value).trim();
    if (text) fields.push(`<div class="today-ev-field"><span class="today-ev-k">${esc(label)}</span><span class="today-ev-v">${esc(text)}</span></div>`);
  };
  if (line === 'topic') {
    addField('结论', cleanVerdict(row.verdict));
    addField('角度', row.angle);
    addField('摘要', row.summary);
    addField('风险', row.against);
  } else if (line === 'game') {
    const rawName = todayText(row.game_key || (Array.isArray(row.games) && row.games[0]) || '');
    addField('结论', cleanVerdict(row.verdict));
    if (rawName && rawName !== title) addField('原名', rawName);
    addField('入池理由', row.pool_why);
    addField('缺失项', row.angle);
    addField('摘要', row.summary);
    addField('状态', row.stage_label);
  } else {
    addField('卖点', row.why);
    addField('原标题', row.title);
    addField('文案', row.tweet_hook);
    addField('剪辑 / 配图', row.media_tip);
    addField('评论区', row.reply_note);
    addField('平台', row.platform);
  }
  const facts = String(row.facts || '').split('｜').map((x) => x.trim()).filter(Boolean);
  const axes = Array.isArray(row.axes) && row.axes.length
    ? row.axes.map((a) => `${AXIS_LABEL[a.key] || a.key} ${a.score}`).join(' · ')
    : '';
  if (axes) addField('五轴', axes);
  const links = [];
  if (url) links.push({ url, label: '打开原文' });
  for (const extra of todayExtraLinks(row)) {
    const safe = safeUrl(extra);
    if (safe && !links.some((l) => l.url === safe)) links.push({ url: safe, label: '另一原文' });
  }
  const titleHtml = url
    ? `<a class="today-ev-title" href="${esc(url)}" target="_blank" rel="noopener">${esc(title)}</a>`
    : `<span class="today-ev-title">${esc(title)}</span>`;
  return `<section class="today-ev" data-today-line="${esc(line)}" data-captured="${esc(cap)}" data-origin-id="${esc(origin.id || '')}">
    <div class="today-ev-head">
      <div class="today-lines">${todayLineBadge(line)}<span class="today-ev-n">证据 ${index + 1}</span></div>
      ${source ? `<span class="today-ev-src">${esc(source)}</span>` : ''}
    </div>
    ${opts.hideTitle ? '' : titleHtml}
    ${img ? `<img class="today-ev-img" src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />` : ''}
    ${fields.length ? `<div class="today-ev-fields">${fields.join('')}</div>` : ''}
    ${facts.length ? `<ul class="today-ev-facts">${facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
    <div class="today-ev-meta">
      ${capText ? `<span class="today-cap" title="${esc(cap)}">首次采集 ${esc(capText)}（北京时间）</span>` : ''}
      ${pool ? `<span class="today-pool">${esc(pool)}</span>` : ''}
      ${score != null ? `<span class="today-pts">${esc(String(score))} 分</span>` : ''}
    </div>
    ${links.length ? `<div class="today-ev-links">${links.map((l) => `<a class="today-ev-link" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)} ↗</a>`).join('')}</div>` : ''}
  </section>`;
}
function todayDrawerHtml(group) {
  const primary = group.origins[0];
  const title = todayTitleOf(primary.line, primary.row) || '原文';
  const cap = todayFirstCapturedMs(primary.row) != null ? String(primary.row.first_captured_at).trim() : '';
  const capText = cap ? todayTimeText(cap, true) : '';
  return `<div class="today-dw">
    <div class="today-dw-in">
      <div class="today-dw-tags">
        <div class="today-lines">${group.lines.map(todayLineBadge).join('')}</div>
        <span class="today-dw-count">${group.origins.length} 篇原文</span>
      </div>
      <h2 class="today-dw-title">${esc(title)}</h2>
      ${capText ? `<div class="today-dw-meta">首次采集 ${esc(capText)}（北京时间）</div>` : ''}
      <div class="today-dw-evidence">
        ${group.origins.map((o, i) => todayEvidenceHtml(o, i, {
          hideTitle: (todayTitleOf(o.line, o.row) || todaySourceOf(o.line, o.row) || '原文') === title,
        })).join('')}
      </div>
    </div>
  </div>`;
}
function openTodayDetail(id) {
  const group = todayFindGroup(id);
  if (!group) return;
  if (!TODAY_GROUPS.has(group.id)) TODAY_GROUPS.set(group.id, group);
  const starred = !!todayFavEntryFor(group, todayFavs());
  $('#dscroll').innerHTML = todayDrawerHtml(group);
  $('#dfoot').innerHTML = `<button class="dbtn" type="button" data-today-act="fav" data-group="${esc(group.id)}">${starred ? '取消收藏' : '收藏'}</button><button class="dbtn" type="button" data-today-act="read" data-group="${esc(group.id)}">标记已读</button><button class="dbtn" type="button" data-today-act="skip" data-group="${esc(group.id)}">跳过</button>`;
  const d = $('#drawer');
  d.classList.remove('soc-mode');
  d.classList.add('today-mode');
  showDrawer();
}
function todayCardHtml(group, ctx = {}) {
  const line = ctx.line || group.lines[0] || 'game';
  const primary = group.origins.find((o) => o.line === line) || group.origins[0];
  const row = primary.row || {};
  const title = todayTitleOf(primary.line, row) || '原文';
  const favs = ctx.favs || todayFavs();
  const starred = !!todayFavEntryFor(group, favs);
  const source = todaySourceOf(primary.line, row);
  const score = todayScoreOf(primary.line, row);
  const fact = todayFactOf(primary.line, row);
  const url = safeUrl(row.url || '');
  const img = todayImageOf(primary.line, row);
  const ids = group.origins.map((o) => o.id).join(' | ');
  const capRaw = todayFirstCapturedMs(row) != null ? String(row.first_captured_at).trim() : '';
  return `<article class="today-card" tabindex="0" role="button" data-today-open="${esc(group.id)}" data-today-lines="${esc(group.lines.join(' '))}" data-today-ids="${esc(ids)}" data-captured="${esc(capRaw)}" aria-label="查看详情：${esc(title)}">
    <div class="today-cover${img ? '' : ' tc-text'}">
      ${img ? `<img src="${esc(img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('tc-text');this.remove()" />` : ''}
      <span class="tc-fb"><span class="tc-src">${esc(source || '')}</span><span class="tc-title">${esc(title)}</span></span>
      ${score != null ? `<span class="today-score">${esc(String(score))}</span>` : ''}
    </div>
    <div class="today-body">
      <h3 class="today-card-title">${esc(title)}</h3>
      ${fact ? `<p class="today-fact">${esc(fact)}</p>` : ''}
      <div class="today-card-foot">
        <span class="today-foot-src">${esc(source || '')}</span>
        ${url ? `<a class="today-orig-link" href="${esc(url)}" target="_blank" rel="noopener">原文 ↗</a>` : ''}
        <button class="today-star${starred ? ' on' : ''}" type="button" data-today-act="fav" data-group="${esc(group.id)}" aria-pressed="${starred ? 'true' : 'false'}" title="${starred ? '取消收藏' : '收藏'}">${starred ? '★' : '☆'}</button>
      </div>
    </div>
  </article>`;
}
function todayColHtml(line, groups, ctx = {}) {
  const cards = groups.map((g) => todayCardHtml(g, { ...ctx, line })).join('');
  return `<section class="today-col ${esc(line)}" aria-label="${esc(TODAY_LINE_LABEL[line] || line)}">
    <h2 class="today-col-head">${esc(TODAY_LINE_LABEL[line] || line)}<small>${groups.length}</small></h2>
    <div class="today-col-body">${cards}</div>
  </section>`;
}
function todayGridHtml(board, tab, ctx = {}) {
  const all = !tab || tab === 'all' || !TODAY_LINE_LABEL[tab];
  const columns = all ? (board && board.byLine) || {} : { [tab]: ((board && board.lineGroups) || {})[tab] || [] };
  const parts = [];
  for (const [line] of TODAY_LINES) {
    if (!all && line !== tab) continue;
    const gs = columns[line] || [];
    if (!gs.length) continue;
    parts.push(todayColHtml(line, gs, ctx));
  }
  if (!parts.length) return `<div class="today-empty">今天这里暂时没有新上榜的内容</div>`;
  return `<div class="today-grid${all ? '' : ' single'}" data-today-tab="${all ? 'all' : esc(tab)}">${parts.join('')}</div>`;
}
function todayTabsHtml(active) {
  const cur = active || 'all';
  const items = [['all', '全部'], ...TODAY_LINES];
  return `<div class="today-tabs" role="tablist" aria-label="今日重点分类">${items.map(([k, label]) =>
    `<button class="today-tab${cur === k ? ' on' : ''}" type="button" role="tab" aria-selected="${cur === k ? 'true' : 'false'}" data-today-tab="${esc(k)}">${esc(label)}</button>`).join('')}</div>`;
}
function todayMineHtml(entries) {
  const rows = entries.map((e) => {
    const g = e.group;
    const primary = g.origins[0];
    const title = todayTitleOf(primary.line, primary.row) || '原文';
    const source = todaySourceOf(primary.line, primary.row);
    const saved = e.savedAt ? todayTimeText(e.savedAt, true) : '';
    return `<article class="today-mine-row" tabindex="0" role="button" data-today-open="${esc(e.key)}" aria-label="查看证据：${esc(title)}">
      <div class="today-mine-main">
        <div class="today-lines">${g.lines.map(todayLineBadge).join('')}<span class="today-mine-kind">${esc(e.label)}</span></div>
        <h3>${esc(title)}</h3>
        <div class="today-mine-meta">${source ? `<span>${esc(source)}</span>` : ''}${saved ? `<span>${esc(saved)}</span>` : ''}${g.origins.length > 1 ? `<span>${g.origins.length} 篇原文</span>` : ''}</div>
      </div>
      <button class="today-act" type="button" data-today-act="${e.kind === 'fav' ? 'unfav' : 'unread'}" data-id="${esc(e.id)}" title="从我的清单移除">移除</button>
    </article>`;
  }).join('');
  return `<section class="today-mine" id="todayMine" aria-label="我的清单">
    <div class="today-mine-head"><b>我的清单</b><span>${entries.length}</span></div>
    ${rows || '<div class="today-mine-empty" aria-hidden="true"></div>'}
  </section>`;
}
function todayPageHtml(board, day, mineEntries, ctx = {}) {
  const favs = ctx.favs || todayFavs();
  const undo = Array.isArray(day && day.undo) ? day.undo : [];
  const last = undo.length ? undo[undo.length - 1] : null;
  const undoLabel = last
    ? ({ fav: last.op === 'add' ? '已收藏' : '已取消收藏', read: '已读', skip: '已跳过', unread: '已移除' }[last.type] || '')
    : '';
  const tabRaw = state.todayTab || 'all';
  const tab = tabRaw === 'all' || TODAY_LINE_LABEL[tabRaw] ? tabRaw : 'all';
  return `<div class="today-page">
    <div class="today-head">
      <h1 class="today-title">今日重点</h1>
      <div class="today-head-actions">
        ${undo.length ? `<button class="today-undo" type="button" data-today-act="undo" title="${esc(undoLabel ? `撤销：${undoLabel}` : '撤销上一步')}">撤销</button>` : ''}
        <button class="today-mine-btn${state.todayMine ? ' on' : ''}" type="button" data-today-act="mine" aria-expanded="${state.todayMine ? 'true' : 'false'}">我的清单<span class="today-mine-n">${mineEntries.length}</span></button>
      </div>
    </div>
    ${state.todayMine ? todayMineHtml(mineEntries) : ''}
    ${todayTabsHtml(tab)}
    <div data-today-day="${esc((day && day.date) || '')}" data-today-count="${(board && board.groups ? board.groups.length : 0)}">
      ${todayGridHtml(board || { byLine: {}, lineGroups: {}, groups: [] }, tab, { ...ctx, favs })}
    </div>
  </div>`;
}

async function todayFetchRows(line, paths, now = Date.now()) {
  let firstRows = null;
  let lastErr = null;
  for (const path of paths) {
    try {
      const d = await apiCached(path);
      const valid = d && typeof d === 'object' && (Array.isArray(d) || Array.isArray(d.entries) || Array.isArray(d.fresh));
      if (!valid) continue;
      const rows = todayRowsOf(line, d);
      if (!rows.length) continue;
      if (!firstRows) firstRows = rows;
      if (rows.some((r) => r && r.pass !== false && todayCapturedToday(r, now))) return rows;
    } catch (e) {
      lastErr = e;
    }
  }
  if (firstRows) return firstRows;
  if (lastErr) throw lastErr;
  return [];
}
let todayLoadGen = 0;
function resetTodayCache() {
  todayLoadGen += 1;
  state.todayRows = null;
  state.todayLoading = null;
  state.todayDay = '';
  TODAY_GROUPS.clear();
  try { apiMemo.clear(); } catch {}
  state.cache.clear();
}
async function loadTodayRows() {
  const todayKey = beijingDayKey(Date.now());
  if (state.todayRows && state.todayDay && state.todayDay !== todayKey) resetTodayCache();
  if (state.todayRows) return state.todayRows;
  if (state.todayLoading) return state.todayLoading;
  const gen = todayLoadGen;
  const loadOne = async (line) => {
    try {
      if (line === 'social') {
        return await todayFetchRows('social', [DATA('social-48'), DATA('social-24'), DATA('social-72')]);
      }
      if (line === 'game') {
        if (state.static) return await todayFetchRows('game', [DATA('game-14')]);
        try {
          // 与静态导出同一套四池（upcoming / launch / surge / fresh），不能拿 /api/board 的旧门槛凑数。
          return todayRowsOf('game', await api('/api/game-doc'));
        } catch (e) {
          return await todayFetchRows('game', [DATA('game-14')]);
        }
      }
      if (state.static) {
        return await todayFetchRows('topic', [DATA('topic-3'), DATA('topic-1'), DATA('topic-7'), DATA('topic-14')]);
      }
      try {
        return todayRowsOf('topic', await getBoard('topic', 3, false));
      } catch (e) {
        return await todayFetchRows('topic', [DATA('topic-3'), DATA('topic-1'), DATA('topic-7'), DATA('topic-14')]);
      }
    } catch (e) {
      console.error(`[radar] 今日重点加载失败（${line}）`, e);
      return [];
    }
  };
  const p = (async () => {
    const [game, topic, social] = await Promise.all([loadOne('game'), loadOne('topic'), loadOne('social')]);
    return { game, topic, social };
  })();
  const loading = p.then((rows) => {
    if (gen === todayLoadGen) {
      state.todayRows = rows;
      state.todayLoading = null;
    }
    return rows;
  }).catch((e) => {
    if (gen === todayLoadGen) state.todayLoading = null;
    throw e;
  });
  state.todayLoading = loading;
  return loading;
}
let todayRenderSeq = 0;
let todayRolloverTimer = 0;
function scheduleTodayRollover() {
  if (typeof setTimeout !== 'function') return;
  try { if (typeof clearTimeout === 'function') clearTimeout(todayRolloverTimer); } catch {}
  const now = Date.now();
  const { end } = beijingDayRange(now);
  const delay = Math.max(1000, end - now + 50);
  if (!Number.isFinite(delay) || delay > 2147483647) return;
  try {
    todayRolloverTimer = setTimeout(() => {
      const now = Date.now();
      if (beijingDayKey(now) !== state.todayDay) resetTodayCache();
      if (state.view === 'today') renderToday();
      scheduleTodayRollover();
    }, delay);
    if (todayRolloverTimer && typeof todayRolloverTimer.unref === 'function') todayRolloverTimer.unref();
  } catch {}
}
async function renderToday() {
  const root = $('#view-today');
  if (!root) return;
  if (state.todayDay && beijingDayKey(Date.now()) !== state.todayDay) resetTodayCache();
  const seq = ++todayRenderSeq;
  if (!state.todayRows) {
    root.innerHTML = `<div class="today-page"><div class="today-head"><h1 class="today-title">今日重点</h1></div><div class="empty">载入中…</div></div>`;
  }
  let rows;
  try {
    rows = await loadTodayRows();
  } catch (e) {
    if (seq !== todayRenderSeq) return;
    rows = { game: [], topic: [], social: [] };
  }
  if (seq !== todayRenderSeq) return;
  const now = Date.now();
  const day = todayDayState(now);
  state.todayDay = day.date;
  const board = todayBoardFor(rows, day, now);
  const mineEntries = todayMineEntries();
  TODAY_GROUPS.clear();
  for (const g of board.groups) TODAY_GROUPS.set(g.id, g);
  for (const line of Object.keys(board.lineGroups)) for (const g of board.lineGroups[line]) TODAY_GROUPS.set(g.id, g);
  for (const e of mineEntries) TODAY_GROUPS.set(e.key, e.group);
  root.innerHTML = todayPageHtml(board, day, mineEntries, { favs: todayFavs() });
  scheduleTodayRollover();
}

document.addEventListener('click', (e) => {
  const t = e.target;
  if (!t || !t.closest) return;
  const tabEl = t.closest('.today-tab[data-today-tab]');
  if (tabEl) {
    state.todayTab = tabEl.dataset.todayTab || 'all';
    if (state.view === 'today') renderToday();
    return;
  }
  const actEl = t.closest('[data-today-act]');
  if (actEl) {
    const act = actEl.dataset.todayAct || '';
    if (act === 'mine') {
      state.todayMine = !state.todayMine;
      if (state.view === 'today') renderToday();
      return;
    }
    if (act === 'undo') {
      if (todayUndoAction(Date.now())) {
        if (state.view === 'today') renderToday();
      }
      const drawer = $('#drawer');
      if (drawer && drawer.classList.contains('on')) closeDrawer();
      return;
    }
    const groupId = actEl.dataset.group || actEl.dataset.id || '';
    const group = todayFindGroup(groupId);
    if (!group) return;
    if (todayApplyAction(act, groupId, { group })) {
      const drawer = $('#drawer');
      if (drawer && drawer.classList.contains('on')) closeDrawer();
      if (state.view === 'today') renderToday();
    }
    return;
  }
  const openEl = t.closest('[data-today-open]');
  if (!openEl) return;
  if (t.closest('a[href]')) return;
  openTodayDetail(openEl.dataset.todayOpen);
});

if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('visibilitychange', () => {
    if (typeof document.hidden !== 'undefined' && document.hidden) return;
    if (state.view !== 'today') return;
    const crossed = beijingDayKey(Date.now()) !== state.todayDay;
    if (crossed) resetTodayCache();
    if (state.todayRows || crossed) renderToday();
  });
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('focus', () => {
    if (state.view !== 'today') return;
    if (beijingDayKey(Date.now()) !== state.todayDay) {
      if (state.todayRows) resetTodayCache();
      renderToday();
    }
  });
}


/* ------------------------------------------------------------------ 推特素材 */

const SOC_BUCKETS = [['all', '全部'], ['gameplay', '实机演示'], ['quirk', '图文趣闻'], ['geek', '极客整活'], ['debate', '测试/节点']];
// 旧数据的 crossover 归到 geek，避免历史 JSON 里桶名对不上
const socBucketOf = (e) => (e.bucket === 'crossover' ? 'geek' : e.bucket || 'quirk');
const SOC_DONE_KEY = 'radar.social.done.v1';
function socDone() {
  try { return new Set(JSON.parse(localStorage.getItem(SOC_DONE_KEY) || '[]')); } catch { return new Set(); }
}
function socDoneSave(set) {
  try { localStorage.setItem(SOC_DONE_KEY, JSON.stringify([...set])); } catch {}
}
function socPlatformName(p) { return p === 'youtube' ? 'YouTube' : p === 'bilibili' ? 'B站' : '图文'; }

async function loadSocial() {
  if (state.socData && state.socData.win === state.socWin) return state.socData;
  const key = `social-${state.socWin}`;
  const hit = state.cache.get(key);
  if (hit) { state.socData = { win: state.socWin, entries: hit.entries || [] }; return state.socData; }
  try {
    const j = await apiCached(`data/social-${state.socWin}.json`);
    state.cache.set(key, j);
    state.socError = '';
    state.socData = { win: state.socWin, entries: j.entries || [] };
  } catch (e) {
    console.error('[radar] 推特素材加载失败：', e);
    state.socError = e && e.message ? e.message : String(e);
    state.socData = { win: state.socWin, entries: [] };
  }
  return state.socData;
}

function socFiltered(entries) {
  const q = state.socQ.trim().toLowerCase();
  const done = socDone();
  return entries.filter((e) => {
    if (state.socWin && Number(e.hours_ago) > state.socWin) return false;
    if (state.socBucket !== 'all' && socBucketOf(e) !== state.socBucket) return false;
    if (state.socGameplay && !e.has_gameplay) return false;
    if (state.socCn && !e.cn_exclusive) return false;
    if (state.socHideAaa && e.is_mainstream_aaa) return false;
    if (state.socHideDone && done.has(e.key)) return false;
    if (q) {
      const hay = `${e.title} ${e.cn_hook} ${e.author} ${e.why} ${e.sourceName || e.source}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function socImgOf(e) {
  return e.gallery && e.gallery.length ? e.gallery : e.image ? [e.image] : [];
}

function socBucketLabel(e) {
  return (SOC_BUCKETS.find((b) => b[0] === socBucketOf(e)) || [, '素材'])[1];
}

function socCard(e) {
  const done = socDone().has(e.key) ? ' done' : '';
  const g = socImgOf(e);
  const kind = e.has_gameplay
    ? '<span class="soc-kind gp">▶ 实机</span>'
    : e.mediaType === 'video'
      ? '<span class="soc-kind tr">▶ 预告</span>'
      : '';
  const count = g.length > 1 ? `<span class="soc-count">${g.length} 图</span>` : '';
  return `<article class="soc-card${done}" data-soc="open" data-key="${esc(e.key)}" tabindex="0" role="button" aria-label="打开详情：${esc(e.cn_hook || e.title || '')}">
    <div class="soc-cover">
      ${g[0] ? `<img src="${esc(g[0])}" alt="" loading="eager" referrerpolicy="no-referrer" onerror="this.parentNode.classList.add('noimg');this.remove()" />` : '<div class="soc-noimg">无图</div>'}
      <span class="soc-points">${Math.round(e.total)}</span>
      ${kind}${count}
    </div>
    <div class="soc-body">
      <div class="soc-meta">
        ${e.cn_exclusive ? '<span class="soc-cn">国内一手</span>' : ''}
        <span class="soc-bk">${esc(socBucketLabel(e))}</span>
        <span class="soc-age">${Math.round(e.hours_ago)} 小时前</span>
      </div>
      <p class="soc-hook">${esc(e.cn_hook || e.title)}</p>
      <p class="soc-sub">${esc(e.media_tip || e.why || e.title)}</p>
    </div>
    <div class="soc-foot">
      <span class="soc-src">${esc(socPlatformName(e.platform))} · ${esc(e.sourceName || e.author || '')}</span>
      <div class="soc-fbtns">
        <button class="sbtn primary" type="button" data-soc="copy" data-mode="a" data-key="${esc(e.key)}">复制文案</button>
        <a class="sbtn" href="${esc(safeUrl(e.url))}" target="_blank" rel="noreferrer">${e.mediaType === 'video' ? '原片' : '原文'}</a>
        <button class="sbtn round${done ? ' on' : ''}" type="button" data-soc="done" data-key="${esc(e.key)}" title="标记已处理">✓</button>
      </div>
    </div>
  </article>`;
}

function socGalleryUnique(list) {
  const seen = new Set();
  const out = [];
  for (const u of list) {
    const k = String(u).replace(/^https?:/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(u);
  }
  return out;
}

function socDrawerHtml(e) {
  const g = socGalleryUnique(socImgOf(e));
  const pick = (e.title || '').match(/《([^》]{1,24})》/);
  const gameName = pick ? pick[1] : (e.cn_hook || '').slice(0, 12);
  const mode = state.socDraft[e.key] === 'b' ? 'b' : 'a';
  const draft = mode === 'b' ? e.tweet_reply_bait : e.tweet_hook;
  const tabs = `<div class="soc-dw-tabs">
      <button class="soc-dw-tab${mode === 'a' ? ' on' : ''}" type="button" data-soc="tab" data-mode="a" data-key="${esc(e.key)}">情报卡版</button>
      <button class="soc-dw-tab${mode === 'b' ? ' on' : ''}" type="button" data-soc="tab" data-mode="b" data-key="${esc(e.key)}">互动版</button>
    </div>`;
  const thumbs = g.length > 1
    ? `<div class="soc-dw-gallery">${g.slice(0, 4).map((u, i) => `<button class="soc-dw-thumb${i === 0 ? ' on' : ''}" type="button" data-soc="hero" data-src="${esc(u)}"><img src="${esc(u)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.remove()" /></button>`).join('')}</div>`
    : '';
  return `<div class="soc-dw">
    <div class="soc-dw-hero">
      ${g[0] ? `<img id="socHero" src="${esc(g[0])}" alt="" referrerpolicy="no-referrer" />` : '<div class="soc-noimg">无图</div>'}
      ${e.has_gameplay ? '<span class="soc-kind gp">▶ 实机</span>' : e.mediaType === 'video' ? '<span class="soc-kind tr">▶ 预告</span>' : ''}
      ${g[0] ? `<a class="soc-dw-zoom" id="socZoom" href="${esc(safeUrl(g[0]))}" target="_blank" rel="noreferrer">查看原图 ↗</a>` : ''}
    </div>
    <div class="soc-dw-in">
      <div class="soc-dw-meta">
        ${e.cn_exclusive ? '<span class="soc-cn">国内一手</span>' : ''}
        <span class="soc-bk">${esc(socBucketLabel(e))}</span>
        <span class="soc-plain">${esc(socPlatformName(e.platform))} · ${esc(e.sourceName || e.author || '')} · ${Math.round(e.total)} 分 · ${Math.round(e.hours_ago)} 小时前</span>
      </div>
      <h3 class="soc-dw-title">${esc(e.cn_hook || e.title)}</h3>
      <p class="soc-dw-sub">${esc(e.title)}</p>
      ${thumbs}
      <div class="soc-dw-block">
        ${tabs}
        <pre class="soc-dw-draft" data-draft="${esc(e.key)}">${esc(draft)}</pre>
      </div>
      ${e.reply_note ? `<div class="soc-dw-note"><span>评论区：${esc(e.reply_note)}</span><button class="sbtn" type="button" data-soc="note" data-key="${esc(e.key)}">复制</button></div>` : ''}
      ${e.media_tip ? `<p class="soc-dw-tip"><b>剪辑 / 配图</b> ${esc(e.media_tip)}</p>` : ''}
    </div>
  </div>`;
}

function openSocDrawer(key) {
  const e = socEntry(key);
  if (!e) return;
  const done = socDone().has(key);
  const pick = (e.title || '').match(/《([^》]{1,24})》/);
  const gameName = pick ? pick[1] : (e.cn_hook || '').slice(0, 12);
  const biliSearch = socBucketOf(e) === 'debate' && gameName
    ? `<a class="soc-dw-link" href="https://search.bilibili.com/all?keyword=${encodeURIComponent(gameName + ' 实机')}" target="_blank" rel="noreferrer">去 B 站找实机 ↗</a>`
    : '';
  const alts = (e.alt_urls || []).filter((a) => a.platform !== e.platform)
    .map((a) => `<a class="soc-dw-link" href="${esc(safeUrl(a.url))}" target="_blank" rel="noreferrer">${esc(socPlatformName(a.platform))} 原片 ↗</a>`).join('');
  $('#dscroll').innerHTML = socDrawerHtml(e);
  $('#dfoot').innerHTML = `<div class="soc-dw-foot">
    <div class="soc-dw-foot-l">
      <a class="soc-dw-link" href="${esc(safeUrl(e.url))}" target="_blank" rel="noreferrer">${e.mediaType === 'video' ? '打开原片' : '打开原文'} ↗</a>
      ${biliSearch}${alts}
    </div>
    <div class="soc-dw-foot-r">
      <button class="sbtn" type="button" data-soc="done" data-key="${esc(key)}">${done ? '取消已处理' : '标记已处理'}</button>
      <button class="sbtn primary" type="button" data-soc="copycu" data-key="${esc(key)}">复制文案</button>
    </div>
  </div>`;
  $('#drawer').classList.add('soc-mode');
  showDrawer();
}

let drawerFocusReturn = null;
function showDrawer() {
  if (document.activeElement && document.activeElement !== document.body) drawerFocusReturn = document.activeElement;
  $('#dfoot').style.display = $('#dfoot').innerHTML.trim() ? '' : 'none';
  $('#dscroll').scrollTop = 0;
  $('#mask').classList.add('on');
  const d = $('#drawer');
  d.classList.add('on');
  d.setAttribute('aria-hidden', 'false');
  d.setAttribute('role', 'dialog');
  d.setAttribute('aria-modal', 'true');
  document.body.classList.add('drawer-open');
  $('#dclose').focus({ preventScroll: true });
}

async function renderSocial() {
  const root = $('#view-social');
  if (!root) return;
  const doneCount = [...socDone()].length;
  if (state.socError && (!state.socData || state.socData.win !== state.socWin)) {
    return failBox(root, new Error(state.socError), 'social');
  }
  if (!state.socData || state.socData.win !== state.socWin) {
    root.innerHTML = '<div class="empty">推特素材加载中…</div>';
    await loadSocial();
    if (state.socError) return failBox(root, new Error(state.socError), 'social');
  }
  const all = state.socData.entries || [];
  const list = socFiltered(all);
  // 计数跟着「时间窗/隐藏大作/搜索」走，否则会出现「实机演示 4」但只剩 1 张卡
  const kept = state.socBucket;
  state.socBucket = 'all';
  const base = socFiltered(all);
  state.socBucket = kept;
  const counts = {};
  for (const e of base) counts[socBucketOf(e)] = (counts[socBucketOf(e)] || 0) + 1;
  const pills = SOC_BUCKETS.map(([k, label]) => {
    const n = k === 'all' ? base.length : counts[k] || 0;
    return `<button class="pill${state.socBucket === k ? ' on' : ''}" type="button" data-soc="bucket" data-b="${k}">${label} ${n}</button>`;
  }).join('');
  const wins = [[24, '24h'], [48, '48h'], [72, '72h']]
    .map(([h, label]) => `<button class="pill${state.socWin === h ? ' on' : ''}" type="button" data-soc="win" data-w="${h}">${label}</button>`)
    .join('');
  const toggle = (k, on, label) => `<label class="tg sm"><input type="checkbox" data-soc="${k}"${on ? ' checked' : ''} />${label}</label>`;
  root.innerHTML = `
    <div class="soc-bar">
      <div class="soc-row">
        <div class="pills">${pills}</div>
        <div class="pills soc-wins">${wins}</div>
      </div>
      <div class="soc-row">
        <input class="q" type="search" data-q="social" placeholder="搜标题 / 中文卖点 / 频道…" value="${esc(state.socQ)}" />
        <div class="soc-toggles">
          ${toggle('socHideAaa', state.socHideAaa, '隐藏已知大作')}
          ${toggle('socGameplay', state.socGameplay, '仅看实机')}
          ${toggle('socCn', state.socCn, '仅看国内一手')}
          ${toggle('socHideDone', state.socHideDone, `隐藏已处理 (${doneCount})`)}
        </div>
      </div>
    </div>
    ${list.length ? `<div class="soc-grid">${list.map(socCard).join('')}</div>` : '<div class="empty">这个窗口里还没有素材：等下一轮 six-hour 抓取，或换个分类看看。</div>'}
  `;
}

function socEntry(key) {
  return (state.socData && state.socData.entries || []).find((e) => e.key === key);
}

const RENDER = { today: () => renderToday(), topic: () => renderBoard('topic'), game: () => renderBoard('game'), social: renderSocial, archive: renderArchive, sources: renderSources };

function switchView(v) {
  if (!RENDER[v]) v = 'today';
  state.view = v;
  try {
    document.title = v === 'today' ? '今日重点' : `${TAB_LABEL[v] || ''} · 游戏资讯雷达`;
    document.body.classList.toggle('view-today', v === 'today');
  } catch {}
  refreshStarCount();
  // 搜索词只属于当前榜单：切 tab 还留着上一条筛选，会让人以为内容变少了
  state.q = '';
  // 榜单页自带一个时间选择器（标签行里），右上角那个就藏起来，避免出现两个。
  const topSel = $('#days');
  if (topSel) {
    // 榜单页有自己的内联选择器；存档/信源页没有时间窗口这回事，
    // 顶着「近 3 天」只会让人以为切了会影响存档内容。
    topSel.classList.add('hidden');
    topSel.value = String(state.days);
  }
  // 两个雷达的「新鲜」标准不一样：选题按天看，重点游戏按两周看
  // （游戏从被发现到下决定要不要谈，本来就不是一天的事）
  if (DEFAULT_DAYS[v]) {
    state.days = DEFAULT_DAYS[v];
    const sel = $('#days');
    if (sel) sel.value = String(state.days);
  }
  if (location.hash !== `#${v}`) history.replaceState(null, '', `#${v}`);
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  document.querySelectorAll('.view').forEach((s) => s.classList.toggle('hidden', s.id !== `view-${v}`));
  Promise.resolve(RENDER[v]()).then(refreshStarCount);
}

window.addEventListener('hashchange', () => switchView(location.hash.slice(1) || 'today'));

$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-view]');
  if (b) switchView(b.dataset.view);
});

$('#days').addEventListener('change', (e) => {
  state.days = Number(e.target.value);
  state.cache.clear();
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});
// 榜单标签行里的时间选择器（每次重绘都是新节点，用委托）
document.addEventListener('change', (e) => {
  const sort = e.target.closest && e.target.closest('select[data-sort]');
  if (sort) {
    state.sort = sort.value;
    prefsSet({ sort: state.sort });
    RENDER[state.view]();
    return;
  }
  const gf = e.target.closest && e.target.closest('input[data-gf]');
  if (gf) {
    state[gf.dataset.gf] = gf.checked;
    RENDER[state.view]();
    return;
  }
  const s = e.target.closest && e.target.closest('select[data-days]');
  if (!s) return;
  state.days = Number(s.value);
  state.cache.clear();
  const top = $('#days');
  if (top) top.value = String(state.days);
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});

// 即时搜索：输入时只重绘榜单，重绘后把焦点和光标放回去，否则每敲一个字都要重新点输入框
let qTimer = 0;
function restoreQ(radar, caret) {
  const inp = document.querySelector(`[data-q="${radar}"]`);
  if (!inp) return;
  inp.focus();
  const p = Math.max(0, Math.min(caret ?? inp.value.length, inp.value.length));
  try { inp.setSelectionRange(p, p); } catch {}
}
// 中文输入法：拼音还没上屏时 input 事件带 isComposing，这时重绘会把候选框/光标打断，
// 所以合成期间只记值不重绘，compositionend 后再过滤一次。
let qComposing = false;
function applyQ(box, caret) {
  const radar = box.dataset.q;
  if (radar === 'social') state.socQ = box.value;
  else state.q = box.value;
  clearTimeout(qTimer);
  qTimer = setTimeout(async () => {
    await RENDER[radar]();
    restoreQ(radar, caret);
    refreshStarCount();
  }, 180);
}
document.addEventListener('compositionstart', (e) => {
  if (e.target.closest && e.target.closest('[data-q]')) qComposing = true;
});
document.addEventListener('compositionend', (e) => {
  const box = e.target.closest && e.target.closest('[data-q]');
  if (!box) return;
  qComposing = false;
  applyQ(box, box.selectionStart ?? box.value.length);
});
document.addEventListener('input', (e) => {
  const box = e.target.closest && e.target.closest('[data-q]');
  if (!box) return;
  if (e.isComposing || qComposing) return;
  applyQ(box, box.selectionStart ?? box.value.length);
});


// 推特素材：分类/窗口/开关/草稿切换/复制/已处理（都是本地状态，不碰后端）
document.addEventListener('change', (e) => {
  const t = e.target;
  if (!t || t.tagName !== 'INPUT' || !t.dataset || !t.dataset.soc) return;
  const k = t.dataset.soc;
  if (!['socGameplay', 'socCn', 'socHideAaa', 'socHideDone'].includes(k)) return;
  state[k] = t.checked;
  renderSocial();
});

document.addEventListener('click', async (e) => {
  const t = e.target.closest && e.target.closest('[data-soc]');
  if (!t || t.tagName === 'INPUT') return;
  // 卡片里的「原片/原文」是 <a>：点它按默认行为开新窗口，别被卡片的 open 抢走
  if (e.target.closest('a[href]')) return;
  const act = t.dataset.soc;
  const key = t.dataset.key;
  if (act === 'bucket') {
    state.socBucket = t.dataset.b;
    return renderSocial();
  }
  if (act === 'win') {
    state.socWin = Number(t.dataset.w);
    state.socData = null;
    return renderSocial();
  }
  const entry = key ? socEntry(key) : null;
  if (act === 'open' && key) return openSocDrawer(key);
  if (act === 'tab' && key) {
    state.socDraft[key] = t.dataset.mode === 'b' ? 'b' : 'a';
    return openSocDrawer(key);
  }
  if (act === 'hero' && t.dataset.src) {
    const hero = document.getElementById('socHero');
    const zoom = document.getElementById('socZoom');
    if (hero) hero.src = t.dataset.src;
    if (zoom) zoom.href = t.dataset.src;
    document.querySelectorAll('.soc-dw-thumb').forEach((b) => b.classList.toggle('on', b === t));
    return;
  }
  if (act === 'copycu' && entry) {
    const mode = state.socDraft[key] === 'b' ? 'b' : 'a';
    const ok = await copyText(mode === 'b' ? entry.tweet_reply_bait : entry.tweet_hook);
    if (ok) {
      const old = t.textContent;
      t.textContent = '已复制 ✓';
      setTimeout(() => { if (t.isConnected) t.textContent = old; }, 1200);
    }
    toast(ok ? '已复制' : '复制失败，长按选择复制');
    return;
  }
  if (act === 'note' && entry) {
    const ok = await copyText(entry.reply_note || '');
    toast(ok ? '已复制评论区引导' : '复制失败，长按选择复制');
    return;
  }
  if (act === 'draft' && entry) {
    state.socDraft[key] = state.socDraft[key] === 'b' ? 'a' : 'b';
    const mode = state.socDraft[key];
    const p = document.querySelector(`[data-draft="${key}"]`);
    if (p) p.textContent = mode === 'b' ? entry.tweet_reply_bait : entry.tweet_hook;
    t.textContent = mode === 'b' ? '切换到直给版 ⇄' : '切换到互动版 ⇄';
    return;
  }
  if ((act === 'copy' || act === 'link') && entry) {
    const mode = t.dataset.mode === 'b' ? 'b' : 'a';
    const base = mode === 'b' ? entry.tweet_reply_bait : entry.tweet_hook;
    const text = act === 'link' ? entry.url : entry.reply_note && mode === 'a' ? `${base}\n\n${entry.reply_note}` : base;
    const ok = await copyText(text);
    toast(ok ? (act === 'link' ? '已复制原链' : '已复制') : '复制失败，长按选择复制');
    return;
  }
  if (act === 'done' && key) {
    const set = socDone();
    if (set.has(key)) set.delete(key);
    else set.add(key);
    socDoneSave(set);
    if ($('#drawer').classList.contains('on')) closeDrawer();
    return renderSocial();
  }
});

$('#all').addEventListener('change', (e) => {
  state.all = e.target.checked;
  state.cache.clear();
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});
// 收藏开关：点击切换「只看收藏」，激活时胶囊高亮
$('#starOnly').addEventListener('click', () => {
  state.starOnly = !state.starOnly;
  refreshStarCount();
  RENDER[state.view]();
});
$('#unhide').addEventListener('click', () => {
  flagsClear('hide');
  updateHideBadge();
  setGear(false);
  RENDER[state.view]();
});
// 视图密度：紧凑模式藏掉摘要与次要标签，一屏多扫几条（开关在 ⚙ 菜单里）
$('#dens').addEventListener('change', (e) => {
  state.compact = e.target.checked;
  document.body.classList.toggle('compact', state.compact);
  prefsSet({ compact: state.compact });
  RENDER[state.view]();
  refreshStarCount();
});

/** ⚙ 设置菜单：低频功能收进来，点空白 / Esc 关闭 */
function setGear(open) {
  const g = $('#gmenu');
  const b = $('#gear');
  if (!g || !b) return;
  g.hidden = !open;
  b.classList.toggle('on', open);
  b.setAttribute('aria-expanded', open ? 'true' : 'false');
}
$('#gear').addEventListener('click', (e) => {
  e.stopPropagation();
  setGear($('#gmenu').hidden);
});
document.addEventListener('click', (e) => {
  const g = $('#gmenu');
  if (g && !g.hidden && !e.target.closest('#gmenu') && !e.target.closest('#gear')) setGear(false);
});
$('#copyfav').addEventListener('click', copyFavorites);
// 「点击重试」：清掉这一块的缓存重拉，不整页刷新（别的 Tab 已经拿到的数据不用重来）。
document.addEventListener('click', (e) => {
  const rt = e.target.closest && e.target.closest('[data-retry]');
  if (!rt) return;
  e.preventDefault();
  const k = rt.dataset.retry || '';
  if (k.startsWith('board:')) {
    const radar = k.slice(6);
    state.cache.delete(`${radar}-${state.days}-${state.all}`);
    renderBoard(radar);
  } else if (k === 'today') {
    resetTodayCache();
    renderToday();
  } else if (k === 'social') {
    state.socError = '';
    state.socData = null;
    state.cache.delete(`social-${state.socWin}`);
    renderSocial();
  } else if (k === 'archive') {
    state.cache.clear();
    renderArchive();
  } else if (k === 'sources') {
    state.cache.clear();
    renderSources();
  }
});


document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#gmenu') && !$('#gmenu').hidden) {
    setGear(false);
    return;
  }
  if (e.key === 'Escape' && $('#drawer').classList.contains('on')) {
    closeDrawer();
    return;
  }
  // 抽屉打开时 Tab 只在抽屉内循环（简单的焦点圈，键盘用户不会 Tab 到被遮罩盖住的页面里）
  if (e.key === 'Tab' && $('#drawer').classList.contains('on')) {
    const focusables = [...$('#drawer').querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null);
    if (focusables.length) {
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !$('#drawer').contains(active))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (active === last || !$('#drawer').contains(active))) { e.preventDefault(); first.focus(); }
    }
  }
  if (e.target.matches('input, select, textarea')) return;
  // 键盘也能打开卡片详情（焦点在卡片本身时 Enter / 空格 = 点卡片空白区）
  if (e.key === 'Enter' || e.key === ' ') {
    const card = e.target.closest && e.target.closest('.gc, .soc-card, .wgi, .today-card, .today-mine-row, .ncard');
    if (card && e.target === card) {
      e.preventDefault();
      if (card.classList.contains('soc-card')) {
        if (card.dataset.key) openSocDrawer(card.dataset.key);
      } else if (card.classList.contains('today-card') || card.classList.contains('today-mine-row')) {
        if (card.dataset.todayOpen) openTodayDetail(card.dataset.todayOpen);
      } else if (card.classList.contains('ncard')) {
        if (card.dataset.id) openDrawer(card.dataset.id, null, 'topic');
      } else if (card.dataset.id) {
        openDrawer(card.dataset.id, card.dataset.rank ? Number(card.dataset.rank) : null, 'game');
      }
      return;
    }
  }
  const map = { 1: 'topic', 2: 'game', 3: 'archive', 4: 'sources' };
  if (map[e.key]) switchView(map[e.key]);
});

document.addEventListener('click', (e) => {
  const t = e.target.closest('#mk-toggle');
  if (!t) return;
  // 收起时只渲染前 4 条（HTML 里就没有其余条目），所以展开必须重绘，不能靠 CSS 显隐。
  const open = !mkIsOpen();
  try {
    localStorage.setItem(MK_KEY, open ? '1' : '0');
  } catch {}
  if (state.view === 'topic' || state.view === 'game') RENDER[state.view]();
});

document.addEventListener('click', async (e) => {
  // 卡片右上角的两个小动作：标星 / 本地隐藏。都只动 localStorage。
  const act = e.target.closest('[data-act]');
  if (act) {
    const kind = act.dataset.act;
    if (kind === 'star' || kind === 'hide') {
      const id = Number(act.dataset.id);
      const on = flagToggle(kind, id);
      if (kind === 'star') {
        const radar = state.view === 'topic' || state.view === 'game' ? state.view : '';
        const item = radar ? COPY_MAP.get(`${radar}:${id}`) : null;
        if (on && radar && item) starRemember(radar, item);
        else if (!on && radar) starForget(radar, id);
      }
      if (kind === 'hide') updateHideBadge();
      Promise.resolve(RENDER[state.view]()).then(refreshStarCount);
      return;
    }
    if (kind === 'expand') {
      state.topicOpen = true;
      RENDER[state.view]();
      return;
    }
  }
  // 单条复制：选题给「分数＋角度＋链接」，重点游戏给「池子＋分数＋事实＋链接」
  const cp = e.target.closest('[data-copy-one]');
  if (cp) {
    const radar = cp.dataset.copyOne;
    const item = COPY_MAP.get(`${radar}:${cp.dataset.id}`);
    if (item) {
      const ok = await copyText(radar === 'game' ? copyGameText(item) : copyTopicText(item));
      const old = cp.textContent;
      cp.textContent = ok ? '已复制' : '失败';
      toast(ok ? '已复制' : '复制失败，请手动选择');
      setTimeout(() => { cp.textContent = old === '复制' ? '复制' : old; }, 1200);
    }
    return;
  }
  // 点卡片空白处（不是右上角 ☆/×，也不是封面和标题上的链接）→ 滑出详情抽屉
  const wgi = e.target.closest('.wgi');
  if (wgi && wgi.dataset.id) {
    openDrawer(wgi.dataset.id, Number(wgi.dataset.rank), 'game');
    return;
  }
  const gc = e.target.closest('.gc');
  if (gc && !e.target.closest('a') && gc.dataset.id) {
    openDrawer(gc.dataset.id, gc.dataset.rank ? Number(gc.dataset.rank) : null, 'game');
    return;
  }
  // 重点新闻：点摘要或空白处 → 新闻详情抽屉；标题的原文链接、复制、星标、忽略都各自先返回
  const nc = e.target.closest('.ncard');
  if (nc && !e.target.closest('a, button') && nc.dataset.id) {
    openDrawer(nc.dataset.id, null, 'topic');
    return;
  }
  // 遮罩和关闭按钮
  if (e.target.id === 'mask' || e.target.id === 'dclose') {
    closeDrawer();
    return;
  }
  // 池子胶囊：一键只看单个阶段
  const pill = e.target.closest('[data-pool]');
  if (pill) {
    state.pool = pill.dataset.pool;
    RENDER[state.view]();
    return;
  }
  if (e.target.closest('[data-cp-close]') || (e.target.id === 'copypanel')) {
    $('#copypanel')?.classList.remove('on');
    return;
  }
  // 「Tab 顺序」面板：↑↓ 挪位置，顺序存本机
  if (e.target.closest('#tabcfg') || e.target.closest('[data-taborder]')) {
    setGear(false);
    openTabPanel();
    return;
  }
  if (e.target.closest('[data-tabclose]') || e.target.id === 'tabpanel') {
    $('#tabpanel')?.classList.remove('on');
    return;
  }
  const tabMove = e.target.closest('[data-tabmove]');
  if (tabMove) {
    const key = tabMove.closest('[data-tabkey]')?.dataset.tabkey || '';
    const i = state.tabOrder.indexOf(key);
    const j = i + Number(tabMove.dataset.tabmove);
    if (i >= 0 && j >= 0 && j < state.tabOrder.length) {
      state.tabOrder.splice(i, 1);
      state.tabOrder.splice(j, 0, key);
      prefsSet({ tabs: state.tabOrder });
      renderTabs();
      openTabPanel();
    }
    return;
  }
  if (e.target.closest('[data-tabreset]')) {
    state.tabOrder = DEFAULT_TABS.slice();
    prefsSet({ tabs: state.tabOrder });
    renderTabs();
    openTabPanel();
    return;
  }
  if (e.target.closest('[data-act="unhide"]')) {
    flagsClear('hide');
    RENDER[state.view]();
    return;
  }
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try {
    await navigator.clipboard.writeText(b.dataset.copy);
    const old = b.textContent;
    b.textContent = '已复制';
    setTimeout(() => (b.textContent = old), 1200);
  } catch {}
});

// 启动时把上次的密度设回去（按钮文案跟着走）
$('#dens').checked = state.compact;
refreshStarCount();

detectMode().then(() => {
  loadStats();
  state.view = location.hash.slice(1) || 'today';
  renderTabs();
  switchView(state.view);
});
