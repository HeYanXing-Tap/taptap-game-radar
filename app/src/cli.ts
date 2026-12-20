#!/usr/bin/env node
import { collect, saveItems } from './collector.ts';
import { backfillAppids, discoverSteam } from './discover.ts';
import { importBiliDiscover } from './bili-import.ts';
import { hypeAll, lookupGame } from './steam.ts';
import { syncSources, toSourceRow } from './sources.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fetchSource } from './collector.ts';
import { cluster, computeHeat, mergeTopTopicEvents } from './cluster.ts';
import { scorePending, board, recordRun } from './pipeline.ts';
import { resolveForPending, watchGames } from './steam.ts';
import { translatePending } from './translate.ts';
import { activeTrackAppids, recordTodayFromCache, refreshReviews, rising } from './snapshots.ts';
import { calibrate, formatCalibration, loadLabels } from './calibrate.ts';
import { prescreenQueue } from './prescreen.ts';
import { bridgeSocialLeads } from './social-lead.ts';
import { buildDigest, replayDigests } from './digest.ts';
import { runSocial } from './social.ts';
import { runNotify } from './notify.ts';
import { buildRunSignalFile, runAlertCheck } from './alerts.ts';
import { polishVoice } from './polish.ts';
import { currentPoolAppids, exportStatic, prefetchExportMedia, prune } from './export.ts';
import { serve } from './server.ts';
import { closeDb, exec, log, nowIso, q } from './db.ts';
import { hasLlm } from './config.ts';
import { stats } from './llm.ts';
import type { Radar, RawItem } from './types.ts';

const [, , cmd, ...args] = process.argv;

