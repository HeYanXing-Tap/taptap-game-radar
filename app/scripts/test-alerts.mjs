#!/usr/bin/env node
/**
 * 离线回归：故障私信（alerts.ts）。
 *   - 阈值/评估：运行失败、模型报错/额度、站点缺数据、超时、重要源、零产出、token 2×
 *   - 状态机：同故障只发一次；恢复只发一次；检查未知不算恢复；发送失败不误记
 *   - 端到端：临时库里跑 runAlertCheck（mock fetch，不发真实飞书）
 *
 * 不联网、不读密钥：所有飞书请求都被 mock fetch 接住。
 * 用法：node --disable-warning=ExperimentalWarning scripts/test-alerts.mjs
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const APP = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), 'radar-alerts-'));

const CHILD = String.raw`
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exec, q } from './app/src/db.ts';
import {
  ALERT_RULES, afterRunSnapshot, alertConfig, buildAlertCard, checkSite, emptyAlertState, evaluateAlerts,
  isUpdateStale, latestExpectedAt, loadAlertState, modelSummaryFromLog, nextZeroStreak,
  reconcileAlerts, applyAlertAction, saveAlertState, tokenSummaryFromLog, runAlertCheck, updateZeroStreak,
} from './app/src/alerts.ts';

let pass = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('✓ ' + name); }
  else { failures.push(name); console.log('✗ ' + name + (detail ? ' :: ' + detail : '')); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- 1. 评估（纯函数） ---------- */
{
  const base = { now: '2026-12-20T05:00:00Z' };
  const healthy = evaluateAlerts(base);
  ok('无信号时不报故障', healthy.incidents.length === 0);

  const r = evaluateAlerts({ ...base, run: { status: 'failure' } });
  ok('运行失败 → run:failed:unknown', r.incidents.length === 1 && r.incidents[0].key === 'run:failed:unknown');
  ok('运行成功不报', evaluateAlerts({ ...base, run: { status: 'success' } }).incidents.length === 0);

  ok('模型 3 次失败 → model:errors', evaluateAlerts({ ...base, model: { calls: 10, failures: 3 } }).incidents.some((i) => i.key === 'model:errors'));
  ok('模型偶发 1 次失败不报', evaluateAlerts({ ...base, model: { calls: 10, failures: 1 } }).incidents.length === 0);
  ok('额度不足 → model:quota', evaluateAlerts({ ...base, model: { calls: 10, failures: 0, quota: true } }).incidents.some((i) => i.key === 'model:quota'));

  ok('站点打不开 → site:down', evaluateAlerts({ ...base, site: { ok: false, missing: [], error: 'HTTP 502' } }).incidents.some((i) => i.key === 'site:down'));
  ok('站点缺 topic-3 → site:missing:topic-3.json', evaluateAlerts({ ...base, site: { ok: true, missing: ['topic-3.json'], generatedAt: '2026-12-20T04:30:00Z' } }).incidents.some((i) => i.key === 'site:missing:topic-3.json'));

  // 超时：最新预期点是 21:23Z（前一天）→ 过了 +90min 还没更新才算
  ok('刚过预期点还没到 90 分钟不算超时', !isUpdateStale(new Date('2026-12-20T22:30:00Z'), new Date('2026-12-20T20:00:00Z')));
  ok('过 90 分钟且数据还停在预期点之前 → 超时', isUpdateStale(new Date('2026-12-20T23:00:00Z'), new Date('2026-12-20T20:00:00Z')));
  ok('过 90 分钟但数据已在预期点之后 → 不算超时', !isUpdateStale(new Date('2026-12-20T23:00:00Z'), new Date('2026-12-20T21:30:00Z')));
  ok('latestExpectedAt：主站 04:17 后还要等 90 分钟才算', latestExpectedAt(new Date('2026-12-20T22:00:00Z'), 'main').toISOString() === '2026-12-20T04:17:00.000Z');
  ok('latestExpectedAt：社交 06:07 与主站分开算', latestExpectedAt(new Date('2026-12-20T12:30:00Z'), 'social').toISOString() === '2026-12-20T06:07:00.000Z');
  ok('下一轮宽限期内旧漏跑不能误恢复（04:20 仍超时）', isUpdateStale(new Date('2026-12-21T04:20:00Z'), new Date('2026-12-20T20:00:00Z'), 'main'));
  ok('超时信号体现为 stale:main', evaluateAlerts({ ...base, now: '2026-12-20T23:00:00Z', site: { ok: true, missing: [], generatedAt: '2026-12-20T20:00:00Z', socialGeneratedAt: '2026-12-20T20:00:00Z' } }).incidents.some((i) => i.key === 'stale:main'));
  ok('社媒超时只看 social-24.generatedAt', evaluateAlerts({ ...base, now: '2026-12-20T07:40:00Z', site: { ok: true, missing: [], generatedAt: '2026-12-20T07:30:00Z', socialGeneratedAt: '2026-12-20T05:00:00Z' } }).incidents.some((i) => i.key === 'stale:social')
    && !evaluateAlerts({ ...base, now: '2026-12-20T07:40:00Z', site: { ok: true, missing: [], generatedAt: '2026-12-20T05:00:00Z', socialGeneratedAt: '2026-12-20T06:30:00Z' } }).incidents.some((i) => i.key === 'stale:social'));

  const sources = [
    { id: 's1', name: '重要源', tier: 1, failStreak: 3 },
    { id: 's2', name: '二级源', tier: 2, failStreak: 9 },
    { id: 's3', name: '重要源2', tier: 1, failStreak: 2 },
  ];
  const se = evaluateAlerts({ ...base, sources });
  ok('重要源连续 3 轮失败才报（tier2 / 2 轮不报）', se.incidents.length === 1 && se.incidents[0].key === 'source:s1');

  ok('某线连续 2 轮零产出才报', evaluateAlerts({ ...base, zeroStreak: { topic: 2, game: 1, social: 0 } }).incidents.some((i) => i.key === 'zero:topic')
    && evaluateAlerts({ ...base, zeroStreak: { topic: 2, game: 1, social: 0 } }).incidents.length === 1);

  ok('token 超历史均值 2 倍才报', evaluateAlerts({ ...base, tokens: { current: 210, history: [100, 100] } }).incidents.some((i) => i.key === 'token:spike')
    && evaluateAlerts({ ...base, tokens: { current: 200, history: [100, 100] } }).incidents.length === 0);
  ok('历史不足 2 轮不做 token 对比', evaluateAlerts({ ...base, tokens: { current: 9999, history: [100] } }).incidents.length === 0);

  const dom = evaluateAlerts({ ...base, site: { ok: false, missing: [], generatedAt: '2026-12-20T04:00:00Z', socialGeneratedAt: '2026-12-20T04:00:00Z' }, run: { status: 'success' } }).domains;
  ok('检查过的域被标记（site / 未查的 source 不算）', dom.site === true && dom.source === undefined && dom.stale === true);
}

