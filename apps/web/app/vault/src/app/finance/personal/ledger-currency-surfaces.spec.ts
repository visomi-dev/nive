import { LOCALE_ID, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, type Route } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import {
  addAccount,
  addSavingsGoal,
  budgetChainKey,
  emptyLedger,
  postMovement,
  setBudget,
  type Currency,
  type Ledger,
} from '@nive/finance';

import { VaultWorkspace } from '../../db/vault-workspace';

import { Accounts } from './accounts/accounts';
import { PersonalActivityState } from './activity/personal-activity-state';
import { Budgets } from './budgets/budgets';
import { Goals } from './goals/goals';
import { LedgerChanges } from './ledger-changes';
import { LedgerDay } from './ledger-day';
import { LedgerStore } from './ledger-store';
import { Movements } from './movements/movements';
import { PersonalCharts } from './personal-charts/personal-charts';
import { PersonalIndex } from './personal-index/personal-index';
import { topicMatcher } from './personal-route';
import { Shopping } from './shopping/shopping';

const today = '2026-12-15';
const stopWatching = () => undefined;

function addCurrency(ledger: Ledger, currency: Currency) {
  const accountId = crypto.randomUUID();
  const savings = crypto.randomUUID();
  const goal = crypto.randomUUID();
  const balance = addAccount(ledger, accountId, { name: `Wallet ${currency}`, currency, openingMinor: '80000' });
  const saving = addAccount(balance, savings, {
    name: `Savings ${currency}`,
    currency,
    openingMinor: '0',
    profile: { kind: 'savings' },
  });
  const debt = addAccount(saving, crypto.randomUUID(), {
    name: `Loan ${currency}`,
    currency,
    openingMinor: '-12000',
    profile: { kind: 'debt', subtype: 'fixed_loan', paymentDay: 17, annualRateBps: 0, fixedPaymentMinor: '3000' },
  });
  const goalLedger = addSavingsGoal(debt, goal, {
    name: `Trip ${currency}`,
    currency,
    accountId: savings,
    targetMinor: '12300',
    startDate: '2026-12-01',
    targetDate: '2027-02-01',
  });
  const spent = postMovement(
    goalLedger,
    crypto.randomUUID(),
    {
      kind: 'expense',
      accountId,
      date: today,
      amountMinor: '2500',
      note: 'Synthetic books',
    },
    'Books',
  );
  const moved = postMovement(spent, crypto.randomUUID(), {
    kind: 'transfer',
    accountId,
    destinationId: savings,
    goalId: goal,
    date: today,
    amountMinor: '1200',
    note: '',
  });

  return setBudget(
    {
      ...moved,
      shoppingLists: [
        ...(moved.shoppingLists ?? []),
        {
          id: crypto.randomUUID(),
          name: `Shopping ${currency}`,
          category: 'Books',
          accountId,
          archived: false,
          items: [{ id: crypto.randomUUID(), name: 'Books', estimateMinor: '3500' }],
        },
      ],
    },
    { accountId, month: '2026-12', category: 'Books', limitMinor: '12500', basisMonths: [] },
  );
}

async function render(ledger: ReturnType<typeof signal<Ledger>>, route: Route, url: string, selector: string) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([route]),
      LedgerChanges,
      { provide: LOCALE_ID, useValue: 'es' },
      { provide: LedgerDay, useValue: { today: signal(today) } },
      { provide: LedgerStore, useValue: { ledger } },
      {
        provide: VaultWorkspace,
        useValue: { canWriteObject: () => false, privateResource: { pending: () => false, conflict: () => false } },
      },
      { provide: PersonalActivityState, useValue: { visible: () => false, discover: () => stopWatching } },
    ],
  });

  const harness = await RouterTestingHarness.create(url);
  const { fixture } = harness;
  const displayed = () =>
    [...(fixture.nativeElement as HTMLElement).querySelectorAll(selector)]
      .map(({ textContent }) => textContent?.replaceAll(/\s+/g, ' '))
      .join(' ');

  return { displayed, fixture };
}

