import { expect, it, vi } from 'vitest';

import { discardRetainedChange, readPendingBatchStatus } from './vault-change-review';
import { openQueuedChange, stageChange } from './vault-queued-change.fixture';

it.each(['pending first', 'kept first', 'interrupted'] as const)(
  'discards a retained pending write exactly once (%s)',
  async (order) => {
    const { a, head, id, ledger, requests, intent, outage, failNext, finish, signal } =
      await openQueuedChange('Personal');

    try {
      failNext('index-before-delivery');

      await expect(stageChange(ledger, head, intent.command)).rejects.toBe(outage);

      const operationId = a.storage.pendingOperationId;
      const {
        changes: [{ id: copyId }],
      } = await ledger.changes.list();
      const discard = (approve: (digest: string) => Promise<string | undefined>) =>
        discardRetainedChange(copyId, a.storage, a.custody, signal, approve);
      const attempts = requests.length;

      if (order === 'pending first') {
        await expect(readPendingBatchStatus(a.storage, a.custody)).resolves.toEqual({ status: 'kept_change_pending' });

        await expect(ledger.discardPendingBatch(operationId)).rejects.toThrow('kept_change_pending');

        await expect(discard(async () => undefined)).resolves.toMatchObject({ status: 'declined' });

        expect(a.storage.pendingOperationId).toBe(operationId);

        await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [{ id: copyId, state: 'unknown' }] });
      }

      if (order === 'interrupted') {
        const remove = vi.spyOn(a.storage, 'discardReviewedBatch').mockRejectedValueOnce(outage);

        await expect(discard(async (digest) => digest)).rejects.toBe(outage);

        remove.mockRestore();

        expect(a.storage.pendingOperationId).toBe(operationId);
      } else {
        await expect(discard(async (digest) => digest)).resolves.toMatchObject({ status: 'change_discarded' });

        await expect(readPendingBatchStatus(a.storage, a.custody)).resolves.toEqual({ status: 'no_pending_batch' });

        await expect(ledger.discardPendingBatch()).resolves.toEqual({ status: 'no_pending_batch' });

        await expect(ledger.discardPendingBatch(operationId)).resolves.toEqual({ status: 'pending_batch_changed' });
      }

      await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [] });

      await ledger.sync();

      await expect(a.storage.pending(id)).resolves.toBeUndefined();

      await expect(ledger.changes.list()).resolves.toMatchObject({ changes: [] });

      expect(requests).toHaveLength(attempts);
    } finally {
      await finish();
    }
  },
);
