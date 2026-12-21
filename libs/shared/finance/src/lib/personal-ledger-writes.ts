import { maxSyncBatchBytes, maxSyncBatchWrites } from '@visomi-stack/shared-db';

import { personalLedgerObjectId, type Ledger } from './ledger';
import {
  personalLedgerIndexText,
  splitPersonalLedger,
  type PersonalLedgerBlock,
  type PersonalLedgerLayout,
} from './personal-ledger-codec';

export type PersonalLedgerWrite = {
  objectId: string;
  text: string;
  expectedRevision: number;
  kind?: 'tombstone';
};

const encoder = new TextEncoder();

// Reserve 1 KiB per envelope for its context, nonce and JSON framing.
function envelopeBytes({ text }: PersonalLedgerWrite): number {
  const bytes = encoder.encode(text).length + 4;
  const padded = Math.max(4096, 2 ** Math.ceil(Math.log2(bytes)));

  return Math.ceil(((padded + 16) * 4) / 3) + 1024;
}

function fits(writes: readonly PersonalLedgerWrite[]): boolean {
  return (
    writes.length <= maxSyncBatchWrites &&
    writes.reduce((bytes, write) => bytes + envelopeBytes(write), 0) <= maxSyncBatchBytes
  );
}

function batches(writes: PersonalLedgerWrite[]) {
  const result: PersonalLedgerWrite[][] = [];
  let batch: PersonalLedgerWrite[] = [];
  let bytes = 0;

  for (const write of writes) {
    const next = envelopeBytes(write);

    if (batch.length === maxSyncBatchWrites || bytes + next > maxSyncBatchBytes) {
      result.push(batch);
      batch = [];
      bytes = 0;
    }

    batch.push(write);
    bytes += next;
  }

  if (batch.length) {
    result.push(batch);
  }

  return result;
}

function blockWrite({ reference, text }: PersonalLedgerBlock): PersonalLedgerWrite {
  return { objectId: reference.objectId, text, expectedRevision: reference.revision - 1 };
}

function retirement(previous: PersonalLedgerLayout | undefined, next: PersonalLedgerLayout): PersonalLedgerWrite[] {
  const retained = new Set(next.index.blocks.map(({ objectId }) => objectId));

  return (previous?.index.blocks ?? [])
    .filter(({ objectId }) => !retained.has(objectId))
    .map(({ objectId, revision }) => ({ objectId, text: '', expectedRevision: revision, kind: 'tombstone' }));
}

export function diffPersonalLedger(
  previous: PersonalLedgerLayout | undefined,
  after: Ledger,
  indexRevision: number,
  newId: () => string,
) {
  const next = splitPersonalLedger(after, newId, previous);
  const existing = new Set(previous?.blocks);
  const changed = next.blocks.filter((block) => !existing.has(block));
  const indexWrite = (layout: PersonalLedgerLayout): PersonalLedgerWrite => ({
    objectId: personalLedgerObjectId,
    text: personalLedgerIndexText(layout.index),
    expectedRevision: indexRevision,
  });
  const merged = [...changed.map(blockWrite), indexWrite(next), ...retirement(previous, next)];

  if (fits(merged)) {
    return { stage: [], publish: merged, retire: [] };
  }

  // Copy on write when staging. Until the index commits, all its old block revisions stay readable.
  const staged = new Set(changed);
  const blocks = next.blocks.map((block) => {
    if (!staged.has(block) || block.reference.revision === 1) {
      return block;
    }

    return { ...block, reference: { ...block.reference, objectId: newId(), revision: 1 } };
  });
  const layout = { blocks, index: { ...next.index, blocks: blocks.map(({ reference }) => reference) } };
  const stage = batches(blocks.filter((block) => !existing.has(block)).map(blockWrite));
  const index = indexWrite(layout);
  const retired = retirement(previous, layout);

  if (fits([index, ...retired])) {
    return { stage, publish: [index, ...retired], retire: [] };
  }

  return { stage, publish: [index], retire: batches(retired) };
}
