import { ok } from 'node:assert/strict';

import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { cloudShareLinks, commands, grants, memberships, records, scopes, tenants } from './schema-persistence';
import {
  backupReclamation,
  backupStaging,
  householdInvites,
  keyChallenges,
  keyDevices,
  keyMembership,
  recoveryCopies,
  keyScopes,
  opaqueCommands,
  opaqueEvents,
  opaqueStreams,
  opaqueUnits,
  syncPublishProofs,
} from './schema-vault';

describe('persistence database security boundaries', () => {
  it('attaches each push proof to its committed event and enrolled device', () => {
    const config = getTableConfig(syncPublishProofs);
    const [event, device] = config.foreignKeys;

    expect(config.primaryKeys[0].columns.map(({ name }) => name)).toEqual([
      'tenant_id',
      'scope_id',
      'domain',
      'cursor',
    ]);
    expect(event.reference().foreignTable).toBe(opaqueEvents);
    expect(event.onDelete).toBe('cascade');
    expect(device.reference().foreignTable).toBe(keyDevices);
    expect(device.onDelete).toBe('cascade');
  });

  it('cascades recovery copies with their scoped device identities', () => {
    const config = getTableConfig(recoveryCopies);
    const identity = config.foreignKeys[0];

    expect(identity.reference().foreignTable).toBe(keyDevices);
    expect(identity.onDelete).toBe('cascade');
    expect(identity.reference().columns.map(({ name }) => name)).toEqual([
      'tenant_id',
      'scope_id',
      'domain',
      'device_id',
    ]);
    expect(config.checks.map(({ name }) => name)).toContain('vault_recovery_copy_size');
  });

  it('keeps persisted capabilities keyed and same-tenant references composite', () => {
    for (const table of [
      tenants,
      scopes,
      memberships,
      grants,
      cloudShareLinks,
      records,
      commands,
      keyChallenges,
      householdInvites,
      keyDevices,
      keyScopes,
      opaqueCommands,
      opaqueEvents,
      opaqueStreams,
      opaqueUnits,
    ]) {
      const config = getTableConfig(table);

      expect(config.columns.some((column) => column.primary) || config.primaryKeys.length > 0).toBe(true);

      for (const foreignKey of config.foreignKeys) {
        const reference = foreignKey.reference();

        expect(reference.foreignColumns.length).toBe(reference.columns.length);
      }
    }

    for (const table of [grants, records, commands, cloudShareLinks, householdInvites]) {
      const scoped = getTableConfig(table).foreignKeys.find(
        (foreignKey) => foreignKey.reference().foreignTable === scopes,
      );

      ok(scoped);
      expect(scoped.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'scope_id']);
      expect(scoped.reference().foreignColumns.map((column) => column.name)).toEqual(['tenant_id', 'id']);
      expect(scoped.onDelete).toBe('cascade');
    }
  });

  it('keeps ciphertext history and device registries scoped and constrains generations', () => {
    expect(getTableConfig(keyScopes).checks.map((check) => check.name)).toEqual([
      'vault_key_generation',
      'vault_key_phase',
    ]);
    expect(getTableConfig(opaqueUnits).checks.map((check) => check.name)).toContain('vault_unit_versions');
    expect(getTableConfig(opaqueStreams).checks.map((check) => check.name)).toContain('vault_stream_cursor');
    expect(getTableConfig(opaqueStreams).checks.map((check) => check.name)).toContain('vault_stream_floor');
    expect(getTableConfig(opaqueUnits).checks.map((check) => check.name)).toContain('vault_unit_gravestone');
    for (const table of [keyScopes, keyChallenges, opaqueStreams, opaqueUnits, opaqueEvents, opaqueCommands]) {
      const reference = getTableConfig(table).foreignKeys.find((key) => key.reference().foreignTable === scopes);

      ok(reference);
      expect(reference.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'scope_id']);
    }
    const registry = getTableConfig(keyDevices).foreignKeys.find((key) => key.reference().foreignTable === keyScopes);

    ok(registry);
    expect(registry.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'scope_id', 'domain']);
  });

  it('keeps abandoned backup reservations scoped until explicit cleanup', () => {
    const staging = getTableConfig(backupStaging);
    const [scope] = staging.foreignKeys;

    expect(staging.columns.filter((column) => column.primary).map((column) => column.name)).toEqual(['scope_id']);
    expect(staging.checks.map((check) => check.name)).toContain('vault_backup_staging_bytes');
    expect(scope.reference().foreignTable).toBe(scopes);
    expect(scope.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'scope_id']);
    expect(scope.onDelete).not.toBe('cascade');
  });

  it('keys compacted backup objects by tenant, scope, and domain', () => {
    const reclamation = getTableConfig(backupReclamation);
    const [scope] = reclamation.foreignKeys;

    expect(reclamation.primaryKeys[0].columns.map((column) => column.name)).toEqual([
      'tenant_id',
      'scope_id',
      'domain',
      'id',
    ]);
    expect(scope.reference().foreignTable).toBe(scopes);
    expect(scope.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'scope_id']);
    expect(scope.reference().foreignColumns.map((column) => column.name)).toEqual(['tenant_id', 'id']);
    expect(scope.onDelete).toBe('cascade');
  });

  it('keys membership transitions by scope and signed epoch', () => {
    const membership = getTableConfig(keyMembership);
    const [registry] = membership.foreignKeys;

    expect(membership.primaryKeys[0].columns.map((column) => column.name)).toEqual([
      'tenant_id',
      'scope_id',
      'domain',
      'epoch',
    ]);
    expect(registry.reference().foreignTable).toBe(keyScopes);
    expect(registry.reference().columns.map((column) => column.name)).toEqual(['tenant_id', 'scope_id', 'domain']);
    expect(registry.onDelete).toBe('cascade');
  });

  it('declares ancestry, revision and role checks with scoped pagination indexes', () => {
    expect(getTableConfig(scopes).checks.map((entry) => entry.name)).toContain('persistence_scope_root');
    expect(getTableConfig(grants).checks.map((entry) => entry.name)).toContain('persistence_grant_role');
    expect(getTableConfig(records).checks.map((entry) => entry.name)).toEqual([
      'persistence_record_revision',
      'persistence_record_audience',
    ]);
    expect(
      getTableConfig(records).indexes[0].config.columns.map((column) => ('name' in column ? column.name : null)),
    ).toEqual(['tenant_id', 'scope_id', 'domain', 'id']);
  });
});
