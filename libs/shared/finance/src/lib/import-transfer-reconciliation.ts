import type { ImportReconciliationRow } from './import-reconciliation';
import { importAccountLabel, recordedTransferReview } from './import-reconciliation-targets';
import { importTransferEndpoints, type ImportRow } from './imports';
import type { Currency, ImportRowOutcome, Ledger, MovementImportSource, MovementInput } from './ledger';

export type StatementTransferContext = {
  account: string | number;
  accountName: string | undefined;
  currency: Currency | undefined;
  row: ImportRow;
  recordedOutcome: ImportRowOutcome | undefined;
};

type Movement = Ledger['movements'][number];
type Classification = Pick<ImportReconciliationRow, 'reason' | 'allowedChoices' | 'decision'> & {
  candidateIds?: string[];
};

const bookingDateToleranceDays = 4;
const millisecondsPerDay = 86_400_000;

function nearbyTransferDates(left: string | null, right: string | null) {
  return (
    left !== null &&
    right !== null &&
    Math.abs(Date.parse(left) - Date.parse(right)) <= bookingDateToleranceDays * millisecondsPerDay
  );
}

export function transferRowIssue(
  ledger: Ledger,
  row: ImportRow,
  account: StatementTransferContext['account'],
  currency: Currency,
): ImportReconciliationRow['reason'] | undefined {
  if (!row.transfer || row.category || row.source.format === 'cfdi') {
    return 'incomplete';
  }

  const counterparty = ledger.accounts.find(({ id }) => id === row.transfer?.counterpartyAccountId);

  return !counterparty || counterparty.id === account || counterparty.currency !== currency
    ? 'transfer_account_invalid'
    : undefined;
}

export function sameTransferReference(
  source: MovementImportSource,
  account: StatementTransferContext['account'],
  row: ImportRow,
) {
  return (
    source.transfer?.accountId === account &&
    source.transfer.side === row.transfer?.side &&
    source.reference?.toLowerCase() === row.source.reference?.toLowerCase()
  );
}

// The statement and counterparty currencies are checked before matching. A transfer uses both
// endpoints, while an older expense or income records just its expected leg of the same pair.
function matchesPayment({ row, account }: StatementTransferContext, movement: MovementInput) {
  if (!row.transfer || movement.amountMinor !== row.amountMinor || !nearbyTransferDates(row.date, movement.date)) {
    return false;
  }

  const pair = importTransferEndpoints(account, row.transfer);

  if (movement.kind === 'transfer') {
    return movement.accountId === pair.accountId && movement.destinationId === pair.destinationId;
  }

  return movement.accountId === (movement.kind === 'expense' ? pair.accountId : pair.destinationId);
}

export function verifiedTransferReference({ voided, movement, sources }: Movement, context: StatementTransferContext) {
  const { row, account } = context;

  return (
    !voided &&
    movement.kind === 'transfer' &&
    matchesPayment(context, movement) &&
    sources?.some(
      (source) =>
        sameTransferReference(source, account, row) &&
        source.transfer?.date === row.date &&
        source.transfer?.amountMinor === row.amountMinor &&
        source.transfer?.counterpartyAccountId === row.transfer?.counterpartyAccountId,
    )
  );
}

export function transferClaim(id: string, side: NonNullable<ImportRow['transfer']>['side'] | undefined) {
  return `${id}:${side}`;
}

export function recordedTransferClaims(rows: readonly { recordedOutcome?: ImportRowOutcome }[]) {
  const claims = new Set<string>();

  for (const { recordedOutcome: outcome } of rows) {
    if (outcome?.outcome === 'skip') {
      const claim = outcome.transferClaim;

      if (claim) {
        claims.add(transferClaim(claim.movementId, claim.side));
      }
    } else if (outcome && 'movementId' in outcome && outcome.transferSide) {
      claims.add(transferClaim(outcome.movementId, outcome.transferSide));
    }
  }

  return claims;
}

function legacyPaymentMatches(ledger: Ledger, context: StatementTransferContext) {
  const reference = context.row.source.reference?.toLowerCase();
  const matches = ledger.movements.filter(
    ({ voided, movement }) => !voided && movement.kind !== 'transfer' && matchesPayment(context, movement),
  );

  return {
    found: matches.length > 0,
    sameReference:
      reference !== undefined &&
      matches.some(
        ({ movement, sources }) =>
          movement.accountId === context.account &&
          sources?.some(
            (source) => !source.transfer && source.format !== 'cfdi' && source.reference?.toLowerCase() === reference,
          ),
      ),
  };
}

