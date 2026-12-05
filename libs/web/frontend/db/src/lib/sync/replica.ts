import {
  CryptoContractError,
  dataAad,
  scopeTuple,
  serializeDataEnvelope,
  syncCheckpointMessage,
  syncPageSchema,
  syncWriteSchema,
  type CryptoScope,
  type DataEnvelope,
  type KeyDomain,
  type SyncEvent,
  type SyncHead,
  type SyncPage,
} from '@visomi-stack/shared-db';

import { encodeBytes } from '../crypto/cipher';

export type ReplicaPin = SyncHead & { generation: number; epoch: number };
export type PendingWrite = ReturnType<typeof syncWriteSchema.parse>;
export type ReplicaStorage = {
  pin: (id: string) => Promise<ReplicaPin>;
  commit: (id: string, expected: ReplicaPin, next: ReplicaPin, events: readonly SyncEvent[]) => Promise<void>;
  unit: (id: string, objectId: string) => Promise<DataEnvelope | undefined>;
  enqueue: (id: string, value: PendingWrite, current?: () => void, replaceDraft?: string) => Promise<void>;
  pending: (id: string) => Promise<PendingWrite | undefined>;
  /** Storage with editable drafts must freeze a write before returning it for transport. */
  claimPending?: (id: string) => Promise<PendingWrite | undefined>;
  /** Delete only after commit observed the exact pending envelope in authenticated history. */
  acknowledged: (id: string, operationId: string) => Promise<void>;
  /** Explicit domain/user decision: replace or discard this exact operation. Retry logic never calls this. */
  resolve: (id: string, operationId: string, replacement: PendingWrite | null) => Promise<void>;
};
export type ReplicaTransport = {
  pull: (head: SyncHead, signal: AbortSignal) => Promise<unknown>;
  push: (value: PendingWrite, signal: AbortSignal) => Promise<unknown>;
};

/** One stream per instance. Domain merge/rebase is explicit; conflicts preserve the encrypted outbox. */
export class SyncReplica {
  private readonly store: ReplicaStorage;
  private readonly transport: ReplicaTransport;
  private readonly crypto: Crypto;
  private readonly authenticate: (envelope: DataEnvelope) => Promise<void>;
  private readonly minimumEpoch: number;

  private epoch = 0;
  private controller = new AbortController();

  constructor(
    private readonly id: string,
    private readonly key: KeyDomain,
    private readonly target: CryptoScope,
    options: {
      store: ReplicaStorage;
      transport: ReplicaTransport;
      crypto: Crypto;
      authenticate: (envelope: DataEnvelope) => Promise<void>;
      minimumEpoch?: number;
    },
  ) {
    this.store = options.store;
    this.transport = options.transport;
    this.crypto = options.crypto;
    this.authenticate = options.authenticate;
    this.minimumEpoch = options.minimumEpoch ?? 1;
  }

  async pull(complete = false): Promise<SyncPage> {
    const epoch = this.epoch;
    const signal = this.controller.signal;
    const pin = await this.store.pin(this.id);
    let next = pin;
    let first: SyncPage | undefined;
    let page: SyncPage;
    let bytes = 0;
    const events: SyncEvent[] = [];

    do {
      const verified = await this.verifyPage(next, epoch, signal);

      page = verified.page;
      next = verified.next;

      if (
        first &&
        (first.generation !== page.generation ||
          first.epoch !== page.epoch ||
          first.phase !== page.phase ||
          first.head.cursor !== page.head.cursor ||
          first.head.checkpoint !== page.head.checkpoint)
      ) {
        throw new CryptoContractError('context-mismatch');
      }

      first ??= page;
      for (const event of page.events) {
        if (!complete) {
          events.push(event);

          continue;
        }

        bytes += serializeDataEnvelope(event.envelope).length;

        if (bytes > 67_108_864) {
          throw new CryptoContractError('quota-exceeded');
        }

        events.push(event);
      }
    } while (complete && page.more);

    this.current(epoch);

    await this.store.commit(this.id, pin, next, events);

    this.current(epoch);

    return page;
  }

  async enqueue(input: PendingWrite, current?: () => void, replaceDraft?: string): Promise<void> {
    const value = syncWriteSchema.safeParse(input);

    if (!value.success) {
      throw new CryptoContractError('malformed');
    }

    const expected = {
      ...value.data.envelope.context,
      key: { ...this.key, generation: value.data.envelope.context.key.generation },
      target: this.target,
    };

    if (dataAad(expected) !== dataAad(value.data.envelope.context)) {
      throw new CryptoContractError('context-mismatch');
    }

    await this.store.enqueue(this.id, value.data, current, replaceDraft);
  }

