import { vaultSchema } from '@visomi-stack/backend-db';
import {
  encodedBytes,
  isAssistantJobKeyRecord,
  retentionDayMs,
  syncStateBody,
  syncStateDigest,
  syncStateProofSchema,
  syncStateUnitSchema,
  syncStateUnitsSchema,
  verifySyncStateProof,
  type CryptoScope,
  type KeyDomain,
  type SyncHead,
  type SyncStateProof,
  type SyncStateUnit,
  type VaultWorkspaceKind,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull, lte } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';

import { backupReferenceSchema, type BackupPayloads } from './backup-payload';
import { membershipCrypto, publicHash } from './device-proof';
import { committedMembership, membershipRows } from './membership';
import { authorizeSyncDevice } from './sync-device';
import { keyDevicePredicate, scopeId, VaultAccess, type PrivatePolicy } from './vault-access';

const { opaqueStreams: streams, opaqueEvents: events, opaqueUnits: currentUnits, keyDevices } = vaultSchema;

export const syncStreamPosition = {
  cursor: streams.cursor,
  checkpoint: streams.checkpoint,
  floorCursor: streams.floorCursor,
  floorCheckpoint: streams.floorCheckpoint,
  snapshotProof: streams.snapshotProof,
};

type StreamPosition = Pick<typeof streams.$inferSelect, keyof typeof syncStreamPosition>;
type CheckpointScope = Pick<ScopeAccess, 'tx' | 'target' | 'tenant' | 'scope' | 'ancestry'>;
const objectProofSchema = z.strictObject({ proof: syncStateProofSchema, referencesDigest: encodedBytes(32) });
const objectUnitsSchema = syncStateUnitSchema
  .extend({ envelope: backupReferenceSchema.nullable(), bytes: z.number().int().min(0).max(1_410_000) })
  .array()
  .max(10_000);

type ObjectUnits = z.output<typeof objectUnitsSchema>;
type StoredUnits = typeof streams.$inferSelect.snapshotUnits;
type Recovery = Awaited<ReturnType<SyncStateCheckpoints['read']>>;

function coveringProof(stream: StreamPosition): SyncStateProof | undefined {
  const proof =
    objectProofSchema.safeParse(stream.snapshotProof).data?.proof ??
    syncStateProofSchema.safeParse(stream.snapshotProof).data;
  const cursor = proof?.head.cursor ?? 0;

  return cursor >= stream.floorCursor && cursor <= stream.cursor ? proof : undefined;
}

export function opaqueRetentionCutoff(policy: PrivatePolicy, now: number): Date {
  const { tombstoneDays, offlineWindowDays, deletionGraceDays } = policy.retention;

  return new Date(now - Math.max(tombstoneDays, offlineWindowDays, deletionGraceDays) * retentionDayMs);
}

function scoped(
  table: { tenantId: AnyPgColumn; scopeId: AnyPgColumn; domain: AnyPgColumn },
  context: Pick<ScopeAccess, 'target' | 'scope'>,
  domain: string,
) {
  return and(
    eq(table.tenantId, context.target.tenantId),
    eq(table.scopeId, context.scope.id),
    eq(table.domain, domain),
  );
}

export class SyncStateCheckpoints {
  private readonly vault: VaultAccess;

  constructor(
    private readonly access: Access,
    private readonly payloads: BackupPayloads,
  ) {
    this.vault = new VaultAccess(access);
  }

