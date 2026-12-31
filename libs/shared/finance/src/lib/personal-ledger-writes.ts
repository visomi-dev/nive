import {
  isAssistantJobKeyRecord,
  maxSyncBatchBytes,
  maxSyncBatchWrites,
  VaultError,
  type DataEnvelope,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';

import { personalLedgerObjectId, type Ledger } from './ledger';
import {
  personalLedgerIndexText,
  parsePersonalLedgerIndex,
  splitPersonalLedger,
  type PersonalLedgerBlock,
  type PersonalLedgerIndex,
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

export function fitsLedgerWriteBatch(writes: readonly PersonalLedgerWrite[]): boolean {
  return (
    writes.length <= maxSyncBatchWrites &&
    writes.reduce((bytes, write) => bytes + envelopeBytes(write), 0) <= maxSyncBatchBytes
  );
}

export function packLedgerWriteBatches(writes: PersonalLedgerWrite[]) {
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

export function ledgerWriteCapacity({
  stage,
  publish,
  retire,
}: {
  stage: readonly PersonalLedgerWrite[][];
  publish: readonly PersonalLedgerWrite[];
  retire: readonly PersonalLedgerWrite[][];
}) {
  return [...stage.flat(), ...publish, ...retire.flat()].reduce(
    ({ count, bytes }, write) => ({
      count: count + Number(write.expectedRevision === 0),
      bytes: bytes + envelopeBytes(write),
    }),
    { count: 0, bytes: 0 },
  );
}

function blockWrite({ reference, text }: Pick<PersonalLedgerBlock, 'reference' | 'text'>): PersonalLedgerWrite {
  return { objectId: reference.objectId, text, expectedRevision: reference.revision - 1 };
}

function retirement(previous: PersonalLedgerLayout | undefined, next: PersonalLedgerIndex): PersonalLedgerWrite[] {
  const retained = new Set(next.blocks.map(({ objectId }) => objectId));

  return (previous?.index.blocks ?? [])
    .filter(({ objectId }) => !retained.has(objectId))
    .map(({ objectId, revision }) => ({ objectId, text: '', expectedRevision: revision, kind: 'tombstone' }));
}

export async function reuseStagedPersonalLedgerBlocks(
  plan: ReturnType<typeof diffPersonalLedger>,
  units: readonly SyncStateUnit[],
  previous: PersonalLedgerLayout | undefined,
  open: (envelope: DataEnvelope) => Promise<string>,
): Promise<ReturnType<typeof diffPersonalLedger>> {
  if (!plan.stage.length) {
    return plan;
  }

  const [publish, ...retired] = plan.publish;
  const index = parsePersonalLedgerIndex(publish.text);
  const indexRevision = units.find(({ objectId }) => objectId === personalLedgerObjectId)?.revision ?? 0;

  if (indexRevision !== publish.expectedRevision) {
    throw new VaultError('revision-conflict');
  }

  const writes = plan.stage.flat();
  const unmatched = new Map(writes.map((write) => [write.text, write]));
  const active = new Set(previous?.index.blocks.map(({ objectId }) => objectId));
  const reused = new Map<string, Pick<SyncStateUnit, 'objectId' | 'revision'>>();

  // An identical, unreferenced block already paid for its live unit and history.
  for (const { objectId, envelope, revision } of units) {
    if (
      !envelope ||
      isAssistantJobKeyRecord(envelope.context) ||
      objectId === personalLedgerObjectId ||
      active.has(objectId)
    ) {
      continue;
    }

    const text = await open(envelope);
    const write = unmatched.get(text);

    if (write) {
      reused.set(write.objectId, { objectId, revision });
      unmatched.delete(text);

      if (!unmatched.size) {
        break;
      }
    }
  }

  if (!reused.size) {
    return plan;
  }

  const blocks = index.blocks.map((block) => ({ ...block, ...reused.get(block.objectId) }));

  return {
    stage: packLedgerWriteBatches(writes.filter(({ objectId }) => !reused.has(objectId))),
    publish: [{ ...publish, text: personalLedgerIndexText({ ...index, blocks }) }, ...retired],
    retire: plan.retire,
  };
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
  const indexWrite = (index: PersonalLedgerIndex): PersonalLedgerWrite => ({
    objectId: personalLedgerObjectId,
    text: personalLedgerIndexText(index),
    expectedRevision: indexRevision,
  });
  const merged = [...changed.map(blockWrite), indexWrite(next.index), ...retirement(previous, next.index)];

  if (fitsLedgerWriteBatch(merged)) {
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
  const index = { ...next.index, blocks: blocks.map(({ reference }) => reference) };
  const stage = packLedgerWriteBatches(
    blocks.filter((_, position) => staged.has(next.blocks[position])).map(blockWrite),
  );
  const publish = indexWrite(index);
  const retired = retirement(previous, index);

  if (fitsLedgerWriteBatch([publish, ...retired])) {
    return { stage, publish: [publish, ...retired], retire: [] };
  }

  return { stage, publish: [publish], retire: packLedgerWriteBatches(retired) };
}

export { ledgerWriteCapacity as personalLedgerWriteCapacity };
