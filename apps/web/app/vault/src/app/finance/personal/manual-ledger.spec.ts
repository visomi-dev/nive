import { HttpErrorResponse } from '@angular/common/http';
import { LOCALE_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  accountBalances,
  archiveAccount,
  editMovement,
  emptyLedger,
  joinPersonalLedger,
  ledgerLabel,
  postMovement,
  splitPersonalLedger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { PendingUploadError } from '../../db/vault-resource';

import { Accounts } from './accounts/accounts';
import { LedgerChanges } from './ledger-changes';
import { LedgerMoney, localDate } from './ledger-view';
import { accountId, movementId, savingsId, setup } from './manual-ledger.fixture';
import { Movements } from './movements/movements';

const incomeId = '9135387c-1d45-42c2-89cf-7184beb9c607';

it('shows movements from both parts of a large indexed history', async () => {
  const { fixture, host, ledger, fill } = setup(Movements, '2026-06-01');
  const movements = Array.from({ length: 3_001 }, (_, index) => ({
    id: crypto.randomUUID(),
    movement: {
      kind: 'expense' as const,
      accountId,
      amountMinor: '123',
      date: '2026-04-01',
      note: `Synthetic history ${index}`,
    },
    sources: [{ format: 'csv' as const, row: index + 2 }],
  }));

  movements[0].movement.date = '2026-05-01';
  movements[3_000].movement.date = '2026-06-01';

  const { index, blocks } = splitPersonalLedger({ ...ledger(), movements }, () => crypto.randomUUID());

  fixture.componentRef.setInput('month', '2026-05');
  ledger.set(joinPersonalLedger(index, blocks));

  await fixture.whenStable();

  const list = host.querySelector('[aria-label="Movement list"]');

  expect(list?.querySelectorAll(':scope > li').length).toBe(1);
  expect(list?.textContent).toContain('Synthetic history 0');

  fill('personal-filter-month', '2026-06');

  await fixture.whenStable();

  expect(list?.querySelectorAll(':scope > li').length).toBe(1);
  expect(list?.textContent).toContain('Synthetic history 3000');
});

it('uses only a fragment to identify the movement being shared', async () => {
  const date = localDate();
  const { fixture, host, ledger, navigate, update } = setup(Movements, date);

  ledger.update((current) =>
    postMovement(current, incomeId, { kind: 'income', accountId, amountMinor: '750', date, note: 'Synthetic income' }),
  );

  await fixture.whenStable();

  const actions = [...host.querySelectorAll('button')].filter(
    (element) => element.textContent?.trim() === 'Share with household',
  );

  expect(actions).toHaveLength(1);
  expect(actions[0].closest('li')?.textContent).toContain('Synthetic note');
  actions[0].click();

  expect(navigate).toHaveBeenCalledTimes(1);
  const [commands, options] = navigate.mock.calls[0];

  expect(commands).toEqual(['/household/expenses/copy']);
  expect(options).toEqual({ fragment: movementId });

  expect(update).not.toHaveBeenCalled();
});

it('clears account entry fields, retains its selected currency, and announces and focuses after backup', async () => {
  const { fixture, host, fill, submit, ledger, pending, queueWrite, value } = setup(Accounts, localDate());
  const status = host.querySelector('[role="status"]');

  expect(host.querySelector(`[id="${accountId}"]`)?.textContent).toContain('Synthetic account · MXN\u00a088.00');

  fill('personal-account-name', 'Synthetic dollars');
  fill('personal-account-currency', 'USD');
  fill('personal-account-opening', '24.50');
  queueWrite();
  submit('personal-account-name');

  await fixture.whenStable();

  expect(ledger().accounts.at(-1)).toMatchObject({ name: 'Synthetic dollars', currency: 'USD', openingMinor: '2450' });
  expect(value('personal-account-name')).toBe('Synthetic dollars');
  expect(value('personal-account-opening')).toBe('24.50');
  expect(status?.textContent?.trim()).toBe('');

  pending.set(false);

  await vi.waitFor(() => expect(status?.textContent?.trim()).toBe('Account added.'));

  expect(value('personal-account-name')).toBe('');
  expect(value('personal-account-opening')).toBe('');
  expect(value('personal-account-currency')).toBe('USD');
  expect(host.querySelector('[role="status"]')).toBe(status);
  expect(document.activeElement?.id).toBe('personal-account-name');
});

it('validates and reviews card terms and edits installment schedules without changing the recorded balance', async () => {
  const { fixture, host, fill, submit, ledger, dialog, button, value, update } = setup(Accounts, localDate());
  const prefix = 'personal-create-profile';

  fill('personal-account-name', 'Synthetic card');
  fill('personal-account-opening', '-700.00');
  fill(`${prefix}-type`, 'credit_card');

  await fixture.whenStable();

  fill(`${prefix}-annualRateBps`, '47.25');
  fill(`${prefix}-paymentMinor`, '100.00');
  fill(`${prefix}-paymentDay`, '15');
  fill(`${prefix}-statementCutDay`, '30');
  button('Add installment purchase').click();

  await fixture.whenStable();

  expect(document.activeElement?.id).toBe(`${prefix}-0-totalMinor`);
  fill(`${prefix}-0-totalMinor`, '300.00');
  fill(`${prefix}-0-months`, '3');
  fill(`${prefix}-0-installmentMinor`, '200.00');
  fill(`${prefix}-0-firstDueMonth`, '2027-01');
  submit(`${prefix}-type`);

  await fixture.whenStable();

  const installment = host.querySelector(`#${prefix}-0-installmentMinor`);

  expect(installment?.getAttribute('aria-invalid')).toBe('true');
  expect(installment?.getAttribute('aria-describedby')).toBe(`${prefix}-0-installmentMinor-error`);
  expect(dialog()).toBeNull();
  expect(update).not.toHaveBeenCalled();

  fill(`${prefix}-0-installmentMinor`, '100.00');
  submit(`${prefix}-type`);

  await fixture.whenStable();

  expect(dialog()?.textContent).toContain('First due January 2027');
  button('Cancel', dialog()!).click();

  await fixture.whenStable();

  expect(value(`${prefix}-0-installmentMinor`)).toBe('100.00');
  expect(update).not.toHaveBeenCalled();

  submit(`${prefix}-type`);

  await fixture.whenStable();

  button('Add account', dialog()!).click();

  await fixture.whenStable();

  const card = ledger().accounts.at(-1)!;

  expect(card).toMatchObject({
    name: 'Synthetic card',
    openingMinor: '-70000',
    profile: {
      kind: 'debt',
      subtype: 'credit_card',
      annualRateBps: 4725,
      installments: [{ totalMinor: '30000', months: 3, installmentMinor: '10000', firstDueMonth: '2027-01' }],
    },
  });

  expect(host.querySelector(`[id="${card.id}"]`)?.textContent).toContain(
    'Synthetic card · Amount owed MXN\u00a0700.00',
  );

  const row = host.querySelector(`[id="${card.id}"]`)!;
  const edit = `personal-edit-profile-${card.id}`;

  button('Edit account type', row).click();

  await fixture.whenStable();

  expect(document.activeElement?.id).toBe(`${edit}-type`);
  expect(value(`${edit}-0-installmentMinor`)).toBe('100.00');
  button('Remove purchase 1', row).click();

  await fixture.whenStable();

  expect(document.activeElement?.id).toBe(`${edit}-add-installment`);
  submit(`${edit}-type`);

  await fixture.whenStable();

  button('Save account type', dialog()!).click();

  await fixture.whenStable();

  expect(ledger().accounts.at(-1)?.profile).not.toHaveProperty('installments');

  button('Edit account type', row).click();

  await fixture.whenStable();

  fill(`${edit}-type`, 'ordinary');
  submit(`${edit}-type`);

  await fixture.whenStable();

  button('Save account type', dialog()!).click();

  await fixture.whenStable();

  expect(ledger().accounts.at(-1)).toEqual({ id: card.id, name: card.name, currency: 'MXN', openingMinor: '-70000' });
  expect(ledger().movements).toHaveLength(1);
});

it.each([
  { error: new VaultError('locked'), message: 'Unlock your vault to save this.' },
  { error: new VaultError('stale-operation'), message: 'Unlock your vault to save this.' },
  {
    error: new HttpErrorResponse({ status: 0 }),
    message: "Couldn't connect. Try again when the connection is back.",
  },
  { error: ledgerLabel.safeParse('').error, message: 'Check the details you entered and try again.' },
  { error: new Error('Synthetic save failure'), message: "We couldn't save this. Try again." },
  { error: new VaultError('revision-conflict'), message: 'Your data changed on another device.' },
  { error: new PendingUploadError(), message: 'An earlier change is still syncing.' },
])('keeps the account draft and shows "$message" when a write is blocked', async ({ error, message }) => {
  const { fixture, host, fill, submit, ledger, update, value } = setup(Accounts, localDate());

  update.mockRejectedValueOnce(error);
  fill('personal-account-name', '  Synthetic conflict  ');
  fill('personal-account-currency', 'USD');
  fill('personal-account-opening', ' 4.50 ');
  submit('personal-account-name');

  await fixture.whenStable();

  expect(value('personal-account-name')).toBe('  Synthetic conflict  ');
  expect(value('personal-account-opening')).toBe(' 4.50 ');
  expect(value('personal-account-currency')).toBe('USD');
  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('');
  expect(ledger().accounts).toHaveLength(2);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(message);
});

it('keeps an offline save pending for backup and clears the account form', async () => {
  const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);

  try {
    const { fixture, host, fill, submit, ledger, pending, queueWrite, value } = setup(Accounts, localDate());

    fill('personal-account-name', 'Synthetic offline account');
    queueWrite();
    submit('personal-account-name');

    await fixture.whenStable();

    expect(ledger().accounts.at(-1)?.name).toBe('Synthetic offline account');
    expect(pending()).toBe(true);
    expect(value('personal-account-name')).toBe('');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    online.mockRestore();
  }
});

