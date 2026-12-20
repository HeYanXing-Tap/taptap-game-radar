#!/usr/bin/env node
/**
 * 离线自动体检：只读 app/public/data 的静态导出 JSON，不联网、不读库、不调模型、不读密钥。
 *
 * 检查四类：
 *   1. 三线重复占位：topic / game / social 各窗口内重复条目、空壳或占位标题/链接；
 *      topic-1 过线 ∩ game-14 非观察（含创意新游 fresh 池） ∩ social-24 的跨线同链接
 *      属于「三榜共享发现、独立入选」的正常现象，只作信息提示（notes），不算异常；
 *   2. 分池缺席：game-14.json 的 upcoming / launch / surge / fresh 四池是否有货；
 *   3. 信源失败和陈旧：sources.json 连续失败/长期未成功信源，以及 stats.json generated_at 过期；
 *   4. 评分轴异常：topic/game 五轴完整度、1–5 整数范围、总分与轴分一致性；social total/decayed。
 *
 * 原则：文件缺失、字段缺失或格式不符时，不当作「0 异常」，而是明确标记「未知」。
 * 代码信源（steam_discover / bili_discover / steam_watch）不走 HTTP 抓取，不参与失败/陈旧判定。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/audit.mjs [目录]
 *   node --disable-warning=ExperimentalWarning scripts/audit.mjs --dir=public/data --json
 *   选项：--dir=<目录> --now=<ISO> --source-stale-hours=36 --export-stale-hours=24 --json --strict
 *
 * 退出码：0 = 未发现异常（「未知」不算失败）；1 = 发现异常，或 --strict 下存在未知；2 = 参数/读取错误。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const DEFAULT_DATA_DIR = join(APP_ROOT, 'public', 'data');
export const TOPIC_DAYS = [1, 3, 7, 14];
export const SOCIAL_HOURS = [24, 48, 72];
export const GAME_POOLS = ['upcoming', 'launch', 'surge', 'fresh'];
export const PSEUDO_SOURCES = new Set(['steam_discover', 'bili_discover', 'steam_watch']);
export const DEFAULT_SOURCE_STALE_HOURS = 36;
export const DEFAULT_EXPORT_STALE_HOURS = 24;

const HOUR_MS = 3_600_000;
const STATUS_TEXT = { ok: '正常', anomaly: '异常', unknown: '未知' };

const PLACEHOLDER_TEXT = new Set([
  '', '待定', '待补充', '待补', '占位', '占位符', '无标题', '暂无', '暂无标题', '未知',
  'untitled', 'placeholder', 'todo', 'tbd', 'n/a', 'na', 'null', 'undefined', '-', '—', '...', '…',
  '载入中', '加载中', 'loading', 'title',
]);
const PLACEHOLDER_URL_RE = /^(?:#|about:blank|javascript:)|\b(?:placeholder|todo|tbd)\b|占位|待补|待定|未填写/i;

const AXIS_RULES = {
  topic: {
    keys: ['quirk', 'reach', 'window', 'craft', 'fit'],
    weights: { quirk: 0.25, reach: 0.3, window: 0.2, craft: 0.15, fit: 0.1 },
  },
  game: {
    keys: ['quality', 'category', 'business', 'momentum', 'landing'],
    weights: { quality: 0.3, category: 0.2, business: 0.25, momentum: 0.15, landing: 0.1 },
  },
};
const SOCIAL_AXIS_KEYS = ['visual_hook', 'punchiness', 'shareability', 'taptap_fit'];

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normTitle(v) {
  return String(v).replace(/\s+/g, ' ').trim().toLowerCase();
}

function normUrl(v) {
  const raw = String(v).trim();
  try {
    const u = new URL(raw);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(?:utm_.*|spm|from|ref|share_.*)$/i.test(k)) u.searchParams.delete(k);
    }
    let s = u.toString();
    s = s.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    s = s.replace(/\/+$/, '');
    return s.toLowerCase();
  } catch {
    return raw.replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
  }
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function makeReader(dataDir) {
  const cache = new Map();
  return function readJson(name) {
    if (cache.has(name)) return cache.get(name);
    let out;
    try {
      const text = readFileSync(join(dataDir, name), 'utf8');
      try {
        out = { state: 'ok', file: name, value: JSON.parse(text) };
      } catch (e) {
        out = { state: 'invalid', file: name, error: e instanceof Error ? e.message : String(e) };
      }
    } catch (e) {
      out = e && e.code === 'ENOENT'
        ? { state: 'missing', file: name }
        : { state: 'error', file: name, error: e instanceof Error ? e.message : String(e) };
    }
    cache.set(name, out);
    return out;
  };
}

function missingReason(r) {
  if (r.state === 'missing') return `${r.file} 缺失`;
  if (r.state === 'invalid') return `${r.file} 不是合法 JSON（${r.error}）`;
  return `${r.file} 读取失败（${r.error ?? '未知错误'}）`;
}

function finalizeCheck(key, title, { issues = [], unknowns = [], notes = [], stats = {}, summary }) {
  const status = issues.length ? 'anomaly' : unknowns.length ? 'unknown' : 'ok';
  return { key, title, status, summary, issues, unknowns, notes, stats };
}

function entryListLabel(file, listName, index) {
  return `${file}${listName ? `#${listName}` : ''} 第 ${index + 1} 条`;
}

/* ------------------------------------------------------------------ 1. 三线重复占位 */

