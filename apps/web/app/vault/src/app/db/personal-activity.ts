import { HttpErrorResponse } from '@angular/common/http';
import {
  emptyLedger,
  joinPersonalLedger,
  LedgerBlockRevisionConflict,
  loadPersonalLedgerBlocks,
  parsePersonalLedgerIndex,
  personalLedgerObjectId,
  type Ledger,
  type Currency,
  type MovementInput,
} from '@nive/finance';
import {
  isAssistantJobKeyRecord,
  maxSyncBatchWrites,
  syncActivityBody,
  syncActivityPageSchema,
  VaultError,
  verifySyncPage,
  verifySyncPublish,
  type DataEnvelope,
  type SyncActivityEvent,
  type SyncActivityPage,
  type SyncHead,
  type SyncPin,
  type SyncPublishProof,
} from '@visomi-stack/shared-db';
import { membershipCrypto } from '@visomi-stack/web-frontend-db';

import { retryVaultRequest } from '../shared/db/vault-retry';

import { ledgerEntryDifferences } from './kept-ledger-changes';
import type { CheckedMembership } from './example-membership';
import { sendSyncRequest, signedSyncAction, type TransportOptions } from './vault-transport';

export type ActivityDevice = 'unnamed' | 'unlinked';
type Movement = Ledger['movements'][number];
type MovementFacts = Pick<Movement, 'movement' | 'category' | 'revision' | 'voided'>;
type MovementActivity = {
  kind: MovementInput['kind'];
  note?: string;
  amountMinor: string;
  currency: Currency;
};
export type ActivityAction = { kind: 'saved' } | { kind: 'added' | 'edited' | 'voided'; movement: MovementActivity };
type Save = { cursor: number; time: string; device: ActivityDevice; action: ActivityAction };
type Changes = { added: Movement[]; edited: Movement[]; voided: Movement[]; changed: boolean };

export type PersonalActivity = {
  saves: Save[];
  authors: ReadonlyMap<string, ActivityDevice>;
  earlierUnavailable: boolean;
};

export function activityMovementKey(id: string, { movement, revision, category, voided }: MovementFacts): string {
  return JSON.stringify([id, revision ?? 0, movement, category ?? null, voided === true]);
}

type ActivityReader = {
  read: (after: number | null) => Promise<SyncActivityPage>;
  open: (envelope: DataEnvelope) => Promise<string>;
  crypto: Crypto;
  signal: AbortSignal;
};

export type ActivityCheckpoint = {
  activity: PersonalActivity;
  floor: SyncHead;
  pin: SyncPin;
  projection: ActivityProjection;
};

export async function readSyncActivityPage(
  options: TransportOptions,
  request: Parameters<typeof syncActivityBody>[0],
  signal: AbortSignal,
) {
  return retryVaultRequest(async () => {
    signal.throwIfAborted();

    const registry = options.registry();

    if (!registry) {
      throw new VaultError('device-approval-required');
    }

    const authorization = await signedSyncAction(options, registry, (csrf) => syncActivityBody(request, csrf), signal);
    const result = await sendSyncRequest(options, 'activity', { ...request, authorization }, signal);

    return syncActivityPageSchema.parse(result);
  }, signal);
}

export async function readPersonalActivity(
  through: SyncHead,
  { registry, verified }: CheckedMembership,
  { read, open, crypto, signal }: ActivityReader,
  previous?: ActivityCheckpoint,
): Promise<ActivityCheckpoint> {
  signal.throwIfAborted();

  const verifier = membershipCrypto(crypto);
  const digest: typeof verifier.digest = (message) => {
    signal.throwIfAborted();

    return verifier.digest(message);
  };
  const decrypt: typeof open = async (envelope) => {
    signal.throwIfAborted();

    const text = await open(envelope);

    signal.throwIfAborted();

    return text;
  };
  const { key, epoch } = registry;
  const { response: first, resume } = await startActivityRead(read, epoch, key.generation, previous);
  const floor = first.floor;

  signal.throwIfAborted();

  if (resume && !first.events?.length && sameHead(resume.pin, through)) {
    return resume;
  }

  // Build privately until the complete page chain matches the known replica head.
  const projection = new ActivityProjection(resume?.projection);
  const author = async (proof: SyncPublishProof, batch: SyncActivityEvent[]): Promise<ActivityDevice | null> => {
    signal.throwIfAborted();

    const valid = await verifySyncPublish(proof, batch, verified, { ...verifier, digest });

    if (!valid) {
      return null;
    }

    const device = registry.devices.find(({ id }) => id === proof.deviceId);

    return device && !device.revokedAt ? 'unnamed' : 'unlinked';
  };
  let response = first;
  let pin = resume?.pin ?? { ...floor, generation: key.generation, epoch };

  for (;;) {
    if (!sameHead(response.floor, floor)) {
      throw new VaultError('revision-conflict');
    }

    const events = response.events ?? [];
    const next = await verifyActivityPage(events, through, pin, registry, digest);

    for (const event of events) {
      signal.throwIfAborted();

      await projection.apply(event, decrypt, author);
    }

    if (next.cursor === through.cursor) {
      signal.throwIfAborted();

      return { activity: projection.result(floor.cursor > 0), floor, pin: next, projection };
    }

    signal.throwIfAborted();

    const page = await read(next.cursor);

    response = page;
    pin = next;
  }
}

