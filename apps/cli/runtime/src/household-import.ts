import { createHash } from 'node:crypto';

import { expenseItemReview, canonicalFinanceInput, formatMoney, safeTerminalText } from '@nive/finance';
import {
  checkHouseholdCapacity,
  householdCapacityNotices,
  householdUsesPurchaseFields,
  parseHouseholdLedger,
  requireWritableHousehold,
  type HouseholdContribution,
  type HouseholdExpense,
} from '@nive/household';

import type { HouseholdSnapshot } from './household-ledger';
import {
  householdAssistantUpgrade,
  householdImportIssueLimit,
  HouseholdImportRowsError,
  type HouseholdImportIssue,
  type HouseholdImportRow,
  type HouseholdReview,
} from './household-protocol';
import type { Approve } from './vault-protocol';

type ImportFile = { scopeId: string; rows: HouseholdImportRow[] };
type ImportRow = HouseholdImportRow & { skipped: boolean };
type Entry = HouseholdExpense | HouseholdContribution;

function entryKey(kind: HouseholdImportRow['kind'], value: Entry): string {
  return canonicalFinanceInput({
    kind,
    value: {
      ...value,
      id: value.id.toLowerCase(),
      ...('payerId' in value ? { payerId: value.payerId.toLowerCase() } : { memberId: value.memberId.toLowerCase() }),
    },
  });
}

function existingEntryKeys(ledger: HouseholdSnapshot['ledger']) {
  const seen = new Map<string, string | null>();
  const remember = (kind: HouseholdImportRow['kind'], entry: Entry) => {
    const id = entry.id.toLowerCase();

    // Older ledgers can have the same UUID in both kinds.
    seen.set(id, seen.has(id) ? null : entryKey(kind, entry));
  };

  for (const entry of ledger.expenses) {
    remember('add-expense', entry);
  }
  for (const entry of ledger.contributions) {
    remember('add-contribution', entry);
  }

  return seen;
}

function planImport({ ledger, active, blocksEnabled }: HouseholdSnapshot, input: ImportFile) {
  const expenses: HouseholdExpense[] = [];
  const contributions: HouseholdContribution[] = [];
  const seen = existingEntryKeys(ledger);
  const participants = new Map(
    ledger.members.filter(({ id }) => active.has(id)).map(({ id }) => [id.toLowerCase(), id]),
  );
  const issues: HouseholdImportIssue[] = [];
  const issue = (row: number, reason: HouseholdImportIssue['reason']) => {
    if (issues.length < householdImportIssueLimit) {
      issues.push({ row, reason });
    }
  };
  const rows: ImportRow[] = [];

  for (const [index, row] of input.rows.entries()) {
    const { currency, kind, value } = row;
    const id = value.id.toLowerCase();
    const key = entryKey(kind, value);
    const previous = seen.get(id);

    if (currency !== ledger.currency) {
      issue(index + 1, 'currency_mismatch');
      continue;
    }

    if (previous !== undefined && previous !== key) {
      issue(index + 1, 'entry_conflict');
      continue;
    }

    const skipped = previous !== undefined;
    const originalParticipant = 'payerId' in value ? value.payerId : value.memberId;
    const participant = participants.get(originalParticipant.toLowerCase());

    if (!skipped && participant === undefined) {
      issue(index + 1, 'participant_unavailable');
      continue;
    }

    // Identical retries have no effect, including entries from former participants.
    if (kind === 'add-expense') {
      const entry = { ...row.value, id, payerId: participant ?? row.value.payerId };

      rows.push({ kind, currency, value: entry, skipped });

      if (!skipped) {
        expenses.push(entry);
      }
    } else {
      const entry = { ...row.value, id, memberId: participant ?? row.value.memberId };

      rows.push({ kind, currency, value: entry, skipped });

      if (!skipped) {
        contributions.push(entry);
      }
    }

    seen.set(id, key);
  }

  if (issues.length) {
    throw new HouseholdImportRowsError(issues);
  }

  const added = expenses.length + contributions.length;
  const counts = { added, skipped: rows.length - added };

  if (!added) {
    return { counts, rows, ledger };
  }

  requireWritableHousehold(ledger, blocksEnabled);
  const candidate = {
    ...ledger,
    expenses: [...ledger.expenses, ...expenses],
    contributions: [...ledger.contributions, ...contributions],
  };

  checkHouseholdCapacity(ledger, candidate, true);

  return { counts, rows, ledger: parseHouseholdLedger(candidate) };
}

type KindTotals = { expenses: number; contributions: number; spent: bigint; contributed: bigint };
const emptyTotals = (): KindTotals => ({ expenses: 0, contributions: 0, spent: 0n, contributed: 0n });

