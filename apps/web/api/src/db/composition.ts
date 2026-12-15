import { parseProductPolicy, type ProductPolicy } from '@visomi-stack/shared-db';

/** Current adapters fail composition rather than pretending unsupported server capabilities exist. */
export function validatePersistenceComposition(input: ProductPolicy): ProductPolicy {
  const policy = parseProductPolicy(input);

  for (const domain of policy.domains) {
    const reject = (reason: string): never => {
      throw new Error(`persistence_adapter_unsupported: domain "${domain.domain}" rejects ${reason}`);
    };

    if (domain.readers === 'server-authorized') {
      if (domain.classification !== 'internal') {
        reject(`classification "${domain.classification}" (SaaS records require "internal")`);
      }

      // SaaS record responses always expose the record ID and revision.
      const missing = (['object-id', 'revision'] as const).find((field) => !domain.visibleMetadata.includes(field));

      if (missing) {
        reject(`metadata (missing "${missing}")`);
      }

      const unsupported = (['analytics', 'ai', 'jobs'] as const).find(
        (capability) => domain.serverProcessing[capability],
      );

      if (unsupported) {
        reject(unsupported);
      }
    } else if (domain.location !== 'local') {
      const required = [
        'tenant-id',
        'object-id',
        'revision',
        'generation',
        'schema-version',
        'ciphertext-bytes',
        'timestamp',
        'tombstone',
        'device-id',
        'recipient-id',
        'checkpoint',
        'public-key',
        'enrollment-challenge',
        'operation-id',
        'authorization-epoch',
        'unit-kind',
      ] as const;
      const rank = { tenant: 0, group: 1, resource: 2 };

      if (domain.location !== 'synchronized') {
        reject('location');
      }

      if (domain.retention.activeDays !== null) {
        reject('retention.activeDays');
      }

      if (domain.authorization.recordRules !== 'inherit') {
        reject('authorization.recordRules');
      }

      if (rank[domain.keyScope] > rank[domain.authorization.scope]) {
        reject('keyScope');
      }

      const missing = required.find((field) => !domain.visibleMetadata.includes(field));

      if (missing) {
        reject(`metadata (missing "${missing}")`);
      }
    }
  }

  return policy;
}