async function verifyActivityPage(
  events: SyncActivityEvent[],
  through: SyncHead,
  pin: SyncPin,
  { key, epoch, phase }: CheckedMembership['registry'],
  digest: Parameters<typeof verifySyncPage>[1]['digest'],
) {
  const { next } = await verifySyncPage(
    {
      protocol: 2,
      generation: key.generation,
      epoch,
      phase,
      events: events.map(({ proof: _proof, committedAt: _time, ...event }) => event),
      head: through,
      more: (events.at(-1)?.cursor ?? pin.cursor) < through.cursor,
    },
    {
      pin,
      key,
      target: key.scope,
      minimumEpoch: epoch,
      digest,
      // The complete chain must match the replica pin before any result is returned.
      // The projection authenticates the envelopes it opens for financial details.
      authenticate: () => Promise.resolve(),
    },
  );

  return next;
}

async function startActivityRead(
  read: ActivityReader['read'],
  epoch: number,
  generation: number,
  previous?: ActivityCheckpoint,
) {
  if (previous?.pin.epoch === epoch && previous.pin.generation === generation) {
    try {
      const response = await read(previous.pin.cursor);

      if (sameHead(response.floor, previous.floor)) {
        return { response, resume: previous };
      }
    } catch (error) {
      if (
        !(error instanceof HttpErrorResponse) ||
        error.status !== 409 ||
        error.error?.error !== 'sync_checkpoint_conflict'
      ) {
        throw error;
      }
    }
  }

  const response = await read(null);

  return { response, resume: undefined };
}

function sameHead(left: SyncHead, right: SyncHead): boolean {
  return left.cursor === right.cursor && left.checkpoint === right.checkpoint;
}

class ActivityProjection {
  private readonly blocks = new Map<string, DataEnvelope>();
  private readonly opened: WeakMap<DataEnvelope, string>;
  private readonly batch: SyncActivityEvent[] = [];
  private readonly publishes = new Map<number, Changes | null>();
  private readonly saves: Save[] = [];
  private readonly authors = new Map<string, ActivityDevice>();

  private previous: Ledger | null = null;
  private unproven = 0;
  private incomplete = false;

  constructor(source?: ActivityProjection) {
    this.opened = source?.opened ?? new WeakMap();

    if (!source) {
      return;
    }

    this.blocks = new Map(source.blocks);
    this.batch = [...source.batch];
    this.publishes = new Map(source.publishes);
    this.saves = [...source.saves];
    this.authors = new Map(source.authors);
    this.previous = source.previous;
    this.unproven = source.unproven;
    this.incomplete = source.incomplete;
  }

  async apply(
    event: SyncActivityEvent,
    open: ActivityReader['open'],
    verify: (proof: SyncPublishProof, batch: SyncActivityEvent[]) => Promise<ActivityDevice | null>,
  ): Promise<void> {
    await this.advance(event, open);

    if (!event.proof) {
      return;
    }

    const batch = this.batch.slice(-event.proof.count);
    const device = await verify(event.proof, batch);

    if (device) {
      this.accept(event, batch, device);
    }
  }

  result(earlierUnavailable: boolean): PersonalActivity {
    return {
      saves: [...this.saves].reverse(),
      authors: this.authors,
      earlierUnavailable: earlierUnavailable || this.unproven > 0 || this.incomplete,
    };
  }

