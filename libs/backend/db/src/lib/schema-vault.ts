import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  DataEnvelope,
  DeviceChallenge,
  DeviceProof,
  MembershipRecord,
  PairingCodeExchange,
  PairingOrigin,
  RecoveryCopy,
  SyncStateProof,
  SyncStateUnit,
  SyncPublishProof,
} from '@visomi-stack/shared-db';

import { memberships, scopes } from './schema-persistence';

export type VaultObjectReference = {
  format: 'vault-object';
  version: 1;
  id: string;
  digest: string;
  generation: number;
};
type StoredEnvelope = DataEnvelope | VaultObjectReference;
export type VaultObjectSnapshotUnit = Omit<SyncStateUnit, 'envelope'> & {
  envelope: VaultObjectReference | null;
  bytes: number;
};
type VaultObjectSnapshotProof = { proof: SyncStateProof; referencesDigest: string };

export const keyScopes = pgTable(
  'vault_key_scopes',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    generation: integer('generation').notNull().default(1),
    epoch: integer('epoch').notNull().default(1),
    phase: text('phase').$type<'ready' | 'rotating'>().notNull().default('ready'),
    membershipHead: text('membership_head'),
    acceptedWrites: integer('accepted_writes').notNull().default(0),
    nonceRotationRequired: boolean('nonce_rotation_required').notNull().default(false),
    deferredRecovery: boolean('deferred_recovery'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain] }),
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
    check('vault_key_generation', sql`${t.generation} > 0 AND ${t.epoch} > 0`),
    check('vault_key_phase', sql`${t.phase} IN ('ready','rotating')`),
  ],
);

export const keyMembership = pgTable(
  'vault_key_membership',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    epoch: integer('epoch').notNull(),
    record: jsonb('record').$type<MembershipRecord>().notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.epoch] }),
    foreignKey({
      columns: [t.tenantId, t.scopeId, t.domain],
      foreignColumns: [keyScopes.tenantId, keyScopes.scopeId, keyScopes.domain],
    }).onDelete('cascade'),
  ],
);

export const opaqueStreams = pgTable(
  'vault_opaque_streams',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    cursor: integer('cursor').notNull().default(0),
    checkpoint: text('checkpoint'),
    floorCursor: integer('floor_cursor').notNull().default(0),
    floorCheckpoint: text('floor_checkpoint'),
    snapshotProof: jsonb('snapshot_proof').$type<SyncStateProof | VaultObjectSnapshotProof>(),
    snapshotUnits: jsonb('snapshot_units').$type<SyncStateUnit[] | VaultObjectSnapshotUnit[]>(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain] }),
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
    check(
      'vault_stream_cursor',
      sql`(${t.cursor} = 0 AND ${t.checkpoint} IS NULL) OR (${t.cursor} > 0 AND ${t.checkpoint} IS NOT NULL)`,
    ),
    check(
      'vault_stream_floor',
      sql`${t.floorCursor} >= 0 AND ${t.floorCursor} <= ${t.cursor} AND ((${t.floorCursor} = 0 AND ${t.floorCheckpoint} IS NULL) OR (${t.floorCursor} > 0 AND ${t.floorCheckpoint} IS NOT NULL))`,
    ),
    check('vault_stream_snapshot', sql`(${t.snapshotProof} IS NULL) = (${t.snapshotUnits} IS NULL)`),
  ],
);

export const keyDevices = pgTable(
  'vault_key_devices',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    id: uuid('id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    signing: text('signing').notNull(),
    encryption: text('encryption').notNull(),
    localAgent: boolean('local_agent').notNull().default(false),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    removalRequested: boolean('removal_requested').notNull().default(false),
    writeGeneration: integer('write_generation').notNull().default(1),
    acceptedWrites: integer('accepted_writes').notNull().default(0),
    jobKeyReaderVersion: integer('job_key_reader_version'),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.id] }),
    foreignKey({
      columns: [t.tenantId, t.scopeId, t.domain],
      foreignColumns: [keyScopes.tenantId, keyScopes.scopeId, keyScopes.domain],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.tenantId, t.ownerId],
      foreignColumns: [memberships.tenantId, memberships.userId],
    }).onDelete('cascade'),
  ],
);

export const recoveryCopies = pgTable(
  'vault_recovery_copies',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    deviceId: uuid('device_id').notNull(),
    copy: jsonb('copy').$type<RecoveryCopy>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.deviceId] }),
    foreignKey({
      columns: [t.tenantId, t.scopeId, t.domain, t.deviceId],
      foreignColumns: [keyDevices.tenantId, keyDevices.scopeId, keyDevices.domain, keyDevices.id],
      name: 'vault_recovery_copies_identity_fk',
    }).onDelete('cascade'),
    check('vault_recovery_copy_size', sql`octet_length(${t.copy}::text) <= 16000`),
  ],
);

