/**
 * 社媒作品线索桥：social_items → items（主库游戏雷达）。
 *
 * 背景：推特素材（social）会独立采集 B站 / YouTube。
 *   「我做的独立游戏《星雨》今天上线了」这类原创 / 发布线索可能只在社媒被发现，
 *   主库 items 里没有——于是它进不了预筛、评分、游戏榜。
 *
 * 做什么：
 *   1. 扫 social_items（只取 bilibili / youtube 视频），挑「明确游戏证据」的：
 *      - 标题命中作品线索规则（自研 / 开发日志 / 试玩发布 / 商店页 / 官方公布…）；
 *      - 或 social 打分已确认「真实游戏画面 / 官方一手视频」（且不是伪官方二创）。
 *   2. 按原链接幂等去重（items.url_key 已存在就跳过）；标题撞库的按 saveItems 同口径记 is_dup=1，
 *      不会再进预筛/评分队列。
 *   3. 用「社媒作品线索」伪信源写进 items，保留出处（source / author / 播放）与首次采集时间
 *      （fetched_at = social.first_captured_at，不是本次时间）。
 *   4. 插入后照常走常规预筛 + 细评，不自动及格、不额外启动模型、不改动已有 items / social_items。
 *
 * 准入范围：只桥接「明确游戏证据」的条目；普通攻略 / 二创 / 无关内容不进来。
 */

import { exec, log, nowIso, one, q, titleKey, urlKey } from './db.ts';
import { ensureSocialTable, isFakeOfficial } from './social.ts';
import { isWorkLead, WORK_LEAD_NOISE } from './worklead.ts';
import { BILI_HARD_NOISE } from './social.ts';

export const SOCIAL_LEAD_SOURCES = {
  bilibili: { id: 'social_bili', name: 'B站 · 作品线索（社媒）', region: 'cn', url: 'https://www.bilibili.com/' },
  youtube: { id: 'social_youtube', name: 'YouTube · 作品线索（社媒）', region: 'overseas', url: 'https://www.youtube.com/' },
} as const;

export type SocialLeadPlatform = keyof typeof SOCIAL_LEAD_SOURCES;

export interface SocialLeadStats {
  scanned: number;
  inserted: number;
  dupUrl: number;
  dupTitle: number;
  noEvidence: number;
  tooOld: number;
}

function ensureLeadSources(): void {
  for (const s of Object.values(SOCIAL_LEAD_SOURCES)) {
    exec(
      `INSERT INTO sources (id, name, role, region, type, url, tier, enabled, interval_min)
       VALUES (?, ?, 'community', ?, 'social', ?, 2, 1, 60)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = 1`,
      s.id,
      s.name,
      s.region,
      s.url
    );
  }
}

