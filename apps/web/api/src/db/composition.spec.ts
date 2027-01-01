import { vaultPolicy, legacyVaultProduct } from '@visomi-stack/shared-db';
import { describe, expect, it } from 'vitest';

import { validatePersistenceComposition } from './composition';

describe('explicit product adapter composition', () => {
  it('supports the synthetic hybrid and local-only client domains without enabling server readers', () => {
    expect(validatePersistenceComposition(vaultPolicy(legacyVaultProduct))).toEqual(vaultPolicy(legacyVaultProduct));
    const policy = structuredClone(vaultPolicy(legacyVaultProduct));
    const local = policy.domains[1];

    local.location = 'local';
    local.visibleMetadata = [];
    local.retention.cloudBackupDays = 0;

    if (local.readers === 'client-keys-only') {
      delete local.objectBackedRecovery;
    }

    expect(validatePersistenceComposition(policy).domains[1].readers).toBe('client-keys-only');
  });
  it.each(['ai', 'analytics', 'jobs'] as const)('rejects unavailable %s processing at composition', (capability) => {
    const policy = structuredClone(vaultPolicy(legacyVaultProduct));

    policy.domains[0].serverProcessing[capability] = true;
    expect(() => validatePersistenceComposition(policy)).toThrow(
      `persistence_adapter_unsupported: domain "operations" rejects ${capability}`,
    );
  });
  it.each(['object-id', 'revision'] as const)('requires projected SaaS metadata %s', (field) => {
    const policy = structuredClone(vaultPolicy(legacyVaultProduct));
    const domain = policy.domains[0];

    domain.visibleMetadata = domain.visibleMetadata.filter((entry) => entry !== field);
    expect(() => validatePersistenceComposition(policy)).toThrow(
      `persistence_adapter_unsupported: domain "operations" rejects metadata (missing "${field}")`,
    );
  });
  it('rejects an unsupported SaaS classification', () => {
    const policy = structuredClone(vaultPolicy(legacyVaultProduct));

    policy.domains[0].classification = 'restricted';
    expect(() => validatePersistenceComposition(policy)).toThrow(
      'persistence_adapter_unsupported: domain "operations" rejects classification "restricted"',
    );
  });
  it.each([
    ['cloud', 'location'],
    ['record-rules', 'authorization.recordRules'],
    ['scope', 'keyScope'],
    ['metadata', 'metadata (missing "device-id")'],
    ['active-retention', 'retention.activeDays'],
  ])('rejects an unsupported client adapter: %s', (kind, diagnostic) => {
    const policy = structuredClone(vaultPolicy(legacyVaultProduct));
    const domain = policy.domains[1];

    if (domain.readers !== 'client-keys-only') {
      throw new Error('synthetic_fixture_invalid');
    }

    if (kind === 'cloud') {
      domain.location = 'cloud';
      delete domain.objectBackedRecovery;
    } else if (kind === 'record-rules') {
      domain.authorization.recordRules = 'domain-required';
    } else if (kind === 'scope') {
      domain.authorization.scope = 'tenant';
    } else if (kind === 'metadata') {
      domain.visibleMetadata = domain.visibleMetadata.filter((field) => field !== 'device-id');
    } else if (kind === 'active-retention') {
      domain.retention.activeDays = 1;
    }

    expect(() => validatePersistenceComposition(policy)).toThrow(
      `persistence_adapter_unsupported: domain "private-resources" rejects ${diagnostic}`,
    );
  });
});
