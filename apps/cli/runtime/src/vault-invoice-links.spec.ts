import { readFile } from 'node:fs/promises';

import { readImportDocument } from '@nive/backend-assistant-import';
import { addAccount, editMovement, postMovement, renameAccount } from '@nive/finance';
import { expect, it, vi } from 'vitest';

import { folio, invoiceXml, ownerRfc } from './invoice-batch.fixture';
import { linkInvoicesCommand } from './invoice-link-protocol';
import { runRetainedChange } from './vault-change-review';
import { runVaultRuntimeCommand } from './vault-command';
import { decodeVaultReply } from './vault-protocol';
import { openQueuedChange } from './vault-queued-change.fixture';

async function seedInvoices({ a, head }: Awaited<ReturnType<typeof openQueuedChange>>) {
  const snapshot = await a.ledger.readPersonalSnapshot();
  let ledger = { ...snapshot.ledger, ownerRfc };
  const parts = [];

  for (let index = 0; index < 2; index++) {
    const accountId = folio(index + 100);
    const id = folio(index + 200);
    const accountName = `Demo invoice account ${index + 1}`;
    const note = `Demo expense ${index + 1}`;
    const amountMinor = '725';
    const date = '2026-10-12';
    const bytes = new TextEncoder().encode(invoiceXml(folio(index + 1), { note: `Demo invoice ${index + 1}` }));
    const { rows } = await readImportDocument('cfdi', bytes.buffer, { ownerRfc });

    ledger = {
      ...postMovement(addAccount(ledger, accountId, { name: accountName, currency: 'MXN', openingMinor: '0' }), id, {
        accountId,
        kind: 'expense',
        amountMinor,
        date,
        note,
      }),
      ownerRfc,
    };
    parts.push({
      batch: { requestId: folio(index + 300), groups: [{ account: { id: accountId }, rows, budgets: [] }] },
      targets: [{ id, accountId, accountName, date, amountMinor, note, hasInvoice: false }],
    });
  }

  await a.ledger.writeObject(head, ledger, snapshot.revision);

  return linkInvoicesCommand.parse({ kind: 'link-invoices', ownerRfc, parts });
}

it.each(['competing save', 'changed expense', 'lost reply', 'interrupted acknowledgement'] as const)(
  'keeps one approved invoice batch after a later part is interrupted by a %s',
  async (scenario) => {
    const fixture = await openQueuedChange('Personal');
    const { a, b, head, requests, path, failNext, finish } = fixture;

    try {
      const command = await seedInvoices(fixture);
      const confirmed = vi.fn(async (digest: string) => digest);
      const changes = a.ledger.changes;
      const acknowledge = a.storage.acknowledged.bind(a.storage);

      vi.spyOn(a.storage, 'acknowledged').mockImplementation(async (id, operation) => {
        const listed = await changes.list();
        const [copy] = listed.changes;
        const saved = await (copy && changes.get(copy.id));
        const header = saved?.header;

        if (header?.publish && header.invoiceParts?.next === 0) {
          if (scenario === 'interrupted acknowledgement') {
            await a.storage.onBatchSettled?.(operation, 'saved');

            throw fixture.outage;
          }

          failNext(scenario === 'lost reply' ? 'index-lost-reply' : 'index-before-delivery');
        }

        await acknowledge(id, operation);
      });

      const save = runVaultRuntimeCommand(command, a.session({ command }), false, undefined, confirmed);

      if (scenario === 'interrupted acknowledgement') {
        await expect(save).rejects.toBe(fixture.outage);
      } else {
        const result = await save;

        expect(decodeVaultReply(result)).toMatchObject({ status: 'partially_applied', linksSaved: 1 });
      }

      expect(confirmed).toHaveBeenCalledOnce();

      const listed = await changes.list();
      const [copy] = listed.changes;
      const saved = await changes.get(copy.id);
      const file = await readFile(`${path}.changes`, 'utf8');

      expect(saved.payload.command).toEqual(command);
      expect(saved.header.invoiceParts).toEqual({ next: 1, total: 2 });
      expect(copy.description).toBe('Link 1 SAT invoice to an expense');
      expect(file).not.toMatch(/Demo invoice|Demo expense|\.xml|AAA010101A10/);
      expect(file).not.toContain(folio(2));
      expect(listed.changes).toHaveLength(1);

      vi.restoreAllMocks();

      if (scenario === 'competing save' || scenario === 'changed expense') {
        const { ledger, revision } = await b.ledger.readPersonalSnapshot();
        const other =
          scenario === 'changed expense'
            ? editMovement(ledger, command.parts[1].targets[0].id, { note: 'Demo edited expense' })
            : renameAccount(ledger, ledger.accounts[0].id, 'Demo renamed account');

        await b.ledger.writeObject(head, other, revision);
      }

      const attempts = requests.length;

      await a.ledger.sync();

      expect(requests).toHaveLength(attempts);

      if (scenario !== 'lost reply') {
        await expect(changes.list()).resolves.toMatchObject({ changes: [{ id: copy.id, state: 'to_review' }] });

        await expect(changes.get(copy.id)).resolves.toMatchObject({ header: { invoiceParts: { next: 1 } } });

        const reapply = { kind: 'changes-reapply', id: copy.id } as const;
        const decline = vi.fn(async () => undefined);

        if (scenario === 'changed expense') {
          await expect(runRetainedChange(reapply, a.session, false, decline)).resolves.toMatchObject({
            status: 'change_conflict',
            review: expect.arrayContaining([
              expect.stringContaining('Current expense:'),
              expect.stringContaining('Your proposed change:'),
            ]),
          });

          expect(decline).not.toHaveBeenCalled();
          expect(requests).toHaveLength(attempts);

          await expect(changes.list()).resolves.toMatchObject({ changes: [{ id: copy.id, state: 'to_review' }] });

          return;
        }

        await expect(runRetainedChange(reapply, a.session, false, decline)).resolves.toEqual({ status: 'declined' });

        expect(decline).toHaveBeenCalledOnce();
        expect(requests).toHaveLength(attempts);

        const review = vi.fn(async (digest: string) => digest);

        await expect(runRetainedChange(reapply, a.session, false, review)).resolves.toMatchObject({
          status: 'applied',
        });

        expect(review).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(AbortSignal), undefined, [
          expect.stringContaining('Link 1 SAT invoice'),
          expect.stringContaining('Demo expense 2'),
        ]);
      }

      await expect(changes.list()).resolves.toMatchObject({ changes: [] });

      const { ledger } = await a.ledger.readPersonalSnapshot();

      expect(ledger.imports.map(({ id }) => id)).toEqual(command.parts.map(({ batch }) => batch.requestId));
      expect(ledger.movements.map(({ sources }) => sources?.map(({ reference }) => reference))).toEqual([
        [folio(1)],
        [folio(2)],
      ]);
    } finally {
      vi.restoreAllMocks();

      await finish();
    }
  },
  30_000,
);
