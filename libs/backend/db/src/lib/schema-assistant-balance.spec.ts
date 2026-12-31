import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';

import { assistantJobs } from './schema-assistant';
import {
  assistantBalanceAccounts,
  assistantBalanceLedger,
  assistantBalanceMonths,
  assistantGrantEmails,
} from './schema-assistant-balance';
import { users } from './schema-auth';

it('cascades account and job data while retaining just a fingerprint and anonymous monthly aggregates', () => {
  const accounts = getTableConfig(assistantBalanceAccounts);
  const ledger = getTableConfig(assistantBalanceLedger);
  const months = getTableConfig(assistantBalanceMonths);
  const grantEmails = getTableConfig(assistantGrantEmails);

  expect(accounts.foreignKeys.map((key) => [key.reference().foreignTable, key.onDelete])).toEqual([[users, 'cascade']]);
  expect(ledger.foreignKeys.map((key) => [key.reference().foreignTable, key.onDelete])).toEqual([
    [assistantBalanceAccounts, 'cascade'],
    [assistantJobs, 'cascade'],
  ]);
  expect(accounts.checks.map(({ name }) => name)).toContain('assistant_balance_nonnegative');
  expect(ledger.primaryKeys[0].columns.map(({ name }) => name)).toEqual(['operation_id', 'kind']);
  expect(grantEmails.columns.map(({ name }) => name)).toEqual(['fingerprint']);
  expect(grantEmails.foreignKeys).toEqual([]);
  expect(months.columns.map(({ name }) => name)).toEqual(['month', 'model_micro_usd', 'server_ms', 'notice']);
  expect(months.foreignKeys).toEqual([]);
});
