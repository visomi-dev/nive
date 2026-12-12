import { carryoverExplanation, formatMoney, safeTerminalText, type AccountProfile, type Currency } from '@nive/finance';
import type { z } from 'zod';

import type { financeData } from './finance-protocol';

type FinanceData = z.infer<typeof financeData>;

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

export function formatDebts(data: Extract<FinanceData, { debts: unknown }>): string {
  return [
    `Recorded debt as of ${data.asOf}`,
    ...data.debts.flatMap(({ accountId, accountName, currency, owedMinor, profile }) => [
      `${accountId} · ${safeTerminalText(accountName)} · ${currency} ${formatMoney(owedMinor, currency)} owed`,
      ...formatAccountProfile(profile, currency),
    ]),
    ...(data.debts.length ? [] : ['No active debt accounts.']),
  ].join('\n');
}

export function formatAccounts(data: Extract<FinanceData, { accounts: unknown }>): string {
  return (
    data.accounts
      .flatMap((entry) => [
        `${entry.id} · ${safeTerminalText(entry.name)}${entry.archived ? ' (archived)' : ''} · ${entry.currency} ${formatMoney(entry.balanceMinor, entry.currency)}`,
        ...(entry.profile ? formatAccountProfile(entry.profile, entry.currency) : []),
      ])
      .join('\n') || 'No accounts.'
  );
}

export function formatBudget(data: Extract<FinanceData, { budgets: unknown }>): string {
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
    ...(data.budgets.length || data.debtPayments.length ? [] : ['No budgets.']),
  ].join('\n');
}
