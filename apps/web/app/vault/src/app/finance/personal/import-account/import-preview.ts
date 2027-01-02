import { computed, signal } from '@angular/core';
import {
  accountInput,
  formatMoney,
  importAccountLabel,
  notItemizedMinor,
  type Currency,
  type ImportGroup,
  type ImportReconciliationRow,
  type ImportReconciliationTarget,
  type ImportRow,
  type Ledger,
} from '@nive/finance';

import { invoiceResult, movementTitle, previewRows, reasonLabel, shortDate } from './import-row-view';

export type ReviewedImportAccount = { accountId: string | null; group: ImportGroup; rows: ImportReconciliationRow[] };
export type ImportAccountPreview = { plan: ReviewedImportAccount; applyEffects: boolean; after?: Ledger };

export function previewAccount(preview: ImportAccountPreview | null, accounts: Ledger['accounts'], ledger: Ledger) {
  if (!preview?.plan.accountId) {
    return undefined;
  }

  const { account } = preview.plan.group;

  if (preview.applyEffects && account && 'name' in account) {
    return accountInput.parse(account);
  }

  const existing = accounts.find(({ id }) => id === preview.plan.accountId);

  return existing && { ...existing, name: importAccountLabel(ledger.accounts, existing) };
}

export function previewEntries(
  plan: ReviewedImportAccount | undefined,
  {
    original,
    ledger,
    hasHeading,
    targets,
    locale,
    fileName,
    format,
  }: {
    original: ImportGroup;
    ledger: Ledger;
    hasHeading: boolean;
    targets: ReadonlyMap<string, ImportReconciliationTarget>;
    locale: string;
    fileName: string;
    format: (minor: string, currency: Currency) => string;
  },
) {
  if (!plan) {
    return [];
  }

  const { group, rows } = plan;
  const account = hasHeading ? '' : statementAccountName(ledger, group.account ?? original.account);
  const recordedAccounts = recordedStatementAccounts(ledger, rows);

  return previewRows(rows, group).map((entry) => {
    const index = entry.position.row - 1;
    const row = group.rows[index];
    const total = row.amountMinor && row.currency ? format(row.amountMinor, row.currency) : '';

    if (row.source.format === 'cfdi') {
      return { entry, row, total };
    }

    const originalRow = original.rows[index];
    const { recordedOutcome } = entry;
    const recorded =
      recordedOutcome && 'movementId' in recordedOutcome && recordedAccounts.get(recordedOutcome.movementId);
    const rowAccount =
      recorded && recorded !== plan.accountId ? statementAccountName(ledger, { id: recorded }) : account;
    const summary = statementSummary(row, entry, targets, locale, rowAccount);
    const statement = {
      ...summary,
      open: signal(false),
      facts: computed(() =>
        statementFacts({ row, original: originalRow, entry, target: summary.target, ledger, fileName, locale }),
      ),
      originals: computed(() => originalStatementFacts(row, originalRow, ledger, locale)),
    };

    return { entry, row, total, statement };
  });
}

const kinds = {
  expense: $localize`:@@personalMovementExpense:Expense`,
  income: $localize`:@@personalMovementIncome:Income`,
  transfer: $localize`:@@personalMovementTransfer:Transfer`,
};

const amountLabel = $localize`:@@personalMovementAmount:Amount`;
const dateLabel = $localize`:@@personalMovementDate:Date`;
const typeLabel = $localize`:@@personalMovementKind:Movement type`;
const noteLabel = $localize`:@@personalMovementNote:Note`;
const categoryLabel = $localize`:@@importCategory:Budget category`;
const counterpartyLabel = $localize`:@@importTransferCounterparty:Other account`;
const sideLabel = $localize`:@@importTransferSide:Debit or credit`;
const missing = $localize`:@@importOriginalEmpty:Empty`;
const transferSides = {
  debit: $localize`:@@importTransferDebit:Money left this account (debit)`,
  credit: $localize`:@@importTransferCredit:Money entered this account (credit)`,
};

