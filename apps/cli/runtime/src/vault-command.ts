import type { z } from 'zod';

import { readHouseholdSession, runHouseholdLedger } from './household-ledger';
import { runHouseholdProfile } from './household-profile';
import { runInvoiceLinkCommand } from './vault-invoice-links';
import { runMerchantLedger } from './merchant-ledger';
import type { RetainedCommand } from './vault-change-protocol';
import { applyReviewedVaultPlan, runFinanceLedgerCommand, type VaultLedgerSession } from './vault-ledger-session';
import { approvePairing } from './vault-membership';
import { requestPaymentReminder, runPaymentReminder } from './vault-payment-reminders';
import { isHouseholdLedgerCommand, type Approve, type vaultCommand } from './vault-protocol';
import type { PinWrapping } from './vault-storage';

type Command = z.output<typeof vaultCommand>;
type LedgerCommand = Exclude<Command, { pin: string } | { kind: 'check-init' }>;

export function retentionIntent(value: Command) {
  switch (value.kind) {
    case 'bootstrap':
    case 'apply-plan':
    case 'finance-write':
    case 'prepare-import':
    case 'household-write':
    case 'household-import':
    case 'merchant-write':
    case 'link-invoices':
      return { command: value satisfies RetainedCommand };
    default:
      return undefined;
  }
}

export async function runVaultRuntimeCommand(
  value: LedgerCommand,
  session: VaultLedgerSession,
  household: boolean,
  pinWrapping?: { pinWrapping: PinWrapping },
  approve?: Approve,
) {
  const { signal } = session;

  if (value.kind === 'link-invoices') {
    if (household) {
      throw new Error('invalid');
    }

    return runInvoiceLinkCommand(value, session, approve);
  }

  if (household && (value.kind === 'merchant-read' || value.kind === 'merchant-write')) {
    const snapshot = await readHouseholdSession(session);

    return runMerchantLedger(
      value,
      {
        ledger: snapshot.ledger,
        revision: snapshot.revision,
        save: async (updated) => {
          if ('expenses' in updated) {
            await snapshot.save(updated);
          }
        },
      },
      signal,
      approve,
    );
  }

  if (isHouseholdLedgerCommand(value)) {
    if (!household) {
      throw new Error('invalid');
    }

    if (value.kind === 'household-profile') {
      return runHouseholdProfile(value.profile, session, approve);
    }

    const includeIdentity = value.kind === 'household-read' && value.read.query === 'members';

    return runHouseholdLedger(value, () => readHouseholdSession(session, includeIdentity), signal, approve);
  }

  if (value.kind === 'bootstrap' || value.kind === 'apply-plan') {
    return applyReviewedVaultPlan(value, session, approve);
  }

  const { membership, replica: ledger } = await session.load();

  if (value.kind === 'discard-pending-batch') {
    return ledger.discardPendingBatch(value.expectedOperationId);
  }

  if (household) {
    await ledger.readHousehold();

    return { status: 'unlocked', ...pinWrapping };
  }

  return runPersonalCommand(value, session, ledger, membership, { pinWrapping, approve });
}

async function runPersonalCommand(
  value: LedgerCommand,
  { api, signal, custody }: VaultLedgerSession,
  ledger: Awaited<ReturnType<VaultLedgerSession['load']>>['replica'],
  { head, roster }: Awaited<ReturnType<VaultLedgerSession['load']>>['membership'],
  { pinWrapping, approve }: { pinWrapping?: { pinWrapping: PinWrapping }; approve?: Approve },
) {
  if (value.kind === 'pair') {
    await approvePairing(api, custody, { roster, head, id: value.requestId, code: value.code }, signal);

    return { status: 'paired' };
  }

  if (value.kind === 'merchant-read' || value.kind === 'merchant-write') {
    const snapshot = await ledger.readPersonalSnapshot();

    return runMerchantLedger(
      value,
      {
        ...snapshot,
        save: (updated) => ledger.writeObject(head, updated, snapshot.revision),
      },
      signal,
      approve,
    );
  }

  if (value.kind === 'finance-read' || value.kind === 'finance-write' || value.kind === 'prepare-import') {
    return runFinanceLedgerCommand(value, ledger, head);
  }

  if (value.kind === 'payment-reminders') {
    const saved = await ledger.read();

    return runPaymentReminder(value.command, saved, requestPaymentReminder(api, custody, head, signal));
  }

  const counts = await ledger.counts();

  return { status: 'unlocked', ...pinWrapping, ...counts };
}
