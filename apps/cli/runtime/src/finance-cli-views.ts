import {
  type expenseItemHistoryResult,
  carryoverExplanation,
  changePlanListing,
  debtPlanReview,
  formatMoney,
  goalContributionReview,
  movementReportKind,
  safeTerminalText,
  type AccountProfile,
  type Currency,
  type DailySummary,
  type forHousehold,
} from '@nive/finance';
import type { z } from 'zod';

import type { financeData } from './finance-protocol';
import { formatShopping } from './shopping-cli';
import { formatSpendingReport } from './spending-report';
import { formatShoppingComparison } from './shopping-comparison-copy';

type FinanceData = z.infer<typeof financeData>;

function paymentMoney(minor: string, currency: Currency): string {
  return `${currency} ${formatMoney(minor, currency)}`;
}

function formatToPay({ current, next, shopping }: Extract<FinanceData, { next: unknown }>): string {
  const groups = [current, next]
    .filter(({ items }) => items.length)
    .map(({ period, totals, items }) =>
      [
        `${period.start} – ${period.end} · ${totals.map(({ totalMinor, currency }) => paymentMoney(totalMinor, currency)).join(' · ')}`,
        ...items.map(({ accountId, date, name, amountMinor, currency }) =>
          [accountId, date, safeTerminalText(name), paymentMoney(amountMinor, currency)].join(' · '),
        ),
      ].join('\n'),
    );

  if (shopping.length) {
    groups.push(
      [
        'Shopping lists',
        ...shopping.map(({ id, name, amountMinor, currency }) =>
          [
            id,
            safeTerminalText(name),
            amountMinor === undefined ? 'No amount' : paymentMoney(amountMinor, currency),
          ].join(' · '),
        ),
      ].join('\n'),
    );
  }

  return groups.join('\n\n') || 'No pending Personal payments.';
}

function formatAccountProfile(profile: AccountProfile, currency: Currency): string[] {
  if (profile.kind !== 'debt') {
    return [profile.kind === 'savings' ? '  Savings' : '  Investment'];
  }

  const rate = `${Math.floor(profile.annualRateBps / 100)}.${String(profile.annualRateBps % 100).padStart(2, '0')}%`;
  const money = (minor: string) => `${currency} ${formatMoney(minor, currency)}`;
  const common = `payment day ${profile.paymentDay} · annual estimate rate ${rate}`;

  if (profile.subtype === 'fixed_loan') {
    const term = profile.termMonths === undefined ? '' : ` · term in months ${profile.termMonths}`;

    return [`  Fixed-payment loan · ${money(profile.fixedPaymentMinor)} per month · ${common}${term}`];
  }

  return [
    `  Credit card · ${money(profile.minimumPaymentMinor)} monthly minimum · ${common} · statement cut day ${profile.statementCutDay}`,
    ...(profile.installments ?? []).map(
      ({ totalMinor, months, installmentMinor, firstDueMonth }) =>
        `  Interest-free purchase · ${money(totalMinor)} total · ${months} months · ${money(installmentMinor)} per installment · first due ${firstDueMonth}`,
    ),
  ];
}

function formatDebts(data: Extract<FinanceData, { debts: unknown }>): string {
  return [
    `Recorded debt as of ${data.asOf}`,
    ...data.debts.flatMap(({ accountId, accountName, currency, owedMinor, profile }) => [
      `${accountId} · ${safeTerminalText(accountName)} · ${currency} ${formatMoney(owedMinor, currency)} owed`,
      ...formatAccountProfile(profile, currency),
    ]),
    ...(data.debts.length ? [] : ['No active debt accounts.']),
  ].join('\n');
}

function formatGoals(data: Extract<FinanceData, { goals: unknown }>): string {
  return [
    `Goal progress as of ${data.asOf}`,
    ...data.goals.map(({ id, name, currency, progressMinor, targetMinor, targetDate, archived }) => {
      const money = (amount: string) => `${currency} ${formatMoney(amount, currency)}`;

      return `${id} · ${safeTerminalText(name)}${archived ? ' (archived)' : ''} · ${money(progressMinor)} of ${money(targetMinor)} · Due ${targetDate}`;
    }),
    ...(data.goals.length ? [] : ['No savings goals.']),
  ].join('\n');
}

