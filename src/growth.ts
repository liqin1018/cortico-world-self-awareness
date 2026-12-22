import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { reviewTopicKey, type ThoughtPool } from './pool.ts';
import { clip } from './time.ts';

export interface GrowthCard {
  id: string;
  kind: string;
  text: string;
  createdAt?: string;
  updatedAt?: string;
  retiredAt?: string;
  status?: string;
  supersedes?: string[];
  done?: boolean;
  src?: { cursor: number; ts: string };
}

type GrowthEdit = { id: string; text: string | null; version: string; cardId?: string; cardText?: string };
type Source = { id: string; ts?: string; text: string };
type Step = Source & { sources?: Source[]; cursor?: number; sourceAt?: string };
type RecordData = {
  id: string; version: string; section: 'fish' | 'owner' | 'shared'; title: string;
  steps: Step[]; next?: string; reviewTopic?: string; reviewId?: string; correction?: string; hidden?: boolean;
};

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function readGrowthEdits(dir: string): GrowthEdit[] {
  const file = join(dir, 'growth-edits.json');
  if (!existsSync(file)) return [];
  const edits: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(edits) || !edits.every((edit) => typeof edit?.id === 'string'
    && typeof edit.version === 'string' && (edit.text === null || typeof edit.text === 'string'))) {
    throw new Error('成长档案的修改记录无法读取');
  }
  return edits;
}

export function saveGrowthEdit(dir: string, edit: GrowthEdit): void {
  const edits = readGrowthEdits(dir).filter(({ id }) => id !== edit.id);
  const file = join(dir, 'growth-edits.json');
  writeFileSync(`${file}.tmp`, `${JSON.stringify([...edits, edit], null, 2)}\n`, 'utf8');
  renameSync(`${file}.tmp`, file);
}

export function growthRecords(cards: GrowthCard[], pool: ThoughtPool, edits: GrowthEdit[]) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const byEdit = new Map(edits.map((edit) => [edit.id, edit]));
  const records: RecordData[] = [];
  for (const card of cards) {
    if (card.status === 'retired' || !['self', 'fact', 'episode', 'promise'].includes(card.kind)) continue;
    const lineage = new Map<string, GrowthCard>();
    const pending: GrowthCard[] = [card];
    while (pending.length) {
      const version = pending.pop()!;
      if (lineage.has(version.id)) continue;
      lineage.set(version.id, version);
      for (const id of Array.isArray(version.supersedes) ? version.supersedes : []) {
        const prior = byId.get(id);
        if (prior?.status === 'retired') pending.push(prior);
      }
    }
    const historical = [...lineage.values()].filter(({ id }) => id !== card.id)
      .sort((left, right) => (right.retiredAt ?? '').localeCompare(left.retiredAt ?? ''));
    const steps = [card, ...historical].map((version) => {
      const revisionAt = version.supersedes?.length && version.status !== 'retired' ? version.updatedAt : undefined;
      return { id: version.id, ts: version.src?.ts ?? revisionAt ?? version.createdAt, text: version.text,
        sourceAt: version.src?.ts, cursor: Number.isSafeInteger(version.src?.cursor) ? version.src!.cursor : undefined };
    });
    const keys = [...lineage.keys()].map((id) => fingerprint(['card', id]));
    const root = [...lineage.values()].filter((version) => !Array.isArray(version.supersedes)
      || !version.supersedes.some((id) => lineage.has(id))).sort((left, right) => left.id.localeCompare(right.id))[0] ?? card;
    const record: RecordData = {
      id: fingerprint(['card', root.id]), version: fingerprint([card.id, card.text]),
      section: card.kind === 'self' ? 'fish' : card.kind === 'fact' ? 'owner' : 'shared',
      title: clip(card.text, 48), steps, ...(card.kind === 'promise' && !card.done ? { next: '还有一项承诺未完成' } : {}),
    };
    record.hidden = keys.some((key) => byEdit.get(key)?.text === null);
    records.push(record);
  }

  const thoughts = new Map(pool.all().map(({ id, ts, text }) => [id, { id, ts, text }]));
  for (const { topic, entries } of pool.reviewTopics()) {
    const latest = entries[entries.length - 1];
    records.push({
      id: fingerprint(['topic', reviewTopicKey(topic)]), version: fingerprint(latest), section: 'fish', title: topic,
      reviewTopic: reviewTopicKey(topic), reviewId: latest.reviewId, next: latest.next,
      steps: [...entries].reverse().map((entry) => ({ id: fingerprint(entry), ts: entry.ts,
        text: entry.text, sources: entry.sources.map((id) => thoughts.get(id)!),
      })),
    });
  }
  for (const record of records) {
    const edit = byEdit.get(record.id);
    record.hidden ||= edit?.text === null;
    if (edit?.text && (record.reviewTopic || edit.version === record.version)) {
      record.correction = edit.text;
      record.next = undefined;
    }
  }
  return records.sort((left, right) => (right.steps[0].ts ?? '').localeCompare(left.steps[0].ts ?? ''));
}