  async publish(actor: SessionActor, routeTarget: unknown, domain: string, raw: unknown): Promise<SyncHead> {
    const proof = input(syncStateProofSchema, raw);
    const policy = this.vault.policy(domain);

    const authorize = async (context: ScopeAccess) => {
      const { key, target, registry } = await authorizeSyncDevice(this.vault, context, policy, {
        authorization: proof.authorization,
        body: syncStateBody(proof),
      });

      const predicate = scoped(streams, context, domain);
      const [stream] = await context.tx.select(syncStreamPosition).from(streams).where(predicate);

      if (
        registry.phase !== 'ready' ||
        proof.membershipCheckpoint !== registry.membershipHead ||
        stream?.cursor !== proof.head.cursor ||
        stream.checkpoint !== proof.head.checkpoint
      ) {
        throw new HttpError(409, 'sync_checkpoint_conflict');
      }

      const trusted = await this.trusted(context, key, target, proof);

      if (!trusted) {
        throw new HttpError(400, 'device_proof_invalid');
      }

      return { key, target, predicate };
    };
    const save = (
      context: ScopeAccess,
      predicate: ReturnType<typeof scoped>,
      units: StoredUnits,
      referencesDigest?: string,
    ) =>
      context.tx
        .update(streams)
        .set({ snapshotProof: referencesDigest ? { proof, referencesDigest } : proof, snapshotUnits: units })
        .where(predicate);

    const selected = await this.access.withScope(actor, routeTarget, 'read', async (context) => {
      const { key, target, predicate } = await authorize(context);
      const rows = await context.tx
        .select({
          objectId: currentUnits.id,
          generation: currentUnits.generation,
          revision: currentUnits.revision,
          tombstone: currentUnits.tombstone,
          envelope: currentUnits.envelope,
          bytes: currentUnits.bytes,
        })
        .from(currentUnits)
        .where(scoped(currentUnits, context, domain))
        .orderBy(currentUnits.id)
        .limit(10_001);

      if (context.scope.objectBackup) {
        const snapshot = objectUnitsSchema.safeParse(
          rows.map(({ tombstone, envelope, bytes, ...row }) => ({
            ...row,
            envelope: tombstone ? null : envelope,
            bytes: tombstone ? 0 : bytes,
          })),
        );

        if (!snapshot.success) {
          throw new HttpError(409, 'sync_checkpoint_conflict');
        }

        return {
          scope: context.scope,
          key,
          target,
          units: snapshot.data,
          personal: context.tenant.vaultKind === 'personal',
        };
      }

      const snapshot = syncStateUnitsSchema.safeParse(
        rows.map(({ tombstone, envelope, bytes: _bytes, ...row }) => ({
          ...row,
          envelope: tombstone ? null : envelope,
        })),
      );

      const matches = await (snapshot.success && matchesState(snapshot.data, proof, key, target));

      if (!snapshot.success || !matches || !permitsJobKeys(context.tenant.vaultKind, snapshot.data)) {
        throw new HttpError(409, 'sync_checkpoint_conflict');
      }

      await save(context, predicate, snapshot.data);
    });

    if (selected) {
      const units = await this.open(selected.scope, selected.units, selected.personal);
      const matches = await matchesState(units, proof, selected.key, selected.target);

      if (!matches) {
        throw new HttpError(409, 'sync_checkpoint_conflict');
      }

      await this.access.withScope(actor, routeTarget, 'read', async (context) => {
        // Only the same head can publish these references. A concurrent push would change the selected units.
        const { predicate } = await authorize(context);

        await save(context, predicate, selected.units, referenceDigest(proof, selected.units));
      });
    }

    return proof.head;
  }

  async wanted(context: ScopeAccess, policy: PrivatePolicy, epoch: number, stream: StreamPosition | undefined) {
    if (!stream?.cursor) {
      return false;
    }

    const proof = coveringProof(stream);

    if (proof?.authorization.epoch !== epoch) {
      return true;
    }

    if (proof.head.cursor === stream.cursor) {
      return false;
    }

    const aged = await context.tx
      .select({ cursor: events.cursor })
      .from(events)
      .where(
        and(
          scoped(events, context, policy.domain),
          eq(events.cursor, proof.head.cursor + 1),
          lte(events.createdAt, opaqueRetentionCutoff(policy, Date.now())),
        ),
      );

    return aged.length > 0;
  }

  async read(context: ScopeAccess, key: KeyDomain, target: CryptoScope, stream: StreamPosition, reader: string) {
    const proof = coveringProof(stream);

    const trusted = await (proof && this.trusted(context, key, target, proof, reader));
    const snapshot = await (trusted && this.units(context, key.domain, stream));

    if (!proof || !snapshot) {
      throw new HttpError(409, 'sync_history_expired');
    }

    return { floor: { cursor: stream.floorCursor, checkpoint: stream.floorCheckpoint }, proof, ...snapshot };
  }

  async open(scope: ScopeAccess['scope'], units: ObjectUnits, personal: boolean): Promise<SyncStateUnit[]> {
    this.payloads.requireObjects();

    if (units.reduce((bytes, unit) => bytes + unit.bytes, 0) > 67_108_864) {
      throw new HttpError(409, 'sync_checkpoint_conflict');
    }

    const opened: SyncStateUnit[] = [];

    // Snapshots can have more entries than a page. Bound the number of simultaneous object reads.
    for (let index = 0; index < units.length; index += 25) {
      const batch = await Promise.all(
        units.slice(index, index + 25).map(async ({ envelope, bytes, ...unit }) => {
          const openedEnvelope = await (envelope && this.payloads.read(scope, envelope, bytes, personal));

          return { ...unit, envelope: openedEnvelope };
        }),
      );

      opened.push(...batch);
    }

    return opened;
  }

  async recheck(context: ScopeAccess, key: KeyDomain, target: CryptoScope, reader: string, selected: Recovery) {
    const [stream] = await context.tx
      .select(syncStreamPosition)
      .from(streams)
      .where(scoped(streams, context, key.domain));
    const stored = stream && objectProofSchema.safeParse(stream.snapshotProof).data;
    const matches =
      stored &&
      stored.referencesDigest === selected.referencesDigest &&
      stored.proof.authorization.signature === selected.proof.authorization.signature &&
      stream.floorCursor <= selected.proof.head.cursor;
    const trusted = await (matches && this.trusted(context, key, target, selected.proof, reader));

    if (!trusted) {
      throw new HttpError(409, 'sync_history_expired');
    }

    return { cursor: stream.floorCursor, checkpoint: stream.floorCheckpoint };
  }