function flag(name: string): string | undefined {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}
function has(name: string): boolean {
  return args.includes(`--${name}`);
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'serve': {
      serve();
      // 服务是常驻的：main() 不能返回，否则 finally 里的 closeDb() 会把数据库关掉，
      // 页面上的接口就会一直回「database is not open」。
      await new Promise(() => {});
      return;
    }

    case 'collect': {
      const started = nowIso();
      const n = syncSources();
      log(`信源配置已同步：${n} 个`);
      const r = await collect(has('force'), flag('only'));
      recordRun('collect', started, r);
      if (r.errors.length) {
        log('失败清单：');
        for (const e of r.errors) log(`  - ${e.id}: ${e.error}`);
      }
      return;
    }

    case 'discover': {
      const started = nowIso();
      const r = await discoverSteam({
        newCount: Number(flag('new') ?? 50),
        comingCount: Number(flag('coming') ?? 30),
        demoCount: Number(flag('demo') ?? 30),
      });
      recordRun('discover', started, r);
      log(`Steam 发现完成：新发售 ${r.new} / 即将发售 ${r.coming} / 带Demo ${r.demo}，写入 ${r.inserted} 条`);
      return;
    }

    case 'backfill': {
      const started = nowIso();
      const raw = flag('appids') ?? (flag('file') ? readFileSync(flag('file') as string, 'utf8') : '');
      let ids = raw.split(/[\s,]+/).filter(Boolean);
      // --names：只知道游戏名（比如从 Slack 里抄下来的），先拿 Steam 搜索换 appid
      const namesFile = flag('namesfile');
      const namesRaw = namesFile ? readFileSync(namesFile, 'utf8') : (flag('names') ?? '');
      const names = namesRaw
        .split(/[\n,]+/)
        .map((x) => x.trim())
        .filter((x) => x && !x.startsWith('#'));
      if (names.length) {
        for (const n of names) {
          const f = await lookupGame(n);
          if (f.appid) {
            log(`· ${n} → appid ${f.appid}（${f.matched}）`);
            ids.push(String(f.appid));
          } else {
            log(`· ${n} → Steam 上没搜到，跳过`);
          }
          await new Promise((r) => setTimeout(r, 400));
        }
        ids = [...new Set(ids)];
      }
      if (!ids.length) {
        log('用法：backfill --appids=5186030,3432980  或  --file=/tmp/ids.txt  或  --names="游戏A,游戏B"  或  --namesfile=slack-games.txt');
        return;
      }
      const r = await backfillAppids(ids);
      recordRun('backfill', started, r);
      log(`补录完成：写入 ${r.inserted} 条，跳过 ${r.skipped} 条（已存在或非游戏）`);
      return;
    }

    case 'prescreen': {
      const radar = (flag('radar') ?? 'both') as Radar | 'both';
      const days = Number(flag('days') ?? 2);
      const limit = Number(flag('limit') ?? 400);
      // --ids= / --idsfile=：只重跑指定条目（补数据用，比如给老记录补 ge 英文原名）
      const idsRaw = flag('ids') ?? (flag('idsfile') ? readFileSync(flag('idsfile')!, 'utf8') : null);
      const ids = idsRaw
        ? idsRaw.split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0)
        : [];
      const opts = ids.length ? { ids } : { days, limit };
      if (radar === 'topic' || radar === 'both') await prescreenQueue('topic', opts);
      if (radar === 'game' || radar === 'both') await prescreenQueue('game', opts);
      return;
    }

    case 'bili': {
      // B站发现：UP 主比媒体更早拍到小体量作品，播放量是最早的热度证据
      const r = await importBiliDiscover({
        days: Number(flag('days') ?? 7),
        minPlays: Number(flag('minplays') ?? 10000),
        maxItems: Number(flag('limit') ?? 40),
      });
      log(`B站发现完成：视频 ${r.videos} 条，识别游戏名 ${r.named} 个，命中 ${r.resolved} 个，入库 ${r.inserted} 条`);
      return;
    }

    case 'resolve': {
      // 把预筛抽出来的作品名拿去 Steam 查一遍，结果缓存在 games 表里。
      // 打分时会自动读缓存，所以这一步只是预热 + 让「首发多少天」可查。
      const n = await resolveForPending('game', Number(flag('limit') ?? 200));
      log(`[steam] 已核对 ${n} 个作品`);
      return;
    }
    case 'watch': {
      // 盯盘：把库里已有 appid 的作品再查一遍 Steam，挑出定档/改期/发售这类状态变化。
      // Steam 的「新品榜」看不见这些事，但它们恰恰是「现在可以去谈」的时点。
      const { checked, changed } = await watchGames({
        days: Number(flag('days') ?? 90),
        limit: Number(flag('limit') ?? 80),
      });
      log(`[watch] 检查 ${checked} 个作品，状态变化 ${changed.length} 个`);
      // 独立信源：盯盘产出的是「事件」，和商店页（作品线索）不是一类东西。
      exec(
        `INSERT INTO sources (id, name, role, region, type, url, tier, enabled, interval_min)
         VALUES ('steam_watch', 'Steam 盯盘', 'platform', 'cn', 'json', '', 2, 1, 720)
         ON CONFLICT(id) DO UPDATE SET enabled = 1, name = excluded.name`
      );
      const day = new Date().toISOString().slice(0, 10);
      const items: RawItem[] = changed.map((c) => ({
        sourceId: 'steam_watch',
        // 带查询串，否则会和同 appid 的商店页撞 url_key 被当成重复丢掉
        url: `https://store.steampowered.com/app/${c.appid}/?w=${day}-${encodeURIComponent(c.kind)}`,
        // 别写成「《X》发售：已发售 2026-03-04」，日期本身已经说明状态
        title: `《${c.name}》${c.kind}${c.after ? `：${c.after.replace(/^(已发售|预计)\s*/, '')}` : ''}`,
        summary: `Steam 状态变化：${c.before ?? '—'} → ${c.after ?? '—'}`,
        publishedAt: nowIso(),
        lang: 'zh',
      }));
      if (items.length) {
        const saved = saveItems(items);
        log(`[watch] 写入 ${saved.inserted} 条（重复 ${saved.dupUrl}）`);
      }
      for (const c of changed) log(`   · ${c.name}｜${c.kind}｜${c.before ?? '—'} → ${c.after ?? '—'}`);
      return;
    }
    case 'score': {
      const started = nowIso();
      const radar = (flag('radar') ?? 'both') as Radar | 'both';
      const light = flag('mode') === 'light';
      // 两个雷达的量不一样：选题每天几百条候选，重点游戏只有几十条。
      // 单独给预算，避免一边吃光另一边（之前 game 只评了 12 条就是这么来的）。
      const limitFlag = flag('limit') ? Number(flag('limit')) : null;
      // 午间轻量轮不需要一口气清空积压：它只负责「把今天新出的补上」，
      // 所以打分名额压到 100/80（实测 240/280 时细评单段要 21 分钟）。
      const limitOf = (r: Radar) =>
        limitFlag ?? (light ? (r === 'topic' ? 100 : 80) : r === 'topic' ? 240 : 280);
      const days = Number(flag('days') ?? 3);
      const out: Record<string, unknown> = {};
      const ignorePrescreen = has('all');
      const redo = has('redo');
      // --ids=17,488,1249：只重打这几条。补历史文案时用，不看时间窗、不花冤枉钱。
      const rawIds = flag('ids');
      const ids = rawIds === undefined ? [] : rawIds.split(',').map(Number);
      if (has('ids') || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error('--ids 需要逗号分隔的正整数，例如 --ids=17,488');
      }
      if (ids.length && (radar === 'topic' || radar === 'both'))
        out.topic = await scorePending({ radar: 'topic', limit: ids.length, days, ignorePrescreen, redo, ids });
      if (ids.length && (radar === 'game' || radar === 'both'))
        out.game = await scorePending({ radar: 'game', limit: ids.length, days, ignorePrescreen, redo, ids });
      if (!ids.length && (radar === 'topic' || radar === 'both'))
        out.topic = await scorePending({ radar: 'topic', limit: limitOf('topic'), days, ignorePrescreen, redo });
      if (!ids.length && (radar === 'game' || radar === 'both'))
        out.game = await scorePending({ radar: 'game', limit: limitOf('game'), days, ignorePrescreen, redo });
      recordRun('score', started, { ...out, llm: stats });
      return;
    }

    case 'cluster': {
      const started = nowIso();
      const r = await cluster((m) => {
        if (Math.random() < 0.1) log(m);
      });
      recordRun('cluster', started, r);
      return;
    }

    case 'translate': {
      const t = await translatePending({ limit: Number(flag('limit') ?? 600) });
      console.log(`翻译完成：${t.translated} 条，${t.batches} 批，失败 ${t.failed} 批`);
      return;
    }

    case 'digest': {
      await buildDigest(flag('date'));
      return;
    }

    case 'replay-digests': {
      // 历史回放：不调模型、不改分数，只把已有存档按现在的规则重算一遍，
      // 用来验收「新规则放到过去每一天会筛出什么」。
      const n = flag('days') ? Number(flag('days')) : undefined;
      const list = await replayDigests({ days: n });
      for (const d of list) {
        log(` ${d.date}：选题 ${d.topicCount} 条，三池 ${d.pools.upcoming}/${d.pools.launch}/${d.pools.surge}`);
      }
      return;
    }

    case 'run': {
      const started = nowIso();
      // light：午间刷新用。跳过两门「发现」——它们要打十几个 Steam/B站 接口、
      // 各自两三分钟，而下午的价值只是把新出的资讯补进来，不需要重新扫一遍市场。
      const light = (flag('mode') ?? 'full') === 'light';
      // 两个雷达分开给预算：选题每天候选几百条，重点游戏只有几十条。
      // 共用一个 limit 会让一边吃光另一边（之前重点游戏 0 条就有这个原因）。
      const limitFlag = flag('limit') ? Number(flag('limit')) : null;
      const limitOf = (r: Radar) => limitFlag ?? (r === 'topic' ? 240 : 280);
      // 早间全量 11 步（含前排归并）、午间轻量 9 步，编号跟着模式走，日志才对得上
      const steps = light ? 9 : 11;
      let n = 0;
      const step = (label: string) => log(`${++n}/${steps} ${label}`);
      step('同步信源');
      syncSources();
      step('抓取媒体与热榜');
      // 轻量轮不看冷却：早间刚抓过，但午间要把这 6–7 小时里新出的补上
      const c = await collect(has('force'), undefined, light);
      let dc = { newCount: 0, comingCount: 0, demoCount: 0 };
      if (light) {
        log('   轻量模式：跳过 Steam 发现与 B站发现（早间全量已扫过）');
      } else {
        step('Steam 发现（媒体不会写的小体量作品）');
        dc = await discoverSteam({ newCount: 60, comingCount: 40, demoCount: 40 });
        step('B站发现（UP 主先拍、媒体后写的作品）');
      }
      // 这一步会打十几个 B站/Steam 接口，失败不该拖垮整轮
      let bc = { videos: 0, named: 0, resolved: 0, inserted: 0 };
      if (!light) {
        try {
          bc = await importBiliDiscover({ days: 7, minPlays: 10000, maxItems: 40 });
        } catch (e) {
          log(`B站发现失败，跳过：${(e as Error).message}`);
        }
      }
      step('聚簇');
      const cl = await cluster();
      step('预筛（标题粗排，便宜）');
      // 社媒（B站/YouTube）里只有 social_items、主库 items 还没有的作品线索，先桥接进主库，
      // 再照常走常规预筛 + 细评（不自动及格、不额外起模型）。幂等：按原链接只插一次。
      let slead = { scanned: 0, inserted: 0, dupUrl: 0, dupTitle: 0, noEvidence: 0, tooOld: 0 };
      try {
        slead = bridgeSocialLeads({ days: 7 });
      } catch (e) {
        log(`社媒线索桥接失败，跳过：${(e as Error).message}`);
      }
      // 轻量轮的窗口可以收窄：更早的条目早间全量已经筛过，这里只需要覆盖「今天新抓的」
      // 预筛窗口与细评窗口保持一致（topic 3 天、game 7 天）：窗口不一致时，
      // 预筛没筛到的条目会被细评放行（p.id NULL），既漏筛又烧钱。
      const pt = await prescreenQueue('topic', { days: 3, limit: light ? 200 : 400 });
      // 重点游戏的预筛窗口要和打分窗口对得上（7 天），否则 4 天前那篇稿子永远进不了细评
      const pg = await prescreenQueue('game', { days: 7, limit: light ? 200 : 400 });
      step('翻译英文标题');
      const tr = await translatePending({ limit: 300 });
      step('细评（五轴打分，只打过线的）');
      const t = await scorePending({ radar: 'topic', limit: limitOf('topic') });
      const g = await scorePending({ radar: 'game', limit: limitOf('game') });
      // 榜单前排批量归并：改写过的标题算不出相似度（0.02–0.08），
      // 只能让模型一次性看前 80 个事件，把「同一件事」捏回去。
      // 放在细评之后：这时标题已翻译、games 已提取，判据最干净。
      step('榜单前排归并（一次批量调用）');
      let mt = { asked: 0, groups: 0, merged: 0, skipped: '' };
      try {
        mt = await mergeTopTopicEvents();
      } catch (e) {
        log(`前排归并失败，跳过：${(e as Error).message}`);
      }
      // 每天记一份评价数/在线/播放的快照，攒够几天才能算「谁在涨」。
      // 名单不再是「最近更新的 500 款」：先算当前三池，再并上 watch / 近 30 天入池 /
      // 已发售 ≤180 天的作品（上限 300）。全量轮还要先把这批评价补新，否则快照里九成是 null。
      step('记录当日快照（曲线监测用）');
      let snap = 0;
      try {
        const active = activeTrackAppids({ poolAppids: await currentPoolAppids(await hypeAll()) });
        if (!light) {
          const rv = await refreshReviews(active, { limit: 180 });
          log(
            `   刷新评价 ${rv.ok}/${rv.asked} 款（失败 ${rv.failed}，今日已刷 ${rv.skipped}${rv.aborted ? '，遇 429 提前中止' : ''}）`
          );
        }
        snap = recordTodayFromCache(active);
        log(`   追踪名单 ${active.length} 款，写入快照 ${snap} 行`);
      } catch (e) {
        snap = recordTodayFromCache();
        log(`   快照异常，退回全库口径：${(e as Error).message}`);
      }
      step('日报');
      const d = await buildDigest();
      recordRun(light ? 'run-light' : 'run', started, { collect: c, discover: dc, bili: bc, cluster: cl, socialLead: slead, translate: tr, prescreen: { topic: pt, game: pg }, topic: t, game: g, topMerge: mt, snapshot: { rows: snap }, digest: { topicCount: d.topicCount, gameCount: d.gameCount }, llm: stats });
      log(`完成。选题 ${d.topicCount} 条，重点游戏 ${d.gameCount} 条。`);
      return;
    }

    case 'merge-top': {
      // 手动触发前排归并：只在已有分数上做事件合并，不抓取、不重打分。
      const r = await mergeTopTopicEvents({
        limit: flag('limit') ? Number(flag('limit')) : undefined,
        days: flag('days') ? Number(flag('days')) : undefined,
        dry: has('dry'),
      });
      log(
        r.skipped
          ? `前排归并跳过：${r.skipped}`
          : `前排归并完成：候选 ${r.asked} 个事件，合并 ${r.groups} 组 / ${r.merged} 条`
      );
      return;
    }

    case 'prefetch-export': {
      // 导出前的联网预取（封面/新游头图）；export 本身变成纯读缓存。
      const n = await prefetchExportMedia(await hypeAll());
      log(`导出素材预取完成：${n} 张封面/头图可用`);
      return;
    }

    case 'polish': {
      const started = nowIso();
      const radar = flag('radar') === 'game' ? 'game' : 'topic';
      const limit = Number(flag('limit') ?? 300);
      const startedAt = Date.now();
      const r = await polishVoice({ radar, limit, dry: has('dry') });
      recordRun('polish', started, { ...r, radar });
      console.log(`口吻清洗（${radar}）：检查 ${r.checked} 条，需要改 ${r.tried} 条，改好 ${r.fixed}，失败 ${r.failed}，耗时 ${Math.round((Date.now() - startedAt) / 1000)}s`);
      return;
    }

    case 'export': {
      const c = await exportStatic(await hypeAll());
      log(`静态数据已导出到 public/data：选题 ${c.topic} 条、作品 ${c.game} 条、热点 ${c.hot} 条、日报 ${c.digests} 份`);
      return;
    }

    case 'prune': {
      const r = prune(Number(flag('days') ?? 45));
      log(
        `清理完成：删除 ${r.items} 条过期条目、${r.snapshots} 行快照、${r.runs} 条运行日志、` +
          `${r.alias} 行过期别名缓存，剩余事件 ${r.events} 个`
      );
      return;
    }

    case 'vacuum': {
      // 压实数据库：跑完清理后回收空页，缓存里那份能小几 MB
      exec('VACUUM');
      const free = q<{ n: number }>('PRAGMA freelist_count')[0]?.n ?? 0;
      log(`数据库已压实（freelist ${free} 页）`);
      return;
    }

    case 'snapshot': {
      // 单独跑一次当日快照（正常由 run 触发，这里是补跑用）
      const active = activeTrackAppids({ poolAppids: await currentPoolAppids(await hypeAll()) });
      const rv = await refreshReviews(active, { limit: flag('limit') ? Number(flag('limit')) : 180 });
      const n = recordTodayFromCache(active);
      log(
        `刷新评价 ${rv.ok}/${rv.asked} 款（失败 ${rv.failed}${rv.aborted ? '，遇 429 提前中止' : ''}），追踪名单 ${active.length} 款，快照写入 ${n} 条`
      );
      return;
    }

    case 'calibrate': {
      // 离线校准权重：给定一批「该进 / 不该进」的样本，枚举权重组合看哪种排得最准。
      const file = flag('file') ?? 'labels.json';
      const labels = loadLabels(file);
      const top = calibrate(labels, Number(flag('step') ?? 0.05), Number(flag('top') ?? 3));
      log(formatCalibration(labels, top));
      return;
    }
    case 'rising': {
      const rows = rising({ days: Number(flag('days') ?? 7), limit: Number(flag('limit') ?? 10) });
      if (!rows.length) {
        log('涨幅榜为空：要么还没有历史快照，要么窗口内没有可比的数据');
        return;
      }
      for (const r of rows) {
        log(`${(r.ratio * 100).toFixed(0).padStart(5)}%  ${r.name.slice(0, 24)}  评价 ${r.reviewsFrom} → ${r.reviewsTo}`);
      }
      return;
    }

    case 'social': {
      // 6 小时 social 轻轮顺带跑一遍主线采集（只抓 RSS/站点，不跑 Steam/B 站发现），
      // 否则「主库→推特」的图文桥只能看到上一轮全量抓到的稿子。
      if (!has('dry') && !has('rescore') && !has('nocollect')) {
        const c = await collect(true);
        log(`social: 先抓一轮主线（${c.sources} 个源，成功 ${c.ok}，新增 ${c.inserted}${c.failed ? `，失败 ${c.failed}` : ''}）`);
      }
      const r = await runSocial({ limit: Number(flag('limit') ?? 50), dry: has('dry'), rescore: has('rescore') });
      log(`social: 候选 ${r.candidates} 条，本轮打分 ${r.scored}${r.failed ? `（失败 ${r.failed}）` : ''}，导出 ${JSON.stringify(r.counts)}`);
      for (const e of r.top.slice(0, 10)) {
        log(`  ${e.decayed.toFixed(1)}  ${e.platform.padEnd(9)} ${e.bucket.padEnd(9)} ${e.has_gameplay ? '实机' : '预告'}  ${e.cn_hook || e.title}`);
      }
      return;
    }

    case 'status': {
      const counts = q<{ k: string; n: number }>(
        `SELECT 'items' AS k, COUNT(*) AS n FROM items
         UNION ALL SELECT 'events', COUNT(*) FROM events
         UNION ALL SELECT 'sources', COUNT(*) FROM sources
         UNION ALL SELECT 'scored_topic', COUNT(*) FROM scores WHERE radar='topic'
         UNION ALL SELECT 'scored_game', COUNT(*) FROM scores WHERE radar='game'
         UNION ALL SELECT 'digests', COUNT(*) FROM digests`
      );
      console.log('\n数据概览');
      for (const c of counts) console.log(`  ${c.k.padEnd(14)} ${c.n}`);
      console.log(`\n  LLM  ${hasLlm() ? '已配置' : '未配置（打分/日报导读不可用）'}`);
      const bySource = q<{ name: string; n: number; fail_streak: number; last_ok_at: string | null }>(
        `SELECT s.name, s.fail_streak, s.last_ok_at, COUNT(i.id) AS n
         FROM sources s LEFT JOIN items i ON i.source_id = s.id
         GROUP BY s.id ORDER BY n DESC`
      );
      console.log('\n信源产出');
      for (const s of bySource) {
        const flagTxt = s.fail_streak > 0 ? ` ⚠ 连败 ${s.fail_streak}` : '';
        console.log(`  ${s.name.padEnd(18)} ${String(s.n).padStart(5)} 条${flagTxt}`);
      }
      const passing: Record<string, number> = {};
      for (const r of ['topic', 'game'] as Radar[]) passing[r] = board(r, { days: r === 'game' ? 14 : 3, limit: 200 }).length;
      console.log(`\n过门槛：选题 ${passing.topic} 条，重点游戏 ${passing.game} 条`);
      console.log('');
      return;
    }

    case 'probe': {
      const file = flag('file');
      if (!file) {
        console.log('用法: node src/cli.ts probe --file=app/sources.d/cn-media.json [--only=id]');
        return;
      }
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const list = (Array.isArray(raw) ? raw : raw.sources) as Array<import('./types.ts').Source>;
      const only = flag('only');
      const targets = only ? list.filter((s) => s.id === only) : list;
      console.log(`\n探测 ${targets.length} 个信源（不入库）\n`);
      for (const src of targets) {
        const row = toSourceRow({ ...src, tier: src.tier ?? 1, enabled: src.enabled ?? true, intervalMin: src.intervalMin ?? 60 });
        const t0 = Date.now();
        const r = await fetchSource(row, true);
        const ms = Date.now() - t0;
        if (r.error) {
          console.log(`✗ ${String(src.id).padEnd(20)} ${(r.error || '').slice(0, 80)}  (${ms}ms)`);
          continue;
        }
        const withDate = r.items.filter((i) => i.publishedAt).length;
        const withSum = r.items.filter((i) => i.summary).length;
        const withHeat = r.items.filter((i) => i.heat).length;
        console.log(
          `✓ ${String(src.id).padEnd(20)} ${String(r.items.length).padStart(4)} 条  时间 ${withDate}  摘要 ${withSum}  热度 ${withHeat}  (${ms}ms)`
        );
        for (const it of r.items.slice(0, 2)) {
          console.log(`    · ${it.title.slice(0, 60)}`);
          console.log(`      ${it.url}`);
          if (it.publishedAt) console.log(`      ${it.publishedAt}  ${(it.summary ?? '').slice(0, 50)}`);
        }
      }
      console.log('');
      return;
    }

    case 'hot': {
      const hot = computeHeat().slice(0, Number(flag('limit') ?? 15));
      console.log('\n当前热点（独立来源数加权，48h 半衰）\n');
      for (const h of hot) {
        console.log(`  ${String(h.heat).padStart(6)}  ${String(h.sources).padStart(2)} 源  ${h.title.slice(0, 60)}`);
        console.log(`          ${h.source_names}`);
      }
      console.log('');
      return;
    }

    case 'notify': {
      const subsFile = flag('subs-file');
      const subs = subsFile ? JSON.parse(readFileSync(subsFile, 'utf8')) : undefined;
      const res = await runNotify({ dry: has('dry'), test: has('test'), force: has('force'), date: flag('date'), to: flag('to'), subs });
      console.log(`\n订阅推送 ${res.date}：${res.sent} 人${res.dry ? '（dry-run，未发送）' : '已发送'} / ${res.failed} 失败 / ${res.skipped} 跳过`);
      if (res.failed) process.exitCode = 1;
      return;
    }

    case 'alert': {
      const dataDir = flag('data-dir') ?? fileURLToPath(new URL('../public/data/', import.meta.url));
      const usageLogPath = flag('usage-log');
      if (flag('emit-signal')) {
        const sf = buildRunSignalFile({
          dataDir,
          usageLogPath,
          run: {
            id: process.env.GITHUB_RUN_ID,
            status: flag('run-status') ?? process.env.ALERT_RUN_STATUS ?? null,
            url: flag('run-url') ?? process.env.ALERT_RUN_URL,
            mode: flag('run-mode') ?? process.env.ALERT_RUN_MODE,
          },
        });
        writeFileSync(flag('emit-signal')!, JSON.stringify(sf) + '\n');
        console.log(`告警信号已写入 ${flag('emit-signal')}（${Object.keys(sf.counts || {}).length} 条线，模型 ${sf.model ? '有' : '无'}，源 ${sf.sources?.length ?? '未知'}）`);
        return;
      }
      const res = await runAlertCheck({
        dry: has('dry'),
        periodic: has('periodic'),
        afterRun: has('after-run'),
        runStatus: flag('run-status') ?? process.env.ALERT_RUN_STATUS ?? null,
        runUrl: flag('run-url') ?? process.env.ALERT_RUN_URL ?? undefined,
        runMode: flag('run-mode') ?? process.env.ALERT_RUN_MODE ?? undefined,
        signalFile: flag('signal-file') ?? process.env.ALERT_SIGNAL_FILE ?? undefined,
        dataDir,
        usageLogPath,
      });
      if (res.skipped) {
        console.log(`故障私信检查跳过：${res.reason || 'skipped'}`);
        return;
      }
      console.log(`故障私信检查：发现 ${res.incidents.length} 个故障状态 / 触发通知 ${res.actions.length} 条 / 已发送 ${res.sent} / 失败 ${res.failed}`);
      if (res.failed) process.exitCode = 1;
      return;
    }

    default: {
      console.log(`
游戏资讯雷达  ——  选题雷达 + 作品雷达

  node src/cli.ts serve              启动看板 http://127.0.0.1:7317
  node src/cli.ts collect [--force]  只抓取（--only=<源id> 抓单个）
  node src/cli.ts cluster            聚簇成事件
  node src/cli.ts prescreen [--radar=topic|game] [--days=2]   标题粗排，决定谁进细评
  node src/cli.ts score [--radar=topic|game] [--limit=60] [--days=3] [--all]
  node src/cli.ts digest [--date=YYYY-MM-DD]
  node src/cli.ts run                抓取→聚簇→预筛→细评→日报 一条龙
  node src/cli.ts export             导出静态 JSON（给 GitHub Pages / 静态托管用）
  node src/cli.ts prune --days=45    清理过期条目，控制仓库体积
  node src/cli.ts status             数据概览 + 信源健康度
  node src/cli.ts hot                当前热点
  node src/cli.ts notify [--dry] [--test --to=a@b.com]  飞书订阅早报（读订阅名单表）
  node src/cli.ts alert --after-run | --periodic [--dry]  故障私信（发给 ALERT_EMAIL，缺配置不发）

首次使用：cp .env.example .env，填 LLM_API_KEY，然后 npm run run
`);
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
