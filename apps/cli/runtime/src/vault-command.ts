import type { z } from 'zod';

import { runHouseholdInvites } from './household-invites';
import { readHouseholdSession, runHouseholdLedger } from './household-ledger';
import { runHouseholdProfile } from './household-profile';
import { runInvoiceLinkCommand } from './vault-invoice-links';
import { runMerchantLedger } from './merchant-ledger';
import type { RetainedCommand } from './vault-change-protocol';
import type { RuntimeCustody } from './vault-custody';
import { requireVaultEnrollment } from './vault-enrollment';
import type { VaultHttp } from './vault-http';
import { applyReviewedVaultPlan, runFinanceLedgerCommand, type VaultLedgerSession } from './vault-ledger-session';
import { approvePairing } from './vault-membership';
import { requestPaymentReminder, runPaymentReminder } from './vault-payment-reminders';
import { isHouseholdLedgerCommand, localVaultLockState, type Approve, type vaultCommand } from './vault-protocol';
import { readVaultSpaceStatus, spaceReadBudgetMs } from './vault-space-status';
import type { FileVaultStorage, PinWrapping } from './vault-storage';

type Command = z.output<typeof vaultCommand>;
type LedgerCommand = Exclude<Command, { pin: string } | { kind: 'check-init' }>;

export function checkHouseholdCommand(
  value: Command,
  storage: FileVaultStorage,
  household: boolean,
  custody?: RuntimeCustody,
) {
  if ((value.kind === 'household-invites' || isHouseholdLedgerCommand(value)) && (!household || !custody)) {
    throw new Error(household ? localVaultLockState(storage) : 'invalid');
  }
}

export async function readRuntimeVaultSpace(
  open: (signal: AbortSignal) => VaultHttp | Promise<VaultHttp>,
  storage: FileVaultStorage,
  custody: RuntimeCustody,
  signal: AbortSignal,
) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(spaceReadBudgetMs)]);

  try {
    const api = await open(budget);
    const enrollment = requireVaultEnrollment(api, storage);

    return readVaultSpaceStatus(api, custody, enrollment, budget);
  } catch {
    return {};
  }
}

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

  if (value.kind === 'household-invites' || isHouseholdLedgerCommand(value)) {
    if (!household) {
      throw new Error('invalid');
    }

    if (value.kind === 'household-invites') {
      return runHouseholdInvites(value.command, session, approve);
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

  return runLedgerCommand(value, session, household, pinWrapping, approve);
}

async function runLedgerCommand(
  value: LedgerCommand,
  session: VaultLedgerSession,
  household: boolean,
  pinWrapping?: { pinWrapping: PinWrapping },
  approve?: Approve,
) {
  const { membership, replica: ledger } = await session.load();

  if (value.kind === 'discard-pending-batch') {
    return ledger.discardPendingBatch(value.expectedOperationId);
  }

  if (value.kind === 'vault-status') {
    const [counts, fields] = await Promise.all([
      household ? ledger.readHousehold().then(() => undefined) : ledger.counts(),
      value.space === 'include' ? session.readSpace?.() : undefined,
    ]);

    return { status: 'unlocked', ...pinWrapping, ...counts, ...fields };
  }

  if (household) {
    throw new Error('invalid');
  }

  return runPersonalCommand(value, session, ledger, membership, approve);
}

async function runPersonalCommand(
  value: LedgerCommand,
  { api, signal, custody }: VaultLedgerSession,
  ledger: Awaited<ReturnType<VaultLedgerSession['load']>>['replica'],
  { head, roster }: Awaited<ReturnType<VaultLedgerSession['load']>>['membership'],
  approve?: Approve,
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

  throw new Error('invalid');
}
