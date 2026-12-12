import type { z } from 'zod';

import { budgetPeriodContaining } from './budget-period';
import {
  debtPlanInput,
  type debtForecast,
  type debtListing,
  type debtPlanProposal,
  type DebtPlanSnapshot,
} from './debt-plan-schema';
import { canonicalFinanceInput, safeTerminalText, sha256 } from './digest';
import { accountBalances, formatMoney, type Currency, type Ledger } from './ledger';

type Debt = DebtPlanSnapshot['debts'][number];
type Installments = NonNullable<Extract<Debt['profile'], { subtype: 'credit_card' }>['installments']>;
type Forecast = z.infer<typeof debtForecast>;
type Proposal = z.infer<typeof debtPlanProposal>;

const forecastMonths = 600;

function monthIndex(month: string): number {
  const [year, value] = month.split('-').map(Number);

  return year * 12 + value - 1;
}

function calendarMonth(index: number): string {
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`;
}

export function debtDueDate(month: string, paymentDay: number): string {
  const { end } = budgetPeriodContaining('monthly', `${month}-01`);

  return `${month}-${String(Math.min(Number(end.slice(8)), paymentDay)).padStart(2, '0')}`;
}

function min(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

export function listDebts(ledger: Ledger, asOf: string, code?: Currency): z.infer<typeof debtListing>[] {
  return accountBalances(ledger, asOf)
    .flatMap(({ id, name, currency, profile, archived, balanceMinor }) =>
      !archived && profile?.kind === 'debt' && (!code || code === currency)
        ? [
            {
              accountId: id,
              accountName: name,
              currency,
              profile,
              owedMinor: (-min(0n, BigInt(balanceMinor))).toString(),
            },
          ]
        : [],
    )
    .sort((left, right) => compareIds(left.accountId, right.accountId));
}

function installmentsFrom(installments: Installments, start: number) {
  return installments.flatMap(({ firstDueMonth, months, totalMinor, installmentMinor }) => {
    const first = monthIndex(firstDueMonth);
    const skipped = Math.max(0, start - first);
    const regular = BigInt(installmentMinor);

    if (skipped >= months) {
      return [];
    }

    return [
      {
        first,
        last: first + (months - 1),
        regular,
        final: BigInt(totalMinor) - regular * BigInt(months - 1),
        unpaid: BigInt(totalMinor) - regular * BigInt(skipped),
      },
    ];
  });
}

function simulationDebt(debt: Debt, start: number) {
  const { profile } = debt;
  const balance = BigInt(debt.owedMinor);
  const card = profile.subtype === 'credit_card';
  const installments = installmentsFrom(card ? (profile.installments ?? []) : [], start);
  const protectedPrincipal = min(
    balance,
    installments.reduce((sum, entry) => sum + entry.unpaid, 0n),
  );

  return {
    debt,
    card,
    installments,
    protectedPrincipal,
    principal: balance - protectedPrincipal,
    monthlyPayment: BigInt(card ? profile.minimumPaymentMinor : profile.fixedPaymentMinor),
    rate: BigInt(profile.annualRateBps),
    interest: 0n,
    payoff: null as string | null,
  };
}

function monthlyAmounts(debt: ReturnType<typeof simulationDebt>, month: number) {
  const installments =
    debt.protectedPrincipal === 0n
      ? 0n
      : debt.installments.reduce((sum, entry) => {
          if (month < entry.first || month > entry.last) {
            return sum;
          }

          return sum + (month === entry.last ? entry.final : entry.regular);
        }, 0n);
  const due = min(installments, debt.protectedPrincipal);
  // Annual basis points divided by 12, rounded half up to the nearest minor unit.
  const interest = (debt.principal * debt.rate + 60_000n) / 120_000n;
  const required = min(debt.monthlyPayment, debt.principal + interest);

  return { debt, due, interest, required, principal: debt.principal + interest - required };
}

export function forecastDebtPlan(snapshot: DebtPlanSnapshot) {
  const start = monthIndex(snapshot.startMonth);
  const cap = BigInt(snapshot.monthlyCapMinor);
  const debts = snapshot.debts.map((debt) => simulationDebt(debt, start));
  const payments = new Map<string, Map<string, bigint>>();
  let status: Forecast['status'] = 'horizon';
  let shortfall: Forecast['shortfall'];

  const end = Math.min(start + forecastMonths, 10000 * 12);

  for (let index = start; index < end; index++) {
    const month = calendarMonth(index);
    const active = debts.filter(({ payoff }) => payoff === null);
    const amounts = active.map((debt) => monthlyAmounts(debt, index));
    const totalRequired = amounts.reduce((sum, entry) => sum + entry.required + entry.due, 0n);

    if (totalRequired > cap) {
      status = 'shortfall';
      shortfall = { month, requiredMinor: totalRequired.toString(), shortfallMinor: (totalRequired - cap).toString() };
      break;
    }

    const ordered = amounts.sort(({ debt: left }, { debt: right }) => {
      const difference =
        snapshot.strategy === 'avalanche'
          ? right.rate - left.rate
          : left.principal + left.protectedPrincipal - (right.principal + right.protectedPrincipal);

      if (difference === 0n) {
        return compareIds(left.debt.accountId, right.debt.accountId);
      }

      return difference < 0n ? -1 : 1;
    });
    const monthPayments = new Map<string, bigint>();
    let available = cap - totalRequired;

    for (const { debt, due, interest, required, principal } of ordered) {
      const extra = debt.card ? min(available, principal) : 0n;
      const payment = required + due + extra;

      available -= extra;
      debt.principal = principal - extra;
      debt.protectedPrincipal -= due;
      debt.interest += interest;

      if (payment > 0n) {
        monthPayments.set(debt.debt.accountId, payment);
      }

      if (debt.principal === 0n && debt.protectedPrincipal === 0n) {
        debt.payoff = debtDueDate(month, debt.debt.profile.paymentDay);
      }
    }

    payments.set(month, monthPayments);

    if (active.every(({ payoff }) => payoff !== null)) {
      status = 'paid_off';
      break;
    }

    // If even the maximum allocation cannot cover interest and reduce principal,
    // the rounded interest will be at least as large next month.
    if (
      amounts.some(({ debt, interest }) => debt.principal > 0n && interest >= (debt.card ? cap : debt.monthlyPayment))
    ) {
      status = 'non_amortizing';
      break;
    }
  }

  const forecast: Forecast = {
    status,
    ...(shortfall && { shortfall }),
    debts: debts.map(({ debt: { accountId, accountName, owedMinor }, interest, payoff }) => ({
      accountId,
      accountName,
      owedMinor,
      firstPaymentMinor: (payments.get(snapshot.startMonth)?.get(accountId) ?? 0n).toString(),
      estimatedPayoffDate: payoff,
      estimatedInterestMinor: payoff === null ? null : interest.toString(),
    })),
  };

  return { forecast, payments };
}

function debtPlansDigest(ledger: Ledger, currency: Currency) {
  return sha256(canonicalFinanceInput((ledger.debtPlans ?? []).filter((plan) => plan.currency === currency)));
}

function debtSnapshot(
  ledger: Ledger,
  terms: z.infer<typeof debtPlanInput>,
  today: string,
): DebtPlanSnapshot | undefined {
  const debts = listDebts(ledger, today, terms.currency)
    .filter(({ owedMinor }) => owedMinor !== '0')
    .map(({ currency: _currency, ...debt }) => debt);

  return debts.length ? { ...terms, debts } : undefined;
}

export async function proposeDebtPlan(ledger: Ledger, input: z.infer<typeof debtPlanInput>, today: string) {
  const terms = debtPlanInput.parse(input);

  if (terms.startMonth <= today.slice(0, 7)) {
    throw new Error('debt_plan_start');
  }

  const snapshot = debtSnapshot(ledger, terms, today);

  if (!snapshot) {
    throw new Error('debts_empty');
  }

  const { forecast } = forecastDebtPlan(snapshot);

  if (forecast.status !== 'paid_off') {
    return { forecast, proposal: null };
  }

  const previousPlansDigest = await debtPlansDigest(ledger, terms.currency);

  return { forecast, proposal: { snapshot, previousPlansDigest } };
}

export async function applyDebtPlan(ledger: Ledger, proposal: Proposal, today: string): Promise<Ledger> {
  const { debts: _debts, ...terms } = proposal.snapshot;
  const current = debtSnapshot(ledger, terms, today);
  const previousPlansDigest = await debtPlansDigest(ledger, terms.currency);

  if (
    terms.startMonth <= today.slice(0, 7) ||
    !current ||
    previousPlansDigest !== proposal.previousPlansDigest ||
    canonicalFinanceInput(current) !== canonicalFinanceInput(proposal.snapshot) ||
    forecastDebtPlan(current).forecast.status !== 'paid_off'
  ) {
    throw new Error('debt_plan_stale');
  }

  const preserved = (ledger.debtPlans ?? []).filter(
    (plan) => plan.currency !== terms.currency || plan.startMonth < terms.startMonth,
  );

  const goalContributionPlans = ledger.goalContributionPlans?.map((plan) => {
    if (plan.currency !== terms.currency) {
      return plan;
    }

    const reviewFromMonth = plan.reviewFromMonth ?? terms.startMonth;

    return { ...plan, reviewFromMonth: reviewFromMonth < terms.startMonth ? reviewFromMonth : terms.startMonth };
  });

  return {
    ...ledger,
    debtPlans: [...preserved, proposal.snapshot],
    ...(goalContributionPlans && { goalContributionPlans }),
  };
}

export function debtPlanReview(input: z.infer<typeof debtPlanInput>, forecast: Forecast): string[] {
  const money = (amount: string) => `${input.currency} ${formatMoney(amount, input.currency)}`;

  return [
    `Debt payoff · ${input.strategy} · Starts ${input.startMonth} · Monthly cap ${money(input.monthlyCapMinor)}`,
    ...forecast.debts.map(
      ({ accountName, owedMinor, firstPaymentMinor, estimatedPayoffDate, estimatedInterestMinor }) => {
        const estimate =
          estimatedPayoffDate && estimatedInterestMinor !== null
            ? `Estimated payoff ${estimatedPayoffDate} · Estimated remaining interest ${money(estimatedInterestMinor)}`
            : 'Payoff date and remaining interest unavailable';

        return `${safeTerminalText(accountName)} · Recorded amount owed ${money(owedMinor)} · First payment ${money(firstPaymentMinor)} · ${estimate}`;
      },
    ),
    ...(forecast.shortfall
      ? [
          `${forecast.shortfall.month} requires ${money(forecast.shortfall.requiredMinor)}. Monthly shortfall ${money(forecast.shortfall.shortfallMinor)}.`,
        ]
      : []),
    ...(forecast.status === 'non_amortizing' ? ['An estimated payment does not reduce principal.'] : []),
    ...(forecast.status === 'horizon' ? ['Payoff exceeds the forecast window of up to 600 months.'] : []),
    'Estimates assume no new borrowing. Record payments as transfers.',
  ];
}

export function peakDebtPayment(plans: readonly DebtPlanSnapshot[], startMonth: string): bigint {
  const revisions = [...plans].sort((left, right) => left.startMonth.localeCompare(right.startMonth));
  let peak = 0n;

  for (const [index, revision] of revisions.entries()) {
    const nextMonth = revisions[index + 1]?.startMonth;

    if (nextMonth && nextMonth <= startMonth) {
      continue;
    }

    for (const [month, payments] of forecastDebtPlan(revision).payments) {
      if (month < startMonth || (nextMonth !== undefined && month >= nextMonth)) {
        continue;
      }

      const total = [...payments.values()].reduce((sum, amount) => sum + amount, 0n);

      peak = total > peak ? total : peak;
    }
  }

  return peak;
}