function checkDuplicates({ readJson }) {
  const issues = [];
  const unknowns = [];
  const notes = [];
  const stats = {
    topic: { files: 0, entries: 0, duplicates: 0, placeholders: 0 },
    game: { files: 0, entries: 0, duplicates: 0, placeholders: 0 },
    social: { files: 0, entries: 0, duplicates: 0, placeholders: 0 },
    cross_line: { complete: false, topic_urls: 0, game_urls: 0, social_urls: 0, duplicates: 0, urls: [] },
  };
  const missingFieldCount = { topic: 0, game: 0, social: 0 };
  const nonStringFieldCount = { topic: 0, game: 0, social: 0 };

  function checkEntryShape(line, file, entry, label) {
    if (!isObj(entry)) {
      stats[line].placeholders++;
      issues.push({ type: 'placeholder', line, file, detail: `${label} 不是对象（空壳条目）` });
      return;
    }
    for (const field of ['title', 'url']) {
      if (!(field in entry) || entry[field] === undefined) {
        missingFieldCount[line]++;
        continue;
      }
      const val = entry[field];
      if (typeof val !== 'string') {
        nonStringFieldCount[line]++;
        continue;
      }
      const trimmed = val.trim();
      const bad = field === 'title'
        ? PLACEHOLDER_TEXT.has(trimmed.toLowerCase())
        : PLACEHOLDER_TEXT.has(trimmed.toLowerCase()) || PLACEHOLDER_URL_RE.test(trimmed);
      if (bad) {
        stats[line].placeholders++;
        issues.push({
          type: 'placeholder',
          line,
          file,
          detail: `${label} ${field === 'title' ? '标题' : '链接'}为空或占位：${trimmed === '' ? '(空)' : JSON.stringify(trimmed.slice(0, 80))}`,
        });
      }
    }
  }

  function findDuplicates(line, groups) {
    const byKey = new Map();
    const seenPairs = new Set();
    let duplicates = 0;
    for (const g of groups) {
      for (let i = 0; i < g.entries.length; i++) {
        const entry = g.entries[i];
        const label = entryListLabel(g.file, g.listName, i);
        const idx = `${g.file}#${g.listName ?? ''}:${i}`;
        checkEntryShape(line, g.file, entry, label);
        if (!isObj(entry)) continue;
        const keys = [];
        if (line === 'social') {
          if (typeof entry.key === 'string' && entry.key.trim()) keys.push(['key', entry.key.trim().toLowerCase()]);
        } else if (typeof entry.item_id === 'number' && Number.isFinite(entry.item_id)) {
          keys.push(['item_id', String(entry.item_id)]);
        } else if (typeof entry.item_id === 'string' && entry.item_id.trim()) {
          keys.push(['item_id', entry.item_id.trim()]);
        }
        if (typeof entry.url === 'string' && entry.url.trim()) keys.push(['url', normUrl(entry.url)]);
        if (typeof entry.title === 'string' && entry.title.trim()) keys.push(['title', normTitle(entry.title)]);
        for (const [type, key] of keys) {
          if (!key) continue;
          const mapKey = `${type}:${key}`;
          const prev = byKey.get(mapKey);
          if (!prev) {
            byKey.set(mapKey, { label, idx });
            continue;
          }
          if (prev.idx === idx) continue;
          const pair = [prev.idx, idx].sort().join('|');
          if (seenPairs.has(pair)) continue;
          seenPairs.add(pair);
          duplicates++;
          const typeLabel = type === 'title' ? '标题' : type === 'url' ? '链接' : line === 'social' ? 'key' : 'item_id';
          issues.push({
            type: 'duplicate',
            line,
            file: g.file,
            detail: `重复${typeLabel}：「${key.slice(0, 80)}」同时出现在 ${prev.label} 与 ${label}`,
          });
        }
      }
    }
    stats[line].duplicates += duplicates;
  }

  // 跨线只用指定的三份窗口：topic-1 的过线条目、game-14 的非观察条目（含创意新游 fresh 池）、social-24 全部条目。
  function collectCrossLine(line, file, listName, entries, { topicPassOnly = false, excludeWatch = false } = {}) {
    const urls = [];
    let missingPass = 0;
    let missingUrl = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!isObj(e)) {
        missingUrl++;
        continue;
      }
      if (topicPassOnly) {
        const p = e.pass;
        if (p === undefined || p === null || (typeof p !== 'boolean' && p !== 'true' && p !== 'false' && p !== 1 && p !== 0)) {
          missingPass++;
          continue;
        }
        if (!(p === true || p === 'true' || p === 1)) continue;
      }
      if (excludeWatch && (e.watch === true || e.watch === 'true' || e.watch === 1)) continue;
      if (typeof e.url !== 'string' || !e.url.trim()) {
        missingUrl++;
        continue;
      }
      const norm = normUrl(e.url);
      if (!norm) {
        missingUrl++;
        continue;
      }
      urls.push({ url: norm, label: entryListLabel(file, listName, i) });
    }
    return { line, file, listName, urls, missingPass, missingUrl };
  }

  function combineCrossLine(line, file, sources) {
    return {
      line,
      file,
      listName: '',
      urls: sources.flatMap((s) => s.urls),
      missingPass: sources.reduce((n, s) => n + s.missingPass, 0),
      missingUrl: sources.reduce((n, s) => n + s.missingUrl, 0),
    };
  }

  let crossTopic = null;
  let crossGame = null;
  let crossSocial = null;
  const crossUnavailable = [];

  for (const days of TOPIC_DAYS) {
    const file = `topic-${days}.json`;
    const r = readJson(file);
    if (r.state !== 'ok') {
      unknowns.push(missingReason(r));
      if (days === 1) crossUnavailable.push(file);
      continue;
    }
    const j = r.value;
    if (!isObj(j) || !Array.isArray(j.entries) || j.radar !== 'topic' || j.days !== days) {
      unknowns.push(`${file} 结构或窗口标记不符，无法可靠检查重复占位`);
      if (days === 1) crossUnavailable.push(file);
      continue;
    }
    stats.topic.files++;
    stats.topic.entries += j.entries.length;
    if (days === 1) crossTopic = collectCrossLine('topic', file, '', j.entries, { topicPassOnly: true });
    findDuplicates('topic', [{ file, entries: j.entries }]);
  }

  {
    const file = 'game-14.json';
    const r = readJson(file);
    if (r.state !== 'ok') {
      unknowns.push(missingReason(r));
      crossUnavailable.push(file);
    } else {
      const j = r.value;
      if (!isObj(j) || !Array.isArray(j.entries) || j.radar !== 'game' || j.days !== 14) {
        unknowns.push(`${file} 结构或窗口标记不符，无法可靠检查重复占位`);
        crossUnavailable.push(file);
      } else {
        stats.game.files++;
        const gameGroups = [{ file, listName: 'entries', entries: j.entries }];
        if (Array.isArray(j.fresh)) {
          gameGroups.push({ file, listName: 'fresh', entries: j.fresh });
        } else {
          const fr = readJson('game-fresh.json');
          if (fr.state === 'ok' && Array.isArray(fr.value)) {
            gameGroups.push({ file: 'game-fresh.json', listName: '', entries: fr.value });
          } else {
            unknowns.push(`${file} 缺少 fresh 数组，且 game-fresh.json 不可用，无法检查创意新游重复占位`);
          }
        }
        // 跨线口径与线内检查一致：entries + fresh 创意池都算，watch 观察条目不算。
        const gameCrossParts = gameGroups.map((g) =>
          collectCrossLine('game', g.file, g.listName, g.entries, { excludeWatch: true }),
        );
        crossGame = combineCrossLine('game', file, gameCrossParts);
        stats.game.entries += gameGroups.reduce((sum, g) => sum + g.entries.length, 0);
        findDuplicates('game', gameGroups);
      }
    }
  }

  for (const hours of SOCIAL_HOURS) {
    const file = `social-${hours}.json`;
    const r = readJson(file);
    if (r.state !== 'ok') {
      unknowns.push(missingReason(r));
      if (hours === 24) crossUnavailable.push(file);
      continue;
    }
    const j = r.value;
    if (!isObj(j) || !Array.isArray(j.entries) || j.window_hours !== hours) {
      unknowns.push(`${file} 结构或 window_hours 不符，无法可靠检查重复占位`);
      if (hours === 24) crossUnavailable.push(file);
      continue;
    }
    stats.social.files++;
    stats.social.entries += j.entries.length;
    if (hours === 24) crossSocial = collectCrossLine('social', file, '', j.entries);
    findDuplicates('social', [{ file, entries: j.entries }]);
  }

  const crossSources = [
    ['topic', crossTopic, 'topic-1.json'],
    ['game', crossGame, 'game-14.json'],
    ['social', crossSocial, 'social-24.json'],
  ];
  const crossDeficits = [];
  for (const [, source, fileName] of crossSources) {
    if (!source) {
      if (!crossDeficits.includes(fileName)) crossDeficits.push(fileName);
      continue;
    }
    if (source.missingPass) crossDeficits.push(`${source.file} 有 ${source.missingPass} 条缺少有效 pass 标记`);
    if (source.missingUrl) crossDeficits.push(`${source.file} 有 ${source.missingUrl} 条缺少有效 URL`);
  }
  for (const file of crossUnavailable) {
    if (!crossDeficits.includes(file)) crossDeficits.push(file);
  }
  if (!crossTopic || !crossGame || !crossSocial) {
    unknowns.push(`跨线URL交集未知：${crossDeficits.join('、')} 不可用，无法核对跨线重复URL`);
  } else {
    if (crossDeficits.length) {
      unknowns.push(`跨线URL交集不完整：${crossDeficits.join('；')}`);
    }
    stats.cross_line.topic_urls = crossTopic.urls.length;
    stats.cross_line.game_urls = crossGame.urls.length;
    stats.cross_line.social_urls = crossSocial.urls.length;
    stats.cross_line.complete = crossDeficits.length === 0;
    const byUrl = new Map();
    for (const [line, source] of crossSources) {
      for (const occurrence of source.urls) {
        let rec = byUrl.get(occurrence.url);
        if (!rec) {
          rec = { lines: new Map() };
          byUrl.set(occurrence.url, rec);
        }
        if (!rec.lines.has(line)) rec.lines.set(line, []);
        rec.lines.get(line).push(occurrence.label);
      }
    }
    for (const [url, rec] of byUrl) {
      if (rec.lines.size < 2) continue;
      stats.cross_line.duplicates++;
      stats.cross_line.urls.push(url);
      const parts = [];
      for (const line of ['topic', 'game', 'social']) {
        const labels = rec.lines.get(line);
        if (!labels || !labels.length) continue;
        parts.push(labels.length > 3 ? `${labels.slice(0, 3).join('、')} 等 ${labels.length} 条` : labels.join('、'));
      }
      // 三榜独立入选：同一条链接出现在两个榜上是正常的，不是异常。
      notes.push(`跨线同链接（正常，三榜独立入选）：「${url.slice(0, 120)}」同时出现在 ${parts.join(' / ')}`);
    }
  }

  for (const line of ['topic', 'game', 'social']) {
    if (missingFieldCount[line]) {
      unknowns.push(`${line} 有 ${missingFieldCount[line]} 处条目缺少 title/url 字段，无法确认是否占位`);
    }
    if (nonStringFieldCount[line]) {
      unknowns.push(`${line} 有 ${nonStringFieldCount[line]} 处条目的 title/url 不是字符串，无法确认是否占位`);
    }
  }

  const duplicateTotal = issues.filter((x) => x.type === 'duplicate').length;
  const crossDuplicateTotal = stats.cross_line.duplicates;
  const placeholderTotal = issues.filter((x) => x.type === 'placeholder').length;
  const checkedText = `topic ${stats.topic.files} 窗口/${stats.topic.entries} 条、game ${stats.game.entries} 条、social ${stats.social.files} 窗口/${stats.social.entries} 条`;
  const crossText = stats.cross_line.complete
    ? `跨线同链接 ${crossDuplicateTotal} 个（仅信息提示，三榜独立入选；口径 topic-1 过线 ${stats.cross_line.topic_urls} 条 / game-14 非观察（含创意池） ${stats.cross_line.game_urls} 条 / social-24 ${stats.cross_line.social_urls} 条）`
    : '跨线URL交集未知';
  let summary;
  if (issues.length) {
    summary = `三线重复占位：异常（线内重复 ${duplicateTotal} 处、占位/空壳 ${placeholderTotal} 处；已检查 ${checkedText}${unknowns.length ? `；另有 ${unknowns.length} 项未知` : ''}；${crossText}）`;
  } else if (unknowns.length) {
    summary = `三线重复占位：未知（数据不足：${unknowns.slice(0, 3).join('；')}${unknowns.length > 3 ? '…' : ''}；已检查 ${checkedText}；${crossText}）`;
  } else {
    summary = `三线重复占位：正常（已检查 ${checkedText}；无线内重复、无占位；${crossText}）`;
  }
  return finalizeCheck('duplicates', '三线重复占位', { issues, unknowns, notes, stats, summary });
}