  private async advance(event: SyncActivityEvent, open: ActivityReader['open']): Promise<void> {
    this.batch.push(event);

    if (this.batch.length > maxSyncBatchWrites) {
      this.publishes.delete(this.batch.shift()!.cursor);
    }

    if (isAssistantJobKeyRecord(event.envelope.context)) {
      return;
    }

    const { objectId, revision, kind } = event.envelope.context;

    if (objectId === personalLedgerObjectId) {
      const ledger = await this.ledger(event.envelope, open);
      const before = revision === 1 ? emptyLedger() : this.previous;

      this.previous = ledger;
      this.publishes.set(event.cursor, ledger && before ? diffPublish(before, ledger) : null);
      this.unproven++;
    } else if (kind === 'tombstone') {
      this.blocks.delete(objectId);
    } else {
      this.blocks.set(objectId, event.envelope);
    }
  }

  private accept(event: SyncActivityEvent, batch: readonly SyncActivityEvent[], device: ActivityDevice): void {
    const publish = batch.find(({ cursor }) => this.publishes.has(cursor));

    if (!publish) {
      return;
    }

    const changes = this.publishes.get(publish.cursor);

    this.publishes.delete(publish.cursor);
    this.unproven--;

    if (!event.proof?.localAgent || publish.envelope.context.kind !== 'record' || changes?.changed === false) {
      return;
    }

    const action = changes && this.previous ? activityAction(changes, this.previous) : { kind: 'saved' as const };

    this.saves.push({ cursor: event.cursor, time: event.committedAt, device, action });

    if (!changes) {
      this.incomplete = true;

      return;
    }

    for (const entry of [...changes.added, ...changes.edited, ...changes.voided]) {
      this.authors.set(activityMovementKey(entry.id, entry), device);
    }
  }

  private async ledger(envelope: DataEnvelope, open: ActivityReader['open']): Promise<Ledger | null> {
    if (envelope.context.kind === 'tombstone') {
      return null;
    }

    try {
      const text = await open(envelope);
      const index = parsePersonalLedgerIndex(text);

      const layout = await loadPersonalLedgerBlocks(index, async (id, revision) => {
        const block = this.blocks.get(id);

        if (block?.context.revision !== revision) {
          throw new LedgerBlockRevisionConflict();
        }

        let blockText = this.opened.get(block);

        if (blockText === undefined) {
          const opened = await open(block);

          this.opened.set(block, opened);
          blockText = opened;
        }

        return { text: blockText, revision };
      });

      return joinPersonalLedger(index, layout.blocks);
    } catch {
      return null;
    }
  }
}

function diffPublish(before: Ledger, after: Ledger): Changes {
  const changes: Changes = {
    added: [],
    edited: [],
    voided: [],
    changed: JSON.stringify(publishedData(before)) !== JSON.stringify(publishedData(after)),
  };

  const entries = ledgerEntryDifferences(
    before.movements,
    after.movements,
    (a, b) => activityMovementKey(a.id, a) === activityMovementKey(b.id, b),
  );

  for (const { before: previous, after: entry } of entries) {
    if (!entry) {
      continue;
    }

    if (!previous) {
      changes.added.push(entry);
    } else if (entry.voided && !previous.voided) {
      changes.voided.push(entry);
    } else {
      changes.edited.push(entry);
    }
  }

  return changes;
}

function publishedData({
  version: _version,
  imports: _imports,
  history: _history,
  bootstrapDigest: _digest,
  ...data
}: Ledger) {
  return data;
}

function activityAction({ added, edited, voided }: Changes, ledger: Ledger): ActivityAction {
  if (added.length + edited.length + voided.length !== 1) {
    return { kind: 'saved' };
  }

  const { movement } = added[0] ?? edited[0] ?? voided[0];
  const currency = ledger.accounts.find(({ id }) => id === movement.accountId)?.currency;

  if (!currency) {
    return { kind: 'saved' };
  }

  let kind: 'voided' | 'added' | 'edited' = 'voided';

  if (added.length) {
    kind = 'added';
  } else if (edited.length) {
    kind = 'edited';
  }

  return {
    kind,
    movement: { kind: movement.kind, note: movement.note, amountMinor: movement.amountMinor, currency },
  };
}