const CJK = /[\u3400-\u9fff]/;
/** 英文标题的噪声词（BILI_HARD_NOISE 是中文语境的正则，MAD 会误伤 made 之类，不能直接套）。 */
const EN_NOISE = /\b(?:reaction|review|guide|walkthrough|playthrough|let'?s\s*play|fan[- ]?made|parody|commentary|mod)\b/i;

/** 证据判定前的噪声闸：中文用 B站那套，英文只认词边界的英文噪声。 */
function leadNoise(t: string): boolean {
  if (WORK_LEAD_NOISE.test(t)) return true;
  return CJK.test(t) ? BILI_HARD_NOISE.test(t) : EN_NOISE.test(t);
}

/**
 * 一条社媒条目算不算「明确游戏证据」？
 *   'title' = 标题命中作品线索规则（第一人称自述 / 开发日志 / 试玩发布 / 商店页 / 公布定档…）
 *   'score' = social 打分确认了真实游戏画面或官方一手视频（伪官方二创不算）
 *   null    = 不算（攻略 / 二创 / 无关内容）
 */
export function socialLeadEvidence(
  title: string | null | undefined,
  scoreJson?: string | null
): 'title' | 'score' | null {
  const t = String(title ?? '').trim();
  if (!t) return null;
  // 任何证据都先过硬噪声：攻略 / 二创 / 解说 / 周边 / 动画 / 联动…
  if (leadNoise(t)) return null;
  if (isWorkLead(t)) return 'title';
  if (!scoreJson) return null;
  try {
    const s = JSON.parse(scoreJson) as {
      has_gameplay?: unknown;
      is_official_video?: unknown;
      bucket?: string;
    };
    const fake = isFakeOfficial({
      has_gameplay: s.has_gameplay === true,
      is_official_video: s.is_official_video === true,
      bucket: String(s.bucket ?? ''),
    });
    if (!fake && (s.has_gameplay === true || s.is_official_video === true)) return 'score';
  } catch {
    /* 坏 JSON 当没有证据 */
  }
  return null;
}

function heatText(plays: number): string {
  if (!Number.isFinite(plays) || plays <= 0) return '';
  if (plays >= 10000) return `${(plays / 10000).toFixed(plays >= 100000 ? 0 : 1)} 万播放`;
  return `${Math.round(plays)} 播放`;
}

interface LeadRow {
  key: string;
  platform: string;
  title: string;
  url: string;
  image: string | null;
  published_at: string | null;
  fetched_at: string | null;
  first_captured_at: string | null;
  payload_json: string | null;
  score_json: string | null;
}

/**
 * 把「仅社媒发现」的作品线索桥进主库 items。幂等：同一原链接只插一次。
 * 只读 social_items（不修改它）；不动任何已有 items 行。
 */
export function bridgeSocialLeads(opts: { days?: number; now?: number } = {}): SocialLeadStats {
  const stats: SocialLeadStats = { scanned: 0, inserted: 0, dupUrl: 0, dupTitle: 0, noEvidence: 0, tooOld: 0 };
  const days = Math.max(1, Math.trunc(opts.days ?? 7));
  const nowMs = opts.now ?? Date.now();
  const cutoffMs = nowMs - days * 86_400_000;

  ensureSocialTable();
  ensureLeadSources();

  const rows = q<LeadRow>(
    `SELECT key, platform, title, url, image, published_at, fetched_at, first_captured_at, payload_json, score_json
     FROM social_items WHERE platform IN ('bilibili','youtube')`
  );

  for (const r of rows) {
    stats.scanned++;
    const pubRaw = r.published_at ?? r.first_captured_at ?? r.fetched_at ?? null;
    const pubMs = pubRaw ? Date.parse(pubRaw) : NaN;
    // 与 game 预筛窗口对齐：更早的条目反正进不了队列，不必灌进 items
    if (!Number.isFinite(pubMs) || pubMs < cutoffMs) {
      stats.tooOld++;
      continue;
    }
    const evidence = socialLeadEvidence(r.title, r.score_json);
    if (!evidence) {
      stats.noEvidence++;
      continue;
    }
    const url = String(r.url ?? '').trim();
    const title = String(r.title ?? '').trim();
    if (!url || !title) {
      stats.noEvidence++;
      continue;
    }
    const uk = urlKey(url);
    if (one('SELECT id FROM items WHERE url_key = ?', uk)) {
      stats.dupUrl++;
      continue;
    }

    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(r.payload_json ?? '{}') as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const platform = r.platform as SocialLeadPlatform;
    const src = SOCIAL_LEAD_SOURCES[platform];
    const author = typeof payload.author === 'string' ? payload.author.trim() : '';
    const summary = typeof payload.summary === 'string' ? payload.summary.replace(/\s+/g, ' ').trim() : '';
    const plays = Number(payload.plays ?? 0);
    const prefix = [author ? `UP 主 ${author}` : '', heatText(plays)].filter(Boolean).join(' · ');
    const sum = (prefix ? `${prefix}${summary ? '。' + summary : ''}` : summary).slice(0, 1200) || null;

    const tk = titleKey(title);
    const near = one<{ id: number }>('SELECT id FROM items WHERE title_key = ? LIMIT 1', tk);
    const isDup = near ? 1 : 0;
    if (isDup) stats.dupTitle++;

    const fetched = r.first_captured_at ?? r.fetched_at ?? nowIso();
    const published = r.published_at ?? fetched;
    const heat = plays > 0 ? JSON.stringify({ plays }) : null;

    exec(
      `INSERT OR IGNORE INTO items
       (source_id,url,url_key,title,title_key,summary,image,author,published_at,fetched_at,lang,heat_json,topic_only,is_dup)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,
      src.id,
      url,
      uk,
      title.slice(0, 400),
      tk,
      sum,
      r.image ?? null,
      author || null,
      published,
      fetched,
      platform === 'bilibili' ? 'zh' : 'en',
      heat,
      isDup
    );
    stats.inserted++;
  }

  if (stats.scanned) {
    log(
      `社媒线索桥接：扫 ${stats.scanned}，新增 ${stats.inserted}（同名重复 ${stats.dupTitle}），` +
        `已有链接 ${stats.dupUrl}，无证据 ${stats.noEvidence}，过期 ${stats.tooOld}`
    );
  }
  return stats;
}
