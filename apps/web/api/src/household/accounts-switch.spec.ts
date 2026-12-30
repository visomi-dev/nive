import { expect, it, vi } from 'vitest';

import { createApp } from '../app';

import { householdAccountsEnabled } from './accounts-switch';
import { householdRosterFlags } from './blocks-switch';

it('defaults to off and publishes the enabled setting only for Household rosters', () => {
  try {
    vi.stubEnv('HOUSEHOLD_ACCOUNTS', undefined);
    expect(householdAccountsEnabled()).toBe(false);
    expect(householdAccountsEnabled('off')).toBe(false);
    expect(householdAccountsEnabled('on')).toBe(true);
    expect(householdRosterFlags(true, { householdBlocks: false })).toEqual({ household: true });
    expect(householdRosterFlags(true, { householdBlocks: false, householdAccounts: true })).toEqual({
      household: true,
      householdAccounts: true,
    });
    expect(householdRosterFlags(false, { householdBlocks: false, householdAccounts: true })).toEqual({});

    vi.stubEnv('HOUSEHOLD_ACCOUNTS', '');
    expect(() => createApp()).toThrow('HOUSEHOLD_ACCOUNTS must be off or on');
  } finally {
    vi.unstubAllEnvs();
  }
});