it('keeps account entry when validation fails or the vault is unavailable for writing', async () => {
  const { fixture, host, fill, submit, update, canWriteObject, value } = setup(Accounts, localDate());

  fill('personal-account-name', 'Synthetic incorrect');
  fill('personal-account-opening', ' 3.145 ');
  submit('personal-account-name');

  await fixture.whenStable();

  expect(host.querySelector('#personal-account-opening-error')?.textContent).toContain('valid opening balance');
  expect(value('personal-account-opening')).toBe(' 3.145 ');

  fill('personal-account-opening', ' 3.14 ');
  canWriteObject.set(false);
  submit('personal-account-name');

  await fixture.whenStable();

  expect(value('personal-account-name')).toBe('Synthetic incorrect');
  expect(value('personal-account-opening')).toBe(' 3.14 ');
  expect(update).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('');
});

it('clears movement entry fields, retains the transfer defaults, and announces and focuses after backup', async () => {
  const { fixture, host, fill, submit, ledger, pending, queueWrite, value } = setup(Movements, localDate());
  const status = host.querySelector('[role="status"]');
  const date = '2025-06-12';

  fill('personal-add-kind', 'transfer');
  fill('personal-add-account', accountId);

  await fixture.whenStable();

  fill('personal-add-destination', savingsId);
  fill('personal-add-date', date);
  fill('personal-add-amount', '18.10');
  fill('personal-add-category', 'Transport');
  fill('personal-add-note', 'Synthetic bus pass');
  queueWrite();
  submit('personal-add-amount');

  await fixture.whenStable();

  expect(value('personal-add-amount')).toBe('18.10');
  expect(value('personal-add-category')).toBe('Transport');
  expect(value('personal-add-note')).toBe('Synthetic bus pass');
  expect(status?.textContent?.trim()).toBe('Syncing your data…');
  expect(status?.classList.contains('sr-only')).toBe(false);

  pending.set(false);

  await vi.waitFor(() => expect(status?.textContent?.trim()).toBe('Movement saved.'));

  expect(value('personal-add-amount')).toBe('');
  expect(value('personal-add-category')).toBe('');
  expect(value('personal-add-note')).toBe('');
  expect(value('personal-add-kind')).toBe('transfer');
  expect(value('personal-add-account')).toBe(accountId);
  expect(value('personal-add-destination')).toBe(savingsId);
  expect(value('personal-add-date')).toBe(date);
  expect(host.querySelector('[role="status"]')).toBe(status);
  expect(document.activeElement?.id).toBe('personal-add-kind');
  expect(ledger().movements.at(-1)).toMatchObject({
    category: 'Transport',
    movement: { accountId, destinationId: savingsId, amountMinor: '1810', date },
  });
});

