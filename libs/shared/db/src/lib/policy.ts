import { z } from 'zod';

const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const days = z.number().int().min(0).max(36_500);
const positiveInteger = z.number().int().min(1).max(2_147_483_647);

export const authorizationPolicySchema = z.strictObject({
  identity: z.literal('verified-cloud-session'),
  default: z.literal('deny'),
  scope: z.enum(['tenant', 'group', 'resource']),
  recordRules: z.enum(['inherit', 'domain-required']),
});

export const visibleMetadataSchema = z.enum([
  'tenant-id',
  'group-id',
  'resource-id',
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
]);

const domainFields = {
  domain: identifier,
  classification: z.enum(['public', 'internal', 'confidential', 'restricted']),
  location: z.enum(['local', 'cloud', 'synchronized']),
  authorization: authorizationPolicySchema,
  visibleMetadata: z.array(visibleMetadataSchema).max(visibleMetadataSchema.options.length),
  retention: z.strictObject({
    activeDays: positiveInteger.nullable(),
    deletionGraceDays: days,
    cloudBackupDays: days,
    tombstoneDays: days,
    offlineWindowDays: days,
  }),
  quotas: z.strictObject({
    maxUnitBytes: positiveInteger,
    maxScopeBytes: positiveInteger,
    maxUnits: positiveInteger,
  }),
};

const serverCapabilities = z.strictObject({
  search: z.boolean(),
  analytics: z.boolean(),
  ai: z.boolean(),
  jobs: z.boolean(),
});
const noServerProcessing = z.strictObject({
  search: z.literal(false),
  analytics: z.literal(false),
  ai: z.literal(false),
  jobs: z.literal(false),
});
const serverProcessingSettings = new Set<string>(Object.keys(noServerProcessing.shape));

function hasScopeMetadata(policy: {
  location: 'cloud' | 'local' | 'synchronized';
  authorization: { scope: 'tenant' | 'group' | 'resource' };
  visibleMetadata: z.infer<typeof domainFields.visibleMetadata>;
}): boolean {
  if (policy.location === 'synchronized') {
    const required = ['tenant-id', 'object-id', 'revision', 'generation', 'tombstone', 'checkpoint'] as const;

    if (required.some((field) => !policy.visibleMetadata.includes(field))) {
      return false;
    }
  }

  if (policy.location === 'local' || policy.authorization.scope === 'tenant') {
    return true;
  }

  const scopeMetadata = policy.authorization.scope === 'group' ? 'group-id' : 'resource-id';

  return policy.visibleMetadata.includes(scopeMetadata);
}

export const domainPolicySchema = z
  .discriminatedUnion('readers', [
    z.strictObject({
      ...domainFields,
      readers: z.literal('server-authorized'),
      location: z.literal('cloud'),
      keyScope: z.literal('none'),
      recovery: z.literal('server-managed'),
      serverProcessing: serverCapabilities,
    }),
    z.strictObject({
      ...domainFields,
      readers: z.literal('client-keys-only'),
      keyScope: z.enum(['tenant', 'group', 'resource']),
      recovery: z.enum(['none', 'user-held-recovery-key']),
      objectBackedRecovery: z.literal('user-held-recovery-key').optional(),
      serverProcessing: noServerProcessing,
    }),
  ])
  .superRefine((policy, context) => {
    const reject = (setting: keyof typeof policy) =>
      context.addIssue({ code: 'custom', path: [setting], message: 'persistence_policy_invalid' });

    if (
      new Set(policy.visibleMetadata).size !== policy.visibleMetadata.length ||
      (policy.location === 'local'
        ? policy.visibleMetadata.length > 0
        : !policy.visibleMetadata.includes('tenant-id')) ||
      !hasScopeMetadata(policy)
    ) {
      reject('visibleMetadata');
    }

    if (policy.quotas.maxUnitBytes > policy.quotas.maxScopeBytes) {
      reject('quotas');
    }

    if (
      (policy.location === 'local' && policy.retention.cloudBackupDays !== 0) ||
      (policy.location === 'synchronized' && policy.retention.tombstoneDays < policy.retention.offlineWindowDays)
    ) {
      reject('retention');
    }

    if (policy.readers !== 'client-keys-only') {
      return;
    }

    if (policy.objectBackedRecovery && policy.location !== 'synchronized') {
      reject('recovery');
    }

    const scopeMetadata = { tenant: 'tenant-id', group: 'group-id', resource: 'resource-id' } as const;

    if (policy.location !== 'local' && !policy.visibleMetadata.includes(scopeMetadata[policy.keyScope])) {
      reject('visibleMetadata');
    }
  });