function addToTotals(totals: KindTotals, { kind, value }: HouseholdImportRow): void {
  if (kind === 'add-expense') {
    totals.expenses += 1;
    totals.spent += BigInt(value.amountMinor);
  } else {
    totals.contributions += 1;
    totals.contributed += BigInt(value.amountMinor);
  }
}

function reviewImport(
  snapshot: HouseholdSnapshot,
  plan: ReturnType<typeof planImport>,
  changed: boolean,
): HouseholdReview {
  const { ledger, scopeId, revision } = snapshot;
  const { currency, name, members } = ledger;
  const total = emptyTotals();
  const months = new Map<string, KindTotals>();
  const participants = new Map<string, KindTotals>();
  const names = new Map(members.map(({ id, name: label }) => [id, label]));
  const listing = plan.rows.map(({ skipped, ...row }, index) => {
    if (!skipped) {
      const month = row.value.date.slice(0, 7);
      const id = 'payerId' in row.value ? row.value.payerId : row.value.memberId;
      const monthly = months.get(month) ?? emptyTotals();
      const personal = participants.get(id) ?? emptyTotals();

      addToTotals(total, row);
      addToTotals(monthly, row);
      addToTotals(personal, row);
      months.set(month, monthly);
      participants.set(id, personal);
    }

    return [
      `Row ${index + 1} · ${skipped ? 'Skip' : 'Add'} · ${safeTerminalText(canonicalFinanceInput(row))}`,
      ...(row.kind === 'add-expense' && row.value.account
        ? [`Account label visible to Household members: ${safeTerminalText(row.value.account)}`]
        : []),
      ...expenseItemReview(row.value),
    ].join(' · ');
  });
  const amounts = ({ spent, contributed }: KindTotals) =>
    `Spent ${currency} ${formatMoney(String(spent), currency)} · Contributed ${currency} ${formatMoney(String(contributed), currency)}`;
  const counts = ({ expenses, contributions }: KindTotals) => `${expenses} expenses · ${contributions} contributions`;

  return {
    scopeId,
    revision,
    ...(plan.rows.some((row) => !row.skipped && row.kind === 'add-expense' && row.value.account) && {
      requireDetails: true,
    }),
    summaryLines: [
      ...(!householdUsesPurchaseFields(snapshot.ledger) && householdUsesPurchaseFields(plan.ledger)
        ? [householdAssistantUpgrade]
        : []),
      ...(changed ? ['The Household changed. Review the updated plan.'] : []),
      safeTerminalText(name ?? 'Unnamed Household'),
      `Add ${counts(total)} · Skip ${plan.counts.skipped}`,
      amounts(total),
      ...[...months.keys()].sort().map((month) => `${month} · ${counts(months.get(month)!)}`),
      ...Array.from(
        participants,
        ([id, totals]) => `${safeTerminalText(names.get(id) ?? id)} · ${id} · ${amounts(totals)}`,
      ),
    ],
    lines: listing,
  };
}

function baseKey({ scopeId, tenantId, revision, epoch, generation, ledger, active, blocksEnabled }: HouseholdSnapshot) {
  // The participant roster and write capability can change without a ledger revision.
  return createHash('sha256')
    .update(
      canonicalFinanceInput({
        scopeId,
        tenantId,
        revision,
        epoch,
        generation,
        ledger,
        active: [...active].sort(),
        blocksEnabled,
      }),
    )
    .digest('hex');
}

export async function runHouseholdImport(
  file: ImportFile,
  load: () => Promise<HouseholdSnapshot>,
  signal: AbortSignal,
  approve?: Approve,
) {
  if (!approve) {
    throw new Error('terminal_required');
  }

  let current = await load();
  let changed = false;

  for (;;) {
    signal.throwIfAborted();

    if (current.scopeId.toLowerCase() !== file.scopeId) {
      throw new Error('household_import_scope');
    }

    const plan = planImport(current, file);

    if (!plan.counts.added) {
      return { status: 'imported', data: { ...plan.counts, ...householdCapacityNotices(plan.ledger) } } as const;
    }

    const base = baseKey(current);
    const digest = createHash('sha256')
      .update(canonicalFinanceInput({ kind: 'household-import', base, rows: plan.rows }))
      .digest('hex');
    const approved = await approve(digest, signal, reviewImport(current, plan, changed));

    signal.throwIfAborted();

    if (!approved) {
      return { status: 'declined' } as const;
    }

    if (approved !== digest) {
      throw new Error('plan_changed');
    }

    const fresh = await load();

    current = fresh;
    changed = true;

    if (baseKey(current) !== base) {
      continue;
    }

    try {
      signal.throwIfAborted();

      await current.save(plan.ledger);

      return { status: 'imported', data: { ...plan.counts, ...householdCapacityNotices(plan.ledger) } } as const;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'sync_conflict') {
        throw error;
      }

      const latest = await load();

      current = latest;

      if (baseKey(current) === base) {
        throw error;
      }
    }
  }
}