function statementAccountName(ledger: Ledger, selection: ImportGroup['account']): string {
  if (selection && 'name' in selection) {
    return selection.name ?? '';
  }

  return accountName(ledger, selection?.id) ?? '';
}

function recordedStatementAccounts(ledger: Ledger, rows: ImportReconciliationRow[]) {
  const recorded = new Set(
    rows.flatMap(({ recordedOutcome }) =>
      recordedOutcome && 'movementId' in recordedOutcome ? [recordedOutcome.movementId] : [],
    ),
  );

  return new Map<string, string>(
    recorded.size
      ? ledger.movements.flatMap(({ id, movement }) => (recorded.has(id) ? [[id, movement.accountId]] : []))
      : [],
  );
}

function accountName(ledger: Ledger, id: string | undefined) {
  const account = id ? ledger.accounts.find((item) => item.id === id) : undefined;

  return account && importAccountLabel(ledger.accounts, account);
}

function possibleDuplicate(entry: ImportReconciliationRow) {
  return entry.reason === 'possible_match' || entry.reason === 'competing_match';
}

function statementWarning(entry: ImportReconciliationRow, matched: boolean) {
  if (possibleDuplicate(entry)) {
    return matched ? '' : $localize`:@@importPossibleDuplicate:Possible duplicate`;
  }

  return entry.reason === 'new' ? '' : reasonLabel(entry);
}

function statementResult(
  entry: ImportReconciliationRow,
  row: ImportRow,
  targets: ReadonlyMap<string, ImportReconciliationTarget>,
  locale: string,
) {
  if (entry.recordedOutcome?.outcome === 'skip') {
    return $localize`:@@importResultSkipped:Skipped`;
  }

  const action = entry.decision?.action;

  if (entry.reason !== 'replay' && (action === 'link' || action === 'skip')) {
    return invoiceResult(entry, row, targets, locale);
  }

  return '';
}

function statementSummary(
  row: ImportRow,
  entry: ImportReconciliationRow,
  targets: ReadonlyMap<string, ImportReconciliationTarget>,
  locale: string,
  account: string,
) {
  const title = row.note || movementTitle;
  const position = entry.position.row;
  const { decision } = entry;
  const target = decision?.action === 'link' ? targets.get(decision.targetId) : undefined;
  const transfer = entry.transfer ?? target?.transfer;

  return {
    title,
    date: row.date ? shortDate(row.date, locale) : $localize`:@@importNoDate:No date`,
    account: transfer ? `${transfer.from} → ${transfer.to}` : account,
    kind: row.kind && (row.kind !== 'transfer' || !transfer) ? kinds[row.kind] : '',
    result: statementResult(entry, row, targets, locale),
    target,
    warning: statementWarning(entry, Boolean(target)),
    detailsLabel: $localize`:@@importViewStatementDetails:View details for ${title}:NAME:, row ${position}:POSITION:`,
  };
}

function exactAmount({ amountMinor, currency }: Pick<ImportRow, 'amountMinor' | 'currency'>): string | undefined {
  return amountMinor && currency ? `${formatMoney(amountMinor, currency)} ${currency}` : undefined;
}

function statementSourceFacts(
  { source }: ImportRow,
  identity: ImportReconciliationRow['sourceIdentity'],
  fileName: string,
) {
  const position = identity.kind === 'file' ? identity.position : undefined;

  return [
    { label: $localize`:@@importSourceFormat:Format`, value: source.format.toUpperCase() },
    { label: $localize`:@@importSourceFile:File`, value: fileName },
    { label: $localize`:@@importSourceDocument:Document`, value: source.document },
    { label: $localize`:@@importSourceSheet:Sheet`, value: source.sheet ?? position?.sheet },
    { label: $localize`:@@importPageLabel:Page`, value: source.page ?? position?.page },
    { label: $localize`:@@importRowLabel:Position`, value: source.row ?? position?.row },
    { label: $localize`:@@importBankReference:Bank reference`, value: source.reference },
  ];
}