  async flush(complete = false): Promise<void> {
    const epoch = this.epoch;
    const pending = await (this.store.claimPending?.(this.id) ?? this.store.pending(this.id));

    this.current(epoch);

    if (!pending) {
      return;
    }

    // Ack loss retries identical bytes. Conflicts/offline/rotation leave the outbox intact for explicit client rebase.
    await this.transport.push(pending, this.controller.signal);

    this.current(epoch);
    // Pull and authenticate committed history before dropping the only pending copy.
    let page: SyncPage;

    do {
      const result = await this.pull(complete);

      page = result;
    } while (page.more);
    this.current(epoch);

    await this.store.acknowledged(this.id, pending.operationId);

    this.current(epoch);
  }

  async resolve(operationId: string, replacement: PendingWrite | null): Promise<void> {
    if (replacement) {
      const value = syncWriteSchema.safeParse(replacement);

      if (!value.success) {
        throw new CryptoContractError('malformed');
      }

      const expected = {
        ...value.data.envelope.context,
        key: { ...this.key, generation: value.data.envelope.context.key.generation },
        target: this.target,
      };

      if (dataAad(expected) !== dataAad(value.data.envelope.context)) {
        throw new CryptoContractError('context-mismatch');
      }

      await this.store.resolve(this.id, operationId, value.data);
    } else {
      await this.store.resolve(this.id, operationId, null);
    }
  }

  stop(): void {
    this.epoch++;
    this.controller.abort();
    this.controller = new AbortController();
  }

  private async verifyPage(pin: ReplicaPin, epoch: number, signal: AbortSignal) {
    this.current(epoch);
    const raw = await this.transport.pull({ cursor: pin.cursor, checkpoint: pin.checkpoint }, signal);

    this.current(epoch);
    const result = syncPageSchema.safeParse(raw);

    if (!result.success) {
      throw new CryptoContractError('malformed');
    }

    const page = result.data;

    if (
      page.generation < Math.max(pin.generation, this.key.generation) ||
      page.epoch < Math.max(pin.epoch, this.minimumEpoch) ||
      page.head.cursor < pin.cursor
    ) {
      throw new CryptoContractError('context-mismatch');
    }

    let cursor = pin.cursor;
    let checkpoint = pin.checkpoint;

    for (const event of page.events) {
      if (
        event.cursor !== cursor + 1 ||
        event.previousCheckpoint !== checkpoint ||
        event.envelope.context.previousCheckpoint !== checkpoint ||
        event.envelope.context.key.generation > page.generation
      ) {
        throw new CryptoContractError('context-mismatch');
      }

      const expected = {
        ...event.envelope.context,
        key: { ...this.key, generation: event.envelope.context.key.generation },
        target: this.target,
      };

      if (dataAad(expected) !== dataAad(event.envelope.context)) {
        throw new CryptoContractError('context-mismatch');
      }

      const digest = await this.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(syncCheckpointMessage(event.cursor, checkpoint, event.envelope)),
      );

      if (encodeBytes(new Uint8Array(digest)) !== event.checkpoint) {
        throw new CryptoContractError('integrity-failure');
      }

      // The callback must authenticate AEAD under the expected generation and clear any transient plaintext.
      await this.authenticate(event.envelope);

      this.current(epoch);
      cursor = event.cursor;
      checkpoint = event.checkpoint;
    }

    requirePageComplete(page, cursor, checkpoint);

    return { page, next: { cursor, checkpoint, generation: page.generation, epoch: page.epoch } };
  }

  private current(epoch: number) {
    if (epoch !== this.epoch) {
      throw new CryptoContractError('context-mismatch');
    }
  }
}

function requirePageComplete(page: SyncPage, cursor: number, checkpoint: SyncHead['checkpoint']): void {
  if (
    cursor > page.head.cursor ||
    page.more !== cursor < page.head.cursor ||
    (!page.more && checkpoint !== page.head.checkpoint) ||
    (page.more && page.events.length === 0)
  ) {
    throw new CryptoContractError('context-mismatch');
  }
}

export const replicaId = (ownerId: string, key: Omit<KeyDomain, 'generation'>, target: CryptoScope) =>
  JSON.stringify([ownerId, key.product, key.domain, scopeTuple(key.scope), scopeTuple(target)]);