it('uses an active movement default when the original source is archived before backup completes', async () => {
  const { fixture, host, fill, submit, ledger, pending, queueWrite, value } = setup(Movements, localDate());

  fill('personal-add-account', accountId);
  fill('personal-add-amount', '12.00');
  queueWrite();
  submit('personal-add-amount');

  await fixture.whenStable();

  ledger.update((current) => archiveAccount(current, accountId));
  pending.set(false);

  await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('Movement saved.'));

  expect(value('personal-add-account')).toBe(savingsId);
  expect(value('personal-add-amount')).toBe('');
});

it('keeps movement entry when validation or an unavailable vault prevents the save', async () => {
  const { fixture, host, fill, submit, update, canWriteObject, value } = setup(Movements, localDate());

  fill('personal-add-account', accountId);
  fill('personal-add-amount', ' 0 ');
  fill('personal-add-category', 'Transport');
  fill('personal-add-note', '  Synthetic note  ');
  submit('personal-add-amount');

  await fixture.whenStable();

  expect(host.querySelector('#personal-add-amount-error')?.textContent).toContain('positive amount');
  expect(value('personal-add-amount')).toBe(' 0 ');
  expect(update).not.toHaveBeenCalled();

  fill('personal-add-amount', ' 3.14 ');
  canWriteObject.set(false);
  submit('personal-add-amount');

  await fixture.whenStable();

  expect(value('personal-add-account')).toBe(accountId);
  expect(value('personal-add-amount')).toBe(' 3.14 ');
  expect(value('personal-add-category')).toBe('Transport');
  expect(value('personal-add-note')).toBe('  Synthetic note  ');
  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('');
  expect(update).not.toHaveBeenCalled();

  canWriteObject.set(true);
  update.mockRejectedValueOnce(new VaultError('locked'));
  submit('personal-add-amount');

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Unlock your vault to save this.');
  expect(value('personal-add-account')).toBe(accountId);
  expect(value('personal-add-amount')).toBe(' 3.14 ');
  expect(value('personal-add-category')).toBe('Transport');
  expect(value('personal-add-note')).toBe('  Synthetic note  ');

  fill('personal-add-amount', '0');
  submit('personal-add-amount');

  await fixture.whenStable();

  expect(host.querySelector('#personal-add-amount-error')?.textContent).toContain('positive amount');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(update).toHaveBeenCalledOnce();
});