export const productPolicySchema = z
  .strictObject({
    version: z.literal(1),
    product: identifier,
    mode: z.enum(['saas', 'zk', 'hybrid']),
    identity: z.strictObject({ location: z.literal('cloud'), readers: z.literal('server-authorized') }),
    domains: z.array(domainPolicySchema).min(1).max(64),
  })
  .superRefine((policy, context) => {
    const names = policy.domains.map((domain) => domain.domain);
    const hasServer = policy.domains.some((domain) => domain.readers === 'server-authorized');
    const hasClient = policy.domains.some((domain) => domain.readers === 'client-keys-only');
    let mode: 'hybrid' | 'saas' | 'zk' = 'zk';

    if (hasServer) {
      mode = hasClient ? 'hybrid' : 'saas';
    }

    if (names.includes('identity') || new Set(names).size !== names.length || mode !== policy.mode) {
      context.addIssue({ code: 'custom', message: 'persistence_policy_invalid' });
    }
  });

export type AuthorizationPolicy = z.infer<typeof authorizationPolicySchema>;
export type DomainPolicy = z.infer<typeof domainPolicySchema>;
export type ProductPolicy = z.infer<typeof productPolicySchema>;
export type VisibleMetadata = z.infer<typeof visibleMetadataSchema>;
export type PersistenceAction = 'read' | 'write' | 'share' | 'delete';

const manifestDomains = z.object({ domains: z.array(z.unknown()).max(64) });
const domainName = z.object({ domain: identifier });
const domainSettings = new Set<string>([...Object.keys(domainFields), 'readers', 'keyScope', 'recovery']);

function rejectedSetting(issue: z.core.$ZodIssue): string {
  const field = issue.path[2];

  if (field === 'serverProcessing') {
    const capability = issue.path[3];

    return typeof capability === 'string' && serverProcessingSettings.has(capability) ? capability : field;
  }

  if (field === 'visibleMetadata') {
    return 'metadata';
  }

  if (
    field === 'objectBackedRecovery' ||
    (issue.code === 'unrecognized_keys' && issue.keys.includes('objectBackedRecovery'))
  ) {
    return 'recovery';
  }

  return typeof field === 'string' && domainSettings.has(field) ? field : 'domain settings';
}

/** Configuration validation only: this does not grant access or select an adapter. */
export function parseProductPolicy(input: unknown): ProductPolicy {
  const result = productPolicySchema.safeParse(input);

  if (!result.success) {
    const manifest = manifestDomains.safeParse(input);
    const diagnostics = new Set<string>();

    // Report only validated domain names and known settings, without raw input or Zod messages.
    for (const issue of result.error.issues) {
      const [section, index] = issue.path;

      if (section === 'domains' && typeof index === 'number') {
        const name = domainName.safeParse(manifest.data?.domains[index]);
        const domain = name.success ? `"${name.data.domain}"` : `at index ${index}`;

        diagnostics.add(`domain ${domain} rejects ${rejectedSetting(issue)}`);
      }
    }

    const details = diagnostics.size ? `: ${[...diagnostics].join(', ')}` : '';

    throw new Error(`persistence_policy_invalid${details}`);
  }

  return result.data;
}