export function classifyTransferRow(
  ledger: Ledger,
  context: StatementTransferContext,
  recorded: Movement[],
  claimedIds: ReadonlySet<string>,
): Classification {
  const { row } = context;
  const matchesTransfer = (movement: MovementInput) =>
    movement.kind === 'transfer' && matchesPayment(context, movement);
  const matches = ledger.movements.filter(({ voided, movement }) => !voided && matchesTransfer(movement));
  const candidateIds = matches
    .sort((a, b) => Number(b.movement.date === row.date) - Number(a.movement.date === row.date))
    .flatMap(({ id }) => (claimedIds.has(transferClaim(id, row.transfer?.side)) ? [] : [id]));
  const archivedCounterparty = ledger.accounts.some(
    ({ id, archived }) => id === row.transfer?.counterpartyAccountId && archived,
  );
  const legacy = legacyPaymentMatches(ledger, context);
  const allowedChoices: Classification['allowedChoices'] = ['skip'];

  if (!archivedCounterparty && !legacy.sameReference) {
    allowedChoices.unshift('post');
  }

  if (candidateIds.length) {
    allowedChoices.push('link');
  }

  if (legacy.found) {
    return { reason: 'legacy_transfer_match', allowedChoices, candidateIds };
  }

  if (recorded.length || matches.length) {
    const recordedReason = recorded.some(({ voided }) => !voided) ? 'recorded_bank_reference' : 'voided_bank_reference';

    return {
      reason: recorded.length ? recordedReason : 'possible_match',
      allowedChoices,
      candidateIds,
    };
  }

  const historicalMatch = ledger.movements.some(
    ({ voided, movement, revisions }) =>
      (voided === true && matchesTransfer(movement)) ||
      revisions?.some((revision) => matchesTransfer(revision.movement)) === true,
  );

  if (historicalMatch) {
    return { reason: 'historical_match', allowedChoices };
  }

  return archivedCounterparty
    ? { reason: 'transfer_account_invalid', allowedChoices }
    : { reason: 'new', allowedChoices, decision: { action: 'post' } };
}

export function oppositeTransfer(left: StatementTransferContext, right: StatementTransferContext) {
  if (
    left.row.kind !== 'transfer' ||
    right.row.kind !== 'transfer' ||
    !left.row.transfer ||
    !right.row.transfer ||
    left.row.transfer.side === right.row.transfer.side
  ) {
    return false;
  }

  const pair = importTransferEndpoints(left.account, left.row.transfer);
  const other = importTransferEndpoints(right.account, right.row.transfer);

  return (
    pair.accountId === other.accountId &&
    pair.destinationId === other.destinationId &&
    left.row.currency === right.row.currency &&
    left.row.amountMinor === right.row.amountMinor
  );
}

export function includePlannedTransfers(
  entry: ImportReconciliationRow,
  context: StatementTransferContext,
  contexts: readonly (StatementTransferContext & { movementId?: string })[],
  rows: readonly ImportReconciliationRow[],
): ImportReconciliationRow {
  if (!entry.allowedChoices.includes('post')) {
    return entry;
  }

  const reference = context.row.source.reference?.toLowerCase();
  const planned: string[] = [];
  let legacyWarning = false;

  for (const [index, opposite] of contexts.entries()) {
    if (!oppositeTransfer(context, opposite)) {
      continue;
    }

    const near = nearbyTransferDates(context.row.date, opposite.row.date);
    const sameReference = reference !== undefined && reference === opposite.row.source.reference?.toLowerCase();

    if (rows[index].reason === 'legacy_transfer_match' && (near || sameReference)) {
      legacyWarning = true;
    }

    if (near && opposite.movementId && rows[index].allowedChoices.includes('post')) {
      planned.push(opposite.movementId);
    }
  }

  const reviewed: ImportReconciliationRow = legacyWarning
    ? { ...entry, reason: 'legacy_transfer_match', decision: undefined }
    : entry;

  return planned.length
    ? { ...reviewed, allowedChoices: ['post', 'skip', 'link'], candidateIds: [...reviewed.candidateIds, ...planned] }
    : reviewed;
}

export function transferReview(ledger: Ledger, { accountName, row, recordedOutcome }: StatementTransferContext) {
  if (recordedOutcome && 'movementId' in recordedOutcome) {
    const entry = ledger.movements.find(({ id }) => id === recordedOutcome.movementId);

    return recordedTransferReview(ledger, entry?.movement);
  }

  if (row.kind !== 'transfer' || !row.transfer || !accountName) {
    return undefined;
  }

  const counterparty = ledger.accounts.find(({ id }) => id === row.transfer?.counterpartyAccountId);

  if (!counterparty) {
    return undefined;
  }

  const counterpartyName = importAccountLabel(ledger.accounts, counterparty);

  return row.transfer.side === 'debit'
    ? { from: accountName, to: counterpartyName }
    : { from: counterpartyName, to: accountName };
}