/* ------------------------------------------------------------------ 2. 分池缺席 */

function checkPools({ readJson }) {
  const issues = [];
  const unknowns = [];
  const notes = [];
  const stats = { counts: {} };
  const file = 'game-14.json';
  const r = readJson(file);
  if (r.state !== 'ok') {
    unknowns.push(missingReason(r));
    return finalizeCheck('pools', '分池缺席', {
      issues, unknowns, notes, stats,
      summary: `分池缺席：未知（数据不足：${unknowns.join('；')}）`,
    });
  }
  const j = r.value;
  if (!isObj(j) || !Array.isArray(j.entries) || j.radar !== 'game' || j.days !== 14) {
    unknowns.push(`${file} 结构或窗口标记不符，无法检查分池`);
    return finalizeCheck('pools', '分池缺席', {
      issues, unknowns, notes, stats,
      summary: `分池缺席：未知（数据不足：${unknowns.join('；')}）`,
    });
  }

  let fresh = null;
  if (Array.isArray(j.fresh)) {
    fresh = j.fresh;
  } else {
    const fr = readJson('game-fresh.json');
    if (fr.state === 'ok' && Array.isArray(fr.value)) {
      fresh = fr.value;
      notes.push(`${file} 缺少 fresh 数组，已改用 game-fresh.json 核对创意新游池`);
    } else {
      unknowns.push(`${file} 缺少 fresh 数组，无法判断创意新游池`);
    }
  }

  const counts = {
    upcoming: j.entries.filter((e) => isObj(e) && e.stage === 'upcoming' && e.pass !== false).length,
    launch: j.entries.filter((e) => isObj(e) && e.stage === 'launch' && e.pass !== false).length,
    surge: j.entries.filter((e) => isObj(e) && e.stage === 'surge' && e.pass !== false).length,
    fresh: fresh == null ? null : fresh.filter((e) => isObj(e) && e.pass !== false).length,
  };
  stats.counts = counts;
  const absent = [];
  for (const pool of GAME_POOLS) {
    if (counts[pool] == null) continue;
    if (counts[pool] === 0) {
      absent.push(pool);
      issues.push({ type: 'pool_missing', pool, detail: `${pool} 池缺席（0 条）` });
    }
  }

  const countText = GAME_POOLS.map((p) => `${p} ${counts[p] == null ? '未知' : counts[p]}`).join(' / ');
  let summary;
  if (issues.length) {
    summary = `分池缺席：异常（缺席：${absent.join('、') || '—'}；当前计数 ${countText}${unknowns.length ? `；另有未知 ${unknowns.length} 项` : ''}）`;
  } else if (unknowns.length) {
    summary = `分池缺席：未知（${unknowns.join('；')}；当前计数 ${countText}）`;
  } else {
    summary = `分池缺席：正常（${countText}）`;
  }
  return finalizeCheck('pools', '分池缺席', { issues, unknowns, notes, stats, summary });
}