function formatAccounts(data: Extract<FinanceData, { accounts: unknown }>): string {
  return (
    data.accounts
      .flatMap((entry) => [
        `${entry.id} · ${safeTerminalText(entry.name)}${entry.archived ? ' (archived)' : ''} · ${entry.currency} ${formatMoney(entry.balanceMinor, entry.currency)}`,
        ...(entry.profile ? formatAccountProfile(entry.profile, entry.currency) : []),
        ...formatSavings(entry),
      ])
      .join('\n') || 'No accounts.'
  );
}

function formatSavings({
  savings,
  currency,
}: Extract<FinanceData, { accounts: unknown }>['accounts'][number]): string[] {
  if (!savings) {
    return [];
  }

  const money = (minor: string) => `${currency} ${formatMoney(minor, currency)}`;
  const latest = savings.valuations.at(-1);
  const result = savings.latestReturn;

  return [
    ...(latest ? [`  Latest value ${money(latest.valueMinor)} · ${latest.date}`] : []),
    ...(result ? [`  Return ${money(result.returnMinor)} · ${result.fromDate} to ${result.throughDate}`] : []),
    ...savings.goals.map(
      (goal) =>
        `  Goal ${safeTerminalText(goal.name)} · ${goal.id} · ${money(goal.progressMinor)} of ${money(goal.targetMinor)} · Due ${goal.targetDate}`,
    ),
  ];
}

function formatBudget(data: Extract<FinanceData, { budgets: unknown }>): string {
  return [
    `${data.period.kind} · ${data.period.start} to ${data.period.end}`,
    ...data.budgets.flatMap((line) => {
      const money = (amount: string) => `${line.currency} ${formatMoney(amount, line.currency)}`;
      const name = safeTerminalText(line.accountName) + (line.archived ? ' (archived)' : '');
      const amounts =
        `Planned ${money(line.plannedMinor)} · Spent ${money(line.spentMinor)} · ` +
        `Carryover ${money(line.carryoverMinor)} · Available ${money(line.availableMinor)}`;

      return [
        `${name} · ${safeTerminalText(line.category)} · ${amounts}`,
        ...(line.incoming ? [safeTerminalText(carryoverExplanation(line.incoming))] : []),
      ];
    }),
    ...data.debtPayments.map(({ accountName, currency, plannedMinor, paidMinor, remainingMinor }) => {
      const money = (amount: string) => `${currency} ${formatMoney(amount, currency)}`;

      return `${safeTerminalText(accountName)} · Debt payment · Planned ${money(plannedMinor)} · Paid ${money(paidMinor)} · Remaining ${money(remainingMinor)}`;
    }),
    ...data.goalContributions.map((line) => {
      const money = (amount: string) => `${line.currency} ${formatMoney(amount, line.currency)}`;
      const review = [
        ...(line.suspended ? ['Contributions suspended because the destination account is archived'] : []),
        ...(line.unfundedMinor === '0'
          ? []
          : [`Scheduled contributions ended with ${money(line.unfundedMinor)} still unfunded`]),
        ...(line.needsReview ? ['Needs a new review'] : []),
      ];

      return [
        `${safeTerminalText(line.goalName)} · Goal contribution · Planned ${money(line.plannedMinor)} · Deposited ${money(line.depositedMinor)} · Remaining ${money(line.remainingMinor)} · Goal progress ${money(line.progressMinor)} of ${money(line.targetMinor)}`,
        ...review,
      ].join(' · ');
    }),
    ...(data.budgets.length || data.debtPayments.length || data.goalContributions.length ? [] : ['No budgets.']),
  ].join('\n');
}

