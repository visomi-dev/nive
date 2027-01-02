import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { VaultError } from '@visomi-stack/shared-db';
import { addAccount, emptyLedger, postMovement } from '@nive/finance';
import { changeHouseholdLedger, createHouseholdLedger } from '@nive/household';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isPersonal, reviewKeptLedger } from '../../db/kept-ledger-changes';
import type { LedgerCopy } from '../../db/kept-ledger-copy';
import { VaultWorkspace } from '../../db/vault-workspace';

import { KeptChangeReview } from './kept-change-review';

const id = () => crypto.randomUUID();
const date = '2026-11-15';
const label = 'Demo Pharmacy';

function button(host: HTMLElement, name: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((option) => option.textContent?.trim() === name);

  if (!found) {
    throw new Error(`Missing button: ${name}`);
  }

  return found;
}

async function setup(space: 'Personal' | 'Household', entryCount = 1) {
  const memberId = id();
  const accountId = id();
  const entries = Array.from({ length: entryCount }, id);
  const personal = addAccount(emptyLedger(), accountId, { name: 'Demo cash', currency: 'MXN', openingMinor: '0' });
  const household = createHouseholdLedger('MXN', { id: memberId, name: 'Demo resident' }, 'Demo Household');
  const copy: LedgerCopy =
    space === 'Personal'
      ? {
          id: id(),
          base: personal,
          proposal: entries.reduce(
            (ledger, entryId) =>
              postMovement(ledger, entryId, {
                date,
                kind: 'expense',
                accountId,
                amountMinor: '25000',
                note: label,
              }),
            personal,
          ),
        }
      : {
          id: id(),
          base: household,
          proposal: entries.reduce(
            (ledger, entryId) =>
              changeHouseholdLedger(ledger, {
                kind: 'add-expense',
                value: { id: entryId, date, payerId: memberId, amountMinor: '25000', description: label },
              }),
            household,
          ),
        };
  const keptLedgerCopy = signal<LedgerCopy | undefined>(copy);
  const batchOutcomeUnknown = signal(false);
  const conflict = signal(true);
  const competingSave = signal(true);
  const pending = signal(true);
  const reviewConflict = vi.fn(async () => ({ copy, ...reviewKeptLedger(copy, copy.base, [memberId]) }));
  const reapplyConflict = vi.fn(async (): Promise<void> => {
    throw new Error('Synthetic network failure');
  });
  const discardConflict = vi.fn(async () => {
    keptLedgerCopy.set(undefined);
    conflict.set(false);
  });

  TestBed.configureTestingModule({
    providers: [
      {
        provide: VaultWorkspace,
        useValue: {
          busy: signal(false),
          reviewConflict,
          reapplyConflict,
          discardConflict,
          privateResource: {
            conflict,
            competingSave,
            pending,
            batchOutcomeUnknown,
            keptLedgerCopy,
            syncQuotaRejected: signal(false),
            pinRecoveryConflict: signal(false),
            synchronized: signal(false),
          },
        },
      },
    ],
  });

  const fixture = TestBed.createComponent(KeptChangeReview);

  fixture.componentRef.setInput('memberIds', [memberId]);

  await fixture.whenStable();

  const host = fixture.nativeElement as HTMLElement;
  const dialog = host.querySelector('dialog')!;

  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => {
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new Event('close'));
  };

  const click = async (name: string, inDialog = false) => {
    button(inDialog ? dialog : host, name).click();

    await fixture.whenStable();
  };

  return {
    keptLedgerCopy,
    batchOutcomeUnknown,
    conflict,
    host,
    dialog,
    reviewConflict,
    reapplyConflict,
    competingSave,
    discardConflict,
    click,
    fixture,
  };
}

afterEach(() => TestBed.resetTestingModule());

it('shows a kept pending invoice even when the import did not add a movement', async () => {
  const view = await setup('Personal');
  const original = view.keptLedgerCopy()!;

  if (!isPersonal(original.base)) {
    throw new Error('Personal ledger required');
  }

  const base = original.base;
  const copy = {
    id: original.id,
    base,
    proposal: {
      ...base,
      imports: [{ id: id(), digest: '0'.repeat(64) }],
      pendingCfdi: [
        {
          uuid: id(),
          accountId: base.accounts[0].id,
          kind: 'expense' as const,
          date,
          currency: 'MXN' as const,
          amountMinor: '4200',
          note: 'Synthetic pending invoice',
          category: null,
          source: { format: 'cfdi' as const },
          payments: [],
        },
      ],
    },
  };

  view.keptLedgerCopy.set(copy);
  view.reviewConflict.mockResolvedValue({ copy, ...reviewKeptLedger(copy, base) });

  await view.fixture.whenStable();

  await view.click('Review change');

  expect(view.dialog.textContent).toContain('Pending invoice · Synthetic pending invoice · $42.00');
  expect(view.dialog.textContent).toContain('Close review');
  expect(view.dialog.textContent).not.toContain('Save change');
});