function matchedFacts(
  { date, note, transfer, bankReferences, cfdiReferences }: ImportReconciliationTarget,
  locale: string,
) {
  return [
    { label: $localize`:@@importLinkMovementDate:Movement date`, value: shortDate(date, locale) },
    { label: $localize`:@@importMatchedNote:Matched transaction note`, value: note },
    {
      label: $localize`:@@importMatchedAccounts:Matched transaction accounts`,
      value: transfer && `${transfer.from} → ${transfer.to}`,
    },
    ...(bankReferences ?? []).map((value) => ({
      label: $localize`:@@importMatchedBankReference:Matched transaction reference`,
      value,
    })),
    ...(cfdiReferences ?? []).map((value) => ({ label: $localize`:@@importCfdiUuid:CFDI UUID`, value })),
  ];
}

function itemFacts({ items, amountMinor, currency }: ImportRow) {
  if (!items?.length || !amountMinor) {
    return [];
  }

  const remainder = notItemizedMinor({ items, amountMinor });

  return [
    { label: $localize`:@@householdPurchaseItems:Items`, value: items.length },
    ...items.map(({ name, quantity, amountMinor: itemAmount }) => ({
      label: `${name} (${quantity})`,
      value: exactAmount({ currency, amountMinor: itemAmount }),
    })),
    {
      label: $localize`:@@importUnitemizedAmount:Not itemized`,
      value: remainder > 0n ? exactAmount({ currency, amountMinor: remainder.toString() }) : undefined,
    },
  ];
}

function statementFacts({
  row,
  original,
  entry,
  target,
  ledger,
  fileName,
  locale,
}: {
  row: ImportRow;
  original: ImportRow;
  entry: ImportReconciliationRow;
  target: ImportReconciliationTarget | undefined;
  ledger: Ledger;
  fileName: string;
  locale: string;
}) {
  const existing = target && ledger.movements.find(({ id }) => id === target.id);
  const addsCategory = existing && !existing.category;
  const saves = entry.decision && entry.decision.action !== 'skip';
  const note = row.note.length ? row.note : missing;

  return [
    ...statementSourceFacts(row, entry.sourceIdentity, fileName),
    { label: amountLabel, value: exactAmount(row) },
    { label: typeLabel, value: row.kind && kinds[row.kind] },
    { label: noteLabel, value: row.note === original.note ? undefined : note },
    {
      label: target ? $localize`:@@importLinkStatementDate:Statement date` : dateLabel,
      value: row.date && shortDate(row.date, locale),
    },
    {
      label: addsCategory ? $localize`:@@importCategoryToAdd:Category to add` : categoryLabel,
      value: row.category,
    },
    ...(target ? matchedFacts(target, locale) : []),
    {
      label: $localize`:@@importMatchReason:Reason for review`,
      value: possibleDuplicate(entry) ? reasonLabel(entry) : undefined,
    },
    ...(saves ? itemFacts(row) : []),
  ].filter(({ value }) => value);
}

function editableFacts(row: ImportRow, ledger: Ledger, locale: string) {
  const { transfer } = row;

  return [
    { label: dateLabel, value: row.date && shortDate(row.date, locale) },
    { label: amountLabel, value: exactAmount(row) },
    { label: typeLabel, value: row.kind && kinds[row.kind] },
    { label: noteLabel, value: row.note.length ? row.note : undefined },
    { label: categoryLabel, value: row.category },
    { label: counterpartyLabel, value: accountName(ledger, transfer?.counterpartyAccountId) },
    { label: sideLabel, value: transfer && transferSides[transfer.side] },
  ];
}

function originalStatementFacts(row: ImportRow, original: ImportRow, ledger: Ledger, locale: string) {
  const revised = editableFacts(row, ledger, locale);

  return editableFacts(original, ledger, locale)
    .filter(({ value }, index) => (value ?? undefined) !== (revised[index].value ?? undefined))
    .map(({ label, value }) => ({ label, value: value ?? missing }));
}