export const keyChallenges = pgTable(
  'vault_key_challenges',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    id: uuid('id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    value: jsonb('value').$type<(DeviceChallenge | DeviceProof) & { localAgent?: true }>().notNull(),
    pairingOrigin: jsonb('pairing_origin').$type<PairingOrigin>(),
    pairingR1: text('pairing_r1'),
    pairingA1: jsonb('pairing_a1').$type<NonNullable<PairingCodeExchange['a1']>>(),
    pairingR2: text('pairing_r2'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.id] }),
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
    foreignKey({
      columns: [t.tenantId, t.ownerId],
      foreignColumns: [memberships.tenantId, memberships.userId],
    }).onDelete('cascade'),
  ],
);

export const householdInvites = pgTable(
  'vault_household_invites',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    digest: text('digest').notNull(),
    email: text('email').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    inviteeId: uuid('invitee_id'),
    challenge: jsonb('challenge').$type<DeviceChallenge>(),
    proof: jsonb('proof').$type<DeviceProof>(),
    pairingOrigin: jsonb('pairing_origin').$type<PairingOrigin>(),
    pairingR1: text('pairing_r1'),
    pairingA1: jsonb('pairing_a1').$type<NonNullable<PairingCodeExchange['a1']>>(),
    pairingR2: text('pairing_r2'),
  },
  (t) => [
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
    index('vault_household_invite_scope').on(t.scopeId),
  ],
);

export const opaqueUnits = pgTable(
  'vault_opaque_units',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    id: uuid('id').notNull(),
    revision: integer('revision').notNull(),
    generation: integer('generation').notNull(),
    cursor: integer('cursor').notNull(),
    checkpoint: text('checkpoint').notNull(),
    envelope: jsonb('envelope').$type<StoredEnvelope>(),
    tombstone: boolean('tombstone').notNull().default(false),
    bytes: integer('bytes').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.id] }),
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
    check(
      'vault_unit_versions',
      sql`${t.revision} > 0 AND ${t.generation} > 0 AND ${t.cursor} > 0 AND ${t.bytes} >= 0`,
    ),
    check(
      'vault_unit_gravestone',
      sql`(${t.envelope} IS NOT NULL AND ${t.bytes} > 0) OR (${t.envelope} IS NULL AND ${t.tombstone} AND ${t.bytes} = 0)`,
    ),
  ],
);

export const opaqueEvents = pgTable(
  'vault_opaque_events',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    cursor: integer('cursor').notNull(),
    checkpoint: text('checkpoint').notNull(),
    previousCheckpoint: text('previous_checkpoint'),
    envelope: jsonb('envelope').$type<StoredEnvelope>().notNull(),
    bytes: integer('bytes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.cursor] }),
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
    index('vault_event_retention').on(t.tenantId, t.scopeId, t.domain, t.createdAt),
  ],
);

export const syncPublishProofs = pgTable(
  'vault_sync_publish_proofs',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    cursor: integer('cursor').notNull(),
    deviceId: uuid('device_id').notNull(),
    epoch: integer('epoch').notNull(),
    operationId: uuid('operation_id').notNull(),
    signature: text('signature').notNull(),
    count: integer('member_count').notNull(),
    protocol: integer('protocol').$type<SyncPublishProof['protocol']>().notNull(),
    localAgent: boolean('local_agent').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.cursor] }),
    foreignKey({
      columns: [t.tenantId, t.scopeId, t.domain, t.cursor],
      foreignColumns: [opaqueEvents.tenantId, opaqueEvents.scopeId, opaqueEvents.domain, opaqueEvents.cursor],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.tenantId, t.scopeId, t.domain, t.deviceId],
      foreignColumns: [keyDevices.tenantId, keyDevices.scopeId, keyDevices.domain, keyDevices.id],
    }).onDelete('cascade'),
    index('vault_sync_publish_device').on(t.tenantId, t.scopeId, t.domain, t.deviceId),
  ],
);

export const opaqueCommands = pgTable(
  'vault_opaque_commands',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    userId: uuid('user_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    cursor: integer('cursor').notNull(),
    checkpoint: text('checkpoint').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.userId, t.operationId] }),
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
    index('vault_command_retention').on(t.tenantId, t.scopeId, t.domain, t.createdAt),
  ],
);

export const backupStaging = pgTable(
  'vault_backup_staging',
  {
    scopeId: uuid('scope_id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    id: uuid('id').notNull(),
    additionalIds: uuid('additional_ids')
      .array()
      .notNull()
      .default(sql`'{}'`),
    ownerId: uuid('owner_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    bytes: integer('bytes').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }),
    check('vault_backup_staging_bytes', sql`${t.bytes} > 0`),
  ],
);

/** An object whose original event was compacted. Other references can still keep it live. */
export const backupReclamation = pgTable(
  'vault_backup_reclamation',
  {
    tenantId: uuid('tenant_id').notNull(),
    scopeId: uuid('scope_id').notNull(),
    domain: text('domain').notNull(),
    id: uuid('id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.scopeId, t.domain, t.id] }),
    foreignKey({ columns: [t.tenantId, t.scopeId], foreignColumns: [scopes.tenantId, scopes.id] }).onDelete('cascade'),
  ],
);