/* ---------- 2. 状态机 ---------- */
{
  const now = '2026-12-20T05:00:00Z';
  const inc = { key: 'site:down', kind: 'site', title: '站点打不开', detail: 'HTTP 502' };
  const ev = { incidents: [inc], domains: { site: true } };
  let { actions, nextState } = reconcileAlerts(emptyAlertState(), ev, now);
  ok('新故障 → fired', actions.length === 1 && actions[0].action === 'fired');
  ok('发送成功后才写 notified_at', (() => {
    const before = nextState.active['site:down'].notified_at;
    applyAlertAction(nextState, actions[0], now, false);
    const afterFail = nextState.active['site:down'].notified_at;
    applyAlertAction(nextState, actions[0], now, true);
    return !before && !afterFail && !!nextState.active['site:down'].notified_at;
  })());
  // 发送失败 → 下轮还会 fired
  {
    const st = emptyAlertState();
    const a1 = reconcileAlerts(st, ev, now);
    applyAlertAction(a1.nextState, a1.actions[0], now, false);
    const a2 = reconcileAlerts(a1.nextState, ev, now);
    ok('发送失败：状态未记，下一轮仍 fired', a2.actions.length === 1 && a2.actions[0].action === 'fired' && !a1.nextState.active['site:down']?.notified_at);
  }
  // 已通知 → 同故障不再发
  {
    const a1 = reconcileAlerts(emptyAlertState(), ev, now);
    applyAlertAction(a1.nextState, a1.actions[0], now, true);
    const a2 = reconcileAlerts(a1.nextState, ev, now);
    ok('同一故障只发一次', a2.actions.length === 0);
  }
  // 未知不能算恢复
  {
    const a1 = reconcileAlerts(emptyAlertState(), ev, now);
    applyAlertAction(a1.nextState, a1.actions[0], now, true);
    const unknown = reconcileAlerts(a1.nextState, { incidents: [], domains: {} }, now);
    ok('检查未知不算恢复', unknown.actions.length === 0 && !!unknown.nextState.active['site:down']);
    ok('其它域已检查、site 没查也不影响：仍不算恢复',
      reconcileAlerts(a1.nextState, { incidents: [], domains: { run: true, source: true } }, now).actions.length === 0);
    const rec = reconcileAlerts(a1.nextState, { incidents: [], domains: { site: true } }, now);
    ok('该域检查通过 → recovered', rec.actions.length === 1 && rec.actions[0].action === 'recovered');
    // 恢复发送失败 → 仍留着，下轮再试
    applyAlertAction(rec.nextState, rec.actions[0], now, false);
    ok('恢复发送失败 → active 不删（下轮再试）', !!rec.nextState.active['site:down']);
    const rec2 = reconcileAlerts(rec.nextState, { incidents: [], domains: { site: true } }, now);
    ok('下一轮仍能 recovered', rec2.actions.length === 1 && rec2.actions[0].action === 'recovered');
    applyAlertAction(rec2.nextState, rec2.actions[0], now, true);
    ok('恢复发送成功 → active 清空', !rec2.nextState.active['site:down']);
    ok('恢复后再无通知', reconcileAlerts(rec2.nextState, { incidents: [], domains: { site: true } }, now).actions.length === 0);
  }
  // 同时多故障混合
  {
    const ev2 = { incidents: [inc, { key: 'run:failed', kind: 'run', title: '任务失败', detail: 'failure' }], domains: { site: true, run: true } };
    const r = reconcileAlerts(emptyAlertState(), ev2, now);
    ok('同轮多故障各发一条', r.actions.filter((a) => a.action === 'fired').length === 2);
  }
}