it('renames directly and archives only after confirmation', async () => {
  const { fixture, button, fill, submit, dialog, ledger, update } = setup(Accounts, localDate());

  button('Rename').click();

  await fixture.whenStable();

  fill('personal-rename-name', 'New name');
  submit('personal-rename-name');

  await fixture.whenStable();

  expect(dialog()).toBeNull();
  expect(ledger().accounts[0].name).toBe('New name');
  expect(update).toHaveBeenCalledOnce();

  button('Archive account').click();

  await fixture.whenStable();

  expect(dialog()?.textContent).toContain('New name');
  button('Cancel', dialog()!).click();

  await fixture.whenStable();

  expect(dialog()).toBeNull();
  expect(update).toHaveBeenCalledOnce();

  button('Archive account').click();

  await fixture.whenStable();

  button('Archive account', dialog()!).click();

  await fixture.whenStable();

  expect(update).toHaveBeenCalledTimes(2);
  expect(accountBalances(ledger())[0]).toMatchObject({ archived: true, balanceMinor: '8800' });
});

it('edits a recent movement directly, updates the balance, and renders the prior revision', async () => {
  const { fixture, host, button, fill, submit, dialog, ledger, update } = setup(Movements, localDate());

  button('Edit').click();

  await fixture.whenStable();

  fill('personal-edit-amount', '15');
  fill('personal-edit-category', 'Books');
  submit('personal-edit-amount');

  await fixture.whenStable();

  expect(dialog()).toBeNull();
  expect(update).toHaveBeenCalledOnce();
  expect(accountBalances(ledger())[0].balanceMinor).toBe('8500');
  expect(ledger().movements[0]).toMatchObject({
    category: 'Books',
    revision: 1,
    revisions: [{ movement: { amountMinor: '1200' } }],
  });

  expect(host.querySelector('app-movement-history')?.textContent).toContain('MXN\u00a012.00');
  expect(host.querySelector('#personal-edit-amount')).toBeNull();
  expect(document.activeElement?.id).toBe(movementId);
});

