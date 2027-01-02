import { z } from 'zod';

import { accountRecord, signedTotalMinor } from './accounts';
import { importAccountLabel, importAccountReviewLabel } from './import-reconciliation-targets';
import type { ImportReconciliationPlan } from './import-reconciliation-plan';
import { importTransferEndpoints } from './imports';
import {
  accountAmounts,
  accountInput,
  currency as currencySchema,
  validateMovement,
  type Ledger,
  type MovementInput,
} from './ledger';

export const importDebtPaymentContextSchema = z.strictObject({
  today: z.iso.date(),
  accounts: z
    .array(
      z.strictObject({
        id: z.uuid(),
        name: importAccountReviewLabel,
        currency: currencySchema,
        debt: z.boolean(),
        beforeMinor: signedTotalMinor,
        openingMinor: signedTotalMinor.optional(),
      }),
    )
    .max(108),
});

type ImportDebtPaymentContext = z.infer<typeof importDebtPaymentContextSchema>;
type Transfer = Extract<MovementInput, { kind: 'transfer' }>;
type Payment = Pick<Transfer, 'accountId' | 'destinationId' | 'amountMinor' | 'date'>;

function importPayment(
  plan: Pick<ImportReconciliationPlan, 'batch'>,
  accountIds: readonly (string | null)[],
  { group, row }: ImportReconciliationPlan['rows'][number]['position'],
): Payment | undefined {
  const input = plan.batch.groups[group - 1].rows[row - 1];
  const id = accountIds[group - 1];

  if (id && input.kind === 'transfer' && input.transfer && input.date && input.amountMinor) {
    return { ...importTransferEndpoints(id, input.transfer), date: input.date, amountMinor: input.amountMinor };
  }

  return undefined;
}

export function importDebtPaymentContext(
  ledger: Ledger,
  plan: Pick<ImportReconciliationPlan, 'batch' | 'rows'>,
  accountIds: readonly (string | null)[],
  today: string,
): ImportDebtPaymentContext | undefined {
  const accounts = new Map(ledger.accounts.filter(({ archived }) => !archived).map((account) => [account.id, account]));

  for (const [index, { account }] of plan.batch.groups.entries()) {
    const id = accountIds[index];

    if (id && !accounts.has(id)) {
      const proposed = accountInput.safeParse(account);

      if (proposed.success) {
        accounts.set(id, { ...proposed.data, id });
      }
    }
  }

  const ids = new Set<string>();

  for (const { position } of plan.rows) {
    const payment = importPayment(plan, accountIds, position);

    if (payment && accounts.get(payment.destinationId)?.profile?.kind === 'debt' && accounts.has(payment.accountId)) {
      ids.add(payment.accountId);
      ids.add(payment.destinationId);
    }
  }

  if (!ids.size) {
    return undefined;
  }

  const balances = accountAmounts(ledger, today);

  return {
    today,
    accounts: [...ids].map((id) => {
      const account = accounts.get(id)!;

      return {
        id,
        name: importAccountLabel([...accounts.values()], account),
        currency: account.currency,
        debt: account.profile?.kind === 'debt',
        beforeMinor: balances.get(id)?.toString() ?? account.openingMinor,
        openingMinor: account.openingMinor,
      };
    }),
  };
}

function paymentTotals(payments: readonly Payment[]) {
  const totals = new Map<string, { count: number; total: bigint; openingChange: bigint }>();

  for (const { accountId, destinationId, amountMinor } of payments) {
    const amount = BigInt(amountMinor);

    for (const [id, change] of [
      [accountId, amount],
      [destinationId, -amount],
    ] as const) {
      const current = totals.get(id) ?? { count: 0, total: 0n, openingChange: 0n };

      totals.set(id, {
        count: current.count + 1,
        total: current.total + amount,
        openingChange: current.openingChange + change,
      });
    }
  }

  return totals;
}

export function reviewImportDebtPayments(
  context: ImportDebtPaymentContext,
  plan: Pick<ImportReconciliationPlan, 'batch' | 'rows'>,
  accountIds: readonly (string | null)[],
) {
  const { accounts, today } = context;
  const debts = new Set(accounts.filter(({ debt }) => debt).map(({ id }) => id));
  const payments: Payment[] = [];
  let future = 0;
  let currentMonth = 0;
  let other = 0;

  for (const { position, decision, recordedOutcome } of plan.rows) {
    if (recordedOutcome || !decision || decision.action === 'skip' || decision.action === 'link') {
      continue;
    }

    const payment = importPayment(plan, accountIds, position);

    if (decision.action !== 'post' || !payment || !debts.has(payment.destinationId)) {
      other++;
    } else if (payment.date > today) {
      future++;
    } else {
      payments.push(payment);
      currentMonth += Number(payment.date.slice(0, 7) === today.slice(0, 7));
    }
  }

  const totals = paymentTotals(payments);

  return {
    future,
    currentMonth,
    other,
    accounts: accounts.flatMap(({ id, name, currency, beforeMinor, openingMinor }) => {
      const total = totals.get(id);

      return total
        ? [
            {
              id,
              name,
              currency,
              beforeMinor,
              afterMinor: beforeMinor,
              count: total.count,
              totalMinor: total.total.toString(),
              openingChanges: total.openingChange !== 0n,
              ...(openingMinor !== undefined && {
                openingBeforeMinor: openingMinor,
                openingAfterMinor: (BigInt(openingMinor) + total.openingChange).toString(),
              }),
            },
          ]
        : [];
    }),
  };
}

export function preserveImportedDebtPayments(
  ledger: Ledger,
  posted: readonly Ledger['movements'][number][],
  today: string,
): Ledger {
  const date = z.iso.date().parse(today);
  const debts = new Set(ledger.accounts.filter(({ profile }) => profile?.kind === 'debt').map(({ id }) => id));
  const existing = new Set(ledger.movements.map(({ id }) => id));
  const payments: Transfer[] = [];

  for (const { id, movement, voided } of posted) {
    if (voided || movement.kind !== 'transfer' || movement.date > date || !debts.has(movement.destinationId)) {
      continue;
    }

    if (existing.has(id)) {
      throw new Error('movement_conflict');
    }

    existing.add(id);
    validateMovement(ledger, movement);
    payments.push(movement);
  }

  if (!payments.length) {
    return ledger;
  }

  const totals = paymentTotals(payments);
  const accounts = ledger.accounts.map((account) => {
    const change = totals.get(account.id)?.openingChange;

    if (!change) {
      return account;
    }

    const openingMinor = (BigInt(account.openingMinor) + change).toString();
    const adjusted = accountRecord.safeParse({ ...account, openingMinor });

    if (!adjusted.success) {
      throw new Error('import_opening_limit');
    }

    return adjusted.data;
  });

  return { ...ledger, accounts };
}