function formatTransactions(data: Extract<FinanceData, { transactions: unknown }>): string {
  return (
    data.transactions
      .map((entry) => {
        const { id, movement, category, voided } = entry;
        const account =
          movement.kind === 'transfer' ? `${movement.accountId} → ${movement.destinationId}` : movement.accountId;

        return [
          movement.date,
          reportKindLabel(movementReportKind(entry)),
          `${movement.amountMinor} minor units`,
          account,
          id,
          movement.kind === 'transfer' && movement.goalId && `Goal ${movement.goalId}`,
          category && safeTerminalText(category),
          safeTerminalText(movement.note),
          entry.pendingHouseholdCopy && `Sharing pending (${entry.pendingHouseholdCopy.kind})`,
          entry.householdLink?.kind === 'expense' && 'Shared with Household',
          entry.householdLink?.kind === 'contribution' && 'Household contribution',
          entry.householdLink?.kind === 'withdrawal' && 'Household withdrawal',
          voided && 'void',
        ]
          .filter(Boolean)
          .join(' · ');
      })
      .join('\n') || 'No transactions.'
  );
}

function reportKindLabel(kind: ReturnType<typeof movementReportKind>) {
  return kind === 'household-expense' ? 'For the Household' : kind;
}

function formatTransactionHistory({
  movementId,
  current,
  revisions,
  earlierUnavailable,
}: Extract<FinanceData, { revisions: unknown }>): string {
  const facts = ({
    revision,
    kind,
    accountName,
    destination,
    currency,
    amountMinor,
    date,
    category,
    note,
    goalName,
  }: typeof current) =>
    [
      `Revision ${revision}`,
      date,
      kind,
      `${currency} ${formatMoney(amountMinor, currency)}`,
      accountName,
      destination && `To ${destination}`,
      category,
      note,
      goalName && `Goal ${goalName}`,
    ]
      .filter(Boolean)
      .join(' · ');

  return [
    movementId,
    `Now · ${facts(current)}`,
    ...revisions.map((record) => `Before · ${facts(record)}`),
    ...(earlierUnavailable ? ['Earlier revision details are unavailable.'] : []),
  ].join('\n');
}

function formatForHousehold({ totals, accounts }: ReturnType<typeof forHousehold>) {
  if (!totals.length) {
    return [];
  }

  const money = ({ currency, minor }: (typeof totals)[number]) => `${currency} ${formatMoney(minor, currency)}`;

  return [
    'For the Household',
    ...totals.map(money),
    ...accounts.map((account) => `${safeTerminalText(account.accountName)} · ${money(account)}`),
  ];
}