it('keeps an old movement edit after cancel and rejects stale confirmation before retrying', async () => {
  const { fixture, host, button, fill, submit, dialog, ledger, revision, update } = setup(Movements, '2024-01-20');

  button('Edit').click();

  await fixture.whenStable();

  fill('personal-edit-amount', '15');
  submit('personal-edit-amount');

  await fixture.whenStable();

  expect(dialog()?.textContent).toContain('MXN\u00a012.00 → MXN\u00a015.00');
  button('Cancel', dialog()!).click();

  await fixture.whenStable();

  expect(update).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>('#personal-edit-amount')?.value).toBe('15');

  submit('personal-edit-amount');

  await fixture.whenStable();

  ledger.set(editMovement(ledger(), movementId, { amountMinor: '1300', note: 'Synced note' }));
  revision.set(2);
  button('Save changes', dialog()!).click();

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Your data changed on another device.');
  expect(host.querySelector<HTMLInputElement>('#personal-edit-amount')?.value).toBe('15');
  expect(ledger().movements[0].movement.amountMinor).toBe('1300');

  submit('personal-edit-amount');

  await fixture.whenStable();

  expect(dialog()?.textContent).toContain('MXN\u00a013.00 → MXN\u00a015.00');
  button('Save changes', dialog()!).click();

  await fixture.whenStable();

  expect(ledger().movements[0].movement).toMatchObject({ amountMinor: '1500', note: 'Synced note' });
});

it('keeps an approved movement edit and shows an error when another save is still running', async () => {
  const { fixture, host, button, fill, submit, dialog, update, value } = setup(Movements, '2024-01-20');
  const changes = TestBed.inject(LedgerChanges);

  button('Edit').click();

  await fixture.whenStable();

  fill('personal-edit-amount', '15');
  submit('personal-edit-amount');

  await fixture.whenStable();

  let releaseSave!: () => void;
  const saving = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });

  update.mockReturnValueOnce(saving);
  const inFlight = changes.save({ kind: 'rename_account', accountId, name: 'Synthetic renamed account' });

  try {
    await vi.waitFor(() => expect(changes.busy()).toBe(true));

    const confirm = vi.fn(async () => null);

    await expect(changes.save({ kind: 'void_transaction', movementId }, confirm)).resolves.toBeNull();

    expect(confirm).not.toHaveBeenCalled();

    button('Save changes', dialog()!).click();

    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('Another change is still saving'),
    );

    expect(value('personal-edit-amount')).toBe('15');
    expect(update).toHaveBeenCalledOnce();
  } finally {
    releaseSave();

    await inFlight;
  }
});

