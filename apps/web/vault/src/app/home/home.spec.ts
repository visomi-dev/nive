import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { addAccount, addSavingsGoal, emptyLedger, localCalendarDate, postMovement, type Ledger } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultWorkspace } from '../db/vault-workspace';
import { LedgerStore } from '../finance/personal/ledger-store';
import { WelcomeEntry } from '../onboarding/welcome-entry';
import { defaultCheckpoint, writeCheckpoint } from '../onboarding/welcome/welcome-checkpoint';

import { Home } from './home';

it('shows the recorded debt and links to its account-specific plan without an unapproved progress bar', async () => {
  const { fixture, host, ledger } = setup();
  const id = crypto.randomUUID();

  ledger.set(
    addAccount(emptyLedger(), id, {
      name: 'Synthetic card',
      currency: 'MXN',
      openingMinor: '-145050',
      profile: {
        kind: 'debt',
        subtype: 'credit_card',
        annualRateBps: 1800,
        paymentDay: 18,
        statementCutDay: 6,
        minimumPaymentMinor: '9500',
      },
    }),
  );

  await fixture.whenStable();

  const card = host.querySelector('article');

  expect(card?.querySelector('h2')?.textContent).toBe('Synthetic card');
  expect(card?.textContent).toContain('$1,450.50 MXN outstanding');
  expect(card?.querySelector('a')?.getAttribute('href')).toBe(`/personal#debt-plan-${id}`);
  expect(card?.querySelector('progress')).toBeNull();
});

function setup() {
  const target = signal<object | null>(null);
  const loaded = signal(false);
  const detectPersonal = vi.fn().mockResolvedValue(undefined);
  const ready = signal(false);
  const synchronized = signal(false);
  const ledger = signal<Ledger | null>(null);

  const owner = crypto.randomUUID();

  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: Session, useValue: { user: () => ({ id: owner }) } }],
  });

  TestBed.overrideComponent(Home, {
    set: {
      providers: [
        {
          provide: VaultWorkspace,
          useValue: {
            target,
            bindingLoaded: loaded,
            detectPersonal,
            objectBackups: () => true,
            canInitialize: () => false,
            pendingPersonalSetup: () => false,
            vaultReady: ready,
            privateResource: {
              synchronized,
              pending: () => false,
              conflict: () => null,
              recovery: { recoveryDownload: () => '' },
            },
          },
        },
        { provide: LedgerStore, useValue: { ledger, upgradeRequired: () => false } },
        WelcomeEntry,
      ],
    },
  });
  const fixture = TestBed.createComponent(Home);
  const host = fixture.nativeElement as HTMLElement;
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);

  return { detectPersonal, fixture, host, ledger, loaded, navigate, owner, ready, synchronized, target };
}

it.each(['new', 'empty'])('opens Welcome for a verified %s ledger without a checkpoint', async (state) => {
  const { fixture, host, ledger, loaded, navigate, ready, synchronized, target } = setup();

  if (state === 'empty') {
    target.set({});
    ready.set(true);
    synchronized.set(true);
    ledger.set(emptyLedger());
  }

  await fixture.whenStable();

  expect(navigate).not.toHaveBeenCalled();

  loaded.set(true);

  await fixture.whenStable();

  expect(navigate).toHaveBeenCalledExactlyOnceWith('/welcome', { replaceUrl: true });
  expect(host.querySelector('a[href="/welcome"]')).toBeNull();
});

it('offers resume with a checkpoint and unlock when a locked vault has no checkpoint', async () => {
  const { detectPersonal, fixture, host, ledger, loaded, navigate, owner, ready, synchronized, target } = setup();
  const setupLink = () => host.querySelector('a[href="/welcome/agent"]');
  const checkpoint = defaultCheckpoint(crypto.randomUUID());

  writeCheckpoint(window, owner, checkpoint);

  await fixture.whenStable();

  expect(setupLink()).toBeNull();

  loaded.set(true);

  await fixture.whenStable();

  expect(setupLink()?.textContent?.trim()).toBe('Link your agent');
  expect(host.querySelector('a[href="/welcome"]')?.textContent?.trim()).toBe('Resume setup');
  expect(navigate).not.toHaveBeenCalled();

  writeCheckpoint(window, owner, null);
  target.set({});

  await fixture.whenStable();

  expect(setupLink()).toBeNull();
  expect(host.querySelector('a[href="/vault"]')?.textContent?.trim()).toBe('Open your vault');

  ready.set(true);
  ledger.set(emptyLedger());

  await fixture.whenStable();

  expect(setupLink()).toBeNull();

  writeCheckpoint(window, owner, checkpoint);
  synchronized.set(true);

  await fixture.whenStable();

  expect(setupLink()).not.toBeNull();

  writeCheckpoint(window, owner, null);
  ledger.set({
    ...emptyLedger(),
    accounts: [
      {
        id: 'bcb10aae-e392-4f8b-a994-739ec61bfb14',
        name: 'Synthetic checking',
        currency: 'MXN',
        openingMinor: '0',
        archived: false,
      },
    ],
  });

  await fixture.whenStable();

  expect(setupLink()).toBeNull();
  expect(detectPersonal).toHaveBeenCalledWith(true);

  const date = new Date();
  const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

  ledger.update((value) => ({
    ...value!,
    budgets: [
      {
        accountId: value!.accounts[0].id,
        category: 'Monthly spending',
        limitMinor: '1200000',
        basisMonths: [],
        month,
      },
    ],
  }));

  await fixture.whenStable();

  const progress = host.querySelector<HTMLProgressElement>('article progress');

  expect(progress?.labels?.[0].textContent?.replaceAll(/\s+/g, ' ').trim()).toBe(
    '$0.00 of $12,000.00 MXN spent this month',
  );

  expect(progress?.value).toBe(0);
  expect(progress?.max).toBe(1200000);
  expect(host.querySelector('a[href="/personal#personal-budgets"]')).not.toBeNull();
});

it('shows attributed savings deposits with a progress bar and a link to the existing goal', async () => {
  const { fixture, host, ledger } = setup();
  const goalId = crypto.randomUUID();
  const savingsId = crypto.randomUUID();
  const sourceId = crypto.randomUUID();
  const today = localCalendarDate(new Date());
  const cash = addAccount(emptyLedger(), sourceId, {
    name: 'Synthetic spending',
    currency: 'MXN',
    openingMinor: '25000',
  });
  const savings = addAccount(cash, savingsId, {
    name: 'Synthetic savings',
    currency: 'MXN',
    openingMinor: '0',
    profile: { kind: 'savings' },
  });
  const withGoal = addSavingsGoal(savings, goalId, {
    name: 'Synthetic savings goal',
    currency: 'MXN',
    accountId: savingsId,
    targetMinor: '600000',
    startDate: today,
    targetDate: today,
  });

  ledger.set(
    postMovement(withGoal, crypto.randomUUID(), {
      kind: 'transfer',
      accountId: sourceId,
      destinationId: savingsId,
      goalId,
      amountMinor: '25000',
      date: today,
      note: 'Synthetic goal deposit',
    }),
  );

  await fixture.whenStable();

  const goalLink = host.querySelector<HTMLAnchorElement>(`a[href="/personal#${goalId}"]`);
  const goalProgress = goalLink?.closest('article')?.querySelector('progress');

  expect(goalLink?.textContent?.trim()).toBe('View savings goal');
  expect(goalProgress?.labels?.[0].textContent?.replaceAll(/\s+/g, ' ').trim()).toBe('$250.00 of $6,000.00 MXN saved');
  expect(goalProgress?.value).toBe(25000);
  expect(goalProgress?.max).toBe(600000);
});
