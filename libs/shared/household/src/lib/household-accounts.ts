import { positiveMinor, signedMinor } from '@nive/finance';
import { z } from 'zod';

import { householdLabelSchema } from './household-access';
import type { HouseholdLedger } from './household-ledger';

export const maxHouseholdAccounts = 20;
export const householdSharedAccountSchema = z.strictObject({
  id: z.uuid(),
  name: householdLabelSchema,
  openingMinor: signedMinor,
  openingDate: z.iso.date(),
  archived: z.boolean(),
});

export const householdTransferFields = z.strictObject({
  id: z.uuid(),
  fromAccountId: z.uuid(),
  toAccountId: z.uuid(),
  amountMinor: positiveMinor,
  date: z.iso.date(),
  note: z.string().trim().max(140).optional(),
  voided: z.boolean().optional(),
});

export const householdTransferSchema = householdTransferFields.refine(
  ({ fromAccountId, toAccountId }) => fromAccountId !== toAccountId,
  { message: 'household_transfer_same_account' },
);

export type HouseholdTransfer = z.infer<typeof householdTransferSchema>;
export type HouseholdTransferChange =
  | { kind: 'add-transfer' | 'edit-transfer'; value: Omit<HouseholdTransfer, 'voided'> }
  | { kind: 'void-transfer'; id: string };

export type HouseholdAccount = z.infer<typeof householdSharedAccountSchema>;
export type HouseholdAccountChange =
  | { kind: 'add-account' | 'edit-account'; value: Omit<HouseholdAccount, 'archived'> }
  | { kind: 'archive-account'; id: string };

export function uniqueHouseholdAccounts(accounts: HouseholdAccount[]): boolean {
  const names = accounts.filter(({ archived }) => !archived).map(({ name }) => name.toLowerCase());

  return new Set(accounts.map(({ id }) => id)).size === accounts.length && new Set(names).size === names.length;
}

export const householdSharedAccountsSchema = z
  .array(householdSharedAccountSchema)
  .min(1)
  .max(maxHouseholdAccounts)
  .refine(uniqueHouseholdAccounts);

export function householdAccountIssue(
  ledger: Pick<HouseholdLedger, 'accounts' | 'expenses' | 'contributions' | 'recurring' | 'transfers'>,
) {
  const accounts = new Map(ledger.accounts?.map((account) => [account.id, account]));

  for (const entry of [...ledger.expenses, ...ledger.contributions, ...(ledger.recurring ?? [])]) {
    if (!entry.accountId) {
      continue;
    }

    const account = accounts.get(entry.accountId);

    if (!account) {
      return 'household_account_unavailable';
    }

    if ('date' in entry && entry.date < account.openingDate) {
      return 'household_account_before_opening';
    }

    if ('active' in entry && entry.active && account.archived) {
      return 'household_account_recurring';
    }
  }

  return transferAccountIssue(accounts, ledger.transfers ?? []);
}

function transferAccountIssue(accounts: ReadonlyMap<string, HouseholdAccount>, transfers: HouseholdTransfer[]) {
  for (const { fromAccountId, toAccountId, date } of transfers) {
    const from = accounts.get(fromAccountId);
    const to = accounts.get(toAccountId);

    if (!from || !to) {
      return 'household_account_unavailable';
    }

    if (date < from.openingDate || date < to.openingDate) {
      return 'household_account_before_opening';
    }
  }

  return undefined;
}

export function requireHouseholdAccountChoice(
  ledger: Pick<HouseholdLedger, 'accounts'>,
  accountId: string | null | undefined,
  previous?: string,
): void {
  if (
    accountId &&
    accountId !== previous &&
    !ledger.accounts?.some(({ id, archived }) => id === accountId && !archived)
  ) {
    throw new Error('household_account_unavailable');
  }
}

export function changeHouseholdAccount(ledger: HouseholdLedger, change: HouseholdAccountChange): HouseholdLedger {
  const accounts = ledger.accounts ?? [];

  if (change.kind === 'add-account') {
    if (accounts.length >= maxHouseholdAccounts) {
      throw new Error('household_account_limit');
    }

    const next = [...accounts, householdSharedAccountSchema.parse({ ...change.value, archived: false })];

    if (!uniqueHouseholdAccounts(next)) {
      throw new Error('household_account_duplicate');
    }

    return { ...ledger, accounts: next };
  }

  const id = change.kind === 'archive-account' ? change.id : change.value.id;
  const existing = accounts.find((account) => account.id === id);

  if (!existing) {
    throw new Error('household_account_unavailable');
  }

  const updated = householdSharedAccountSchema.parse(
    change.kind === 'archive-account' ? { ...existing, archived: true } : { ...existing, ...change.value },
  );
  const next = accounts.map((account) => (account === existing ? updated : account));

  if (!uniqueHouseholdAccounts(next)) {
    throw new Error('household_account_duplicate');
  }

  return { ...ledger, accounts: next };
}

export function householdAccountBalances(
  ledger: Pick<HouseholdLedger, 'accounts' | 'expenses' | 'contributions' | 'transfers'>,
) {
  const balances = new Map(ledger.accounts?.map(({ id, openingMinor }) => [id, BigInt(openingMinor)]));

  const shift = (id: string, amount: bigint) => balances.set(id, (balances.get(id) ?? 0n) + amount);

  for (const { accountId, amountMinor, voided } of ledger.contributions) {
    if (accountId && !voided) {
      shift(accountId, BigInt(amountMinor));
    }
  }

  for (const { accountId, amountMinor, voided } of ledger.expenses) {
    if (accountId && !voided) {
      shift(accountId, -BigInt(amountMinor));
    }
  }

  for (const { fromAccountId, toAccountId, amountMinor, voided } of ledger.transfers ?? []) {
    if (!voided) {
      const amount = BigInt(amountMinor);

      shift(fromAccountId, -amount);
      shift(toAccountId, amount);
    }
  }

  return (ledger.accounts ?? []).map((account) => ({ ...account, balanceMinor: balances.get(account.id)!.toString() }));
}
