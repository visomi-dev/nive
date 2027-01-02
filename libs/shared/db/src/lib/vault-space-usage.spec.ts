import { describe, expect, it } from 'vitest';

import {
  shouldWarnVaultSpace,
  vaultSpacePercent,
  vaultSpaceUsageBody,
  vaultSpaceUsageResponseSchema,
} from './vault-space-usage';

describe('vault space usage', () => {
  const limitBytes = 64 * 1024 * 1024;
  const threshold = Math.ceil((limitBytes * 4) / 5);

  it.each([
    [threshold - 1, false],
    [threshold, true],
    [limitBytes, true],
  ])('computes the warning for %s charged bytes', (usedBytes, warning) => {
    const usage = vaultSpaceUsageResponseSchema.parse({ usedBytes, limitBytes, historyCleanupEnabled: false });

    expect(shouldWarnVaultSpace(usage)).toBe(warning);
  });

  it.each([
    [999, 99],
    [1000, 100],
    [1001, 100],
  ])('rounds %s of 1000 bytes to %s percent', (usedBytes, percent) => {
    expect(vaultSpacePercent({ usedBytes, limitBytes: 1000 })).toBe(percent);
  });

  it('keeps the disabled reply explicit and the enabled reply limited to usage and cleanup', () => {
    expect(shouldWarnVaultSpace(vaultSpaceUsageResponseSchema.parse({ enabled: false }))).toBe(false);
    expect(vaultSpaceUsageResponseSchema.safeParse({ enabled: false, usedBytes: 0 }).success).toBe(false);
    expect(
      vaultSpaceUsageResponseSchema.safeParse({ usedBytes: 0, limitBytes, historyCleanupEnabled: false, id: 'extra' })
        .success,
    ).toBe(false);
    expect(vaultSpaceUsageBody(1, 'synthetic-csrf')).toEqual(['vault-space-usage', 1, 'synthetic-csrf']);
  });
});
