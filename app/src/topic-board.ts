import type { BoardEntry } from './pipeline.ts';
import { voiceNeedsFix } from './score.ts';

export const TOPIC_DAYS = [1, 3, 7, 14] as const;

type Topic = Pick<BoardEntry, 'item_id' | 'title' | 'verdict' | 'angle'> & { pass: boolean };

/** 清洗读本轮榜单，运行摘要读实际导出。两边按稿件去重，先处理默认可见的过线稿。 */
export function auditTopicVoice(readWindow: (days: number) => Topic[]) {
  const unique = new Map<number, Topic>();
  for (const days of TOPIC_DAYS) {
    for (const row of readWindow(days)) unique.set(row.item_id, row);
  }
  const pending = [...unique.values()]
    .filter((e) => voiceNeedsFix(e.verdict, e.angle ?? ''))
    .sort((a, b) => Number(b.pass) - Number(a.pass));
  return { checked: unique.size, pending };
}