function formatDailySummary({ balances, available, pending, recent, forHousehold }: DailySummary): string {
  return [
    'Today',
    'In your accounts',
    ...balances.map(({ currency, balanceMinor }) => `${currency} ${formatMoney(balanceMinor, currency)}`),
    ...(balances.length ? [] : ['No active accounts.']),
    'Available to spend',
    ...available.flatMap((line) => {
      const money = (amount: string) => `${line.currency} ${formatMoney(amount, line.currency)}`;

      return [
        line.overspentMinor === '0' ? money(line.availableMinor) : `Over budget by ${money(line.overspentMinor)}`,
        ...line.periods.map(({ kind, start, end }) => `${kind} · ${start} to ${end}`),
        `Planned ${money(line.plannedMinor)} · Carryover ${money(line.carryoverMinor)} · Spent ${money(line.spentMinor)}`,
      ];
    }),
    ...(available.length ? [] : ['No budget for today’s period.']),
    ...formatForHousehold(forHousehold),
    `Pending carryovers: ${pending}`,
    'Recent movements',
    ...recent.map(({ date, kind, note, currency, amountMinor, accountName, category }) =>
      [
        date,
        reportKindLabel(kind),
        safeTerminalText(note),
        `${currency} ${formatMoney(amountMinor, currency)}`,
        safeTerminalText(accountName),
        category && safeTerminalText(category),
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    ...(recent.length ? [] : ['No movements yet.']),
  ].join('\n');
}

function formatDebtProposal(data: Extract<FinanceData, { forecast: unknown } | { cancellation: unknown }>): string {
  const exportHint = 'Export with --plan-out and review with nive apply --plan.';

  if ('forecast' in data) {
    return [...debtPlanReview(data.debtTerms, data.forecast), ...(data.plan ? [exportHint] : [])].join('\n');
  }

  return [...changePlanListing(data.plan), exportHint].join('\n');
}

export function formatItemHistory(result: z.infer<typeof expenseItemHistoryResult> | null, currency: Currency): string {
  if (!result) {
    return 'No matching expense items.';
  }

  const amount = (minor: string) => `${currency} ${formatMoney(minor, currency)}`;
  const unit = result.unitPriceMinor === undefined ? '' : ` · Unit price ${amount(result.unitPriceMinor)}`;

  return `${result.date} · Item amount ${amount(result.amountMinor)}${unit} · Purchases ${result.purchases}`;
}

export function formatFinanceData(data: FinanceData): string {
  if ('next' in data) {
    return formatToPay(data);
  }

  if ('itemHistory' in data) {
    return (
      data.itemHistory.map((entry) => formatItemHistory(entry, entry.currency)).join('\n') ||
      'No matching expense items.'
    );
  }

  if ('sources' in data) {
    return data.sources.length
      ? [
          'Import sources (untrusted text)',
          ...data.sources.map(({ format, document, sheet, row, page, reference }) =>
            [format.toUpperCase(), document, sheet, row, page, reference].filter(Boolean).join(' · '),
          ),
        ].join('\n')
      : 'No import sources.';
  }

  if ('revisions' in data) {
    return formatTransactionHistory(data);
  }

  if ('spending' in data) {
    return formatSpendingReport(data);
  }

  if ('shoppingComparison' in data) {
    return formatShoppingComparison(data.shoppingComparison);
  }

  if ('months' in data) {
    return (
      data.months
        .map(({ month, totals }) =>
          [month, ...totals.map(({ currency, minor }) => `${currency} ${formatMoney(minor, currency)}`)].join(' · '),
        )
        .join('\n') || 'No months with activity.'
    );
  }

  return formatLedgerData(data);
}

function formatLedgerData(
  data: Exclude<
    FinanceData,
    | { itemHistory: unknown }
    | { sources: unknown }
    | { revisions: unknown }
    | { spending: unknown }
    | { shoppingComparison: unknown }
    | { months: unknown }
    | { next: unknown }
  >,
): string {
  if ('debts' in data) {
    return formatDebts(data);
  }

  if ('forecast' in data || 'cancellation' in data) {
    return formatDebtProposal(data);
  }

  if ('goals' in data) {
    return formatGoals(data);
  }

  if ('estimate' in data) {
    return [
      ...goalContributionReview(data.goalTerms, data.estimate),
      ...(data.plan ? ['Export with --plan-out and review with nive apply --plan.'] : []),
    ].join('\n');
  }

  if ('accounts' in data) {
    return formatAccounts(data);
  }

  if ('transactions' in data) {
    return formatTransactions(data);
  }

  if ('budgets' in data) {
    return formatBudget(data);
  }

  if ('proposals' in data) {
    return data.proposals.map(({ explanation }) => safeTerminalText(explanation)).join('\n') || 'No pending carryover.';
  }

  if ('summary' in data) {
    const { month, accounts, totals, forHousehold } = data.summary;

    return [
      month,
      ...totals.map(
        ({ currency, incomeMinor, expenseMinor }) =>
          `${currency} · Income ${formatMoney(incomeMinor, currency)} · Expenses ${formatMoney(expenseMinor, currency)}`,
      ),
      ...formatForHousehold(forHousehold),
      ...accounts.map(
        ({ name, currency, balanceMinor, archived }) =>
          `${safeTerminalText(name)}${archived ? ' (archived)' : ''} · ${currency} ${formatMoney(balanceMinor, currency)}`,
      ),
    ].join('\n');
  }

  if ('dailySummary' in data) {
    return formatDailySummary(data.dailySummary);
  }

  if ('shoppingLists' in data) {
    return formatShopping(data);
  }

  return ['Applied.', ...data.results.map((entry) => Object.values(entry)[0])].join('\n');
}
