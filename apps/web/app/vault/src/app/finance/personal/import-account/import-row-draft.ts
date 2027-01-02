import {
  accountInput,
  formatMoney,
  parseMoney,
  positiveMinor,
  type Currency,
  type ImportReconciliationRow,
  type ImportRow,
} from '@nive/finance';

export type DraftRow = {
  id: string;
  original: ImportRow;
  amount: string;
  code: Currency | '';
  date: string;
  kind: ImportRow['kind'];
  side: NonNullable<ImportRow['transfer']>['side'] | '';
  counterpartyAccountId: string;
  category: string;
  note: string;
  confirmed: boolean;
  detailsOpen: boolean;
  choice: string;
};

export function draftImportRow(original: ImportRow): DraftRow {
  return {
    id: crypto.randomUUID(),
    original,
    date: original.date ?? '',
    code: original.currency ?? '',
    amount: original.amountMinor && original.currency ? formatMoney(original.amountMinor, original.currency) : '',
    category: original.category ?? '',
    note: original.note,
    kind: original.kind,
    side: original.transfer?.side ?? '',
    counterpartyAccountId: original.transfer?.counterpartyAccountId ?? '',
    confirmed: false,
    detailsOpen: false,
    choice: '',
  };
}

export function draftMinor(amount: string, code: Currency | ''): string | null {
  try {
    return code ? parseMoney(amount, code) : null;
  } catch {
    return null;
  }
}

export function draftAccount({
  id,
  name,
  code,
  opening,
}: {
  id: string;
  name: string;
  code: Currency | '';
  opening: string;
}) {
  const account = accountInput.safeParse({ name, currency: code, openingMinor: draftMinor(opening, code) }).data;

  return account ? { id, account } : undefined;
}

export function importRowFromDraft(item: DraftRow): ImportRow {
  if (item.original.cfdi) {
    return item.original;
  }

  return {
    ...item.original,
    currency: item.code || null,
    date: item.date || null,
    kind: item.kind,
    category: item.kind === 'transfer' ? null : item.category.trim() || null,
    note: item.note,
    amountMinor: positiveMinor.safeParse(draftMinor(item.amount, item.code)).data ?? null,
    needsReview: item.original.needsReview && !item.confirmed,
    transfer:
      item.kind === 'transfer' && item.side && item.counterpartyAccountId
        ? { side: item.side, counterpartyAccountId: item.counterpartyAccountId }
        : undefined,
  };
}

export function rowNeedsAttention(row: DraftRow, entry: ImportReconciliationRow | undefined): boolean {
  const transferMissing = row.kind === 'transfer' && (!row.side || !row.counterpartyAccountId);

  return (
    !row.date ||
    !row.code ||
    !row.kind ||
    !positiveMinor.safeParse(draftMinor(row.amount, row.code)).success ||
    (row.original.needsReview && !row.confirmed) ||
    transferMissing ||
    entry?.reason === 'currency_mismatch' ||
    entry?.reason === 'transfer_account_invalid' ||
    entry?.reason === 'incomplete'
  );
}

export function incompleteDetails(row: DraftRow): string {
  if (!row.date) {
    return $localize`:@@importMissingDate:The date is missing. Enter it and confirm the details.`;
  }

  if (!row.code) {
    return $localize`:@@importMissingCurrency:Choose a currency and confirm the details.`;
  }

  if (!row.amount) {
    return $localize`:@@importMissingAmount:Enter the amount and confirm the details.`;
  }

  if (!positiveMinor.safeParse(draftMinor(row.amount, row.code)).success) {
    return $localize`:@@importInvalidAmount:Check the amount and confirm the details.`;
  }

  if (!row.kind) {
    return $localize`:@@importMissingKind:Choose a transaction type and confirm the details.`;
  }

  if (row.kind === 'transfer' && !row.side) {
    return $localize`:@@importMissingSide:Choose debit or credit and confirm the details.`;
  }

  if (row.kind === 'transfer' && !row.counterpartyAccountId) {
    return $localize`:@@importMissingCounterparty:Choose the other account and confirm the details.`;
  }

  return $localize`:@@importReasonIncomplete:Review and confirm these details.`;
}
