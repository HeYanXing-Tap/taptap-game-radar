#!/usr/bin/env node
/**
 * social 离线影子对照（仅影子：不联网、不读真实数据库、不写线上文件、不调模型）。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/shadow-discovery.mjs
 *   node --disable-warning=ExperimentalWarning scripts/shadow-discovery.mjs --input=export.json --json
 *   node --disable-warning=ExperimentalWarning scripts/shadow-discovery.mjs --input=social-48.json --now=2026-12-18T12:00:00Z
 *
 * 输入 JSON 支持：
 *   1. 看板导出 social-*.json：{ window_hours, entries: [...] }
 *   2. DB 行导出：{ rows: [...] } 或 SocialRow[]（payload_json + score_json）
 *   3. 候选清单：{ candidates: [...] } / { items: [...] } / 数组
 * 可选 englishTitles 字段补充英文池；--min-plays 默认 500。
 *
 * 线上入选口径、配额数量、模型和导出查询一律不改；本脚本只打印对照结果。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function parseArgs(argv) {
  const out = { json: false, input: '', now: '', minPlays: 500 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a.startsWith('--input=')) out.input = a.slice('--input='.length);
    else if (a === '--input') out.input = argv[++i] || '';
    else if (a.startsWith('--now=')) out.now = a.slice('--now='.length);
    else if (a === '--now') out.now = argv[++i] || '';
    else if (a.startsWith('--min-plays=')) out.minPlays = Number(a.slice('--min-plays='.length));
    else if (a === '--min-plays') out.minPlays = Number(argv[++i]);
    else if (!a.startsWith('--') && !out.input) out.input = a;
    else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  if (!Number.isFinite(out.minPlays) || out.minPlays < 0) out.minPlays = 500;
  return out;
}

function parseJsonSafe(text, fallback) {
  try {
    const v = JSON.parse(text);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function parseInput(raw) {
  let rows = [];
  let entries = [];
  let candidates = [];
  let englishTitles = [];
  let hintNow = '';
  if (Array.isArray(raw)) {
    const rowLike = raw.some(
      (x) => x && typeof x === 'object' && (typeof x.payload_json === 'string' || typeof x.score_json === 'string'),
    );
    if (rowLike) rows = raw;
    else candidates = raw;
  } else if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.rows)) rows = raw.rows;
    if (Array.isArray(raw.entries)) entries = raw.entries;
    if (Array.isArray(raw.candidates)) candidates = candidates.concat(raw.candidates);
    if (Array.isArray(raw.items)) candidates = candidates.concat(raw.items);
    if (Array.isArray(raw.englishTitles)) englishTitles = raw.englishTitles;
    if (Array.isArray(raw.english_titles)) englishTitles = englishTitles.concat(raw.english_titles);
    hintNow = String(raw.now || raw.generated_at || '');
    if (!rows.length && !entries.length && !candidates.length && raw.title && raw.platform) candidates = [raw];
  }
  return { rows, entries, candidates, englishTitles, hintNow };
}

function normalizeCandidate(c) {
  const mediaType = c.mediaType ?? (c.media_type === 'image' ? 'image' : 'video');
  return {
    ...c,
    key: String(c.key ?? c._key ?? ''),
    platform: c.platform,
    mediaType,
    title: String(c.title ?? ''),
    url: String(c.url ?? ''),
    image: c.image ?? null,
    gallery: Array.isArray(c.gallery) ? c.gallery : [],
    altUrls: Array.isArray(c.altUrls) ? c.altUrls : Array.isArray(c.alt_urls) ? c.alt_urls : [],
    publishedAt: c.publishedAt ?? c.published_at ?? null,
    author: String(c.author ?? ''),
    plays: Math.max(0, Number(c.plays ?? 0) || 0),
    summary: String(c.summary ?? ''),
    sourceName: String(c.sourceName ?? c.source ?? ''),
  };
}

function candidateFromRow(r) {
  const payload = parseJsonSafe(r.payload_json, {});
  const score = parseJsonSafe(r.score_json, null);
  const gallery = parseJsonSafe(r.gallery_json, payload.gallery || []);
  const altUrls = parseJsonSafe(r.alt_json, payload.altUrls || []);
  const c = normalizeCandidate({
    ...payload,
    key: r.key ?? payload.key,
    platform: r.platform ?? payload.platform,
    mediaType: r.media_type ?? payload.mediaType,
    title: r.title ?? payload.title,
    url: r.url ?? payload.url,
    image: r.image ?? payload.image ?? null,
    gallery: Array.isArray(gallery) ? gallery : [],
    altUrls: Array.isArray(altUrls) ? altUrls : [],
    publishedAt: r.published_at ?? payload.publishedAt ?? null,
  });
  c.total = r.total ?? payload.total;
  if (score && typeof score === 'object') {
    c._oldScore = score;
    if (typeof score.cn_exclusive === 'boolean') c.cn_exclusive = score.cn_exclusive;
  }
  return c;
}

function builtinSample(now) {
  const ago = (h) => new Date(now - h * 3600 * 1000).toISOString();
  const bili = (over) => ({
    key: '',
    platform: 'bilibili',
    mediaType: 'video',
    title: '',
    url: '',
    image: null,
    gallery: ['https://i0.hdslb.com/bfs/archive/demo.jpg'],
    altUrls: [],
    publishedAt: ago(2),
    author: 'UP主',
    plays: 0,
    summary: '',
    sourceName: 'B站搜索·实机演示',
    ...over,
  });
  const web = (over) => ({
    key: '',
    platform: 'web',
    mediaType: 'image',
    title: '',
    url: '',
    image: 'https://img.example.com/demo.jpg',
    gallery: ['https://img.example.com/demo.jpg'],
    altUrls: [],
    publishedAt: ago(4),
    author: '',
    plays: 0,
    summary: '',
    sourceName: '',
    domestic: true,
    ...over,
  });
  return {
    englishTitles: ['Halo Firefight Update Trailer'],
    candidates: [
      bili({
        key: 'bili:BVDEVLOG0001',
        title: '我辞职后自制了一款独立游戏｜开发日志 01',
        url: 'https://www.bilibili.com/video/BVDEVLOG0001',
        author: '小岛陈',
        plays: 3000,
        publishedAt: ago(2),
        sourceName: 'B站整活·开发记录',
        hint: 'crossover',
        summary: '分享自制游戏开发日志',
      }),
      bili({
        key: 'bili:BVNEWGAME001',
        title: '《星海边境》首曝实机PV',
        url: 'https://www.bilibili.com/video/BVNEWGAME001',
        author: '某UP',
        plays: 3200,
        publishedAt: ago(2),
      }),
      bili({
        key: 'bili:BVNEWGAME002',
        title: '《深空旅人》独立游戏实机演示',
        url: 'https://www.bilibili.com/video/BVNEWGAME002',
        author: '另一UP',
        plays: 8000,
        publishedAt: ago(24),
      }),
      bili({
        key: 'bili:BVOFFICIAL01',
        title: '《原神》新角色实机演示',
        url: 'https://www.bilibili.com/video/BVOFFICIAL01',
        author: '原神',
        plays: 50000,
        publishedAt: ago(5),
        sourceName: '原神（官方号）',
      }),
      bili({
        key: 'bili:BVHOT00001',
        title: '《热门新游》首曝实机PV',
        url: 'https://www.bilibili.com/video/BVHOT00001',
        author: '热游官方',
        plays: 58000,
        publishedAt: ago(2),
      }),
      bili({
        key: 'bili:BVNOISE001',
        title: '主播看《星海边境》实机PV反应',
        url: 'https://www.bilibili.com/video/BVNOISE001',
        author: '反应哥',
        plays: 9000,
        publishedAt: ago(2),
      }),
      bili({
        key: 'bili:BVNOISE002',
        title: '主播看自制游戏开发日志',
        url: 'https://www.bilibili.com/video/BVNOISE002',
        author: '主播',
        plays: 2000,
        publishedAt: ago(2),
        sourceName: 'B站整活·开发记录',
        hint: 'crossover',
      }),
      bili({
        key: 'bili:BVMILESTONE',
        title: '《星海边境》传奇一刀999公测',
        url: 'https://www.bilibili.com/video/BVMILESTONE',
        author: '传奇手游',
        plays: 9000,
        publishedAt: ago(2),
      }),
      bili({
        key: 'bili:BVFAKE0001',
        title: '《星海边境》同人实机演示（假）',
        url: 'https://www.bilibili.com/video/BVFAKE0001',
        author: '同人',
        plays: 9000,
        publishedAt: ago(2),
      }),
      web({
        key: 'web:cn-original-1',
        title: '国产新游《星海边境》测试招募开启',
        url: 'https://www.gcores.com/articles/1',
        author: '机核',
        sourceName: '机核',
        summary: '国产开放世界新游测试招募',
      }),
      web({
        key: 'web:cn-rare-1',
        title: '一款没人注意的像素新游今天上线',
        url: 'https://www.yystv.cn/p/2',
        author: '游研社',
        sourceName: '游研社',
      }),
      web({
        key: 'web:cn-second-1',
        title: '《光环：Firefight》更新说明',
        url: 'https://www.gamersky.com/news/3',
        author: '游民星空',
        sourceName: '游民星空',
        gameName: 'Halo Firefight',
      }),
      {
        key: 'yt:halo01',
        platform: 'youtube',
        mediaType: 'video',
        title: 'Halo Firefight Update Trailer',
        url: 'https://www.youtube.com/watch?v=halo01',
        image: null,
        gallery: ['https://i.ytimg.com/vi/halo01/hqdefault.jpg'],
        altUrls: [],
        publishedAt: ago(3),
        author: 'IGN',
        plays: 0,
        summary: '',
        sourceName: 'IGN',
      },
    ],
  };
}

function oldCnExclusiveOf(social, c, corpus) {
  const rawScore = c._oldScore && typeof c._oldScore === 'object' ? c._oldScore.cn_exclusive : undefined;
  const explicit =
    typeof c.cn_exclusive === 'boolean'
      ? c.cn_exclusive
      : typeof c.cnExclusive === 'boolean'
        ? c.cnExclusive
        : typeof rawScore === 'boolean'
          ? rawScore
          : typeof c.score?.cn_exclusive === 'boolean'
            ? c.score.cn_exclusive
            : undefined;
  // 与线上 rowsToEntries 的来源闸门一致：只有 B 站或国内媒体可能保留一手标记
  if (explicit !== undefined) return explicit && (c.platform === 'bilibili' || Boolean(c.domestic));
  // 没有打分字段时按线上 fetchAll 的启发式回放（仅用于对照旧口径）
  return social.isOverseasEnglish(c) ? false : social.cnExclusiveGuess(c, corpus);
}

function impactFor(oldCnExclusive, supportsFirstHand, total, cfg) {
  if (!(oldCnExclusive && !supportsFirstHand)) return null;
  const exportMin = cfg.limits?.exportMinTotal ?? 65;
  const scarceMin = Math.min(exportMin, 60);
  const out = {
    old_threshold: scarceMin,
    shadow_threshold: exportMin,
    note: '线上不改；若撤销一手假设，不再享 60 分档、72h 0.65 衰减与 ×1.1',
  };
  if (Number.isFinite(total)) {
    out.total = total;
    out.would_drop_if_boost_removed = total >= scarceMin && total < exportMin;
  }
  return out;
}

function buildResult(social, raw, args, now) {
  const parsed = parseInput(raw);
  const cfg = social.socialConfig();
  const watchlist = cfg.milestoneWatchlist ?? [];
  const officialNames = (cfg.bili?.uids ?? []).map((u) => u.name).filter(Boolean);
  const byKey = new Map();
  const add = (c, kind) => {
    if (!c || typeof c !== 'object') return;
    const n = normalizeCandidate(c);
    const key = n.key || `${n.platform}:${n.url || n.title}`;
    n.key = key;
    if (!byKey.has(key)) {
      byKey.set(key, n);
      return;
    }
    const old = byKey.get(key);
    byKey.set(key, kind === 'entry' ? { ...old, ...n } : { ...n, ...old });
  };
  for (const c of parsed.candidates) add(c, 'candidate');
  for (const r of parsed.rows) add(candidateFromRow(r), 'row');
  for (const e of parsed.entries) add(e, 'entry');
  const all = [...byKey.values()].map((c) => {
    const branch = social.biliBranchOf(c);
    return { ...c, biliBranch: branch };
  });

  const oldEntries =
    parsed.entries.length > 0
      ? parsed.entries.map(normalizeCandidate)
      : parsed.rows.length > 0
        ? social.rowsToEntries(parsed.rows, social.SOCIAL_WINDOW_H, now)
        : [];
  const oldEntryKeys = new Set(oldEntries.map((e) => String(e.key || `${e.platform}:${e.url || e.title}`)));

  const englishTitles = [
    ...parsed.englishTitles,
    ...all.filter((c) => c.platform === 'youtube' || (c.platform === 'web' && !c.domestic)).map((c) => c.title),
    ...oldEntries.filter((e) => e.platform === 'youtube' || (e.platform === 'web' && !e.domestic)).map((e) => e.title),
  ];
  const corpus = social.englishCorpus(englishTitles);

  const doubleFilterFalseKills = [];
  for (const c of all) {
    if (c.platform !== 'bilibili') continue;
    if (!social.withinHours(c.publishedAt, social.SOCIAL_WINDOW_H, now)) continue;
    if (social.isBiliDoubleFilterFalseKill(c)) {
      if (!c.milestone && social.isSecondHand(c, corpus)) continue;
      doubleFilterFalseKills.push({
        key: c.key,
        title: c.title,
        platform: c.platform,
        author: c.author,
        sourceName: c.sourceName,
        plays: c.plays,
        publishedAt: c.publishedAt,
        branch: social.biliBranchOf(c),
        is_devlog: social.BILI_DEVLOG_SIGNAL.test(c.title),
        old: { second_gate: 'biliTitleGate 拦截（B 站二创/解说）' },
        shadow: { second_gate: '放行（geek/fun 白名单；硬噪音已过）' },
        evidence: social.classifySourceEvidence(c, { corpus, watchlist, officialNames }),
      });
    }
  }

  const labelCounts = {};
  const evidenceEligible = all.filter((c) => {
    if (!social.withinHours(c.publishedAt, social.SOCIAL_WINDOW_H, now)) return false;
    if (c.platform !== 'bilibili') return true;
    if (social.BILI_HARD_NOISE.test(c.title) || social.MILESTONE_NOISE.test(c.title)) return false;
    const fakeScore = {
      is_official_video: c.is_official_video,
      has_gameplay: c.has_gameplay,
      bucket: c.bucket,
    };
    if (social.isFakeOfficial(fakeScore)) return false;
    return social.biliShadowSecondGatePass(c);
  });
  const classification = evidenceEligible.map((c) => {
    const oldCn = oldCnExclusiveOf(social, c, corpus);
    const evidence = social.classifySourceEvidence(c, { corpus, watchlist, officialNames });
    labelCounts[evidence.label] = (labelCounts[evidence.label] || 0) + 1;
    const supportsFirstHand = evidence.kind === 'developer_original' || evidence.kind === 'cn_original';
    const total = Number(c.total ?? c._oldScore?.total);
    return {
      key: c.key,
      title: c.title,
      platform: c.platform,
      sourceName: c.sourceName,
      old_cn_exclusive: oldCn,
      evidence,
      supports_first_hand: supportsFirstHand,
      mislabeled: oldCn && !supportsFirstHand,
      missed_evidence: !oldCn && supportsFirstHand,
      impact: impactFor(oldCn, supportsFirstHand, total, cfg),
    };
  });
  const evidenceChanges = classification.filter((x) => x.mislabeled || x.missed_evidence);

  const lowHeat = social.findLowHeatNewGameCandidates(all, {
    now,
    minPlays: args.minPlays,
    corpus,
    watchlist,
    officialNames,
    config: cfg.bili,
  });
  const lowHeatCandidates = lowHeat.list.map((x) => {
    const c = x.candidate;
    let oldStatus = 'not_in_old_export';
    if (oldEntryKeys.has(x.key)) oldStatus = 'in_old_export';
    else if (!social.withinHours(c.publishedAt, social.SOCIAL_WINDOW_H, now)) oldStatus = 'dropped_window';
    else if (social.isBiliDoubleFilterFalseKill(c)) oldStatus = 'dropped_second_filter';
    else {
      const oldGatePass = social.biliBranchWhitelisted(c) || social.biliTitleGate(c.title).pass;
      if (!oldGatePass) oldStatus = 'dropped_bili_gate';
      else if (x.plays < x.requiredPlays) oldStatus = 'dropped_play_floor';
    }
    return {
      key: x.key,
      title: x.title,
      url: x.url,
      platform: x.platform,
      branch: x.branch,
      author: c.author,
      sourceName: c.sourceName,
      publishedAt: c.publishedAt,
      plays: x.plays,
      required_plays: x.requiredPlays,
      gap_plays: x.gapPlays,
      age_hours: x.ageHours,
      old_status: oldStatus,
      evidence: x.evidence,
    };
  });
  const excluded = lowHeat.excluded;
  const safetyExcluded = excluded.filter((x) =>
    /B 站二创|节点垃圾|标题闸门|二手回流|低于候选下限|超过窗口/.test(x.reason),
  );

  return {
    mode: 'shadow',
    online_unchanged: true,
    source: args.input ? resolve(args.input) : '(内置离线样本)',
    now: new Date(now).toISOString(),
    summary: {
      candidates: all.length,
      old_entries: oldEntries.length,
      double_filter_false_kills: doubleFilterFalseKills.length,
      evidence_changes: evidenceChanges.length,
      evidence_mislabeled: classification.filter((x) => x.mislabeled).length,
      low_heat_candidates: lowHeatCandidates.length,
      safety_noise_excluded: safetyExcluded.length,
      excluded_total: excluded.length,
      evidence_labels: labelCounts,
    },
    double_filter_false_kills: doubleFilterFalseKills,
    evidence_labels: labelCounts,
    evidence_changes: evidenceChanges,
    evidence_classification: classification,
    low_heat_candidates: lowHeatCandidates,
    safety_noise_excluded: safetyExcluded,
    excluded,
  };
}

function printHuman(result) {
  const s = result.summary;
  console.log('=== social 离线影子对照（不联网 / 不读真实库 / 不写线上 / 不调模型）===');
  console.log(`输入: ${result.source} | now=${result.now}`);
  console.log(`候选 ${s.candidates} 条；旧导出入选 ${s.old_entries} 条；线上口径/数量/模型未改`);
  console.log(`\n[1] 二次过滤误杀（B站 geek/fun 白名单被第二道 biliTitleGate 拦掉）: ${s.double_filter_false_kills}`);
  for (const x of result.double_filter_false_kills.slice(0, 10)) {
    console.log(`  - ${x.is_devlog ? '开发日志' : '白名单'} | ${x.branch} | ${x.title} | old=${x.old.second_gate} | shadow=${x.shadow.second_gate} | 证据=${x.evidence.label}`);
  }
  console.log(
    `\n[2] 来源证据分类（首见不称独家；开发者原文/国内原创/国内少见待核）: 差异 ${s.evidence_changes} 条（旧标一手误标 ${s.evidence_mislabeled}）`,
  );
  console.log(`  标签分布: ${Object.entries(s.evidence_labels).map(([k, v]) => `${k}=${v}`).join(' / ') || '无'}`);
  for (const x of result.evidence_changes.slice(0, 12)) {
    const tag = x.mislabeled ? '旧标误标' : '证据补正';
    const impact = x.impact?.would_drop_if_boost_removed ? ' | 若撤销一手假设 60-64 档会掉' : '';
    console.log(`  - [${tag}] ${x.title} | old cn_exclusive=${x.old_cn_exclusive} -> ${x.evidence.label} | ${x.evidence.reasons.join('；')}${impact}`);
  }
  console.log(`\n[3] 低热度新游戏候选（仅列出；线上播放门槛与名额不变）: ${s.low_heat_candidates}`);
  for (const x of result.low_heat_candidates.slice(0, 12)) {
    console.log(
      `  - ${x.title} | ${x.branch} | plays=${x.plays}/${x.required_plays}（缺 ${x.gap_plays}）| ${x.age_hours}h | ${x.old_status} | 证据=${x.evidence.label}`,
    );
  }
  console.log(`\n[4] 安全 / 噪音过滤保留: 安全相关拦截 ${s.safety_noise_excluded} 条（总跳过 ${s.excluded_total}）`);
  for (const x of result.safety_noise_excluded.slice(0, 8)) console.log(`  - [${x.reason}] ${x.title}`);
  console.log('\n汇总: 线上未改；仅输出离线影子差异与候选。');
}

const args = parseArgs(process.argv.slice(2));
let raw = {};
if (args.input) {
  try {
    raw = JSON.parse(readFileSync(resolve(args.input), 'utf8'));
  } catch (e) {
    console.error(`读取输入失败：${args.input} — ${e.message}`);
    process.exit(2);
  }
}
const parsedForNow = parseInput(raw);
const now = args.now
  ? Date.parse(args.now)
  : parsedForNow.hintNow && Number.isFinite(Date.parse(parsedForNow.hintNow))
    ? Date.parse(parsedForNow.hintNow)
    : Date.now();
if (!Number.isFinite(now)) {
  console.error(`无效 --now：${args.now}`);
  process.exit(2);
}
const sample = args.input ? null : builtinSample(now);
const data = args.input ? raw : sample;
const tempData = mkdtempSync(join(tmpdir(), 'radar-shadow-'));
process.env.RADAR_DATA_DIR = tempData;
let result;
try {
  const social = await import('../src/social.ts');
  result = buildResult(social, data, args, now);
} finally {
  try {
    rmSync(tempData, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结果 */
  }
}
if (args.json) console.log(JSON.stringify(result, null, 2));
else printHuman(result);
