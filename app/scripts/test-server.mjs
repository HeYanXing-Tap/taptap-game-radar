#!/usr/bin/env node
/**
 * 本地接口离线回归（不联网、不调模型、不碰真实库）：
 *   [1] /api/game-doc 没有 Steam 榜单内存缓存时不发起任何网络请求、立即返回；
 *       仍走 buildGameDoc 的四池结果（entries + fresh），且只读（不写 pool_seen）。
 *   [2] 内存已有未过期榜单缓存时直接复用，不再联网，池子仍按缓存结果输出。
 *
 * 跑法：node --disable-warning=ExperimentalWarning scripts/test-server.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';

const dataDir = mkdtempSync(join(tmpdir(), 'radar-server-test-'));
process.env.RADAR_DATA_DIR = dataDir;

const realFetch = globalThis.fetch;
const steamHits = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('store.steampowered.com/search')) {
    steamHits.push(u);
    return new Response(JSON.stringify({ results_html: '<a data-ds-appid="123">Test Game</a>' }), {
      headers: { 'content-type': 'application/json' },
    });
  }
  if (u.startsWith('http://127.0.0.1:')) return realFetch(url, init);
  throw new Error('offline test blocked fetch: ' + u);
};

const { exec, q } = await import('../src/db.ts');
const { hypeAll, hypeCached } = await import('../src/steam.ts');
const { buildGameDoc } = await import('../src/export.ts');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

const now = new Date().toISOString();
exec("INSERT INTO sources (id,name,role,region,type,url,tier,enabled) VALUES ('s1','测试媒体','media','cn','rss','https://example.test/feed',1,1)");
exec(
  `INSERT INTO items (id,source_id,url,url_key,title,title_key,summary,fetched_at,published_at,image,topic_only)
   VALUES (1,'s1','https://example.test/a','k1','Test Game 公布','tk1','一段摘要',?,?, 'https://example.test/a.jpg', 0)`,
  now, now
);
exec(
  `INSERT INTO scores (item_id,radar,total,verdict,angle,facts,scored_at,axes_json,games_json,against)
   VALUES (1,'game',80,'测试判语','测试角度',?,?,'[]','["Test Game"]','')`,
  'Steam 页面为《Test Game》｜尚未发售（页面显示即将推出）｜Steam 愿望单第 3 名', now
);
exec("INSERT INTO prescreen (item_id,radar,total,why,created_at,related,game_name) VALUES (1,'game',90,'why',?,'ok','Test Game')", now);
exec("INSERT INTO games (name, stage, steam_appid, first_at, last_at, mentions, meta_json) VALUES ('Test Game','upcoming','123',?,?,1,'{}')", now, now);

function getJson(port, path) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body), ms: Date.now() - t0 }); }
        catch (e) { reject(new Error('non-JSON response: ' + body.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

check('冷启动：Steam 榜单内存缓存为空（hypeCached 返回 undefined）', hypeCached() === undefined);

const { createRadarServer } = await import('../src/server.ts');
const server = createRadarServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// ---- 1. 没有榜单缓存：不得联网，立即返回完整的四池文档 ----
{
  const r = await getJson(port, '/api/game-doc');
  check('/api/game-doc 返回 200', r.status === 200, 'status=' + r.status);
  check('无缓存时不发起 Steam 网络请求', steamHits.length === 0, 'hits=' + steamHits.length);
  check('无缓存时立即返回（< 1s）', r.ms < 1000, r.ms + 'ms');
  const d = r.json;
  check('保留四池文档：entries + fresh 数组', Array.isArray(d.entries) && Array.isArray(d.fresh));
  const hit = d.entries.find((e) => e.game_key === 'Test Game');
  check('四池仍按 buildGameDoc 出池（Test Game 进 upcoming）', !!hit && hit.stage === 'upcoming', JSON.stringify(d.entries.map((e) => e.stage)));
  { const proj = (es) => es.map((e) => ({ item_id: e.item_id, game_key: e.game_key, stage: e.stage, stage_score: e.stage_score, pass: e.pass }));
    check('响应等于 buildGameDoc(undefined,{write:false}) 的池结果（忽略仅时间戳不同的 first_seen_at）',
      JSON.stringify(proj(d.entries)) === JSON.stringify(proj(buildGameDoc(undefined, { write: false }).entries))); }
  check('只读：未写 pool_seen', q('SELECT COUNT(*) AS n FROM pool_seen')[0].n === 0);
  check('rader/days 字段保留', d.radar === 'game' && d.days === 14);
}

// ---- 2. 有缓存：复用内存缓存，不再联网 ----
{
  const map = await hypeAll();
  check('预热：hypeAll 用一次联网建好缓存（2 次搜索）', steamHits.length === 2, 'hits=' + steamHits.length);
  check('预热后 hypeCached 返回 appid 123 的榜单名次', hypeCached()?.get('123')?.wish === 1);
  const before = steamHits.length;
  const r = await getJson(port, '/api/game-doc');
  check('有缓存时 /api/game-doc 不再联网', steamHits.length === before, `${before}→${steamHits.length}`);
  const hit = r.json.entries.find((e) => e.game_key === 'Test Game');
  check('复用缓存后仍出池（upcoming）', r.status === 200 && !!hit && hit.stage === 'upcoming');
  { const proj = (es) => es.map((e) => ({ item_id: e.item_id, game_key: e.game_key, stage: e.stage, stage_score: e.stage_score, pass: e.pass }));
    check('响应等于 buildGameDoc(hypeCached(),{write:false}) 的池结果',
      JSON.stringify(proj(r.json.entries)) === JSON.stringify(proj(buildGameDoc(hypeCached(), { write: false }).entries))); }
  check('仍只读：pool_seen 仍为 0', q('SELECT COUNT(*) AS n FROM pool_seen')[0].n === 0);
}

server.close();
rmSync(dataDir, { recursive: true, force: true });
console.log('\n' + passed + ' 通过 / ' + failed + ' 失败');
process.exit(failed ? 1 : 0);