it.each([
  { topic: 'accounts', component: Accounts, selector: '.workspace-summary-amount', amount: '655' },
  { topic: 'debts', component: Accounts, selector: '.workspace-summary-amount', amount: '120' },
  {
    topic: 'budget',
    component: Budgets,
    selector: '.workspace-summary-amount, .workspace-field-amount',
    amount: '100',
  },
  { topic: 'goals', component: Goals, selector: '.workspace-summary-amount', amount: '12' },
  { topic: 'movements', component: Movements, selector: '[data-movement-row]', amount: '25' },
  { topic: 'overview', component: PersonalIndex, selector: '[data-personal-spent]', amount: '25' },
  { topic: 'overview', component: PersonalIndex, selector: '#personal-to-pay-periods', amount: '30' },
  { topic: 'shopping', component: Shopping, selector: 'article', amount: '35', embedded: true },
])(
  'formats $topic amounts for one or several Personal account currencies ($selector)',
  async ({ topic, component, selector, amount, embedded }) => {
    const ledger = signal(addCurrency(emptyLedger(), 'USD'));

    const route = embedded
      ? { path: topic, component }
      : { matcher: topicMatcher(topic, ['detail']), component, data: { debts: topic === 'debts' } };
    const { displayed, fixture } = await render(ledger, route, `/${topic}`, selector);

    await fixture.whenStable();

    expect(displayed()).toContain(`$${amount}`);
    expect(displayed()).not.toContain(`USD ${amount}`);

    ledger.update((current) => addCurrency(current, 'MXN'));

    await fixture.whenStable();

    expect(displayed()).toContain(`$${amount}`);
    expect(displayed()).toContain(`USD ${amount}`);
  },
);

it.each([
  { topic: 'accounts', component: Accounts, selector: '.workspace-summary-amount' },
  { topic: 'budget', component: Budgets, selector: '.workspace-summary-amount' },
  { topic: 'shopping', component: Shopping, selector: '.workspace-summary-amount' },
  { topic: 'charts', component: PersonalCharts, selector: '[data-chart-total]' },
])('uses USD 1,536 on $topic with an active or archived MXN account', async ({ topic, component, selector }) => {
  const accountId = crypto.randomUUID();
  const listId = crypto.randomUUID();
  const pesoId = crypto.randomUUID();
  const usd = addAccount(emptyLedger(), accountId, { name: 'Travel', currency: 'USD', openingMinor: '307200' });
  const movement = postMovement(usd, crypto.randomUUID(), {
    kind: 'expense',
    accountId,
    date: today,
    amountMinor: '153600',
    note: 'Synthetic books',
  });
  const ledger = signal(
    setBudget(
      {
        ...movement,
        shoppingLists: [
          {
            id: listId,
            name: 'Synthetic shopping',
            accountId,
            archived: false,
            category: 'Books',
            items: [{ id: crypto.randomUUID(), name: 'Books', estimateMinor: '153600' }],
          },
        ],
      },
      { accountId, month: '2026-12', category: 'Books', limitMinor: '153600', basisMonths: [] },
    ),
  );
  const fragments: Record<string, string> = {
    accounts: accountId,
    shopping: listId,
    budget: budgetChainKey(accountId, 'Books'),
  };
  const fragment = fragments[topic];
  const url = fragment ? `/${topic}/detail#${encodeURIComponent(fragment)}` : `/${topic}`;
  const { displayed, fixture } = await render(
    ledger,
    { matcher: topicMatcher(topic, ['detail']), component },
    url,
    selector,
  );

  await fixture.whenStable();

  expect(displayed()).toContain('$1,536');

  ledger.update((current) => addAccount(current, pesoId, { name: 'Pesos', currency: 'MXN', openingMinor: '0' }));

  await fixture.whenStable();

  expect(displayed()).toContain('USD 1,536');

  ledger.update((current) => ({
    ...current,
    accounts: current.accounts.map((account) => (account.id === pesoId ? { ...account, archived: true } : account)),
  }));

  await fixture.whenStable();

  expect(displayed()).toContain('USD 1,536');
});
