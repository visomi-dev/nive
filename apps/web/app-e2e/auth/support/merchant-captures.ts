import {
  localCalendarDate,
  postMovement,
  changePersonalMerchants,
  shiftSpendingMonth,
  type Ledger,
} from '@nive/finance';
import { planHouseholdLedger, changeHouseholdMerchants, type HouseholdLedger } from '@nive/household';
import type { Page } from '@playwright/test';

import { expect } from './fixtures';
import { vaultSync } from './ledger';

const captureDir = process.env['VIS737_CAPTURES_DIR'];
const shops = [
  'Mercado Aurora',
  'Pan del Cometa',
  'Frutería Nopal',
  'Papelería Jacaranda',
  'Casa Lumbre',
  'Huerto de Abril',
];
const items = [
  { name: 'Café molido', quantity: '1', amountMinor: '4850' },
  { name: 'Pan de avena', quantity: '2', amountMinor: '7800' },
  { name: 'Miel de azahar', quantity: '1', amountMinor: '5900' },
];

type CaptureStore = {
  ledger: () => Ledger | HouseholdLedger | null;
  revision: () => number;
  update: (change: () => Ledger, allowed: undefined, revision: number) => Promise<void>;
  save: (change: () => HouseholdLedger) => Promise<void>;
};

function captureData(ledger: Ledger | HouseholdLedger) {
  const existing = new Map(ledger.merchants?.map(({ name, id }) => [name, id]));
  const merchants = shops.map((name) => ({ name, id: existing.get(name) ?? crypto.randomUUID() }));
  const added = merchants.filter(({ name }) => !existing.has(name));
  const today = localCalendarDate().slice(0, 7);
  const previousQuarter = -3 - ((Number(today.slice(5)) - 1) % 3);
  const linked = merchants.flatMap(({ name, id }, index) =>
    [0, 1, 2].map((month) => ({
      merchantId: id,
      id: crypto.randomUUID(),
      date: `${shiftSpendingMonth(today, previousQuarter + month)}-12`,
      description: `Compra en ${name}`,
      amountMinor: String(48750 - index * 3950 + month * 6400),
      items,
    })),
  );
  const unlinked = ['Comida del viernes', 'Compra de camino'].map((description, index) => ({
    id: crypto.randomUUID(),
    date: `${shiftSpendingMonth(today, previousQuarter + index)}-19`,
    description,
    amountMinor: String(22500 + index * 3450),
    items,
  }));

  return { added, expenses: [...linked, ...unlinked], archived: merchants.at(-1)!.id };
}

function personalCaptureLedger(ledger: Ledger): Ledger {
  const { added, expenses } = captureData(ledger);
  const accountId = ledger.accounts.find(({ currency }) => currency === 'MXN')!.id;
  const withMerchants = added.reduce(
    (current, { id, name }) => changePersonalMerchants(current, { kind: 'add', value: { name } }, id),
    ledger,
  );

  return expenses.reduce(
    (current, { id, description, ...expense }) =>
      postMovement(current, id, { ...expense, kind: 'expense', accountId, note: description }),
    withMerchants,
  );
}

function householdCaptureLedger(ledger: HouseholdLedger): HouseholdLedger {
  const { added, expenses, archived } = captureData(ledger);
  const payerId = ledger.members[0].id;
  const withMerchants = added.reduce(
    (current, { id, name }) => changeHouseholdMerchants(current, { kind: 'add', value: { name } }, id),
    ledger,
  );
  const withExpenses = planHouseholdLedger(withMerchants, true, (apply) => {
    for (const expense of expenses) {
      apply({ kind: 'add-expense', value: { ...expense, payerId } });
    }
  });

  return changeHouseholdMerchants(withExpenses, { kind: 'archive', merchantId: archived }, archived);
}

export async function seedMerchantCapture(page: Page, space: 'personal' | 'household') {
  if (!captureDir) {
    return;
  }

  // Capture-only data uses the normal encrypted stores, exposed by Angular in development builds.
  const component = page.locator(`app-${space}-merchants`);
  const store = await component.evaluateHandle((element) => {
    const debug = (window as unknown as { ng: { getComponent: (element: Element) => { store: CaptureStore } } }).ng;

    return debug.getComponent(element).store;
  });

  try {
    const snapshot = await store.evaluate((state) => state.ledger());

    if (!snapshot) {
      throw new Error('The capture fixture needs an open synthetic vault.');
    }

    if ('movements' in snapshot) {
      const ledger = personalCaptureLedger(snapshot);

      await store.evaluate((state, next) => state.update(() => next, undefined, state.revision()), ledger);
    } else {
      const ledger = householdCaptureLedger(snapshot);

      await store.evaluate((state, next) => state.save(() => next), ledger);
    }

    await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados');
  } finally {
    await store.dispose();
  }
}

export async function stepCapturePeriod(page: Page, direction: 'previous' | 'next') {
  if (captureDir) {
    await page
      .getByRole('button', { name: direction === 'previous' ? 'Periodo anterior' : 'Periodo siguiente', exact: true })
      .click();
  }
}
