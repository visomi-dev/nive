import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';
import { of } from 'rxjs';

import { FinanceSaveNotice } from '../../finance-save-notice';
import { localDate } from '../ledger-view';
import { accountId, setup } from '../manual-ledger.fixture';

import { Accounts, accountOpeningMinor } from './accounts';

it.each(['700.115', '-700.115'])('stores a debt of %s as an amount owed', (value) => {
  expect(accountOpeningMinor(value, 'KWD', true)).toBe('-700115');
  expect(accountOpeningMinor('0', 'KWD', true)).toBe('0');
  expect(accountOpeningMinor('700.115', 'KWD', false)).toBe('700115');
  expect(() => accountOpeningMinor(value, 'JPY', true)).toThrow('amount_invalid');
});

it.each(['account', 'balance', 'visible editor'])('handles a failed %s save', async (action) => {
  const paramMap = convertToParamMap({ view: 'detail' });
  const route = {
    snapshot: { data: {}, routeConfig: { matcher: vi.fn() }, paramMap, fragment: accountId, url: [] },
    paramMap: of(paramMap),
    fragment: of(accountId),
  };
  const { fixture, fill, submit, update, button, host } = setup(Accounts, localDate(), [
    FinanceSaveNotice,
    { provide: Session, useValue: { operationVersion: signal(0) } },
    ...(action === 'balance' ? [{ provide: ActivatedRoute, useValue: route }] : []),
  ]);
  const notice = TestBed.inject(FinanceSaveNotice);
  let reject!: (error: VaultError) => void;
  const save = new Promise<void>((_, fail) => {
    reject = fail;
  });

  update.mockReturnValueOnce(save);

  if (action === 'balance') {
    button('Change balance').click();

    await fixture.whenStable();

    fill('personal-balance-today', '10');
    submit('personal-balance-today');
  } else {
    fill('personal-account-name', 'Synthetic new account');
    fill('personal-account-opening', '10');
    submit('personal-account-name');
  }

  await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());

  if (action === 'visible editor') {
    reject(new VaultError('stale-operation'));

    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(host.querySelector('[role=alert]')?.textContent).toContain('Unlock your vault to save this.');
    });

    expect(notice.message()).toBe('');

    return;
  }

  fixture.destroy();
  reject(new VaultError('stale-operation'));

  await vi.waitFor(() => expect(notice.message()).toBe('Your change wasn’t saved. Try again in Personal.'));
});
