import { fitsLedgerWriteBatch, packLedgerWriteBatches, type PersonalLedgerWrite } from '@nive/finance';
import { VaultError, type DataEnvelope, type SyncStateUnit } from '@visomi-stack/shared-db';

import { householdLedgerObjectId } from './household-access';
import { householdIndexText, splitHouseholdLedger, type HouseholdLedgerLayout } from './household-ledger-codec';
import { checkHouseholdEntryLimit, type HouseholdLedger } from './household-ledger';

type Write = PersonalLedgerWrite;
type Plan = {
  index: HouseholdLedgerLayout['index'];
  stage: Write[][];
  publish: Write[];
  retire: Write[][];
};

export function diffHouseholdLedger(
  previous: HouseholdLedgerLayout | undefined,
  after: HouseholdLedger,
  indexRevision: number,
  newId: () => string,
): Plan {
  checkHouseholdEntryLimit(after);

  const { index, units } = splitHouseholdLedger(after, newId, previous);
  const unchanged = new Set(previous?.units);
  const changed = units.filter((unit) => !unchanged.has(unit));
  const write = ({ objectId, revision, text }: (typeof units)[number]): Write => ({
    objectId,
    expectedRevision: revision - 1,
    text,
  });
  const root = (value: typeof index): Write => ({
    objectId: householdLedgerObjectId,
    expectedRevision: indexRevision,
    text: householdIndexText(value),
  });
  const retirement = (value: typeof index): Write[] => {
    const retained = new Set(value.blocks.map(({ objectId }) => objectId));

    return (previous?.index.blocks ?? []).flatMap(({ objectId, revision }) =>
      retained.has(objectId) ? [] : [{ objectId, expectedRevision: revision, text: '', kind: 'tombstone' }],
    );
  };
  const publish = [...changed.map(write), ...retirement(index), root(index)];

  if (fitsLedgerWriteBatch(publish)) {
    return { index, stage: [], publish, retire: [] };
  }

  // Keep every revision referenced by the old index readable while staging.
  const copies = new Map(
    changed.map((unit) => [unit.objectId, unit.revision === 1 ? unit : { ...unit, objectId: newId(), revision: 1 }]),
  );
  const staged = {
    ...index,
    blocks: index.blocks.map((block) => {
      const copy = copies.get(block.objectId);

      return copy ? { ...block, objectId: copy.objectId, revision: copy.revision } : block;
    }),
  };
  const stage = packLedgerWriteBatches([...copies.values()].map(write));
  const retired = retirement(staged);
  const indexWrite = root(staged);

  return fitsLedgerWriteBatch([...retired, indexWrite])
    ? { index: staged, stage, publish: [...retired, indexWrite], retire: [] }
    : { index: staged, stage, publish: [indexWrite], retire: packLedgerWriteBatches(retired) };
}

export async function reuseStagedHouseholdBlocks(
  plan: Plan,
  units: readonly SyncStateUnit[],
  previous: HouseholdLedgerLayout | undefined,
  open: (envelope: DataEnvelope) => Promise<string>,
): Promise<Plan> {
  const root = plan.publish.at(-1)!;
  const indexRevision = units.find(({ objectId }) => objectId === householdLedgerObjectId)?.revision ?? 0;

  if (indexRevision !== root.expectedRevision) {
    throw new VaultError('revision-conflict');
  }

  const writes = plan.stage.flat();
  const unmatched = new Map(writes.map((write) => [write.text, write.objectId]));
  const active = new Set(previous?.index.blocks.map(({ objectId }) => objectId));
  const reused = new Map<string, Pick<SyncStateUnit, 'objectId' | 'revision'>>();

  for (const { objectId, envelope, revision } of units) {
    if (!unmatched.size) {
      break;
    }

    if (envelope?.context.kind !== 'record' || objectId === householdLedgerObjectId || active.has(objectId)) {
      continue;
    }

    const text = await open(envelope);
    const match = unmatched.get(text);

    if (match) {
      reused.set(match, { objectId, revision });
      unmatched.delete(text);
    }
  }

  if (!reused.size) {
    return plan;
  }

  const index = {
    ...plan.index,
    blocks: plan.index.blocks.map((block) => ({ ...block, ...reused.get(block.objectId) })),
  };

  return {
    index,
    stage: packLedgerWriteBatches(writes.filter(({ objectId }) => !reused.has(objectId))),
    publish: [...plan.publish.slice(0, -1), { ...root, text: householdIndexText(index) }],
    retire: plan.retire,
  };
}
