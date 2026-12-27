import {
  CryptoContractError,
  dataAad,
  scopeTuple,
  serializeDataEnvelope,
  syncStateDigest,
  syncCheckpointMessage,
  syncPendingWriteSchema,
  syncWriteMembers,
  verifySyncRecovery,
  verifySyncPage,
  VaultError,
  type CryptoScope,
  type DataEnvelope,
  type KeyDomain,
  type MembershipCrypto,
  type SyncCapacity,
  type SyncCheckpointDigest,
  type SyncEvent,
  type SyncHead,
  type SyncPage,
  type SyncPin,
  type SyncStateMembership,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';

export type ReplicaPin = SyncPin;
export type PendingWrite = ReturnType<typeof syncPendingWriteSchema.parse>;
export type ReplicaStorage = {
  pin: (id: string) => Promise<ReplicaPin>;
  commit: (
    id: string,
    expected: ReplicaPin,
    next: ReplicaPin,
    events: readonly SyncEvent[],
    replacement?: { units: readonly SyncStateUnit[]; signal: AbortSignal },
  ) => Promise<void>;
  snapshot?: (id: string, expected: ReplicaPin) => Promise<SyncStateUnit[]>;
  unit: (id: string, objectId: string) => Promise<DataEnvelope | undefined>;
  revision: (id: string, objectId: string) => Promise<number>;
  enqueue: (
    id: string,
    value: PendingWrite,
    expected?: ReplicaPin,
    options?: { current?: () => void; replaceDraft?: string; localDraftId?: string },
  ) => Promise<void>;
  pending: (id: string) => Promise<PendingWrite | undefined>;
  /** Storage with editable drafts must freeze a write before returning it for transport. */
  claimPending?: (id: string) => Promise<PendingWrite | undefined>;
  requiresRebase: (id: string, operationId: string) => Promise<boolean>;
  /** Delete only after commit observed the exact pending envelopes in authenticated history. */
  acknowledged: (id: string, operationId: string) => Promise<void>;
  /** Explicit domain/user decision: replace or discard this exact operation. Retry logic never calls this. */
  resolve: (id: string, operationId: string, replacement: PendingWrite | null, automatic?: boolean) => Promise<void>;
};
export type ReplicaTransport = {
  pull: (head: SyncHead, signal: AbortSignal, capacity?: SyncCapacity) => Promise<unknown>;
  push: (value: PendingWrite, signal: AbortSignal) => Promise<unknown>;
};
export type ReplicaStateCheck = (unit: (objectId: string) => Promise<DataEnvelope | undefined>) => Promise<void>;

type ReplicaCheckpoints = {
  crypto: MembershipCrypto;
  membership: () => SyncStateMembership | undefined;
  deviceId: string;
  publish: (head: SyncHead, stateDigest: string, signal: AbortSignal) => Promise<void>;
};

/** One stream per instance. Domain merge/rebase is explicit; conflicts preserve the encrypted outbox. */
export class SyncReplica {
  private readonly store: ReplicaStorage;
  private readonly transport: ReplicaTransport;
  private readonly digest: SyncCheckpointDigest;
  private readonly authenticate: (envelope: DataEnvelope) => Promise<void>;
  private readonly verifyState?: ReplicaStateCheck;
  private readonly minimumEpoch: number;
  private readonly reconcileWriter?: (accepted: number) => Promise<void>;
  private readonly checkpoints?: ReplicaCheckpoints;

  private epoch = 0;
  private controller = new AbortController();
  private writerPin?: ReplicaPin;
  private writerReconciled = false;
  private protocol?: SyncPage['protocol'];

  constructor(
    private readonly id: string,
    private readonly key: KeyDomain,
    private readonly target: CryptoScope,
    options: {
      store: ReplicaStorage;
      transport: ReplicaTransport;
      digest: SyncCheckpointDigest;
      authenticate: (envelope: DataEnvelope) => Promise<void>;
      verifyState?: ReplicaStateCheck;
      minimumEpoch?: number;
      reconcileWriter?: (accepted: number) => Promise<void>;
      checkpoints?: ReplicaCheckpoints;
    },
  ) {
    this.store = options.store;
    this.transport = options.transport;
    this.digest = options.digest;
    this.authenticate = options.authenticate;
    this.verifyState = options.verifyState;
    this.minimumEpoch = options.minimumEpoch ?? 1;
    this.reconcileWriter = options.reconcileWriter;
    this.checkpoints = options.checkpoints;
  }

  async pull(complete = false): Promise<SyncPage> {
    const epoch = this.epoch;
    const signal = this.controller.signal;
    const pin = await this.store.pin(this.id);
    const { raw, base, replacement } = await this.pullStart(pin, epoch, signal);
    const { page, next, events } = await this.verifyPages(
      raw,
      base,
      complete || Boolean(this.verifyState),
      epoch,
      signal,
    );

    if (replacement && (page.generation !== base.generation || page.epoch !== base.epoch)) {
      throw new CryptoContractError('context-mismatch');
    }

    if (this.verifyState) {
      await this.verifyCandidate(this.verifyState, events, replacement?.units);
    }

    this.current(epoch);

    if (replacement) {
      await this.store.commit(this.id, pin, next, events, replacement);
    } else {
      await this.store.commit(this.id, pin, next, events);
    }

    this.current(epoch);

    await this.reconcileAtHead(page, next, epoch);

    this.protocol = page.protocol;

    const checkpoints = this.checkpoints;

    if (
      page.checkpointRequested &&
      !page.more &&
      checkpoints &&
      page.phase === 'ready' &&
      page.generation === this.key.generation
    ) {
      await this.publishCheckpoint(checkpoints, next, epoch, signal);
    }

    this.current(epoch);

    return page;
  }

  async checkWriteCapacity(capacity: SyncCapacity): Promise<number> {
    const pin = await this.requireWriter();
    const { cursor, checkpoint } = pin;

    this.requireWriteProtocol(2);

    await this.transport.pull({ cursor, checkpoint }, this.controller.signal, capacity);

    await this.requireWriter(pin);

    return cursor;
  }

  async requireWriter(expected?: ReplicaPin): Promise<ReplicaPin> {
    const epoch = this.epoch;
    const pin = await this.store.pin(this.id);

    this.current(epoch);

    const headChanged = expected !== undefined && !samePin(expected, pin);
    const reconciled = this.writerReconciled && samePin(this.writerPin, pin);

    if (this.reconcileWriter && (!reconciled || headChanged)) {
      this.writerReconciled = false;

      throw new VaultError('writer-sync-required');
    }

    return pin;
  }

  async requireWriterAt(cursor?: number): Promise<ReplicaPin> {
    const pin = await this.requireWriter();

    if (cursor !== undefined && pin.cursor !== cursor) {
      throw new VaultError('revision-conflict');
    }

    return pin;
  }

  async enqueue(
    input: PendingWrite,
    current?: () => void,
    replaceDraft?: string,
    localDraftId?: string,
  ): Promise<void> {
    const epoch = this.epoch;
    const value = await this.validateWrite(input);

    this.current(epoch);
    const pin = await (this.reconcileWriter ? this.requireWriter() : undefined);

    this.requireWriteProtocol(value.protocol);

    await this.store.enqueue(this.id, value, pin, { current, replaceDraft, localDraftId });
  }

  requireWriteProtocol(protocol: PendingWrite['protocol']): void {
    if (protocol === 2 && this.protocol === 1) {
      throw new VaultError('unsupported-version');
    }
  }

  async flush(complete = false): Promise<void> {
    const epoch = this.epoch;
    const pending = await (this.store.claimPending?.(this.id) ?? this.store.pending(this.id));

    this.current(epoch);

    if (!pending) {
      return;
    }

    await this.requireRetryable(pending, epoch);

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

    await this.requireRetryable(pending, epoch);

    await this.store.acknowledged(this.id, pending.operationId);

    this.current(epoch);
  }

  async resolve(operationId: string, replacement: PendingWrite | null, automatic = false): Promise<void> {
    if (replacement) {
      const epoch = this.epoch;

      if (this.reconcileWriter) {
        await this.requireWriter();
      }

      const value = await this.validateWrite(replacement);

      this.current(epoch);
      this.requireWriteProtocol(value.protocol);

      await this.store.resolve(this.id, operationId, value, automatic);
    } else {
      await this.store.resolve(this.id, operationId, null, automatic);
    }
  }

  stop(): void {
    this.writerPin = undefined;
    this.writerReconciled = false;
    this.epoch++;
    this.controller.abort();
    this.controller = new AbortController();
  }

  private async validateWrite(input: PendingWrite): Promise<PendingWrite> {
    const value = syncPendingWriteSchema.safeParse(input);

    if (!value.success) {
      throw new CryptoContractError('malformed');
    }

    let { cursor, checkpoint } = value.data.head;

    for (const {
      envelope: { context },
      envelope,
    } of syncWriteMembers(value.data)) {
      const expected = { ...context, key: { ...this.key, generation: context.key.generation }, target: this.target };

      if (
        dataAad(expected) !== dataAad(context) ||
        (value.data.protocol === 2 && context.previousCheckpoint !== checkpoint)
      ) {
        throw new CryptoContractError('context-mismatch');
      }

      if (value.data.protocol === 2) {
        const message = syncCheckpointMessage(++cursor, checkpoint, envelope);
        const next = await this.digest(message);

        checkpoint = next;
      }
    }

    return value.data;
  }

  private async requireRetryable(pending: PendingWrite, epoch: number) {
    const needsRebase = await this.store.requiresRebase(this.id, pending.operationId);

    this.current(epoch);

    if (needsRebase) {
      throw new VaultError('revision-conflict');
    }
  }

  private async pullStart(pin: ReplicaPin, epoch: number, signal: AbortSignal) {
    const raw = await this.pullFrom(pin, epoch, signal);
    const checkpoints = this.checkpoints;

    if (!checkpoints || !raw || typeof raw !== 'object' || !('floor' in raw)) {
      return { raw, base: pin };
    }

    const membership = checkpoints.membership();

    if (!membership) {
      throw new CryptoContractError('context-mismatch');
    }

    const state = await verifySyncRecovery(raw, {
      pin,
      key: this.key,
      target: this.target,
      crypto: checkpoints.crypto,
      membership,
      recoveryDeviceId: checkpoints.deviceId,
      authenticate: (envelope) => this.authenticateCurrent(envelope, epoch),
    });
    const base = { ...state.proof.head, generation: this.key.generation, epoch: membership.head.pin.epoch };
    const continuation = await this.pullFrom(base, epoch, signal);

    return { raw: continuation, base, replacement: { units: state.units, signal } };
  }

  private async verifyCandidate(
    verify: ReplicaStateCheck,
    events: readonly SyncEvent[],
    replacement?: readonly SyncStateUnit[],
  ) {
    if (!replacement && !events.length) {
      return;
    }

    // Validate cross-object invariants on the candidate state before replacing the cached state.
    const candidate = new Map(replacement?.map(({ objectId, envelope }) => [objectId, envelope]));

    for (const { envelope } of events) {
      candidate.set(envelope.context.objectId, envelope);
    }

    await verify(async (objectId) => {
      if (candidate.has(objectId) || replacement) {
        return candidate.get(objectId) ?? undefined;
      }

      return this.store.unit(this.id, objectId);
    });
  }

  private async verifyPages(raw: unknown, base: ReplicaPin, complete: boolean, epoch: number, signal: AbortSignal) {
    const first = await this.verifyPage(raw, base, epoch);
    let { page, next } = first;
    const events: SyncEvent[] = [];
    let bytes = 0;

    this.requireWriterAnchor(page);

    if (!complete) {
      return { page, next, events: page.events };
    }

    while (true) {
      for (const event of page.events) {
        bytes += serializeDataEnvelope(event.envelope).length;

        if (bytes > 67_108_864) {
          throw new CryptoContractError('quota-exceeded');
        }

        events.push(event);
      }

      if (!page.more) {
        return { page, next, events };
      }

      const response = await this.pullFrom(next, epoch, signal);
      const verified = await this.verifyPage(response, next, epoch);

      page = verified.page;
      next = verified.next;

      if (
        first.page.generation !== page.generation ||
        first.page.epoch !== page.epoch ||
        first.page.phase !== page.phase ||
        first.page.head.cursor !== page.head.cursor ||
        first.page.head.checkpoint !== page.head.checkpoint
      ) {
        throw new CryptoContractError('context-mismatch');
      }
    }
  }

  private requireWriterAnchor(page: SyncPage): void {
    const writer = this.writerPin;

    if (!writer) {
      return;
    }

    const differentCheckpoint = page.head.cursor === writer.cursor && page.head.checkpoint !== writer.checkpoint;

    if (
      page.head.cursor < writer.cursor ||
      differentCheckpoint ||
      page.generation < writer.generation ||
      page.epoch < writer.epoch
    ) {
      throw new CryptoContractError('context-mismatch');
    }
  }

  private async reconcileAtHead(page: SyncPage, next: ReplicaPin, epoch: number): Promise<void> {
    if (!this.reconcileWriter || page.more) {
      return;
    }

    this.writerReconciled = false;

    if (page.phase !== 'ready' || page.generation !== this.key.generation) {
      return;
    }

    if (page.writerAccepted === undefined) {
      throw new VaultError('writer-sync-required');
    }

    await this.reconcileWriter(page.writerAccepted);

    this.current(epoch);
    this.writerPin = next;
    this.writerReconciled = true;
  }

  private async publishCheckpoint(
    checkpoints: ReplicaCheckpoints,
    pin: ReplicaPin,
    epoch: number,
    signal: AbortSignal,
  ) {
    const head = { cursor: pin.cursor, checkpoint: pin.checkpoint };

    try {
      if (!this.store.snapshot) {
        throw new VaultError('unavailable');
      }

      const units = await this.store.snapshot(this.id, pin);
      const stateDigest = await syncStateDigest(units, head, this.key, this.target, this.digest);

      this.current(epoch);

      await checkpoints.publish(head, stateDigest, signal);
    } catch (error) {
      // Another tab can advance the replica before we read its state. The next pull can retry.
      if (!(error instanceof VaultError && error.code === 'revision-conflict')) {
        throw error;
      }
    }
  }

  private async pullFrom(pin: ReplicaPin, epoch: number, signal: AbortSignal) {
    this.current(epoch);
    const raw = await this.transport.pull({ cursor: pin.cursor, checkpoint: pin.checkpoint }, signal);

    this.current(epoch);

    return raw;
  }

  private verifyPage(raw: unknown, pin: ReplicaPin, epoch: number) {
    return verifySyncPage(raw, {
      pin,
      key: this.key,
      target: this.target,
      minimumEpoch: this.minimumEpoch,
      digest: this.digest,
      authenticate: (envelope) => this.authenticateCurrent(envelope, epoch),
    });
  }

  private async authenticateCurrent(envelope: DataEnvelope, epoch: number) {
    await this.authenticate(envelope);

    this.current(epoch);
  }

  private current(epoch: number) {
    if (epoch !== this.epoch) {
      throw new CryptoContractError('context-mismatch');
    }
  }
}

function samePin(left: ReplicaPin | undefined, right: ReplicaPin): boolean {
  return (
    left?.cursor === right.cursor &&
    left.checkpoint === right.checkpoint &&
    left.generation === right.generation &&
    left.epoch === right.epoch
  );
}

export const replicaId = (ownerId: string, key: Omit<KeyDomain, 'generation'>, target: CryptoScope) =>
  JSON.stringify([ownerId, key.product, key.domain, scopeTuple(key.scope), scopeTuple(target)]);
