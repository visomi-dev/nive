import { describe, expect, it } from 'vitest';

import { isBrowserActivity, type ProductFlow } from './activity';

const phases = {
  onboarding: ['goal', 'method', 'shape', 'agent', 'secure', 'import', 'achievement'],
  import: ['read_file', 'review_rows', 'save'],
  budget: ['edit', 'save'],
  debt_plan: ['review', 'approve'],
  goals: ['create'],
  household_invitation: ['create', 'request', 'approve', 'join'],
} satisfies Record<ProductFlow, string[]>;

describe('Nive browser activities', () => {
  it.each(Object.entries(phases))('accepts only the reviewed %s phase and feature events', (flow, allowed) => {
    for (const phase of allowed) {
      for (const outcome of ['success', 'cancelled', 'error']) {
        expect(isBrowserActivity({ kind: 'product_flow', flow, phase, outcome, durationMs: 12 })).toBe(true);
      }
    }
    for (const event of ['opened', 'finished']) {
      expect(isBrowserActivity({ kind: 'product_usage', feature: flow, event })).toBe(true);
    }

    expect(
      isBrowserActivity({ kind: 'product_flow', flow, phase: 'private', outcome: 'success', durationMs: 12 }),
    ).toBe(false);
    expect(isBrowserActivity({ kind: 'product_usage', feature: flow, event: 'abandoned' })).toBe(false);
  });

  it('rejects mismatched phases, unreviewed values and payload fields', () => {
    const flow = { kind: 'product_flow', flow: 'onboarding', phase: 'goal', outcome: 'success', durationMs: 12 };
    const usage = { kind: 'product_usage', feature: 'import', event: 'finished' };

    for (const value of [
      { ...flow, phase: 'read_file' },
      { ...flow, outcome: 'rejected' },
      { ...flow, durationMs: 0.25 },
      { ...flow, durationMs: 3_600_001 },
      { ...flow, flow: 'constructor' },
      { ...usage, feature: 'toString' },
      { ...usage, durationMs: 17 },
    ]) {
      expect(isBrowserActivity(value)).toBe(false);
    }

    for (const field of ['amount', 'merchant', 'category', 'fileName', 'userId', 'householdId', 'url', 'rawError']) {
      expect(isBrowserActivity({ ...flow, [field]: 'SYNTHETIC_PRIVATE_ACTIVITY' })).toBe(false);
      expect(isBrowserActivity({ ...usage, [field]: 'SYNTHETIC_PRIVATE_ACTIVITY' })).toBe(false);
    }
  });
});
