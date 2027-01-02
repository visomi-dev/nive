import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { syncStateUnit, type SyncEvent } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import { writePrivateFile } from './private-path';
import type { VaultLedger } from './vault-ledger';
import { VaultChanges } from './vault-changes';
import { discardRetainedChange, runRetainedChange } from './vault-change-review';
import { openQueuedChange, stageChange } from './vault-queued-change.fixture';
import { snapshot } from './vault-snapshot';
import { FileVaultStorage } from './vault-storage';

async function expectPrivateChange(path: string, entryId: string) {
  const disk = await readFile([path, 'changes'].join('.'), 'utf8');

  expect(disk).not.toContain('Demo Pharmacy');
  expect(disk).not.toContain('25000');
  expect(disk).not.toContain(entryId);
  const savedSnapshot = await readFile(path, 'utf8');
  const notices = await readFile([path, 'notices'].join('.'), 'utf8').catch(() => '');

  expect(savedSnapshot).not.toContain('Demo Pharmacy');
  expect(notices).not.toContain('Demo Pharmacy');
  expect(snapshot.safeParse(JSON.parse(savedSnapshot)).success).toBe(true);

  if (process.platform === 'win32') {
    return;
  }

  const info = await stat(`${path}.changes`);

  expect(info.mode & 0o777).toBe(0o600);
}

async function skipHistory(
  storage: FileVaultStorage,
  id: string,
  events: SyncEvent[],
  position: { cursor: number; checkpoint: string | null },
  signal: AbortSignal,
) {
  const pin = await storage.pin(id);
  const units = new Map(events.map(({ envelope }) => [envelope.context.objectId, syncStateUnit(envelope)]));

  const current = await storage.snapshot(id, pin);

  for (const unit of current) {
    if (!units.has(unit.objectId)) {
      units.set(unit.objectId, unit);
    }
  }

  await storage.commit(id, pin, { ...position, generation: 1, epoch: 1 }, [], {
    units: [...units.values()],
    signal,
  });
}

async function expectUnreadableCopies(
  path: string,
  foreignPath: string,
  ledger: VaultLedger,
  foreignChanges: VaultChanges,
  savedId: string,
) {
  const { changes } = ledger;
  const diskAfterLoss = await readFile(`${path}.changes`, 'utf8');

  if (process.platform !== 'win32') {
    await chmod(`${path}.changes`, 0o644);

    await expect(changes.list()).rejects.toThrow('changes_unreadable');

    await chmod(`${path}.changes`, 0o600);
  }

  await writeFile(`${path}.changes`, diskAfterLoss.slice(0, -5));

  await expect(changes.list()).rejects.toThrow('changes_unreadable');

  await expect(ledger.readObject()).resolves.toMatchObject({ revision: 2 });

  const truncated = await readFile(`${path}.changes`, 'utf8');

  expect(truncated).toBe(diskAfterLoss.slice(0, -5));

  await writePrivateFile(foreignPath, diskAfterLoss);

  await expect(foreignChanges.list()).resolves.toEqual({
    status: 'changes',
    changes: [{ id: savedId, state: 'unavailable' }],
  });

  const lines = diskAfterLoss.trimEnd().split('\n');
  const payload = JSON.parse(lines.at(-1)!) as { ciphertext: string };

  payload.ciphertext = `${payload.ciphertext.startsWith('A') ? 'B' : 'A'}${payload.ciphertext.slice(1)}`;

  await writeFile(`${path}.changes`, [...lines.slice(0, -1), JSON.stringify(payload), ''].join('\n'));

  await expect(changes.list()).resolves.toMatchObject({ changes: [{ id: savedId, state: 'unavailable' }] });

  await writeFile(`${path}.changes`, diskAfterLoss);
}

