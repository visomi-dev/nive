import { addSavingsGoal, postMovement, setAccountProfile } from '@nive/finance';

import { Accounts } from './accounts/accounts';
import { localDate } from './ledger-view';
import { accountId, savingsId, setup } from './manual-ledger.fixture';
import { Movements } from './movements/movements';

it('reviews dated values and goals next to their destination account', async () => {
  const { fixture, host, button, fill, submit, ledger, dialog, value, update } = setup(Accounts, localDate());
  const prefix = `personal-savings-${savingsId}`;

  ledger.update((current) => setAccountProfile(current, savingsId, { kind: 'investment' }));

  await fixture.whenStable();

  const savings = host.querySelector(`[id="${savingsId}"]`)!;
  const modal = savings.querySelector<HTMLDialogElement>('dialog')!;

  modal.showModal = () => modal.setAttribute('open', '');
  modal.close = () => {
    modal.removeAttribute('open');
    modal.dispatchEvent(new Event('close'));
  };

  fill(`${prefix}-value`, '120.00');
  fill(`${prefix}-value-date`, '2026-10-31');
  submit(`${prefix}-value`);

  await fixture.whenStable();

  expect(dialog()?.textContent).toContain('Synthetic savings');
  expect(dialog()?.textContent).toContain('There is no saved value for this date.');
  button('Cancel', dialog()!).click();

  await fixture.whenStable();

  expect(update).not.toHaveBeenCalled();
  expect(value(`${prefix}-value`)).toBe('120.00');
  submit(`${prefix}-value`);

  await fixture.whenStable();

  button('Save account value', dialog()!).click();

  await fixture.whenStable();

  expect(ledger().valuations).toEqual([{ accountId: savingsId, date: '2026-10-31', valueMinor: '12000' }]);
  expect(savings.textContent).toContain('Latest value MXN\u00a0120.00');
  expect(savings.textContent).toContain('We’ll use this value to calculate your return.');

  fill(`${prefix}-goal-name`, 'Synthetic reserve');
  fill(`${prefix}-goal-amount`, '150.00');
  fill(`${prefix}-goal-start`, '2026-10-01');
  fill(`${prefix}-goal-date`, '2026-12-31');
  submit(`${prefix}-goal-name`);

  await fixture.whenStable();

  expect(dialog()?.textContent).toContain('Synthetic reserve');
  button('Create goal', dialog()!).click();

  await fixture.whenStable();

  expect(ledger().goals).toMatchObject([{ name: 'Synthetic reserve', accountId: savingsId, targetMinor: '15000' }]);
  expect(savings.textContent).toContain('MXN\u00a00.00 of MXN\u00a0150.00');
  expect(ledger().movements).toHaveLength(1);
});

it('offers goals for the selected transfer accounts and can clear goal attribution during an edit', async () => {
  const date = localDate();
  const { fixture, host, button, fill, submit, ledger, value } = setup(Movements, date);
  const goal = {
    name: 'Synthetic goal',
    accountId: savingsId,
    currency: 'MXN' as const,
    startDate: date,
    targetDate: date,
    targetMinor: '2000',
  };
  const goalId = crypto.randomUUID();
  const secondGoalId = crypto.randomUUID();

  ledger.update((current) => {
    const profile = setAccountProfile(current, savingsId, { kind: 'savings' });

    return addSavingsGoal(addSavingsGoal(profile, goalId, goal), secondGoalId, { ...goal, name: 'Synthetic reserve' });
  });

  fill('personal-add-kind', 'transfer');
  fill('personal-add-account', accountId);

  await fixture.whenStable();

  fill('personal-add-destination', savingsId);

  await fixture.whenStable();

  expect([...host.querySelectorAll('#personal-add-goal option')].map((option) => option.textContent?.trim())).toEqual([
    'No goal',
    'Synthetic goal',
    'Synthetic reserve',
  ]);

  fill('personal-add-goal', goalId);
  fill('personal-add-amount', '5');
  submit('personal-add-amount');

  await fixture.whenStable();

  const transfer = ledger().movements.at(-1)!;

  expect(transfer.movement).toMatchObject({ goalId, destinationId: savingsId, amountMinor: '500' });
  expect(value('personal-add-goal')).toBe('');
  const row = host.querySelector(`[id="${transfer.id}"]`)!;

  expect(row.textContent).toContain('Savings goal · Synthetic goal');
  button('Edit', row).click();

  await fixture.whenStable();

  expect(value('personal-edit-goal')).toBe(goalId);
  fill('personal-edit-goal', '');
  submit('personal-edit-amount');

  await fixture.whenStable();

  expect(ledger().movements.at(-1)?.movement).not.toHaveProperty('goalId');
  expect(ledger().movements.at(-1)?.revisions?.[0].movement).toMatchObject({ goalId });
});

it('distinguishes same-name goals in the picker and confirms reassignment of an older deposit', async () => {
  const date = '2024-01-20';
  const { fixture, host, button, fill, submit, ledger, dialog, update } = setup(Movements, date);
  const from = '10000000-0000-4000-8000-000000000001';
  const to = '10000000-0000-4000-8000-000000000002';
  const depositId = crypto.randomUUID();
  const goal = {
    name: 'Travel',
    accountId: savingsId,
    currency: 'MXN' as const,
    startDate: date,
    targetDate: date,
    targetMinor: '2000',
  };

  ledger.update((current) => {
    const savings = setAccountProfile(current, savingsId, { kind: 'savings' });
    const goals = addSavingsGoal(addSavingsGoal(savings, from, goal), to, goal);

    return postMovement(goals, depositId, {
      kind: 'transfer',
      accountId,
      destinationId: savingsId,
      date,
      amountMinor: '100',
      note: '',
      goalId: from,
    });
  });

  await fixture.whenStable();

  button('Edit', host.querySelector(`[id="${depositId}"]`)!).click();

  await fixture.whenStable();

  const options = [...host.querySelectorAll('#personal-edit-goal option')].map((option) => option.textContent?.trim());

  expect(options).toEqual(['No goal', 'Travel (000001)', 'Travel (000002)']);
  fill('personal-edit-goal', to);
  submit('personal-edit-amount');

  await fixture.whenStable();

  expect(dialog()?.textContent).toContain('Savings goal: Travel (000001) → Travel (000002)');
  expect(update).not.toHaveBeenCalled();
  button('Save changes', dialog()!).click();

  await fixture.whenStable();

  expect(ledger().movements.find(({ id }) => id === depositId)?.movement).toMatchObject({ goalId: to });
});