/* ------------------------------------------------------------------ 3. 信源失败和陈旧 */

function checkSources({ readJson, now, sourceStaleHours, exportStaleHours }) {
  const issues = [];
  const unknowns = [];
  const notes = [];
  const stats = { failing: 0, stale: 0, checked: 0, pseudo_skipped: 0 };

  const src = readJson('sources.json');
  if (src.state !== 'ok') {
    unknowns.push(missingReason(src));
  } else {
    let list = null;
    if (Array.isArray(src.value)) list = src.value;
    else if (isObj(src.value) && Array.isArray(src.value.sources)) list = src.value.sources;
    else unknowns.push('sources.json 不是信源数组 / {sources:[]}，无法检查信源失败和陈旧');

    if (list) {
      if (list.length === 0) {
        unknowns.push('sources.json 为空，无法检查信源失败和陈旧');
      } else {
        const active = list.filter((s) => isObj(s) && s.enabled !== 0 && s.enabled !== false);
        const pseudo = active.filter((s) => PSEUDO_SOURCES.has(s.id));
        const httpActive = active.filter((s) => !PSEUDO_SOURCES.has(s.id));
        stats.enabled = active.length;
        stats.checked = httpActive.length;
        stats.pseudo_skipped = pseudo.length;
        if (httpActive.length === 0) unknowns.push('sources.json 没有启用且需要 HTTP 抓取的信源，无法判断失败和陈旧');

        let missingHealthFields = 0;
        const failingIds = new Set();
        const staleIds = new Set();
        for (const s of httpActive) {
          const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : String(s.id ?? '(未命名)');
          const label = s.id ? `${name}（${s.id}）` : name;
          if (typeof s.fail_streak !== 'number' || !Number.isFinite(s.fail_streak)) {
            missingHealthFields++;
          } else if (s.fail_streak > 0) {
            failingIds.add(s.id ?? label);
            issues.push({
              type: 'source_failed',
              id: s.id ?? null,
              detail: `${label} 连续失败 ${s.fail_streak} 次${s.last_ok_at ? `（上次成功 ${s.last_ok_at}）` : '（无成功记录）'}`,
            });
          }

          if (!('last_ok_at' in s)) {
            missingHealthFields++;
          } else if (s.last_ok_at == null || s.last_ok_at === '') {
            staleIds.add(s.id ?? label);
            issues.push({ type: 'source_stale', id: s.id ?? null, detail: `${label} 从未成功抓取（last_ok_at 为空）` });
          } else if (typeof s.last_ok_at !== 'string') {
            unknowns.push(`${label} 的 last_ok_at 不是时间字符串，无法判断是否陈旧`);
          } else {
            const t = Date.parse(s.last_ok_at);
            if (!Number.isFinite(t)) {
              unknowns.push(`${label} 的 last_ok_at 无法解析：${s.last_ok_at.slice(0, 40)}`);
            } else {
              const ageH = (now - t) / HOUR_MS;
              if (ageH > sourceStaleHours) {
                staleIds.add(s.id ?? label);
                issues.push({
                  type: 'source_stale',
                  id: s.id ?? null,
                  detail: `${label} 已 ${ageH.toFixed(1)} 小时未成功抓取（阈值 ${sourceStaleHours}h，上次成功 ${s.last_ok_at}）`,
                });
              }
            }
          }
        }
        if (missingHealthFields) {
          unknowns.push(`${httpActive.length} 个启用 HTTP 信源中有 ${missingHealthFields} 处 fail_streak/last_ok_at 字段缺失，无法完整判断`);
        }
        stats.failing = failingIds.size;
        stats.stale = staleIds.size;
      }
    }
  }

  let genRaw = null;
  let genSource = null;
  const statsRes = readJson('stats.json');
  if (statsRes.state === 'ok' && isObj(statsRes.value) && statsRes.value.generated_at != null) {
    genRaw = statsRes.value.generated_at;
    genSource = 'stats.json';
  } else {
    const manifestRes = readJson('manifest.json');
    if (manifestRes.state === 'ok' && isObj(manifestRes.value) && manifestRes.value.generated_at != null) {
      genRaw = manifestRes.value.generated_at;
      genSource = 'manifest.json';
      notes.push('stats.json 缺少有效 generated_at，导出时间改用 manifest.json');
    } else {
      unknowns.push('缺少有效 generated_at（stats.json / manifest.json），无法判断导出是否陈旧');
    }
  }

  let exportStale = false;
  if (genRaw != null) {
    const t = typeof genRaw === 'number' ? genRaw : Date.parse(String(genRaw));
    if (!Number.isFinite(t)) {
      unknowns.push(`${genSource} 的 generated_at 无法解析：${String(genRaw).slice(0, 40)}`);
    } else {
      const ageH = (now - t) / HOUR_MS;
      stats.export_age_hours = round1(ageH);
      if (ageH < -1) {
        unknowns.push(`静态导出时间晚于当前时间 ${(-ageH).toFixed(1)} 小时（${genSource}.generated_at=${String(genRaw)}），无法判断是否陈旧`);
      } else if (ageH > exportStaleHours) {
        exportStale = true;
        issues.push({
          type: 'export_stale',
          detail: `静态导出已 ${ageH.toFixed(1)} 小时未更新（阈值 ${exportStaleHours}h，${genSource}.generated_at=${String(genRaw)}）`,
        });
      }
    }
  }

  let summary;
  if (issues.length) {
    summary = `信源失败和陈旧：异常（失败 ${stats.failing} 个、陈旧 ${stats.stale} 个、导出陈旧 ${exportStale ? 1 : 0} 项${unknowns.length ? `；另有未知 ${unknowns.length} 项` : ''}）`;
  } else if (unknowns.length) {
    summary = `信源失败和陈旧：未知（${unknowns.slice(0, 3).join('；')}${unknowns.length > 3 ? '…' : ''}）`;
  } else {
    summary = `信源失败和陈旧：正常（启用 HTTP 信源 ${stats.checked} 个，失败 0、陈旧 0；导出距今 ${stats.export_age_hours}h，阈值 ${exportStaleHours}h）`;
  }
  return finalizeCheck('sources', '信源失败和陈旧', { issues, unknowns, notes, stats, summary });
}

