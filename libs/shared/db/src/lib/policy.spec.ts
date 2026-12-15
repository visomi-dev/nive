import { describe, expect, it } from 'vitest';

import { domainPolicySchema, parseProductPolicy } from './policy';
import type { DomainPolicy, ProductPolicy } from './policy';

const operation: DomainPolicy = {
  domain: 'operations',
  classification: 'internal',
  location: 'cloud',
  readers: 'server-authorized',
  keyScope: 'none',
  recovery: 'server-managed',
  authorization: {
    identity: 'verified-cloud-session',
    default: 'deny',
    scope: 'tenant',
    recordRules: 'domain-required',
  },
  visibleMetadata: ['tenant-id', 'object-id', 'revision'],
  retention: {
    activeDays: 90,
    deletionGraceDays: 0,
    cloudBackupDays: 30,
    tombstoneDays: 30,
    offlineWindowDays: 0,
  },
  quotas: { maxUnitBytes: 1_048_576, maxScopeBytes: 67_108_864, maxUnits: 10_000 },
  serverProcessing: { search: true, analytics: false, ai: false, jobs: true },
};
const privateResource: DomainPolicy = {
  ...operation,
  domain: 'private-resources',
  classification: 'restricted',
  location: 'synchronized',
  readers: 'client-keys-only',
  keyScope: 'resource',
  recovery: 'user-held-recovery-key',
  authorization: { ...operation.authorization, scope: 'resource' },
  visibleMetadata: ['tenant-id', 'resource-id', 'object-id', 'revision', 'generation', 'tombstone', 'checkpoint'],
  retention: { ...operation.retention, offlineWindowDays: 30 },
  serverProcessing: { search: false, analytics: false, ai: false, jobs: false },
};
const hybrid: ProductPolicy = {
  version: 1,
  product: 'synthetic-example',
  mode: 'hybrid',
  identity: { location: 'cloud', readers: 'server-authorized' },
  domains: [operation, privateResource],
};

describe('product data policy trust boundary', () => {
  it.each([
    ['saas', [operation]],
    ['zk', [privateResource]],
    ['hybrid', [operation, privateResource]],
  ] as const)('accepts an explicit %s manifest with cloud identity', (mode, domains) => {
    const input = { ...hybrid, mode, domains };

    expect(parseProductPolicy(input)).toEqual(input);
  });

  it.each(['local', 'cloud', 'synchronized'] as const)('allows client-held keys with %s persistence', (location) => {
    const input = {
      ...privateResource,
      location,
      ...(location === 'local'
        ? { visibleMetadata: [], retention: { ...privateResource.retention, cloudBackupDays: 0 } }
        : {}),
    };

    expect(domainPolicySchema.safeParse(input).success).toBe(true);
  });

  it.each(['local', 'synchronized'] as const)('rejects server-readable %s persistence in v1', (location) => {
    expect(domainPolicySchema.safeParse({ ...operation, location }).success).toBe(false);
  });

  it.each(['search', 'analytics', 'ai', 'jobs'] as const)('rejects server %s on a ZK domain', (capability) => {
    const input = {
      ...privateResource,
      serverProcessing: { ...privateResource.serverProcessing, [capability]: true },
    };

    expect(() => parseProductPolicy({ ...hybrid, domains: [operation, input] })).toThrow(
      `persistence_policy_invalid: domain "private-resources" rejects ${capability}`,
    );
  });

  it.each([
    ['recovery', { recovery: 'server-managed' }],
    ['classification', { classification: 'synthetic-marker' }],
    ['metadata', { visibleMetadata: ['tenant-id', 'synthetic-marker'] }],
    ['metadata', { visibleMetadata: [...privateResource.visibleMetadata, 'tenant-id'] }],
    ['metadata', { visibleMetadata: privateResource.visibleMetadata.filter((field) => field !== 'resource-id') }],
    ['metadata', { visibleMetadata: privateResource.visibleMetadata.filter((field) => field !== 'checkpoint') }],
  ])('identifies invalid %s without printing the value', (setting, override) => {
    expect(() => parseProductPolicy({ ...hybrid, domains: [operation, { ...privateResource, ...override }] })).toThrow(
      new Error(`persistence_policy_invalid: domain "private-resources" rejects ${setting}`),
    );
  });

  it.each([
    { recovery: 'none', location: 'cloud' },
    { recovery: 'none', objectBackedRecovery: 'server-managed' },
  ])('rejects an invalid scoped recovery declaration: %j', (override) => {
    const domain = { ...privateResource, objectBackedRecovery: 'user-held-recovery-key', ...override };

    expect(() => parseProductPolicy({ ...hybrid, domains: [operation, domain] })).toThrow(
      'persistence_policy_invalid: domain "private-resources" rejects recovery',
    );
  });

  it('rejects object-backed recovery on a server-readable domain', () => {
    const domain = { ...operation, objectBackedRecovery: 'user-held-recovery-key' };

    expect(() => parseProductPolicy({ ...hybrid, domains: [domain, privateResource] })).toThrow(
      'persistence_policy_invalid: domain "operations" rejects recovery',
    );
  });

  it.each([
    { keyScope: 'record' },
    { keyScope: 'none' },
    { readers: 'server-authorized' },
    { authorization: { ...privateResource.authorization, default: 'allow' } },
    { authorization: { ...privateResource.authorization, identity: 'client-user-id' } },
    { retention: { ...privateResource.retention, tombstoneDays: 29 } },
    { quotas: { ...privateResource.quotas, maxUnitBytes: 67_108_865 } },
    { quotas: { ...privateResource.quotas, maxScopeBytes: Number.MAX_SAFE_INTEGER + 1 } },
    { plaintext: 'synthetic-secret' },
  ])('rejects incoherent or unapproved domain fields: %j', (override) => {
    expect(domainPolicySchema.safeParse({ ...privateResource, ...override }).success).toBe(false);
  });

  it.each([
    { version: 2 },
    { mode: 'saas' },
    { identity: { location: 'local', readers: 'client-keys-only' } },
    { domains: [] },
    { domains: [operation, operation] },
    { domains: [{ ...operation, domain: 'identity' }] },
    { domains: Array.from({ length: 65 }, (_, index) => ({ ...operation, domain: `domain-${index}` })) },
    { fallback: 'server-readable' },
  ])('rejects invalid product settings with a fixed code: %j', (override) => {
    expect(() => parseProductPolicy({ ...hybrid, ...override })).toThrow(/^persistence_policy_invalid$/);
  });

  it('keeps authorization granularity distinct from the key domain', () => {
    const policy = domainPolicySchema.parse({ ...privateResource, keyScope: 'tenant' });

    expect(policy.authorization.recordRules).toBe('domain-required');
    expect(policy.keyScope).toBe('tenant');
  });

  it('rejects cloud metadata and cloud backups for a local-only domain', () => {
    expect(domainPolicySchema.safeParse({ ...privateResource, location: 'local' }).success).toBe(false);
    expect(domainPolicySchema.safeParse({ ...privateResource, location: 'local', visibleMetadata: [] }).success).toBe(
      false,
    );
  });

  it('does not leak input through errors or mutate the caller configuration', () => {
    const original = structuredClone(hybrid);
    const parsed = parseProductPolicy(original);

    parsed.domains[0].visibleMetadata.push('timestamp');
    expect(original).toEqual(hybrid);
    expect(() => parseProductPolicy({ ...hybrid, secret: 'synthetic-marker' })).toThrow(/^persistence_policy_invalid$/);
  });
});