it('retains a new movement draft when the vault reports a revision conflict', async () => {
  const { fixture, host, fill, submit, ledger, update, value } = setup(Movements, localDate());

  fill('personal-add-account', accountId);

  await fixture.whenStable();

  update.mockRejectedValueOnce(new VaultError('revision-conflict'));

  fill('personal-add-amount', '8');
  fill('personal-add-date', '2025-06-12');
  fill('personal-add-category', 'Transport');
  fill('personal-add-note', 'Unsaved note');
  submit('personal-add-amount');

  await fixture.whenStable();

  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Your data changed on another device.');
  expect(value('personal-add-note')).toBe('Unsaved note');
  expect(value('personal-add-amount')).toBe('8');
  expect(value('personal-add-account')).toBe(accountId);
  expect(value('personal-add-category')).toBe('Transport');
  expect(value('personal-add-date')).toBe('2025-06-12');
  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('');

  submit('personal-add-amount');

  await fixture.whenStable();

  expect(ledger().movements[1].movement).toMatchObject({ amountMinor: '800', note: 'Unsaved note' });
});

it('formats exact minor units with currency and Mexican Spanish conventions', () => {
  TestBed.configureTestingModule({ providers: [LedgerMoney, { provide: LOCALE_ID, useValue: 'es' }] });

  const money = TestBed.inject(LedgerMoney);

  expect(money.transform('90071992547409939', 'MXN')).toBe('MXN\u00a0900,719,925,474,099.39');
});

it('offers the account form before the first movement and clears every filter after zero matches', async () => {
  const { fixture, host, ledger, fill, value, button } = setup(Movements, '2026-12-01');
  const saved = ledger();

  ledger.set(emptyLedger());

  await fixture.whenStable();

  expect(host.querySelector('app-movement-filters')).toBeNull();
  expect(host.querySelector('a[href="/personal#personal-account-form"]')?.textContent?.trim()).toBe('Add an account');

  ledger.set(saved);

  await fixture.whenStable();

  const month = host.querySelector('#personal-filter-month');

  expect(host.querySelector('#personal-filter-month-help')?.textContent).toContain('closing balances');
  expect(month?.getAttribute('aria-describedby')).toBe('personal-filter-month-help');

  fill('personal-filter-month', '2026-12');
  fill('personal-filter-account', accountId);
  fill('personal-filter-kind', 'income');

  await fixture.whenStable();

  expect(host.textContent).toContain('No movements match these filters.');
  button('Clear filters').click();

  await fixture.whenStable();

  for (const filter of ['month', 'account', 'category', 'kind']) {
    expect(value(`personal-filter-${filter}`)).toBe('');
  }

  expect(host.querySelector('[aria-label="Movement list"]')?.textContent).toContain('Synthetic note');
  expect(document.activeElement?.id).toBe('personal-movements');
});

it('shows a slow vault write on the movement confirmation button', async () => {
  const { fixture, host, button, fill, submit, dialog, update } = setup(Movements, '2024-01-20');

  button('Edit').click();

  await fixture.whenStable();

  fill('personal-edit-amount', '15');
  submit('personal-edit-amount');

  await fixture.whenStable();

  const confirm = button('Save changes', dialog()!);

  expect(confirm.getAttribute('aria-busy')).toBe('false');
  expect(update).not.toHaveBeenCalled();

  let release!: () => void;
  const writing = new Promise<void>((resolve) => {
    release = resolve;
  });

  update.mockReturnValueOnce(writing);

  try {
    confirm.focus();
    confirm.click();

    await vi.waitFor(() => expect(confirm.getAttribute('aria-busy')).toBe('true'));

    expect(document.activeElement).toBe(confirm);
    expect([...host.querySelectorAll('button[aria-busy="true"]')]).toEqual([confirm]);
    confirm.click();
    expect(update).toHaveBeenCalledOnce();
  } finally {
    release();
  }

  await vi.waitFor(() => expect(dialog()).toBeNull());
});