/* ------------------------------------------------------------------ 4. 评分轴异常 */

function checkAxes({ readJson }) {
  const issues = [];
  const unknowns = [];
  const notes = [];
  const stats = { topic: 0, game: 0, social: 0, entries_checked: 0 };
  const unknownCounts = new Map();
  const addUnknown = (msg) => unknownCounts.set(msg, (unknownCounts.get(msg) ?? 0) + 1);

  function auditTopicOrGameEntry({ line, file, entry, expectedRadar, label }) {
    if (!isObj(entry)) {
      issues.push({ type: 'axes', line, file, detail: `${label} 不是对象，无法检查评分轴` });
      return;
    }
    stats.entries_checked++;
    const id = entry.item_id ?? entry.key ?? entry.id ?? label;
    const tag = `${label}（${id}）`;
    const radar = entry.radar === 'game' || entry.radar === 'topic' ? entry.radar : expectedRadar;
    const rule = AXIS_RULES[radar];

    let totalOk = false;
    if (entry.total === undefined) {
      addUnknown(`${line} 条目缺少 total 字段，无法核对总分`);
    } else if (typeof entry.total !== 'number' || !Number.isFinite(entry.total) || entry.total < 0 || entry.total > 100) {
      issues.push({ type: 'score_total', line, file, detail: `${tag} total 异常：${JSON.stringify(entry.total)}（应为 0–100 数字）` });
    } else {
      totalOk = true;
    }

    if (entry.axes === undefined) {
      addUnknown(`${line} 条目缺少 axes 字段，无法检查评分轴`);
      return;
    }
    if (!Array.isArray(entry.axes)) {
      issues.push({ type: 'axes', line, file, detail: `${tag} axes 不是数组` });
      return;
    }
    if (entry.axes.length === 0) {
      issues.push({ type: 'axes', line, file, detail: `${tag} axes 为空` });
      return;
    }

    const seen = new Set();
    const scoreMap = new Map();
    let axisShapeOk = true;
    for (const a of entry.axes) {
      if (!isObj(a) || typeof a.key !== 'string' || a.key.trim() === '') {
        issues.push({ type: 'axis', line, file, detail: `${tag} 存在缺少 key 的轴项` });
        axisShapeOk = false;
        continue;
      }
      const key = a.key.trim();
      if (seen.has(key)) {
        issues.push({ type: 'axis', line, file, detail: `${tag} 轴 ${key} 重复` });
        axisShapeOk = false;
      }
      seen.add(key);
      if (!rule.keys.includes(key)) {
        issues.push({ type: 'axis', line, file, detail: `${tag} 出现未知轴 ${key}（${radar} 应为 ${rule.keys.join('/')}）` });
        axisShapeOk = false;
      }
      const s = a.score;
      if (typeof s !== 'number' || !Number.isFinite(s) || !Number.isInteger(s) || s < 1 || s > 5) {
        issues.push({ type: 'axis', line, file, detail: `${tag} 轴 ${key} 分数异常：${JSON.stringify(s)}（应为 1–5 整数）` });
        axisShapeOk = false;
      } else {
        scoreMap.set(key, s);
      }
    }
    const missingKeys = rule.keys.filter((k) => !seen.has(k));
    if (missingKeys.length) {
      issues.push({ type: 'axis', line, file, detail: `${tag} 缺少轴：${missingKeys.join('、')}（${radar}）` });
      axisShapeOk = false;
    }

    if (axisShapeOk && totalOk && scoreMap.size === rule.keys.length) {
      const weightSum = Object.values(rule.weights).reduce((a, b) => a + b, 0);
      const recomputed = Math.round(
        (rule.keys.reduce((sum, k) => sum + scoreMap.get(k) * rule.weights[k], 0) / weightSum) * 20,
      );
      if (radar === 'topic') {
        // topic 贴着门槛/高分会双评取均值，轴分取更接近总分的那一轮；允许最多 6 分差。
        if (Math.abs(entry.total - recomputed) > 6) {
          issues.push({
            type: 'score_total',
            line,
            file,
            detail: `${tag} total=${entry.total} 与轴分重算值 ${recomputed} 相差 ${Math.abs(entry.total - recomputed)}（topic 容差 6）`,
          });
        }
      } else {
        if (entry.total > recomputed + 1) {
          issues.push({
            type: 'score_total',
            line,
            file,
            detail: `${tag} total=${entry.total} 高于轴分重算值 ${recomputed}（game 封顶只能压低总分）`,
          });
        }
        const q = scoreMap.get('quality');
        if (q <= 2 && entry.total > 55) {
          issues.push({ type: 'score_total', line, file, detail: `${tag} quality=${q} 时 total=${entry.total} 超过 55 上限` });
        } else if (q === 3 && entry.total > 72) {
          issues.push({ type: 'score_total', line, file, detail: `${tag} quality=3 时 total=${entry.total} 超过 72 上限` });
        }
        if (typeof entry.facts === 'string') {
          const m = /已上线\s*(\d+)\s*天/.exec(entry.facts);
          if (m && Number(m[1]) > 365 && entry.total > 65) {
            issues.push({ type: 'score_total', line, file, detail: `${tag} 已上线 ${m[1]} 天但 total=${entry.total} 超过 65 上限` });
          }
        }
      }
    }
  }

  function auditSocialEntry({ file, entry, label }) {
    if (!isObj(entry)) {
      issues.push({ type: 'axes', line: 'social', file, detail: `${label} 不是对象，无法检查评分` });
      return;
    }
    stats.entries_checked++;
    const id = entry.key ?? entry.id ?? label;
    const tag = `${label}（${id}）`;

    let totalOk = false;
    if (entry.total === undefined) {
      addUnknown('social 条目缺少 total 字段，无法检查总分');
    } else if (typeof entry.total !== 'number' || !Number.isFinite(entry.total) || entry.total < 0 || entry.total > 100) {
      issues.push({ type: 'score_total', line: 'social', file, detail: `${tag} total 异常：${JSON.stringify(entry.total)}（应为 0–100 数字）` });
    } else {
      totalOk = true;
    }
    if (entry.decayed === undefined) {
      addUnknown('social 条目缺少 decayed 字段，无法检查衰减分');
    } else if (typeof entry.decayed !== 'number' || !Number.isFinite(entry.decayed) || entry.decayed < 0) {
      issues.push({ type: 'score_total', line: 'social', file, detail: `${tag} decayed 异常：${JSON.stringify(entry.decayed)}` });
    } else if (totalOk && entry.decayed > entry.total * 1.1 + 0.11) {
      issues.push({ type: 'score_total', line: 'social', file, detail: `${tag} decayed=${entry.decayed} 超过 total=${entry.total} 的 1.1 倍上限` });
    }

    const present = SOCIAL_AXIS_KEYS.filter((k) => entry[k] !== undefined);
    if (present.length === 0) {
      addUnknown('social 静态导出未包含四维轴分（visual_hook/punchiness/shareability/taptap_fit），四维轴明细未知，仅核对 total/decayed');
      return;
    }
    let axesOk = true;
    for (const k of SOCIAL_AXIS_KEYS) {
      if (entry[k] === undefined) {
        issues.push({ type: 'axis', line: 'social', file, detail: `${tag} 四维轴缺少 ${k}` });
        axesOk = false;
        continue;
      }
      const v = entry[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 0 || v > 10) {
        issues.push({ type: 'axis', line: 'social', file, detail: `${tag} 轴 ${k}=${JSON.stringify(v)} 异常（应为 0–10 整数）` });
        axesOk = false;
      }
    }
    if (axesOk && totalOk && entry.total > 0) {
      const recomputed = Math.round(
        (entry.visual_hook / 10) * 30 +
          (entry.punchiness / 10) * 25 +
          (entry.shareability / 10) * 25 +
          (entry.taptap_fit / 10) * 20,
      );
      // 纯 CG/复刻合集有 60 封顶，只能压低总分。
      if (entry.total > recomputed + 1) {
        issues.push({ type: 'score_total', line: 'social', file, detail: `${tag} total=${entry.total} 高于四维轴重算值 ${recomputed}` });
      }
    }
  }

  const seenByLine = { topic: new Set(), game: new Set(), social: new Set() };
  const keyOf = (line, e, index) => {
    if (!isObj(e)) return `idx:${index}`;
    if (line === 'social') {
      if (e.key != null) return `key:${normTitle(e.key)}`;
    } else if (e.item_id != null) {
      return `id:${e.item_id}`;
    }
    if (typeof e.url === 'string' && e.url.trim()) return `url:${normUrl(e.url)}`;
    if (typeof e.title === 'string' && e.title.trim()) return `title:${normTitle(e.title)}`;
    return `idx:${index}`;
  };

  for (const days of TOPIC_DAYS) {
    const file = `topic-${days}.json`;
    const r = readJson(file);
    if (r.state !== 'ok') {
      unknowns.push(missingReason(r));
      continue;
    }
    const j = r.value;
    if (!isObj(j) || !Array.isArray(j.entries) || j.radar !== 'topic' || j.days !== days) {
      unknowns.push(`${file} 结构或窗口标记不符，无法可靠检查评分轴`);
      continue;
    }
    for (let i = 0; i < j.entries.length; i++) {
      const e = j.entries[i];
      const k = keyOf('topic', e, i);
      if (seenByLine.topic.has(k)) continue;
      seenByLine.topic.add(k);
      stats.topic++;
      auditTopicOrGameEntry({ line: 'topic', file, entry: e, expectedRadar: 'topic', label: entryListLabel(file, '', i) });
    }
  }

  {
    const file = 'game-14.json';
    const r = readJson(file);
    if (r.state !== 'ok') {
      unknowns.push(missingReason(r));
    } else {
      const j = r.value;
      if (!isObj(j) || !Array.isArray(j.entries) || j.radar !== 'game' || j.days !== 14) {
        unknowns.push(`${file} 结构或窗口标记不符，无法可靠检查评分轴`);
      } else {
        for (let i = 0; i < j.entries.length; i++) {
          const e = j.entries[i];
          const k = keyOf('game', e, i);
          if (seenByLine.game.has(k)) continue;
          seenByLine.game.add(k);
          stats.game++;
          auditTopicOrGameEntry({ line: 'game', file, entry: e, expectedRadar: 'game', label: entryListLabel(file, 'entries', i) });
        }
        if (Array.isArray(j.fresh)) {
          for (let i = 0; i < j.fresh.length; i++) {
            const e = j.fresh[i];
            const k = keyOf('game', e, i);
            if (seenByLine.game.has(k)) continue;
            seenByLine.game.add(k);
            stats.game++;
            // 创意新游来自 topic 选题榜，轴是 topic 五轴。
            auditTopicOrGameEntry({ line: 'game', file, entry: e, expectedRadar: 'topic', label: entryListLabel(file, 'fresh', i) });
          }
        } else {
          unknowns.push(`${file} 缺少 fresh 数组，无法检查创意新游评分轴`);
        }
      }
    }
  }

  for (const hours of SOCIAL_HOURS) {
    const file = `social-${hours}.json`;
    const r = readJson(file);
    if (r.state !== 'ok') {
      unknowns.push(missingReason(r));
      continue;
    }
    const j = r.value;
    if (!isObj(j) || !Array.isArray(j.entries) || j.window_hours !== hours) {
      unknowns.push(`${file} 结构或 window_hours 不符，无法可靠检查评分`);
      continue;
    }
    for (let i = 0; i < j.entries.length; i++) {
      const e = j.entries[i];
      const k = keyOf('social', e, i);
      if (seenByLine.social.has(k)) continue;
      seenByLine.social.add(k);
      stats.social++;
      auditSocialEntry({ file, entry: e, label: entryListLabel(file, '', i) });
    }
  }

  for (const [msg, count] of unknownCounts) {
    unknowns.push(count > 1 ? `${msg}（${count} 条）` : msg);
  }

  let summary;
  if (issues.length) {
    summary = `评分轴异常：异常（发现 ${issues.length} 项；已检查 topic ${stats.topic} 条、game ${stats.game} 条、social ${stats.social} 条${unknowns.length ? `；另有未知 ${unknowns.length} 项` : ''}）`;
  } else if (unknowns.length) {
    summary = `评分轴异常：未知（数据不足：${unknowns.slice(0, 2).join('；')}${unknowns.length > 2 ? '…' : ''}；已检查 topic ${stats.topic} 条、game ${stats.game} 条、social ${stats.social} 条）`;
  } else {
    summary = `评分轴异常：正常（已检查 topic ${stats.topic} 条、game ${stats.game} 条、social ${stats.social} 条；轴分与总分一致）`;
  }
  return finalizeCheck('axes', '评分轴异常', { issues, unknowns, notes, stats, summary });
}

