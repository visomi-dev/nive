import { addAccount, emptyLedger, importInput, ledgerSchema, postMovement, type Ledger } from '@nive/finance';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, vi } from 'vitest';

import { financePlanDigest } from './finance-protocol';
import { type ImportSelections, type RuntimeImportBatch, type RuntimeImportPlan } from './import-plan';
import { invoiceLinksDigest } from './invoice-link-protocol';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { applyInvoiceLinkParts } from './vault-invoice-links';
import { type callVault } from './vault-socket';
import type { FileVaultStorage } from './vault-storage';

export const accountId = '10000000-0000-4000-8000-000000000001';
export const movementId = '10000000-0000-4000-8000-000000000002';
export const requestId = '10000000-0000-4000-8000-000000000003';
const signal = new AbortController().signal;

export const request = { requestId: 4, signal };

export const importRow = {
  source: { format: 'csv' as const, row: 2, reference: 'synthetic-1' },
  kind: 'expense' as const,
  date: '2026-10-12',
  currency: 'MXN' as const,
  amountMinor: '725',
  note: 'Synthetic books',
  category: 'Books',
  needsReview: false,
};

export const batch = importInput.parse({
  requestId,
  groups: [
    {
      account: { id: accountId },
      rows: [importRow, { ...importRow, source: { ...importRow.source, row: 3 } }],
      budgets: [{ month: '2026-11', category: 'Books', limitMinor: '1000', basisMonths: ['2026-10'] }],
    },
  ],
});

export function financeKey(tenantId: string, scopeId: string) {
  return { ...vaultLocalKey({ product: 'synthetic-example', tenantId, scopeId }), generation: 1 };
}

export function importFixture() {
  const head: MembershipHead = {
    ownerId: accountId,
    key: financeKey(accountId, movementId),
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const custody = { binding: { key: head.key }, vault: { writer: { begin: vi.fn() } } } as unknown as RuntimeCustody;
  let stored = JSON.stringify(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
  );
  let revision = 1;
  const ledger = () => ledgerSchema.parse(JSON.parse(stored));
  const save = (next: Ledger) => {
    stored = JSON.stringify(next);
    revision++;
  };
  const write = vi.fn(async (_head: MembershipHead, next: unknown, expectedRevision?: number) => {
    expect(expectedRevision).toBe(revision);
    save(ledgerSchema.parse(next));
  });
  const restart = () => {
    const vault = new VaultLedger({} as FileVaultStorage, custody, { head, records: [] }, {} as VaultHttp, signal);

    vi.spyOn(vault, 'readObject').mockImplementation(async () => ({ value: JSON.parse(stored) as unknown, revision }));
    vi.spyOn(vault, 'writeObject').mockImplementation(write);

    return vault;
  };
  let vault = restart();
  const client = {
    getClientCapabilities: vi.fn().mockReturnValue({ elicitation: { form: {} } }),
    elicitInput: vi.fn().mockResolvedValue({ action: 'decline' }),
  };
  const receivedApproval = vi.fn<(digest: string) => void>();
  const beforeInvoiceApply = vi.fn<() => Promise<void>>();
  const invoke = vi.fn<typeof callVault>(async (_directory, command, lifetime, approve) => {
    if (command.kind === 'finance-read') {
      return vault.query(command.read);
    }

    if (command.kind === 'prepare-import') {
      return vault.prepareImport(
        head,
        command.batch,
        command.readOnly,
        command.expectedOwnerRfc,
        command.rejectRecordedCfdi,
      );
    }

    if (command.kind === 'link-invoices') {
      const digest = await invoiceLinksDigest(command);
      const approval = await approve?.({ approvalDigest: digest }, lifetime);

      expect(approval).toBe(digest);
      receivedApproval(digest);

      return applyInvoiceLinkParts(
        command,
        {
          readPersonalSnapshot: vault.readPersonalSnapshot.bind(vault),
          writeObject: vault.writeObject.bind(vault),
          applyImport: async (...args) => {
            await beforeInvoiceApply();

            return vault.applyImport(...args);
          },
        },
        head,
        { nextPart: 0, signal: lifetime },
      );
    }

    if (command.kind !== 'apply-plan') {
      throw new Error('unexpected_command');
    }

    const digest = await financePlanDigest(command.plan, command.importSelections);
    const approval = await approve?.({ approvalDigest: digest }, lifetime);

    expect(approval).toBe(digest);
    receivedApproval(digest);

    await expect(approve?.({ approvalDigest: '0'.repeat(64) }, lifetime)).rejects.toThrow('plan_changed');

    return 'batch' in command.plan
      ? vault.applyImport(head, command.plan, digest, command.importSelections)
      : vault.change(head, command.plan, digest, true);
  });
  const prepare = async (input: RuntimeImportBatch = batch) => {
    const result = await vault.prepareImport(head, input);

    if (result.status !== 'prepared') {
      throw new Error('expected_draft');
    }

    return result.plan;
  };

  return {
    client,
    invoke,
    receivedApproval,
    beforeInvoiceApply,
    ledger,
    save,
    write,
    prepare,
    restart: () => {
      vault = restart();
    },
    apply: async (plan: RuntimeImportPlan, digest?: string, selections?: ImportSelections) => {
      const planDigest = await financePlanDigest(plan, selections);

      return vault.applyImport(head, plan, digest ?? planDigest, selections);
    },
  };
}

export const repeatedChoices = { group_1_row_1: 'post', group_1_row_2: 'skip' };
export const file = { digest: 'a'.repeat(64), position: { sheet: 'Statement', row: 17 } };
export const referenceLess = {
  ...importRow,
  source: { format: 'xlsx' as const },
  file,
};
export const ambiguousBatch = {
  ...batch,
  groups: [{ ...batch.groups[0], rows: [referenceLess], budgets: [] }],
};
export const addMatchingMovement = (ledger: Ledger, id = movementId, note = 'Synthetic matching purchase') =>
  postMovement(ledger, id, {
    accountId,
    note,
    kind: referenceLess.kind,
    date: referenceLess.date,
    amountMinor: referenceLess.amountMinor,
  });