it.each([
  { space: 'Personal', scenario: 'competing save' },
  { space: 'Household', scenario: 'competing save' },
  { space: 'Household', scenario: 'history gap' },
  { space: 'Personal', scenario: 'crash before enqueue' },
  { space: 'Personal', scenario: 'crash before acknowledgement' },
] as const)(
  'keeps the whole $space change through $scenario',
  async ({ space, scenario }) => {
    const fixture = await openQueuedChange(space);
    const {
      a,
      b,
      head,
      householdScope,
      id,
      signal,
      events,
      position,
      initialPosition,
      ledger,
      path,
      requests,
      intent,
      entryId,
      outage,
      value,
      failNext,
      finish,
    } = fixture;

    try {
      if (scenario === 'crash before enqueue') {
        vi.spyOn(a.storage, 'enqueue').mockRejectedValueOnce(outage);
      } else if (scenario === 'crash before acknowledgement') {
        vi.spyOn(a.storage, 'acknowledged').mockRejectedValueOnce(outage);
      } else {
        failNext('index-before-delivery');
      }

      const write = stageChange(ledger, head, intent.command);

      await expect(write).rejects.toBe(outage);

      await expectPrivateChange(path, entryId);

      const queued = await a.storage.pending(id);
      const listed = await ledger.changes.list();
      const savedId = listed.changes[0].id;
      const attemptsBeforeSync = requests.length;

      if (scenario === 'crash before enqueue') {
        expect(queued).toBeUndefined();
        expect(position()).toEqual(initialPosition);

        await a.ledger.sync();

        await expect(a.ledger.changes.list()).resolves.toMatchObject({
          changes: [{ id: savedId, state: 'to_review' }],
        });

        return;
      }

      expect(queued).toBeDefined();

      if (scenario === 'crash before acknowledgement') {
        // A previous runtime acknowledges the same snapshot without reading the review sidecar.
        a.storage.onBatchSettled = undefined;

        await a.storage.acknowledged(id, queued!.operationId);

        const restarted = a.newLedger();

        await restarted.sync();

        expect(requests.length).toBe(attemptsBeforeSync);

        await expect(restarted.changes.list()).resolves.toEqual({ status: 'changes', changes: [] });

        await expect(a.storage.pending(id)).resolves.toBeUndefined();

        return;
      }

      const approve = vi.fn(async (digest: string) => digest);

      await expect(
        runRetainedChange({ kind: 'changes-reapply', id: savedId }, a.session, Boolean(householdScope), approve),
      ).rejects.toThrow('change_unknown');

      expect(approve).not.toHaveBeenCalled();
      expect(requests.length).toBe(attemptsBeforeSync);

      const winner = value('Device B change');

      await b.ledger.writeObject(head, winner, 1);

      if (scenario === 'history gap') {
        await b.ledger.writeObject(head, value('A later Household save'), 2);

        await skipHistory(a.storage, id, events, position(), signal);

        await a.ledger.sync();

        expect(requests.length).toBe(attemptsBeforeSync);

        await expect(a.ledger.changes.list()).resolves.toMatchObject({ changes: [{ id: savedId, state: 'unknown' }] });

        await expect(
          runRetainedChange({ kind: 'changes-reapply', id: savedId }, a.session, true, approve),
        ).rejects.toThrow('change_unknown');

        expect(approve).not.toHaveBeenCalled();

        await expect(
          discardRetainedChange(
            savedId,
            a.storage,
            a.custody,
            signal,
            async (_digest, _lifetime, _household, lines) => {
              expect(lines).toContain('This change may already be saved. Discarding removes the copy on this device.');

              return undefined;
            },
          ),
        ).resolves.toMatchObject({ status: 'declined' });

        return;
      }

      await a.ledger.sync();

      expect(requests.length).toBe(attemptsBeforeSync);

      await expect(a.ledger.readObject()).resolves.toEqual({
        revision: 2,
        value: winner,
        ...(space === 'Household' && { blocksEnabled: true }),
      });

      await expect(a.ledger.discardPendingBatch()).resolves.toEqual({ status: 'no_pending_batch' });

      const reopened = await FileVaultStorage.open(a.path, householdScope);

      await expect(reopened.pending(id)).resolves.toBeUndefined();

      const notices = reopened.batchNotices;

      expect(notices).toEqual([
        { code: 'sync_batch_discarded', operationId: queued?.operationId, id: expect.any(String) },
      ]);

      await expect(ledger.changes.describeNotices(notices)).resolves.toMatchObject([
        { message: 'Not saved: expense of $250.00 at Demo Pharmacy. Another change was saved first.' },
      ]);

      await expect(new VaultChanges(reopened).describeNotices(notices)).resolves.toMatchObject([
        { message: 'A change needs review. Unlock your vault to see it.' },
      ]);

      await expect(new VaultChanges(reopened).list()).resolves.toEqual({
        status: 'changes',
        changes: [{ id: savedId, state: 'locked' }],
      });

      const foreignPath = join(
        b.path,
        householdScope ? ['household-', householdScope, '.json.changes'].join('') : 'vault.json.changes',
      );

      await expectUnreadableCopies(path, foreignPath, ledger, b.ledger.changes, savedId);

      await expect(
        discardRetainedChange(savedId, a.storage, a.custody, signal, async () => undefined),
      ).resolves.toMatchObject({ status: 'declined' });

      await expect(
        runRetainedChange(
          { kind: 'changes-reapply', id: savedId },
          a.session,
          Boolean(householdScope),
          async () => undefined,
        ),
      ).resolves.toMatchObject({ status: 'declined' });

      await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [{ id: savedId, state: 'to_review' }] });

      await expect(
        runRetainedChange({ kind: 'changes-reapply', id: savedId }, a.session, Boolean(householdScope)),
      ).rejects.toThrow('change_approval_required');

      if (space === 'Personal') {
        await expect(
          runRetainedChange({ kind: 'changes-reapply', id: savedId }, a.session, false, approve),
        ).resolves.toMatchObject({ status: 'applied', data: { results: [{ movementId: entryId }] } });

        await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [] });

        return;
      }

      failNext('index-before-delivery');

      await expect(
        runRetainedChange({ kind: 'changes-reapply', id: savedId }, a.session, Boolean(householdScope), approve),
      ).rejects.toBe(outage);

      await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [{ id: savedId, state: 'unknown' }] });

      await expect(discardRetainedChange(savedId, a.storage, a.custody, signal, approve)).resolves.toMatchObject({
        status: 'change_discarded',
      });

      await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [] });
    } finally {
      await finish();
    }
  },
  30_000,
);