/* ------------------------------------------------------------------ 组装 / 输出 / CLI */

function normalizeNow(value) {
  if (value == null) return Date.now();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('now 不是有效时间戳');
    return value;
  }
  const t = Date.parse(String(value));
  if (!Number.isFinite(t)) throw new Error(`now 不是有效时间：${String(value)}`);
  return t;
}

function positiveHours(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} 应为正数`);
  return n;
}

export function auditOfflineData(options = {}) {
  const dataDir = resolve(options.dataDir ?? DEFAULT_DATA_DIR);
  const now = normalizeNow(options.now);
  const sourceStaleHours = positiveHours(options.sourceStaleHours ?? DEFAULT_SOURCE_STALE_HOURS, 'sourceStaleHours');
  const exportStaleHours = positiveHours(options.exportStaleHours ?? DEFAULT_EXPORT_STALE_HOURS, 'exportStaleHours');
  const readJson = makeReader(dataDir);
  const ctx = { readJson, now, sourceStaleHours, exportStaleHours };
  const checks = [
    checkDuplicates(ctx),
    checkPools(ctx),
    checkSources(ctx),
    checkAxes(ctx),
  ];
  const overall = checks.some((c) => c.status === 'anomaly')
    ? 'anomaly'
    : checks.some((c) => c.status === 'unknown')
      ? 'unknown'
      : 'ok';
  return {
    generated_at: new Date(now).toISOString(),
    data_dir: dataDir,
    overall,
    has_anomaly: overall === 'anomaly',
    has_unknown: checks.some((c) => c.status === 'unknown'),
    checks,
  };
}

export function formatReport(report, { format = 'markdown' } = {}) {
  if (format === 'json') return `${JSON.stringify(report, null, 2)}\n`;
  const lines = [];
  lines.push('# 离线体检报告');
  lines.push('');
  lines.push(`- 数据目录：\`${report.data_dir}\``);
  lines.push(`- 基准时间：${report.generated_at}`);
  lines.push(`- 总体：**${STATUS_TEXT[report.overall] ?? report.overall}**`);
  lines.push('- 数据源：只读静态导出 JSON（不联网、不读库、不调模型）');
  lines.push('');
  for (const c of report.checks) {
    lines.push(`## ${c.title}（${STATUS_TEXT[c.status] ?? c.status}）`);
    lines.push('');
    lines.push(c.summary);
    if (c.issues.length) {
      lines.push('');
      lines.push(`异常项（${c.issues.length}）：`);
      for (const it of c.issues.slice(0, 20)) lines.push(`- ${it.detail}`);
      if (c.issues.length > 20) lines.push(`- ……还有 ${c.issues.length - 20} 项`);
    }
    if (c.unknowns.length) {
      lines.push('');
      lines.push(`未知项（${c.unknowns.length}）：`);
      for (const u of c.unknowns.slice(0, 20)) lines.push(`- ${u}`);
      if (c.unknowns.length > 20) lines.push(`- ……还有 ${c.unknowns.length - 20} 项`);
    }
    if (c.notes.length) {
      lines.push('');
      lines.push('提示：');
      for (const n of c.notes.slice(0, 10)) lines.push(`- ${n}`);
    }
    lines.push('');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

const USAGE = `用法：node --disable-warning=ExperimentalWarning scripts/audit.mjs [目录] [选项]

读取已有静态导出 JSON（默认 app/public/data），不联网、不读数据库、不调用模型。
选项：
  --dir=<目录>                 静态导出目录（也可用第一个位置参数）
  --now=<ISO>                  基准时间，便于离线复现（默认当前时间）
  --source-stale-hours=<小时>  信源多久未成功算陈旧（默认 ${DEFAULT_SOURCE_STALE_HOURS}）
  --export-stale-hours=<小时>  导出 generated_at 多久算陈旧（默认 ${DEFAULT_EXPORT_STALE_HOURS}）
  --json                       输出 JSON
  --strict                     存在「未知」时也以非 0 退出
  -h, --help                   显示帮助

退出码：0 = 无异常（未知不算失败）；1 = 有异常或 --strict 下有未知；2 = 参数错误。`;

function parseCliArgs(argv) {
  const opts = {
    dataDir: DEFAULT_DATA_DIR,
    now: undefined,
    sourceStaleHours: DEFAULT_SOURCE_STALE_HOURS,
    exportStaleHours: DEFAULT_EXPORT_STALE_HOURS,
    json: false,
    strict: false,
    help: false,
  };
  let dirSet = false;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--dir=')) {
      opts.dataDir = arg.slice('--dir='.length);
      dirSet = true;
    } else if (arg === '--dir') {
      if (!argv[i + 1]) throw new Error('--dir 需要目录参数');
      opts.dataDir = argv[++i];
      dirSet = true;
    } else if (arg.startsWith('--now=')) opts.now = arg.slice('--now='.length);
    else if (arg === '--now') {
      if (!argv[i + 1]) throw new Error('--now 需要 ISO 时间参数');
      opts.now = argv[++i];
    } else if (arg.startsWith('--source-stale-hours=')) opts.sourceStaleHours = Number(arg.slice('--source-stale-hours='.length));
    else if (arg === '--source-stale-hours') opts.sourceStaleHours = Number(argv[++i]);
    else if (arg.startsWith('--export-stale-hours=')) opts.exportStaleHours = Number(arg.slice('--export-stale-hours='.length));
    else if (arg === '--export-stale-hours') opts.exportStaleHours = Number(argv[++i]);
    else if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
    else positional.push(arg);
  }
  if (positional.length > 1) throw new Error('最多只能指定一个导出目录');
  if (positional.length === 1) {
    if (dirSet) throw new Error('目录不要同时用位置参数和 --dir 重复指定');
    opts.dataDir = positional[0];
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
    if (opts.help) {
      console.log(USAGE);
      return 0;
    }
    positiveHours(opts.sourceStaleHours, '--source-stale-hours');
    positiveHours(opts.exportStaleHours, '--export-stale-hours');
  } catch (e) {
    console.error(`参数错误：${e instanceof Error ? e.message : String(e)}`);
    console.error(USAGE);
    return 2;
  }
  let report;
  try {
    report = auditOfflineData(opts);
  } catch (e) {
    console.error(`体检失败：${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  process.stdout.write(formatReport(report, { format: opts.json ? 'json' : 'markdown' }));
  if (report.overall === 'anomaly') return 1;
  if (opts.strict && report.overall !== 'ok') return 1;
  return 0;
}

const invoked = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (invoked) process.exitCode = main();