/* ---------- 3. 小工具 ---------- */
{
  ok('nextZeroStreak：0 条 +1，有产出清零', eq(nextZeroStreak({ topic: 1, game: 5, social: 0 }, { topic: 0, game: 2, social: 0 }), { topic: 2, game: 0, social: 1 }));
  const entries = [
    { run: 'r1', total: 100 }, { run: 'r1', total: 50 },
    { run: 'r2', total: 200 }, { run: 'r3', total: 80 },
  ];
  const ts = tokenSummaryFromLog(entries, 'r3');
  ok('tokenSummaryFromLog：按 run 汇总、当前 excluded 出历史', ts.current === 80 && eq(ts.history, [150, 200]));
  const ms = modelSummaryFromLog([{ run: 'r1', calls: 4, failures: 2 }, { run: 'r1', calls: 3, failures: 1 }], 'r1');
  ok('modelSummaryFromLog：汇总本轮', ms && ms.calls === 7 && ms.failures === 3);
  ok('alertConfig：缺配置 → null', alertConfig({}) === null && alertConfig({ ALERT_EMAIL: 'a@b.com' }) === null);
  const cfg = alertConfig({ ALERT_EMAIL: 'ops@example.com', FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec' });
  ok('alertConfig：三项齐全才生效', !!cfg && cfg.email === 'ops@example.com');
  const card = buildAlertCard({ time: '2026-12-20 13:00', actions: [{ action: 'fired', key: 'site:down', kind: 'site', title: '看板站点打不开', detail: 'HTTP 502' }], siteUrl: 'https://site.test', runUrl: 'https://run.test/1' });
  const ctext = JSON.stringify(card);
  ok('故障卡含标题/影响/原因/看板链接/运行链接', ctext.includes('故障提醒') && ctext.includes('看板站点打不开') && ctext.includes('HTTP 502') && ctext.includes('https://site.test') && ctext.includes('https://run.test/1'));
  ok('恢复卡是绿色且带「已恢复」', buildAlertCard({ time: 't', actions: [{ action: 'recovered', key: 'k', kind: 'site', title: '看板站点打不开', detail: '' }], siteUrl: 'https://site.test' }).header.template === 'green');
}

/* ---------- 4. 端到端（临时库 + mock fetch） ---------- */
{
  // 清掉状态，造两条重要源
  rmSync(join(process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data'), 'alert-state.json'), { force: true });
  exec("DELETE FROM sources");
  exec("INSERT INTO sources (id,name,role,region,type,url,tier,enabled,interval_min,fail_streak) VALUES ('imp','重要源A','media','cn','rss','https://x.test/f',1,1,60,3)");
  exec("INSERT INTO sources (id,name,role,region,type,url,tier,enabled,interval_min,fail_streak) VALUES ('imp2','重要源B','media','cn','rss','https://x.test/f2',1,1,60,3)");
  exec("INSERT INTO sources (id,name,role,region,type,url,tier,enabled,interval_min,fail_streak) VALUES ('low','二级源C','media','cn','rss','https://x.test/f3',2,1,60,5)");

  const calls = [];
  let failSend = true;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push(u);
    const body = () => JSON.parse(String(init?.body || '{}'));
    if (u.includes('/auth/v3/tenant_access_token/internal')) {
      return { ok: true, status: 200, async text() { return JSON.stringify({ code: 0, tenant_access_token: 'tok' }); } };
    }
    if (u.includes('/im/v1/messages')) {
      if (failSend) return { ok: false, status: 500, async text() { return JSON.stringify({ code: 999, msg: 'send failed' }); } };
      return { ok: true, status: 200, async text() { return JSON.stringify({ code: 0, data: { message_id: 'om_test' } }); } };
    }
    return { ok: false, status: 404, async text() { return '{}'; } };
  };

  const env = {
    ALERT_EMAIL: 'ops@example.com', FEISHU_APP_ID: 'app', FEISHU_APP_SECRET: 'sec',
    FEISHU_API_BASE: 'https://feishu.test/open-apis', ALERT_SITE_URL: 'https://site.test',
  };
  const baseWarn = console.warn;
  console.warn = () => {};
  const r1 = await runAlertCheck({ env, afterRun: true, runStatus: 'success', now: new Date('2026-12-20T05:00:00Z'), override: { run: { status: 'success' }, model: null, tokens: null, zeroStreak: undefined } });
  console.warn = baseWarn;
  ok('缺配置跳过（不发请求）', (await (async () => { let n = 0; const old = globalThis.fetch; globalThis.fetch = async () => { n++; throw new Error('should not call'); }; const r = await runAlertCheck({ env: {}, afterRun: true }); globalThis.fetch = old; return r.skipped && n === 0; })()));
  ok('发送失败：不误记（notified_at 为空、active 还在）', (() => { const st = loadAlertState(); const rec = st.active['source:imp']; return r1.failed > 0 && !!rec && !rec.notified_at; })());
  ok('发送失败：没有把「已发送」写到日志', r1.sent === 0 && r1.failed > 0);

  failSend = false;
  const r2 = await runAlertCheck({ env, afterRun: true, runStatus: 'success', now: new Date('2026-12-20T05:05:00Z'), override: { run: { status: 'success' }, model: null, tokens: null, zeroStreak: undefined } });
  ok('下一轮重试成功：两条重要源各发一次', r2.sent >= 2 && (() => { const st = loadAlertState(); return st.active['source:imp']?.notified_at && st.active['source:imp2']?.notified_at; })());
  const sentAfter = calls.filter((u) => u.includes('/im/v1/messages')).length;
  const r3 = await runAlertCheck({ env, afterRun: true, runStatus: 'success', now: new Date('2026-12-20T05:10:00Z'), override: { run: { status: 'success' }, model: null, tokens: null, zeroStreak: undefined } });
  ok('同一故障只发一次（同状态再次检查无通知）', r3.actions.length === 0 && r3.sent === 0 && calls.filter((u) => u.includes('/im/v1/messages')).length === sentAfter);
  ok('二级源 tier2 永不进告警', !loadAlertState().active['source:low']);

  // 修好信源 → 恢复只发一次
  exec("UPDATE sources SET fail_streak = 0 WHERE id = 'imp'");
  const r4 = await runAlertCheck({ env, afterRun: true, runStatus: 'success', now: new Date('2026-12-20T05:15:00Z'), override: { run: { status: 'success' }, model: null, tokens: null, zeroStreak: undefined } });
  ok('修好一条 → 发一条恢复', r4.actions.some((a) => a.action === 'recovered' && a.key === 'source:imp') && r4.sent === 1);
  const r5 = await runAlertCheck({ env, afterRun: true, runStatus: 'success', now: new Date('2026-12-20T05:20:00Z'), override: { run: { status: 'success' }, model: null, tokens: null, zeroStreak: undefined } });
  ok('恢复后状态清掉、不再发', r5.actions.length === 0 && !loadAlertState().active['source:imp']);

  // 运行失败 → 报一次
  const r6 = await runAlertCheck({ env, afterRun: true, runStatus: 'failure', now: new Date('2026-12-20T05:25:00Z'), override: { run: { status: 'failure' }, model: null, tokens: null, zeroStreak: undefined } });
  ok('运行失败 → 发一条 run:failed', r6.actions.some((a) => a.action === 'fired' && a.key === 'run:failed:unknown'));

  // 模型报错/额度
  console.warn = () => {};
  const r7 = await runAlertCheck({ env, afterRun: true, runStatus: 'success', now: new Date('2026-12-20T05:30:00Z'), override: { run: { status: 'success' }, model: { calls: 5, failures: 4, quota: false }, tokens: null, zeroStreak: undefined } });
  console.warn = baseWarn;
  ok('模型连续报错 → 发模型告警', r7.actions.some((a) => a.key === 'model:errors') && r7.actions.some((a) => a.action === 'recovered' && a.key === 'run:failed:unknown'));

  // 站点巡检：mock 站点数据
  const siteFiles = {
    'manifest.json': { files: ['stats.json', 'topic-3.json', 'game-14.json', 'social-24.json'] },
    'stats.json': { generated_at: new Date().toISOString(), items: 100, scored: 50 },
    'topic-3.json': { entries: [{ pass: true }] },
    'game-14.json': { entries: [{ pass: true }] },
    'social-24.json': { entries: [{}], generated_at: new Date().toISOString() },
  };
  let siteUp = true;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const m = u.match(/\/data\/([a-z0-9.-]+\.json)/);
    if (!siteUp) return { ok: false, status: 502, async text() { return 'bad'; } };
    if (m && siteFiles[m[1]]) return { ok: true, status: 200, async json() { return siteFiles[m[1]]; }, async text() { return JSON.stringify(siteFiles[m[1]]); } };
    return { ok: false, status: 404, async text() { return '{}'; } };
  };
  console.warn = () => {};
  const p1 = await runAlertCheck({ env, periodic: true, now: new Date(), fetchImpl: globalThis.fetch });
  console.warn = baseWarn;
  ok('站点正常：巡检不报站点故障', !p1.incidents.some((i) => i.key === 'site:down'));

  siteUp = false;
  console.warn = () => {};
  const p2 = await runAlertCheck({ env, periodic: true, now: new Date(), fetchImpl: globalThis.fetch });
  console.warn = baseWarn;
  ok('站点打不开 → 巡检报 site:down 并发出去', p2.incidents.some((i) => i.key === 'site:down') && p2.actions.some((a) => a.action === 'fired' && a.key === 'site:down'));

  // 检查未知不能算恢复：把 fetch 全弄崩（checkSite catch → site.down 不算未知）——
  // 这里用 dry 且 domains 未知语义已在上面的纯函数测试覆盖。
  ok('checkSite 对缺文件敏感', (await (async () => {
    const bad = { ...siteFiles };
    delete bad['social-24.json'];
    const f = async (url) => {
      const m = String(url).match(/\/data\/([a-z0-9.-]+\.json)/);
      return { ok: true, status: 200, async json() { return bad[m[1]]; }, async text() { return JSON.stringify(bad[m[1]]); } };
    };
    const r = await checkSite(f, 'https://site.test');
    return r.check.missing.includes('social-24.json');
  })()));


  // —— 返修回归：零产出快照去重 / dry 不写状态 / token 按模式、按轮次 ——
  {
    ok('零产出快照去重：同一快照重复巡检不累加', (() => {
      const st = emptyAlertState();
      const sn = { topic: { stamp: '2026-12-20T10:00:00Z', count: 0 }, game: { stamp: '2026-12-20T10:00:00Z', count: 3 }, social: { stamp: '2026-12-20T10:00:00Z', count: 2 } };
      updateZeroStreak(st, sn); updateZeroStreak(st, sn);
      return st.zero_streak.topic === 1;
    })());
    ok('缺一路快照 → 该路未知不计次', (() => {
      const st = emptyAlertState();
      updateZeroStreak(st, { topic: { stamp: '2026-12-20T10:00:00Z', count: 0 }, game: null, social: { stamp: '2026-12-20T10:00:00Z', count: 2 } });
      return st.zero_streak.topic === 1 && st.zero_streak.game == null;
    })());

    const stateFile = join(process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data'), 'alert-state.json');
    rmSync(stateFile, { force: true });
    const sig = join(process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data'), 'sig.json');
    const mkSig = (id, mode, tok) => writeFileSync(sig, JSON.stringify({ run: { id, mode, status: 'success' }, counts: { topic: 5, game: 3, social: 2 }, stamps: { main: '2026-12-20T05:00:00Z', social: '2026-12-20T05:00:00Z' }, tokens: { current: tok }, sources: [] }));
    const call = (now) => runAlertCheck({ env, afterRun: true, signalFile: sig, now: new Date(now), override: { run: { status: 'success' }, model: null, zeroStreak: undefined } });

    mkSig('run-1', 'full', 500);
    console.warn = () => {};
    const d = await runAlertCheck({ env, afterRun: true, signalFile: sig, now: new Date('2026-12-20T06:00:00Z'), dry: true, override: { run: { status: 'success' }, model: null, zeroStreak: undefined } });
    console.warn = baseWarn;
    ok('dry 不写状态（不落 token、不落 last_check）', d.sent === 0 && !existsSync(stateFile));
    await call('2026-12-20T06:01:00Z');
    let stt = loadAlertState();
    ok('首次 full：记入 full 历史并写 last_token_run', statesOk(stt) );
    function statesOk(x){ return x.last_token_run === 'run-1' && JSON.stringify(x.token_history.full) === '[500]' && !x.token_history.light; }
    await call('2026-12-20T06:02:00Z');
    stt = loadAlertState();
    ok('同一轮重复检查不重复记 token', JSON.stringify(stt.token_history.full) === '[500]');
    mkSig('run-2', 'full', 1200); await call('2026-12-20T06:03:00Z');
    stt = loadAlertState();
    ok('不同轮次同模式比较：full 历史 [500,1200]', JSON.stringify(stt.token_history.full) === '[500,1200]' && stt.last_token_run === 'run-2');
    mkSig('run-3', 'light', 900); await call('2026-12-20T06:04:00Z');
    stt = loadAlertState();
    ok('light 有独立历史不与 full 混', JSON.stringify(stt.token_history.light) === '[900]' && JSON.stringify(stt.token_history.full) === '[500,1200]');
  }


  // —— 12:40 第二轮返修回归：快照时序、分线独立、恢复边界、缺证据未知 ——
  {
    const rec = (kind, key, mode) => ({ kind, key, title: 't', detail: 'd', ...(mode ? { mode } : {}), first_seen: '2026-12-20T00:00:00Z', last_seen: '2026-12-20T00:00:00Z', notified_at: '2026-12-20T00:00:00Z' });
    const s10 = { topic: { stamp: '2026-12-20T10:00:00Z', count: 0 }, game: null, social: null };
    const s09 = { topic: { stamp: '2026-12-20T09:00:00Z', count: 0 }, game: null, social: null };
    const zt = emptyAlertState();
    const k1 = updateZeroStreak(zt, s10); const k2 = updateZeroStreak(zt, s09); const k3 = updateZeroStreak(zt, s10);
    ok('快照 10:00→09:00→10:00 只计一次', zt.zero_streak.topic === 1 && k1.includes('topic') && k2.length === 0 && k3.includes('topic'));
    ok('无效时间 / 非法计数不计次', (() => {
      const s2 = emptyAlertState();
      updateZeroStreak(s2, { topic: { stamp: 'not-a-date', count: 0 }, game: null, social: null });
      updateZeroStreak(s2, { topic: { stamp: '2026-12-20T11:00:00Z', count: -1 }, game: null, social: null });
      updateZeroStreak(s2, { topic: { stamp: '2026-12-20T12:00:00Z', count: NaN }, game: null, social: null });
      return !s2.zero_streak || s2.zero_streak.topic == null;
    })());
    ok('计数 >0 归零后再空榜重新计 1', (() => { const s3 = emptyAlertState(); updateZeroStreak(s3, s10); updateZeroStreak(s3, { topic: { stamp: '2026-12-20T11:00:00Z', count: 4 }, game: null, social: null }); const r = s3.zero_streak.topic === 0; updateZeroStreak(s3, { topic: { stamp: '2026-12-20T12:00:00Z', count: 0 }, game: null, social: null }); return r && s3.zero_streak.topic === 1; })());
    ok('仅素材连续两轮空榜即独立报 zero:social', evaluateAlerts({ now: '2026-12-20T05:00:00Z', zeroStreak: { social: 2 } }).incidents.some((i) => i.key === 'zero:social'));

    const both = evaluateAlerts({ now: '2026-12-25T05:00:00Z', site: { ok: true, missing: ['social-24.json'], generatedAt: '2026-12-20T04:00:00Z' } });
    ok('主站停更 + social-24 缺失 → stale:main 与 site:missing 同时报', both.incidents.some((i) => i.key === 'stale:main') && both.incidents.some((i) => i.key === 'site:missing:social-24.json') && !both.incidents.some((i) => i.key === 'stale:social'));

    const stA = emptyAlertState(); stA.active['stale:social'] = rec('stale', 'stale:social');
    const evA = evaluateAlerts({ now: '2026-12-21T05:00:00Z', site: { ok: true, missing: ['social-24.json'], generatedAt: '2026-12-21T04:00:00Z' } });
    ok('缺素材证据时不能恢复 stale:social', !reconcileAlerts(stA, evA, '2026-12-21T05:00:00Z').actions.some((a) => a.key === 'stale:social' && a.action === 'recovered'));

    ok('cancelled 不进 runModes', !evaluateAlerts({ now: '2026-12-20T05:00:00Z', run: { status: 'cancelled', mode: 'full' } }).runModes.includes('full'));
    const stB = emptyAlertState(); stB.active['run:failed:full'] = rec('run', 'run:failed:full', 'full');
    const rB1 = reconcileAlerts(stB, evaluateAlerts({ now: '2026-12-20T05:00:00Z', run: { status: 'cancelled', mode: 'full' } }), '2026-12-20T05:00:00Z');
    const rB2 = reconcileAlerts(stB, evaluateAlerts({ now: '2026-12-20T05:00:00Z', run: { status: 'success', mode: 'light' } }), '2026-12-20T05:00:00Z');
    const rB3 = reconcileAlerts(stB, evaluateAlerts({ now: '2026-12-20T05:00:00Z', run: { status: 'success', mode: 'full' } }), '2026-12-20T05:00:00Z');
    ok('cancelled / 其他模式 success 不恢复运行故障，同模式 success 才恢复', !rB1.actions.some((a) => a.action === 'recovered') && !rB2.actions.some((a) => a.action === 'recovered') && rB3.actions.some((a) => a.action === 'recovered' && a.key === 'run:failed:full'));

    const stC = emptyAlertState(); stC.active['source:s1'] = rec('source', 'source:s1');
    ok('缺少源 s1 的证据 → 不恢复 source:s1', !reconcileAlerts(stC, evaluateAlerts({ now: '2026-12-20T05:00:00Z', sources: [{ id: 's2', name: 'x', tier: 1, failStreak: 0 }] }), '2026-12-20T05:00:00Z').actions.some((a) => a.key === 'source:s1' && a.action === 'recovered'));

    const stD = emptyAlertState(); stD.active['site:missing:social-24.json'] = rec('site', 'site:missing:social-24.json');
    ok('site down 不恢复 site:missing', !reconcileAlerts(stD, evaluateAlerts({ now: '2026-12-20T05:00:00Z', site: { ok: false, missing: [], error: '502' } }), '2026-12-20T05:00:00Z').actions.some((a) => a.action === 'recovered'));
    const stD2 = emptyAlertState(); stD2.active['site:missing:social-24.json'] = rec('site', 'site:missing:social-24.json');
    ok('文件回来才恢复 site:missing', reconcileAlerts(stD2, evaluateAlerts({ now: '2026-12-20T05:00:00Z', site: { ok: true, missing: [], generatedAt: '2026-12-20T04:00:00Z', socialGeneratedAt: '2026-12-20T04:00:00Z' } }), '2026-12-20T05:00:00Z').actions.some((a) => a.action === 'recovered' && a.key === 'site:missing:social-24.json'));

    ok('结构无效的 social-24 视为缺文件', (await (async () => {
      const bad = { ...siteFiles, 'social-24.json': { items: [] } };
      const f = async (url) => { const m = String(url).match(/\/data\/([a-z0-9.-]+\.json)/); return { ok: true, status: 200, async json() { return bad[m[1]]; }, async text() { return JSON.stringify(bad[m[1]]); } }; };
      const r = await checkSite(f, 'https://site.test');
      return r.check.missing.includes('social-24.json') && r.check.socialGeneratedAt == null;
    })()));

    // 缺 signal 文件（watchdog 场景）不能把空库当来源证据去恢复
    {
      const env2 = { ...env };
      const stE = emptyAlertState();
      stE.active['source:s1'] = rec('source', 'source:s1');
      stE.active['run:failed:full'] = rec('run', 'run:failed:full', 'full');
      const statePath2 = join(process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data'), 'alert-state-e.json');
      saveAlertState(stE, statePath2);
      const r = await runAlertCheck({ env: { ...env2, ALERT_STATE_PATH: statePath2 }, afterRun: true, signalFile: join(process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data'), 'no-such-alert-signal.json'), now: new Date('2026-12-20T05:00:00Z'), dry: true, runStatus: 'failure', runMode: 'full' });
      ok('缺 artifact 时 source / run 故障都不被误恢复', !r.actions.some((a) => a.action === 'recovered'));
    }
  }

  // —— 13:04 验收：stats 有时间但 topic 缺 / 结构坏 → 未知；不能当 0 占 zero_seen ——
  {
    const AD = process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data');
    const e2eState = join(AD, 'alert-state-e2e.json');
    rmSync(e2eState, { force: true });
    const env3 = { ...env, ALERT_STATE_PATH: e2eState };
    const T0 = '2026-12-20T10:00:00Z', T1 = '2026-12-20T10:30:00Z', T2 = '2026-12-20T11:00:00Z', T3 = '2026-12-20T11:30:00Z';
    const trio = { statsAt: T0, topic: undefined, game: [], social: [{}, {}], socialAt: T0 };
    const fetchSite = async (url) => {
      const m = String(url).match(/\/data\/([a-z0-9.-]+\.json)/);
      const f = m ? m[1] : '';
      let body;
      if (f === 'manifest.json') body = { files: ['stats.json', 'game-14.json', 'social-24.json'].concat(trio.topic === undefined ? [] : ['topic-3.json']) };
      else if (f === 'stats.json') body = { generated_at: trio.statsAt, items: 10, scored: 5 };
      else if (f === 'game-14.json') body = { entries: trio.game };
      else if (f === 'social-24.json') body = { generated_at: trio.socialAt, entries: trio.social };
      else if (f === 'topic-3.json') body = trio.topic;
      if (body !== undefined) return { ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } };
      return { ok: false, status: 404, async text() { return '{}'; } };
    };
    const readE = () => JSON.parse(readFileSync(e2eState, 'utf8'));
    console.warn = () => {};
    const a1 = await runAlertCheck({ env: env3, periodic: true, now: new Date('2026-12-20T12:00:00Z'), fetchImpl: fetchSite });
    const s1 = readE();
    ok('stats 有时间但 topic-3 缺：不构造 topic 0 快照 / 不写 zero_seen', s1.zero_seen?.topic === undefined && s1.zero_streak?.topic === undefined && !s1.active['zero:topic'] && a1.incidents.some((i) => i.key === 'site:missing:topic-3.json'));
    ok('独立正常线照常：game 真实空榜计 1 次、social 正常不计', s1.zero_streak?.game === 1 && s1.zero_seen?.game === new Date(T0).toISOString() && s1.zero_streak?.social === 0);
    const a2 = await runAlertCheck({ env: env3, periodic: true, now: new Date('2026-12-20T12:05:00Z'), fetchImpl: fetchSite });
    const s2 = readE();
    ok('topic 连续两轮未知：不计次、不报零产出、不占 zero_seen', s2.zero_seen?.topic === undefined && s2.zero_streak?.topic === undefined && !a2.incidents.some((i) => i.key === 'zero:topic'));
    // 后补同 stats 时间、真实的空榜
    trio.topic = { entries: [] };
    const a3 = await runAlertCheck({ env: env3, periodic: true, now: new Date('2026-12-20T12:10:00Z'), fetchImpl: fetchSite });
    const s3 = readE();
    ok('后补同时间真实空榜：topic 只计 1 次（未知轮没占 zero_seen）', s3.zero_streak?.topic === 1 && s3.zero_seen?.topic === new Date(T0).toISOString() && !a3.incidents.some((i) => i.key === 'zero:topic'));
    const a3b = await runAlertCheck({ env: env3, periodic: true, now: new Date('2026-12-20T12:11:00Z'), fetchImpl: fetchSite });
    ok('同时间快照重复巡检不累加', readE().zero_streak?.topic === 1 && !a3b.incidents.some((i) => i.key === 'zero:topic'));
    // 新时间戳：topic 第 2 次空榜才独立报；game 同轮也到 2
    trio.statsAt = T1;
    const a4 = await runAlertCheck({ env: env3, periodic: true, now: new Date('2026-12-20T12:15:00Z'), fetchImpl: fetchSite });
    const s4 = readE();
    ok('新快照 topic 第 2 次空榜独立报；game 照常独立报；social 不报', s4.zero_streak?.topic === 2 && s4.zero_streak?.game === 2 && a4.incidents.some((i) => i.key === 'zero:topic') && a4.incidents.some((i) => i.key === 'zero:game') && !a4.incidents.some((i) => i.key === 'zero:social'));
    // 再缺 topic 文件：未知不能恢复 zero:topic
    trio.topic = undefined; trio.statsAt = T2;
    const a5 = await runAlertCheck({ env: env3, periodic: true, now: new Date('2026-12-20T12:20:00Z'), fetchImpl: fetchSite });
    const s5 = readE();
    ok('zero:topic 仍在：下一轮缺文件（未知）不恢复、不计数', !!s5.active['zero:topic'] && !a5.actions.some((a) => a.action === 'recovered' && a.key === 'zero:topic') && s5.zero_streak?.topic === 2);
    // 真回来且有产出才恢复
    trio.topic = { entries: [{ pass: true }] }; trio.statsAt = T3;
    const a6 = await runAlertCheck({ env: env3, periodic: true, now: new Date('2026-12-20T12:25:00Z'), fetchImpl: fetchSite });
    ok('topic 真回来有产出才恢复 zero:topic', a6.actions.some((a) => a.action === 'recovered' && a.key === 'zero:topic'));
    console.warn = baseWarn;

    // afterRun 部分 counts：只给 topic 建快照；坏结构 game-14 不能当 0
    const dataDir = join(AD, 'e2e-data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'stats.json'), JSON.stringify({ generated_at: T1, items: 3, scored: 3 }));
    writeFileSync(join(dataDir, 'topic-3.json'), JSON.stringify({ entries: [] }));
    rmSync(join(dataDir, 'game-14.json'), { force: true });
    rmSync(join(dataDir, 'social-24.json'), { force: true });
    const afterState = join(AD, 'alert-state-e2e-after.json');
    rmSync(afterState, { force: true });
    const env4 = { ...env, ALERT_STATE_PATH: afterState };
    console.warn = () => {};
    await runAlertCheck({ env: env4, afterRun: true, runStatus: 'success', runMode: 'light', dataDir, now: new Date('2026-12-20T12:30:00Z'), override: { run: { status: 'success', mode: 'light' }, model: null, tokens: null, zeroStreak: undefined } });
    const bs1 = JSON.parse(readFileSync(afterState, 'utf8'));
    ok('afterRun 部分 counts：只给 topic 建快照，game/social 保持未知', bs1.zero_streak?.topic === 1 && bs1.zero_streak?.game === undefined && bs1.zero_streak?.social === undefined && bs1.zero_seen?.game === undefined && bs1.zero_seen?.social === undefined);
    writeFileSync(join(dataDir, 'game-14.json'), JSON.stringify({ entries: 'oops' }));
    await runAlertCheck({ env: env4, afterRun: true, runStatus: 'success', runMode: 'light', dataDir, now: new Date('2026-12-20T12:31:00Z'), override: { run: { status: 'success', mode: 'light' }, model: null, tokens: null, zeroStreak: undefined } });
    const bs2 = JSON.parse(readFileSync(afterState, 'utf8'));
    ok('afterRun 坏结构 game-14 不被当 0；同时间 topic 不重复计', bs2.zero_streak?.game === undefined && bs2.zero_seen?.game === undefined && bs2.zero_streak?.topic === 1);
    console.warn = baseWarn;
  }

  // ===== PR #5 review fixes: regressions for #1 / #5 / #8 / #9 =====
  {
    {
      const now1 = '2026-12-20T05:00:00Z';
      const evFail = evaluateAlerts({ now: now1, run: { status: 'failure', mode: 'full' } });
      const r1 = reconcileAlerts(emptyAlertState(), evFail, now1);
      ok('PR#5 #1: 运行失败 incident 带 mode，reconcile 产出 fired 动作',
        r1.actions.some((a) => a.action === 'fired' && a.key === 'run:failed:full' && a.mode === 'full'));
      applyAlertAction(r1.nextState, r1.actions[0], now1, true);
      ok('PR#5 #1: applyAlertAction 发送成功后 mode 仍保留在 active 记录',
        r1.nextState.active['run:failed:full']?.mode === 'full');
      const other = reconcileAlerts(r1.nextState, evaluateAlerts({ now: now1, run: { status: 'success', mode: 'light' } }), now1);
      const same = reconcileAlerts(r1.nextState, evaluateAlerts({ now: now1, run: { status: 'success', mode: 'full' } }), now1);
      ok('PR#5 #1: 其他模式 success 不恢复 full 运行故障',
        !other.actions.some((a) => a.action === 'recovered'));
      ok('PR#5 #1: 同模式 success 恢复 run:failed:full',
        same.actions.some((a) => a.action === 'recovered' && a.key === 'run:failed:full'));
      const recAction = same.actions.find((a) => a.action === 'recovered' && a.key === 'run:failed:full');
      applyAlertAction(same.nextState, recAction, now1, true);
      const again = reconcileAlerts(same.nextState, evFail, '2026-12-20T06:00:00Z');
      ok('PR#5 #1: 恢复后再失败会重新通知',
        again.actions.some((a) => a.action === 'fired' && a.key === 'run:failed:full'));
    }

    {
      const AD = process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data');
      const d = join(AD, 'prfix-game');
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'game-14.json'), JSON.stringify({ entries: [], fresh: [{ game_key: 'f1', pass: true }, { game_key: 'f2', pass: true }] }));
      ok('PR#5 #5: 三池空但 fresh 有货 → game 产出为 2，不是 0', afterRunSnapshot(d).counts.game === 2);
      writeFileSync(join(d, 'game-14.json'), JSON.stringify({ entries: [{ pass: true, watch: true, stage: 'launch' }, { pass: true }], fresh: [{ game_key: 'f1', pass: true }, { game_key: 'f2', pass: true }] }));
      ok('PR#5 #5 纠正: 正式入池且 watch:true 仍计数（pass:true），fresh 照计 → 4', afterRunSnapshot(d).counts.game === 4);
      writeFileSync(join(d, 'game-14.json'), JSON.stringify({ entries: [{ pass: false }, { pass: false, watch: true }], fresh: [{ pass: false }, { pass: false, watch: true }] }));
      ok('PR#5 #5: pass=false 的条目（含纯观察 watch:true）不计数', afterRunSnapshot(d).counts.game === 0);
    }

    {
      const AD = process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data');
      const tokenState = join(AD, 'alert-state-prfix-token.json');
      const sigT = join(AD, 'sig-prfix-token.json');
      rmSync(tokenState, { force: true });
      const envT = { ...env, ALERT_STATE_PATH: tokenState };
      let failSendT = false;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes('/auth/v3/tenant_access_token/internal')) {
          return { ok: true, status: 200, async text() { return JSON.stringify({ code: 0, tenant_access_token: 'tok' }); } };
        }
        if (u.includes('/im/v1/messages')) {
          if (failSendT) return { ok: false, status: 500, async text() { return JSON.stringify({ code: 999, msg: 'send failed' }); } };
          return { ok: true, status: 200, async text() { return JSON.stringify({ code: 0, data: { message_id: 'om_t' } }); } };
        }
        return { ok: false, status: 404, async text() { return '{}'; } };
      };
      const mkT = (id, mode, status, tok) => writeFileSync(sigT, JSON.stringify({
        run: { id, mode, status },
        counts: { topic: 5, game: 3, social: 2 },
        stamps: { main: '2026-12-20T05:00:00Z', social: '2026-12-20T05:00:00Z' },
        tokens: { current: tok },
        sources: [],
      }));
      const st = () => JSON.parse(readFileSync(tokenState, 'utf8'));
      console.warn = () => {};

      mkT('t-fail-1', 'full', 'failure', 5);
      await runAlertCheck({ env: envT, afterRun: true, signalFile: sigT, now: new Date('2026-12-20T06:00:00Z') });
      ok('PR#5 #8: 失败轮不记入 token 历史，也不改 last_token_run',
        !(st().token_history?.full?.length) && !st().last_token_run, JSON.stringify({ th: st().token_history, lr: st().last_token_run }));

      mkT('t-ok-1', 'full', 'success', 500);
      await runAlertCheck({ env: envT, afterRun: true, signalFile: sigT, now: new Date('2026-12-20T06:01:00Z') });
      ok('PR#5 #8: 成功轮记入 token 历史 [500]、last_token_run 指向本轮',
        JSON.stringify(st().token_history?.full) === '[500]' && st().last_token_run === 't-ok-1', JSON.stringify({ th: st().token_history, lr: st().last_token_run }));

      mkT('t-fail-2', 'full', 'failure', 5);
      await runAlertCheck({ env: envT, afterRun: true, signalFile: sigT, now: new Date('2026-12-20T06:02:00Z') });
      ok('PR#5 #8: 后续失败轮不污染历史 [500]、last_token_run 不变',
        JSON.stringify(st().token_history?.full) === '[500]' && st().last_token_run === 't-ok-1', JSON.stringify({ th: st().token_history, lr: st().last_token_run }));

      mkT('t-ok-2', 'full', 'success', 500);
      await runAlertCheck({ env: envT, afterRun: true, signalFile: sigT, now: new Date('2026-12-20T06:03:00Z') });
      ok('PR#5 #8: 第二次成功入账后历史 [500,500]', JSON.stringify(st().token_history?.full) === '[500,500]');

      failSendT = true;
      mkT('t-ok-3', 'full', 'success', 1200);
      const a1 = await runAlertCheck({ env: envT, afterRun: true, signalFile: sigT, now: new Date('2026-12-20T06:04:00Z') });
      const s1 = st();
      ok('PR#5 #9: token 异常（1200 vs 均值 500）发送失败：故障保留未通知，历史已入账一次 [500,500,1200]',
        a1.actions.some((a) => a.key === 'token:spike') && !!s1.active['token:spike'] && !s1.active['token:spike'].notified_at
        && s1.last_token_run === 't-ok-3' && JSON.stringify(s1.token_history.full) === '[500,500,1200]',
        JSON.stringify({ actions: a1.actions.map((a) => a.key), active: Object.keys(s1.active), th: s1.token_history }));

      failSendT = false;
      const a2 = await runAlertCheck({ env: envT, afterRun: true, signalFile: sigT, now: new Date('2026-12-20T06:05:00Z') });
      const s2 = st();
      ok('PR#5 #9: 同一轮重试能补发 token:spike（不因本轮已入账而不再触发）',
        a2.actions.some((a) => a.action === 'fired' && a.key === 'token:spike') && a2.sent >= 1 && !!s2.active['token:spike'].notified_at,
        JSON.stringify({ actions: a2.actions.map((a) => a.action + ':' + a.key), sent: a2.sent }));
      ok('PR#5 #9: 同轮重试不重复入账，历史仍是 [500,500,1200]',
        JSON.stringify(s2.token_history.full) === '[500,500,1200]', JSON.stringify(s2.token_history));
      console.warn = baseWarn;
    }
  }

  const stFinal = loadAlertState();
  ok('状态落文件（alert-state.json 存在）', existsSync(join(process.env.RADAR_DATA_DIR || join(process.cwd(), 'app', 'data'), 'alert-state.json')));
}

console.log('\n' + pass + ' 通过 / ' + failures.length + ' 失败');
if (failures.length) process.exit(1);
`;

let code = 1;
try {
  const app = join(tmp, 'app');
  mkdirSync(join(app, 'data'), { recursive: true });
  mkdirSync(join(app, 'public', 'data'), { recursive: true });
  cpSync(join(APP, 'src'), join(app, 'src'), { recursive: true });
  cpSync(join(APP, 'config'), join(app, 'config'), { recursive: true });
  cpSync(join(APP, 'sources.json'), join(app, 'sources.json'));
  writeFileSync(join(tmp, 'run.mjs'), CHILD);
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(tmp, 'run.mjs')], {
    cwd: tmp,
    env: { ...process.env, RADAR_DATA_DIR: join(app, 'data'), LLM_API_KEY: '', RADAR_NO_NET: '1', GITHUB_RUN_ID: '' },
    encoding: 'utf8',
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  code = r.status ?? 1;
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
