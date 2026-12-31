import { vaultSchema } from '@visomi-stack/backend-db';
import {
  assistantJobKeyReaderVersion,
  isAssistantJobKeyRecord,
  type DataEnvelope,
  type KeyDomain,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, inArray, sql } from 'drizzle-orm';

import type { ScopeAccess } from '../access/service';

import type { BackupPayloads } from './backup-payload';
import { committedMembership, membershipRows } from './membership';
import { keyDevicePredicate } from './vault-access';

const { keyDevices, keyScopes, opaqueUnits } = vaultSchema;

export async function acceptJobKeyReaderReport(
  { tenant, tx }: ScopeAccess,
  key: KeyDomain,
  deviceId: string,
  { current, offered }: { current: number | null; offered: number | null },
): Promise<boolean> {
  if (tenant.vaultKind !== 'personal' || key.domain !== 'private-resources') {
    return false;
  }

  if (current !== offered) {
    await tx.update(keyDevices).set({ jobKeyReaderVersion: offered }).where(keyDevicePredicate(key, deviceId));
  }

  return offered === null;
}

/** The caller holds the tenant lock used by device enrollment, revocation and sync. */
export async function allJobKeyReadersSupported(context: ScopeAccess): Promise<boolean> {
  const { tenant, target, tx } = context;
  const domain = 'private-resources';

  if (tenant.vaultKind !== 'personal') {
    return false;
  }

  const [registry] = await tx
    .select({ checkpoint: keyScopes.membershipHead, epoch: keyScopes.epoch })
    .from(keyScopes)
    .where(
      and(eq(keyScopes.tenantId, target.tenantId), eq(keyScopes.scopeId, target.scopeId), eq(keyScopes.domain, domain)),
    );

  if (!registry) {
    return false;
  }

  const records = await membershipRows(context, domain);
  const head = committedMembership(records);

  if (head?.pin.checkpoint !== registry.checkpoint || head.pin.epoch !== registry.epoch) {
    return false;
  }

  const readers = [...head.members.entries()].filter(([, member]) => member.memberKind === 'device').map(([id]) => id);
  const rows = await tx
    .select({
      version: keyDevices.jobKeyReaderVersion,
      revokedAt: keyDevices.revokedAt,
      frozen: keyDevices.removalRequested,
    })
    .from(keyDevices)
    .where(
      and(
        eq(keyDevices.tenantId, target.tenantId),
        eq(keyDevices.scopeId, target.scopeId),
        eq(keyDevices.domain, domain),
        inArray(keyDevices.id, readers),
      ),
    );
  const active = rows.filter(({ revokedAt, frozen }) => !revokedAt && !frozen);

  return (
    rows.length === readers.length &&
    active.length > 0 &&
    active.every(({ version }) => (version ?? 0) >= assistantJobKeyReaderVersion)
  );
}

export function liveJobKeyCandidates({ tx, target }: ScopeAccess, domain: string) {
  // The envelope contract requires UUIDv8 for job keys. Other UUIDv8 records are allowed.
  // Object-backed rows hold references, so confirm each candidate using the existing envelope reader.
  return tx
    .select({
      envelope: sql<NonNullable<(typeof opaqueUnits.$inferSelect)['envelope']>>`${opaqueUnits.envelope}`,
      bytes: opaqueUnits.bytes,
    })
    .from(opaqueUnits)
    .where(
      and(
        eq(opaqueUnits.tenantId, target.tenantId),
        eq(opaqueUnits.scopeId, target.scopeId),
        eq(opaqueUnits.domain, domain),
        eq(opaqueUnits.tombstone, false),
        sql`substring(${opaqueUnits.id}::text, 15, 1) = '8'`,
      ),
    );
}

export async function requireReaderForLiveJobKeys(
  payloads: BackupPayloads,
  scope: ScopeAccess['scope'],
  candidates: Awaited<ReturnType<typeof liveJobKeyCandidates>>,
): Promise<void> {
  for (const { envelope, bytes } of candidates) {
    const opened = await payloads.read(scope, envelope, bytes, true);

    requireReaderForJobKeys([opened]);
  }
}

export function requireReaderForJobKeys(envelopes: readonly (DataEnvelope | null)[]): void {
  if (envelopes.some((envelope) => envelope && isAssistantJobKeyRecord(envelope.context))) {
    throw new HttpError(409, 'job_key_reader_required');
  }
}
