import { readFile } from 'node:fs/promises';

import { accountAmounts, addAccount } from '@nive/finance';
import { expect, it } from 'vitest';

import { importRow } from './finance-import.fixture';
import { runRetainedChange } from './vault-change-review';
import { runVaultRuntimeCommand } from './vault-command';
import type { Approve } from './vault-protocol';
import { openQueuedChange } from './vault-queued-change.fixture';

it('retains an encrypted debt import, reviews fresh balances and applies it only once', async () => {
  const { a, b, head, path, outage, failNext, finish } = await openQueuedChange('Personal');

  try {
    const { ledger: initial, revision } = await a.ledger.readPersonalSnapshot();
    const [funding] = initial.accounts;
    const card = crypto.randomUUID();
    const base = addAccount(initial, card, {
      name: 'Synthetic debt',
      currency: 'MXN',
      openingMinor: '-10000',
      profile: {
        kind: 'debt',
        subtype: 'credit_card',
        annualRateBps: 0,
        paymentDay: 15,
        statementCutDay: 20,
        minimumPaymentMinor: '100',
      },
    });

    await b.ledger.writeObject(head, base, revision);

    const prepared = await a.ledger.prepareImport(head, {
      requestId: crypto.randomUUID(),
      paymentsInCurrentBalance: true,
      groups: [
        {
          account: { id: funding.id },
          budgets: [],
          rows: [
            {
              ...importRow,
              kind: 'transfer',
              category: null,
              date: '2020-11-15',
              note: 'Synthetic kept payment',
              transfer: { side: 'debit', counterpartyAccountId: card },
            },
          ],
        },
      ],
    });

    if (prepared.status !== 'prepared') {
      throw new Error('Expected a prepared import');
    }

    const { plan } = prepared;
    const command = { kind: 'apply-plan' as const, plan };
    const approve: Approve = async (digest) => digest;

    failNext('index-before-delivery');

    await expect(runVaultRuntimeCommand(command, a.session({ command }), false, undefined, approve)).rejects.toBe(
      outage,
    );

    const disk = await readFile(`${path}.changes`, 'utf8');

    expect(disk).not.toContain('Synthetic kept payment');
    expect(disk).not.toContain(card);

    const changedOpening = (openingMinor: string) => ({
      ...base,
      accounts: base.accounts.map((account) => (account.id === card ? { ...account, openingMinor } : account)),
    });
    const firstWinner = changedOpening('-15000');

    await b.ledger.writeObject(head, firstWinner, plan.baseRevision);

    await a.ledger.sync();

    const kept = await a.ledger.changes.list();
    const [{ id, state }] = kept.changes;

    expect(state).toBe('to_review');

    const replay = { kind: 'changes-reapply' as const, id };
    const latest = changedOpening('-18000');

    await expect(
      runRetainedChange(replay, a.session, false, async (digest, _signal, _household, lines) => {
        expect(lines?.join('\n')).toContain('Starting balance MXN -150.00 → MXN -157.25');

        await b.ledger.writeObject(head, latest, plan.baseRevision + 1);

        return digest;
      }),
    ).rejects.toThrow('plan_changed');

    await expect(a.ledger.read()).resolves.toMatchObject({ accounts: latest.accounts, movements: [] });

    await expect(
      runRetainedChange(replay, a.session, false, async (digest, _signal, _household, lines) => {
        expect(lines?.join('\n')).toContain('Starting balance MXN -180.00 → MXN -187.25');
        expect(lines?.join('\n')).toContain('After these payments MXN -180.00');

        return digest;
      }),
    ).resolves.toMatchObject({ status: 'applied' });

    const saved = await a.ledger.readPersonalSnapshot();

    expect(accountAmounts(saved.ledger)).toEqual(accountAmounts(latest));
    expect(saved.ledger.accounts.map(({ openingMinor }) => openingMinor)).toEqual(['725', '-18725']);
    expect(saved.ledger.movements).toHaveLength(1);

    await expect(a.ledger.changes.list()).resolves.toMatchObject({ changes: [] });

    const retried = { ...command, plan: { ...plan, baseRevision: saved.revision } };

    await expect(
      runVaultRuntimeCommand(retried, a.session({ command }), false, undefined, approve),
    ).resolves.toMatchObject({
      status: 'already_applied',
    });

    const copyId = await a.ledger.changes.start({
      command,
      description: 'Synthetic import',
      guards: [],
      generatedIds: [],
    });

    await expect(
      runRetainedChange({ ...replay, id: copyId }, a.session, false, async (digest, _signal, _household, lines) => {
        expect(lines).toEqual([
          'This change is already saved. Remove the copy waiting for review?',
          'Synthetic import',
        ]);

        return digest;
      }),
    ).resolves.toMatchObject({ status: 'already_applied' });

    await expect(a.ledger.readPersonalSnapshot()).resolves.toEqual(saved);

    await expect(a.ledger.changes.list()).resolves.toMatchObject({ changes: [] });
  } finally {
    await finish();
  }
}, 20_000);
