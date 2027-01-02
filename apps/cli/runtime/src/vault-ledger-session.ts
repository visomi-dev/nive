import { bootstrapDigest } from '@nive/finance';
import type { MembershipHead } from '@visomi-stack/shared-db';
import type { z } from 'zod';

import { financePlanDigest, hasBalanceChange } from './finance-protocol';
import type { RuntimeCustody } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { installGrants, Roster } from './vault-membership';
import type { Approve, vaultCommand, VaultCommand } from './vault-protocol';
import type { ChangeIntent } from './vault-changes';
import type { FileVaultStorage } from './vault-storage';
import type { readVaultSpaceStatus } from './vault-space-status';

type Membership = Awaited<ReturnType<typeof installGrants>> & { roster: Roster };

export function vaultLedgerSession(
  storage: FileVaultStorage,
  api: VaultHttp,
  custody: RuntimeCustody,
  signal: AbortSignal,
  {
    refresh,
    intent,
    readSpace,
  }: {
    refresh: (signal: AbortSignal) => Promise<Membership>;
    intent?: ChangeIntent;
    readSpace?: () => ReturnType<typeof readVaultSpaceStatus>;
  },
) {
  return {
    api,
    custody,
    signal,
    ...(intent && { intent }),
    ...(readSpace && { readSpace }),
    load: async (lifetime = signal) => {
      const membership = await refresh(lifetime);
      const replica = new VaultLedger(storage, custody, membership, api, { signal: lifetime, intent });

      return { membership, replica };
    },
  };
}

export type VaultLedgerSession = ReturnType<typeof vaultLedgerSession>;

export async function applyReviewedVaultPlan(
  value: Extract<VaultCommand, { kind: 'bootstrap' | 'apply-plan' }>,
  session: VaultLedgerSession,
  approve?: Approve,
) {
  const { signal } = session;

  if (value.kind === 'apply-plan' && !('batch' in value.plan) && hasBalanceChange(value.plan)) {
    if (value.importSelections) {
      throw new Error('import_decision_invalid');
    }

    if (!approve) {
      return { status: 'declined' };
    }

    const { membership, replica } = await session.load();

    return replica.change(membership.head, value.plan, approve);
  }

  const digest = await (value.kind === 'bootstrap'
    ? bootstrapDigest(value.plan)
    : financePlanDigest(value.plan, value.importSelections));
  const approved = await approve?.(digest, signal);

  signal.throwIfAborted();

  if (!approved) {
    return { status: 'declined' };
  }

  if (approved !== digest) {
    throw new Error('plan_changed');
  }

  const {
    membership: { head },
    replica,
  } = await session.load();

  if (value.kind === 'bootstrap') {
    const status = await replica.bootstrap(head, value.plan, approved);

    return { status };
  }

  if ('batch' in value.plan) {
    return replica.applyImport(head, value.plan, approved, value.importSelections);
  }

  return replica.change(head, value.plan, approved);
}

export function runFinanceLedgerCommand(
  value: Extract<z.output<typeof vaultCommand>, { kind: 'finance-read' | 'finance-write' | 'prepare-import' }>,
  ledger: VaultLedger,
  head: MembershipHead,
) {
  switch (value.kind) {
    case 'finance-read':
      return ledger.query(value.read);
    case 'finance-write':
      return ledger.change(
        head,
        { requestId: value.requestId, operations: [value.operation] },
        undefined,
        value.requireApproval,
      );
    case 'prepare-import':
      return ledger.prepareImport(head, value.batch, value.readOnly, value.expectedOwnerRfc, value.rejectRecordedCfdi);
  }
}
