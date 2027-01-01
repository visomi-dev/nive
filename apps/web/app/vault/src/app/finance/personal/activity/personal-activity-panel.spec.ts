import { registerLocaleData } from '@angular/common';
import localeEs from '@angular/common/locales/es';
import { LOCALE_ID, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { addAccount, emptyLedger } from '@nive/finance';

import type { PersonalActivity } from '../../../db/personal-activity';
import { LedgerStore } from '../ledger-store';

import { PersonalActivityPanel } from './personal-activity-panel';
import { PersonalActivityState } from './personal-activity-state';

it('loads on disclosure and shows ten saves with details only where useful', async () => {
  registerLocaleData(localeEs);

  const saves: PersonalActivity['saves'] = Array.from({ length: 12 }, (_, index) => ({
    cursor: 12 - index,
    time: '2026-12-24T12:00:00.000Z',
    device: index === 0 ? 'unlinked' : 'unnamed',
    action:
      index === 0
        ? { kind: 'added', movement: { kind: 'expense', note: 'Tacos', amountMinor: '8500', currency: 'USD' } }
        : { kind: 'saved' },
  }));
  const usd = addAccount(emptyLedger(), crypto.randomUUID(), { name: 'Travel', currency: 'USD', openingMinor: '0' });
  const ledger = addAccount(usd, crypto.randomUUID(), { name: 'Pesos', currency: 'MXN', openingMinor: '0' });
  const history = signal<PersonalActivity | null>(null);
  const loading = signal(false);
  const stop = vi.fn();
  const watch = vi.fn(() => {
    loading.set(true);

    return stop;
  });

  TestBed.configureTestingModule({
    providers: [
      { provide: LOCALE_ID, useValue: 'es' },
      { provide: LedgerStore, useValue: { ledger: () => ledger } },
      {
        provide: PersonalActivityState,
        useValue: { visible: () => true, history, loading, failed: () => false, watch, discover: () => stop },
      },
    ],
  });
  const fixture = TestBed.createComponent(PersonalActivityPanel);

  fixture.detectChanges();

  const panel: HTMLElement = fixture.nativeElement;
  const disclosure = panel.querySelector('details')!;

  expect(disclosure.open).toBe(false);
  expect(watch).not.toHaveBeenCalled();

  disclosure.open = true;
  disclosure.dispatchEvent(new Event('toggle'));
  fixture.detectChanges();

  expect(watch).toHaveBeenCalledTimes(1);
  expect(panel.querySelector('[role="status"]')?.textContent).toContain('Loading activity…');

  history.set({ saves, authors: new Map(), earlierUnavailable: true });
  loading.set(false);
  fixture.detectChanges();

  expect(panel.querySelectorAll('li')).toHaveLength(10);
  expect(panel.textContent?.replaceAll('\u00a0', ' ')).toContain('Added Tacos, USD 85');
  expect(panel.textContent).toContain('Unlinked device');
  expect(panel.textContent).not.toContain('Unnamed device');

  panel.querySelector('button')!.click();
  fixture.detectChanges();

  expect(panel.querySelectorAll('li')).toHaveLength(12);
  expect(panel.textContent).toContain('Some earlier activity may be unavailable.');

  disclosure.open = false;
  disclosure.dispatchEvent(new Event('toggle'));
  fixture.detectChanges();
  expect(stop).toHaveBeenCalledTimes(1);
});