  /** Maintenance can only advance under a checkpoint verified against the current generation. */
  async compactionHead(
    context: CheckpointScope,
    policy: PrivatePolicy,
    stream: StreamPosition,
    currentOnly: boolean,
  ): Promise<number | undefined> {
    const proof = coveringProof(stream);
    const floor = stream.floorCursor;
    const ineligible = currentOnly ? undefined : floor;

    if (!proof) {
      return ineligible;
    }

    const atFloor = proof.head.cursor === floor;

    if (atFloor && !currentOnly) {
      return floor;
    }

    const signer = await this.compactionSigner(context, policy, proof, currentOnly);

    if (!signer) {
      return ineligible;
    }

    if (atFloor) {
      const snapshot = await this.units(context, policy.domain, stream);

      return snapshot?.objectUnits && proof.head.checkpoint === stream.floorCheckpoint ? floor : undefined;
    }

    const [anchor] = await context.tx
      .select({ cursor: events.cursor })
      .from(events)
      .where(
        and(
          scoped(events, context, policy.domain),
          eq(events.cursor, proof.head.cursor),
          eq(events.checkpoint, proof.head.checkpoint!),
        ),
      );

    if (!anchor) {
      return ineligible;
    }

    const snapshot = await this.units(context, policy.domain, stream);
    // Object snapshots are materialized and checked against the signed state before publication.
    // The stored digest binds that verified state to the exact immutable references without S3 I/O here.
    const matches = await (snapshot?.objectUnits
      ? true
      : snapshot && matchesState(snapshot.units, proof, signer.key, signer.target));

    return matches ? proof.head.cursor : ineligible;
  }

  private async compactionSigner(
    context: CheckpointScope,
    policy: PrivatePolicy,
    proof: SyncStateProof,
    currentOnly: boolean,
  ) {
    const { key, registry } = await this.vault.registry(context, policy);

    if (currentOnly && registry.phase !== 'ready') {
      return;
    }

    if (currentOnly && proof.authorization.epoch !== registry.epoch) {
      return;
    }

    const target = this.vault.identity(context);
    // A maintenance read has no recovery device. The verifier requires a current-generation proof.
    const trusted = await this.trusted(context, key, target, proof);

    return trusted ? { key, target } : undefined;
  }

  private async trusted(
    context: Pick<ScopeAccess, 'tx' | 'target'>,
    key: KeyDomain,
    target: CryptoScope,
    proof: SyncStateProof,
    recoveryDeviceId?: string,
  ) {
    const rows = await membershipRows(context, key.domain, scopeId(key.scope));
    // VaultAccess requires a committed bootstrap before this stream can be used.
    const head = committedMembership(rows)!;

    try {
      await verifySyncStateProof(proof, {
        key,
        target,
        crypto: membershipCrypto,
        recoveryDeviceId,
        membership: { head, records: rows.map(({ record }) => record) },
      });
    } catch {
      return false;
    }

    if (proof.authorization.key.generation < key.generation) {
      return true;
    }

    const [device] = await context.tx
      .select({ id: keyDevices.id })
      .from(keyDevices)
      .where(
        and(
          keyDevicePredicate(key, proof.authorization.deviceId),
          isNull(keyDevices.revokedAt),
          eq(keyDevices.removalRequested, false),
        ),
      );

    return Boolean(device);
  }

  private async units(
    context: Pick<ScopeAccess, 'tx' | 'target' | 'scope' | 'tenant'>,
    domain: string,
    stream: StreamPosition,
  ) {
    const [row] = await context.tx
      .select({ units: streams.snapshotUnits })
      .from(streams)
      .where(scoped(streams, context, domain));

    if (context.scope.objectBackup) {
      const stored = objectProofSchema.safeParse(stream.snapshotProof).data;
      const units = objectUnitsSchema.safeParse(row?.units).data;

      return stored && units && stored.referencesDigest === referenceDigest(stored.proof, units)
        ? { objectUnits: units, referencesDigest: stored.referencesDigest }
        : undefined;
    }

    const units = syncStateUnitsSchema.safeParse(row?.units).data;

    return units && permitsJobKeys(context.tenant.vaultKind, units) ? { units } : undefined;
  }
}

function referenceDigest(proof: SyncStateProof, units: ObjectUnits) {
  return publicHash(JSON.stringify([proof.stateDigest, units]));
}

async function matchesState(
  units: readonly SyncStateUnit[],
  proof: SyncStateProof,
  key: KeyDomain,
  target: CryptoScope,
) {
  try {
    const digest = await syncStateDigest(units, proof.head, key, target, membershipCrypto.digest);

    return digest === proof.stateDigest;
  } catch {
    return false;
  }
}

export function permitsJobKeys(workspace: VaultWorkspaceKind, units: readonly SyncStateUnit[]): boolean {
  return (
    workspace === 'personal' || units.every(({ envelope }) => !(envelope && isAssistantJobKeyRecord(envelope.context)))
  );
}
