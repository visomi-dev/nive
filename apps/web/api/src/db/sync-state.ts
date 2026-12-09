import { vaultSchema } from '@visomi-stack/backend-db';
import {
  retentionDayMs,
  syncStateBody,
  syncStateDigest,
  syncStateProofSchema,
  syncStateUnitsSchema,
  verifySyncStateProof,
  type CryptoScope,
  type KeyDomain,
  type SyncHead,
  type SyncStateProof,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull, lte } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';

import { membershipCrypto } from './device-proof';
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

function coveringProof(stream: StreamPosition): SyncStateProof | undefined {
  const proof = syncStateProofSchema.safeParse(stream.snapshotProof).data;
  const cursor = proof?.head.cursor ?? 0;

  return cursor >= stream.floorCursor && cursor <= stream.cursor ? proof : undefined;
}

export function opaqueRetentionCutoff(policy: PrivatePolicy, now: number): Date {
  const { tombstoneDays, offlineWindowDays, deletionGraceDays } = policy.retention;

  return new Date(now - Math.max(tombstoneDays, offlineWindowDays, deletionGraceDays) * retentionDayMs);
}

function scoped(
  table: { tenantId: AnyPgColumn; scopeId: AnyPgColumn; domain: AnyPgColumn },
  context: ScopeAccess,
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

  constructor(private readonly access: Access) {
    this.vault = new VaultAccess(access);
  }

  async publish(actor: SessionActor, routeTarget: unknown, domain: string, raw: unknown): Promise<SyncHead> {
    const proof = input(syncStateProofSchema, raw);
    const policy = this.vault.policy(domain);

    return this.access.withScope(actor, routeTarget, 'read', async (context) => {
      const { key, target, registry } = await authorizeSyncDevice(this.vault, context, policy, {
        authorization: proof.authorization,
        body: syncStateBody(proof),
      });

      if (context.scope.objectBackup) {
        throw new HttpError(409, 'capability_unavailable');
      }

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

      const rows = await context.tx
        .select({
          objectId: currentUnits.id,
          generation: currentUnits.generation,
          revision: currentUnits.revision,
          tombstone: currentUnits.tombstone,
          envelope: currentUnits.envelope,
        })
        .from(currentUnits)
        .where(scoped(currentUnits, context, domain))
        .orderBy(currentUnits.id)
        .limit(10_001);
      const snapshot = syncStateUnitsSchema.safeParse(
        rows.map(({ tombstone, envelope, ...row }) => ({
          ...row,
          envelope: tombstone ? null : envelope,
        })),
      );

      const matchingState = snapshot.success && matchesState(snapshot.data, proof, key, target);
      const matches = await matchingState;

      if (!snapshot.success || !matches) {
        throw new HttpError(409, 'sync_checkpoint_conflict');
      }

      await context.tx.update(streams).set({ snapshotProof: proof, snapshotUnits: snapshot.data }).where(predicate);

      return proof.head;
    });
  }

  async wanted(context: ScopeAccess, policy: PrivatePolicy, epoch: number, stream: StreamPosition | undefined) {
    if (context.scope.objectBackup || !stream?.cursor) {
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
    const units = await (trusted && this.units(context, key.domain));

    if (!proof || !units) {
      throw new HttpError(409, 'sync_history_expired');
    }

    return { floor: { cursor: stream.floorCursor, checkpoint: stream.floorCheckpoint }, proof, units };
  }

  /** Maintenance can only advance under a checkpoint verified against the current generation. */
  async compactionHead(context: ScopeAccess, policy: PrivatePolicy, stream: StreamPosition): Promise<number> {
    const proof = coveringProof(stream);

    if (!proof || proof.head.cursor === stream.floorCursor) {
      return stream.floorCursor;
    }

    const { key } = await this.vault.registry(context, policy);
    const target = this.vault.identity(context);

    const trusted = await this.trusted(context, key, target, proof);

    if (!trusted) {
      return stream.floorCursor;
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
      return stream.floorCursor;
    }

    const units = await this.units(context, policy.domain);

    const matches = await (units && matchesState(units, proof, key, target));

    return matches ? proof.head.cursor : stream.floorCursor;
  }

  private async trusted(
    context: ScopeAccess,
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

  private async units(context: ScopeAccess, domain: string) {
    const [row] = await context.tx
      .select({ units: streams.snapshotUnits })
      .from(streams)
      .where(scoped(streams, context, domain));

    return syncStateUnitsSchema.safeParse(row?.units).data;
  }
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
