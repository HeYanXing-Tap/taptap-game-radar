#!/usr/bin/env node
/**
 * 把线上最新一份静态数据拉回本地，给「只想看看板、不跑抓取」的人用。
 *
 * 为什么需要它：数据只发布在 gh-pages 分支上，仓库里不留副本。
 * 新同事 clone 下来 `npm start` 就能看到东西，不用配 key、也不用等抓取跑完。
 *
 * 地址来源（按优先级）：
 *   1. 环境变量 PAGES_URL（例如 https://your-org.github.io/game-radar）
 *   2. 从 git remote 推导：git@github.com:owner/repo.git → https://owner.github.io/repo
 *
 * 用法：
 *   node scripts/pull-data.mjs           只补缺失的文件，已有的不覆盖
 *   node scripts/pull-data.mjs --force   全量覆盖（本地导出过、想回到线上版本）
 *   node scripts/pull-data.mjs --if-missing  只在 stats.json 不存在时执行（npm start 用）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(APP, 'public', 'data');

const argv = new Set(process.argv.slice(2));
const FORCE = argv.has('--force');
const IF_MISSING = argv.has('--if-missing');

/** 兜底清单：manifest.json 没取到时用它（清单本身由 export 生成，正常都有）。 */
const FALLBACK_FILES = [
  'stats.json',
  'sources.json',
  'manifest.json',
  'digest-latest.json',
  'digest-history.json',
  'digests.json',
  'archive-weekly.json',
  'weekly-picks.json',
  'hot.json',
  'mustknow.json',
  'rising.json',
  'game-focus.json',
  'game-fresh.json',
  'topic-1.json',
  'topic-3.json',
  'topic-7.json',
  'topic-14.json',
  'game-14.json',
  'social-24.json',
  'social-48.json',
  'social-72.json',
];

function pagesBase() {
  if (process.env.PAGES_URL) return process.env.PAGES_URL.replace(/\/+$/, '');
  try {
    const url = execFileSync('git', ['-C', join(APP, '..'), 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
    }).trim();
    const m = url.match(/github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?$/);
    if (m) return `https://${m[1].toLowerCase()}.github.io/${m[2]}`;
  } catch {
    /* 不是 git 仓库或没配 remote：下面统一报错 */
  }
  return '';
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.text();
}

async function main() {
  if (IF_MISSING && existsSync(join(OUT, 'stats.json'))) return; // 本地已经有数据，什么都不做

  const base = pagesBase();
  if (!base) {
    console.error('找不到数据地址。');
    console.error('  - 在仓库里跑：确认 `git remote -v` 指向 GitHub；');
    console.error('  - 或者显式指定：PAGES_URL=https://your-org.github.io/game-radar npm run data:pull');
    process.exit(1);
  }

  mkdirSync(OUT, { recursive: true });
  console.log(`数据地址：${base}/data/`);

  let files = FALLBACK_FILES;
  try {
    const manifest = JSON.parse(await getJson(`${base}/data/manifest.json`));
    if (Array.isArray(manifest?.files) && manifest.files.length) files = manifest.files;
  } catch {
    console.log('  没读到 manifest.json，改用内置清单');
  }

  let got = 0;
  let skipped = 0;
  const failed = [];
  let note = '';
  const images = new Set();
  for (const name of files) {
    if (typeof name !== 'string' || !/^[\w-]+\.json$/.test(name)) continue;
    const target = join(OUT, name);
    const cached = !FORCE && existsSync(target);
    try {
      const body = cached ? null : await getJson(`${base}/data/${name}?ts=${Date.now()}`);
      if (name === 'game-14.json') {
        // 写入前校验，避免上游的残缺响应覆盖本地好榜单或中断启动。
        const { entries, fresh = [] } = JSON.parse(body ?? readFileSync(target, 'utf8'));
        if (!Array.isArray(entries) || !Array.isArray(fresh)) throw new Error('游戏榜缺少条目列表');
        const games = [...entries, ...fresh];
        if (games.some((e) => !e || typeof e !== 'object' || Array.isArray(e))) throw new Error('游戏榜条目无效');
        for (const entry of games) images.add(entry.image);
      }
      if (cached) {
        skipped++;
        continue;
      }
      writeFileSync(target, body);
      got += 1;
    } catch (e) {
      failed.push(`${name}（${e instanceof Error ? e.message : e}）`);
    }
  }

  // manifest 只列 JSON。游戏卡片中由本站托管的封面也要带回本地，不访问外部图床。
  for (const path of images) {
    if (typeof path !== 'string' || !/^data\/covers\/[a-f0-9]{16}\.(jpg|png|webp|gif)$/.test(path)) continue;
    const target = join(APP, 'public', path);
    if (!FORCE && existsSync(target)) {
      skipped++;
      continue;
    }
    try {
      const res = await fetch(`${base}/${path}`, { signal: AbortSignal.timeout(10000) });
      if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) throw new Error('封面不可用');
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length || bytes.length > 3 * 1024 * 1024) throw new Error('封面大小异常');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      got++;
    } catch {
      failed.push(path);
    }
  }

  console.log(`  下载 ${got} 个，跳过已有 ${skipped} 个${failed.length ? `，失败 ${failed.length} 个` : ''}`);
  if (failed.length) console.log(`  失败的：${failed.join('、')}（manifest.json 缺是正常的，首次发布后才有）`);
  if (!existsSync(join(OUT, 'stats.json'))) {
    console.error('\n关键文件 stats.json 没拿到，看板会显示为空。');
    console.error('多半是 gh-pages 还没发布过：先跑一次 GitHub Actions（或 npm run publish）。');
    process.exit(1);
  }
  console.log('\n可以直接 `npm start` 看板了。');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