describe.each(['Personal', 'Household'] as const)('%s kept-change notice', (space) => {
  it('keeps the copy through review cancellation and requires a separate confirmation to discard', async () => {
    const view = await setup(space);

    expect(view.host.textContent).toContain(label);
    expect(view.host.textContent).toContain('Another change was saved first.');
    expect(view.host.textContent).toContain('Add expense: $250.00 at Demo Pharmacy');

    await view.click('Review change');

    expect(view.dialog.open).toBe(true);
    expect(view.dialog.textContent).toContain(label);
    expect(view.dialog.textContent).toContain('Add expense: $250.00');
    expect(view.reapplyConflict).not.toHaveBeenCalled();

    await view.click('Cancel', true);

    expect(view.dialog.open).toBe(false);
    expect(view.keptLedgerCopy()).toBeDefined();

    await view.click('Discard');

    expect(view.dialog.textContent).toContain(label);
    expect(view.discardConflict).not.toHaveBeenCalled();

    await view.click('Discard', true);

    expect(view.discardConflict).toHaveBeenCalledOnce();
    expect(view.keptLedgerCopy()).toBeUndefined();
    expect(view.host.querySelector('[role=status]')?.textContent).toContain('Local copy discarded.');
  });

  it('explains a missing base and an unknown outcome without offering reapply', async () => {
    const view = await setup(space);

    view.keptLedgerCopy.set(undefined);

    await view.fixture.whenStable();

    expect(view.host.textContent).toContain('We couldn’t verify what changed');
    expect(view.host.textContent).not.toContain('Review change');

    view.batchOutcomeUnknown.set(true);

    await view.fixture.whenStable();

    expect(view.host.textContent).toContain('We couldn’t confirm whether your changes synced');
    expect(view.host.textContent).not.toContain('Another change was saved first.');
    expect(view.host.textContent).not.toContain('Review change');

    await view.click('Discard');

    expect(view.dialog.textContent).toContain('This change may already be saved');
    expect(view.reviewConflict).not.toHaveBeenCalled();
  });

  it('keeps the copy if the reviewed save goes offline', async () => {
    const view = await setup(space);

    await view.click('Review change');

    await view.click('Save change', true);

    expect(view.reapplyConflict).toHaveBeenCalledOnce();
    expect(view.keptLedgerCopy()).toBeDefined();
    expect(view.host.textContent).toContain('Your copy is still here.');
    expect(view.host.textContent).not.toContain('Reviewed changes saved');
  });

  it('uses the plural save label for several changes', async () => {
    const view = await setup(space, 2);

    await view.click('Review changes');

    expect(button(view.dialog, 'Save changes').disabled).toBe(false);
  });

  it('reports a reviewed write queued before the connection dropped', async () => {
    const view = await setup(space);

    view.reapplyConflict.mockImplementationOnce(async () => {
      view.conflict.set(false);

      throw new Error('Synthetic network failure after queuing');
    });

    await view.click('Review change');

    await view.click('Save change', true);

    expect(view.discardConflict).not.toHaveBeenCalled();
    expect(view.host.querySelector('[role=status]')?.textContent).toContain('waiting to sync');
    expect(view.host.textContent).not.toContain('Reviewed changes saved');
  });
});

describe.each(['Personal', 'Household'] as const)('%s overwrite confirmation', (space) => {
  async function conflictReview(several = false) {
    const view = await setup(space, several ? 2 : 1);
    const original = await view.reviewConflict();
    const review = {
      ...original,
      useMine: true,
      rows: original.rows.map((row) => ({
        ...row,
        kind: 'edit' as const,
        issue: 'changed' as const,
        current: row.proposed && { ...row.proposed, amount: '28000' },
      })),
    };

    view.reviewConflict.mockResolvedValue(review);

    return { ...view, review };
  }

  it.each(['stale review', 'rejected write'] as const)(
    'refreshes the same dialog after a %s and waits for approval',
    async (failure) => {
      const view = await conflictReview();
      const newer = {
        ...view.review,
        rows: view.review.rows.map((row) => ({
          ...row,
          current: row.current && { ...row.current, amount: '30000' },
        })),
      };

      await view.click('Review change');

      expect(view.dialog.textContent).toContain('$280.00');
      expect(view.dialog.textContent).toContain('Your change will replace what’s saved now.');

      view.reviewConflict.mockResolvedValue(newer);
      view.reapplyConflict.mockImplementationOnce(async () => {
        if (failure === 'stale review') {
          throw new VaultError('revision-conflict');
        }
      });

      await view.click('Use my change', true);

      expect(view.dialog.open).toBe(true);
      expect(view.dialog.querySelector('[role=status]')?.textContent).toContain('It changed again. Review it again.');
      expect(view.dialog.textContent).toContain('$300.00');
      expect(view.reapplyConflict).toHaveBeenCalledOnce();

      await view.click('Close review', true);

      expect(view.dialog.open).toBe(false);
      expect(view.keptLedgerCopy()).toBeDefined();
    },
  );

  it('asks once for several entries and queues only one write despite two clicks offline', async () => {
    const view = await conflictReview(true);
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });

    view.reapplyConflict.mockImplementationOnce(async () => {
      await ready;

      throw new Error('Synthetic network failure');
    });

    await view.click('Review changes');

    expect(view.dialog.textContent).toContain('Your changes will replace what’s saved now.');

    const save = button(view.dialog, 'Use my changes');

    save.click();
    save.click();
    release();

    await view.fixture.whenStable();

    expect(view.reapplyConflict).toHaveBeenCalledOnce();
    expect(view.keptLedgerCopy()).toBeDefined();
  });

  it('describes saving new entries together with replacements', async () => {
    const view = await conflictReview(true);
    const [replacement, addition] = view.review.rows;

    view.reviewConflict.mockResolvedValue({
      ...view.review,
      rows: [replacement, { kind: 'add', proposed: addition.proposed }],
    });

    await view.click('Review changes');

    expect(view.dialog.textContent).toContain(
      'We’ll save the changes shown here, replacing what’s saved now where needed.',
    );
  });
});
