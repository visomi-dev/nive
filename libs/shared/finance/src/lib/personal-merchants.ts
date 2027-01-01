import { movementKind } from './household-movements';
import { ledgerMovement, parseLedger, reviseMovement, type Ledger } from './ledger';
import {
  changeMerchants,
  merchantWritesEnabled,
  merchantExpenseMatch,
  merchantMatcher,
  type MerchantIssuer,
  requireMerchantWrites,
  requireMerchant,
  type MerchantChange,
  type MerchantExpense,
} from './merchants';

export function changePersonalMerchants(ledger: Ledger, change: MerchantChange, id: string): Ledger {
  if (change.kind !== 'link' && change.kind !== 'merge') {
    return parseLedger({ ...ledger, merchants: changeMerchants(ledger.merchants, change, id) });
  }

  if (change.kind === 'merge') {
    const merchants = changeMerchants(ledger.merchants, change, id);
    const movements = ledger.movements.map((entry) =>
      entry.movement.kind === 'expense' && entry.movement.merchantId === change.merchantId
        ? {
            ...entry,
            movement: { ...entry.movement, merchantId: change.intoMerchantId },
            revision: (entry.revision ?? 0) + 1,
            revisions: [
              ...(entry.revisions ?? []),
              {
                revision: entry.revision ?? 0,
                movement: entry.movement,
                category: entry.category,
              },
            ],
          }
        : entry,
    );

    return parseLedger({ ...ledger, merchants, movements });
  }

  let next = ledger;

  for (const { expenseId, merchantId } of change.links) {
    const entry = ledgerMovement(next, expenseId);

    if (
      entry.movement.kind !== 'expense' ||
      movementKind(entry) !== 'expense' ||
      entry.pendingHouseholdCopy?.kind === 'contribution'
    ) {
      throw new Error('merchant_expense_required');
    }

    if (entry.voided) {
      throw new Error('movement_voided');
    }

    if (merchantId) {
      requireMerchant(next.merchants, merchantId, true);
    }

    if (entry.movement.merchantId !== (merchantId ?? undefined)) {
      next = reviseMovement(next, expenseId, { movement: { ...entry.movement, merchantId: merchantId ?? undefined } });
    }
  }

  return next === ledger ? ledger : parseLedger(next);
}

export function personalMerchantExpenses(ledger: Ledger): MerchantExpense[] {
  const currencies = new Map(ledger.accounts.map(({ id, currency }) => [id, currency]));

  return ledger.movements.flatMap((entry) => {
    const { movement } = entry;
    const currency = currencies.get(movement.accountId);

    if (!currency || movement.kind !== 'expense' || movementKind(entry) !== 'expense') {
      return [];
    }

    return [
      {
        id: entry.id,
        date: movement.date,
        currency,
        amountMinor: movement.amountMinor,
        label: movement.note,
        merchantId: movement.merchantId,
        issuer: entry.merchantIssuer,
        items: movement.items,
        voided: entry.voided,
      },
    ];
  });
}

export function requirePersonalMerchantWrite(before: Ledger | undefined, after: Ledger) {
  if (merchantWritesEnabled) {
    return;
  }

  const fields = (ledger: Ledger | undefined) => [
    ledger?.merchants ?? [],
    ledger?.merchantRequests ?? [],
    ledger?.pendingCfdi?.flatMap(({ uuid, merchantIssuer }) => (merchantIssuer ? [[uuid, merchantIssuer]] : [])) ?? [],
    ledger?.movements.flatMap(({ id, movement, merchantIssuer }) =>
      movement.kind === 'expense' && (movement.merchantId || merchantIssuer)
        ? [[id, movement.merchantId, merchantIssuer]]
        : [],
    ) ?? [],
  ];

  if (JSON.stringify(fields(before)) !== JSON.stringify(fields(after))) {
    requireMerchantWrites();
  }
}

export function retainPersonalMerchantIssuer(
  ledger: Ledger,
  expenseId: string,
  issuer: MerchantIssuer | undefined,
  match: ReturnType<typeof merchantMatcher> | undefined,
): Ledger {
  if (!issuer || !match) {
    return ledger;
  }

  const entry = ledgerMovement(ledger, expenseId);

  if (
    entry.voided ||
    entry.movement.kind !== 'expense' ||
    movementKind(entry) !== 'expense' ||
    entry.pendingHouseholdCopy?.kind === 'contribution' ||
    entry.merchantIssuer
  ) {
    return ledger;
  }

  const merchantId = entry.movement.merchantId ?? merchantExpenseMatch(match, entry.movement.note, issuer).automatic;

  return reviseMovement(ledger, expenseId, { movement: { ...entry.movement, merchantId }, merchantIssuer: issuer });
}

export function retainSettledMerchantIssuer(
  ledger: Ledger,
  movementId: string | undefined,
  issuer: MerchantIssuer | undefined,
): Ledger {
  if (!movementId || !issuer || !merchantWritesEnabled || !ledger.merchants?.length) {
    return ledger;
  }

  return retainPersonalMerchantIssuer(ledger, movementId, issuer, merchantMatcher(ledger.merchants));
}
