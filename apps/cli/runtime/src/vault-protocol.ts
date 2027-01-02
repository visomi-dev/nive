import { bootstrapPlanSchema } from '@nive/finance';
import { HouseholdCapacityError } from '@nive/household';
import { z } from 'zod';

import { InvalidFinanceInput } from './finance-errors';
import {
  applyFinanceCommand,
  financeReply,
  isFinanceCommand,
  prepareImportCommand,
  readFinanceCommand,
  writeFinanceCommand,
} from './finance-protocol';
import { householdInviteCommand } from './household-invite-protocol';
import { householdProfileCommand } from './household-profile-protocol';
import {
  householdCapacityFailure,
  householdImportFailure,
  HouseholdImportRowsError,
  householdReply,
  householdReview,
  importHouseholdCommand,
  readHouseholdCommand,
  shareHouseholdCommand,
  writeHouseholdCommand,
  type HouseholdReview,
} from './household-protocol';
import { merchantReply, readMerchantCommand, writeMerchantCommand } from './merchant-protocol';
import { linkInvoicesCommand } from './invoice-link-protocol';
import type { PairingNotice } from './vault-membership';
import { paymentReminderCommand, paymentReminderReply } from './payment-reminder-protocol';
import { reportedBatchNotices, maxBatchNotices } from './vault-outbox';
import { pinWrappingSchema } from './vault-snapshot';
import { changeCommands, changeReply } from './vault-change-protocol';
import { vaultSpaceStatusFields } from './vault-space-status';
import type { FileVaultStorage } from './vault-storage';

const noticeSchema = z.union([
  z.strictObject({ pairingCode: z.string().regex(/^\d{8}$/), reviewUrl: z.url() }),
  z.strictObject({ recoverySaved: z.literal(true), passphrase: z.string().regex(/^[a-z-]+(?: [a-z-]+){11}$/) }),
  z.strictObject({
    approvalDigest: z.hash('sha256'),
    householdReview: householdReview.optional(),
    financeReview: z.array(z.string()).min(1).optional(),
  }),
]);

export const vaultStatusReply = z.strictObject({
  status: z.string(),
  accounts: z.number().optional(),
  transactions: z.number().optional(),
  budgets: z.number().optional(),
  pinWrapping: pinWrappingSchema.optional(),
  ...vaultSpaceStatusFields,
});
export const pendingBatchReply = z.strictObject({ status: z.literal('pending_batch'), operationId: z.uuid() });
export const vaultReply = z.union([
  z.strictObject({ notice: noticeSchema }),
  z.strictObject({ batchNotices: reportedBatchNotices }),
  z.strictObject({ error: z.string(), field: z.string().optional() }),
  changeReply,
  financeReply,
  merchantReply,
  paymentReminderReply,
  householdCapacityFailure,
  householdImportFailure,
  householdReply,
  pendingBatchReply,
  vaultStatusReply,
]);

export const defaultUnlockIdle = 15 * 60_000;
export const maxUnlockDuration = 60 * 60_000;

const pinSchema = z.string().regex(/^\d{6}$/);
const joinCommand = z.strictObject({ kind: z.literal('join'), pin: pinSchema });
const unlockCommand = z.strictObject({
  kind: z.literal('unlock'),
  pin: pinSchema,
  milliseconds: z.number().int().min(1000).max(maxUnlockDuration),
});
const lockCommand = z.strictObject({ kind: z.literal('lock') });
const statusCommand = z.strictObject({
  kind: z.literal('vault-status'),
  space: z.enum(['only', 'include']).optional(),
});
const discardBatchCommand = z.strictObject({
  kind: z.literal('discard-pending-batch'),
  expectedOperationId: z.uuid().optional(),
});
const acknowledgeBatchCommand = z.strictObject({
  kind: z.literal('acknowledge-batch-notices'),
  ids: z.array(z.uuid()).min(1).max(maxBatchNotices),
});

const batchNoticeDetails = acknowledgeBatchCommand.extend({ kind: z.literal('batch-notice-details') });

export const householdActions = [
  joinCommand,
  unlockCommand,
  lockCommand,
  statusCommand,
  discardBatchCommand,
  acknowledgeBatchCommand,
  batchNoticeDetails,
  ...changeCommands,
  readHouseholdCommand,
  writeHouseholdCommand,
  importHouseholdCommand,
  householdInviteCommand,
  householdProfileCommand,
  readMerchantCommand,
  writeMerchantCommand,
] as const;

export const vaultCommand = z.discriminatedUnion('kind', [
  linkInvoicesCommand,
  z.strictObject({ kind: z.literal('check-init') }),
  z.strictObject({ kind: z.literal('init'), pin: pinSchema }),
  joinCommand,
  z.strictObject({ kind: z.literal('pair'), requestId: z.uuid(), code: z.string().regex(/^\d{8}$/) }),
  unlockCommand,
  lockCommand,
  statusCommand,
  z.strictObject({ kind: z.literal('pending-batch-status') }),
  discardBatchCommand,
  acknowledgeBatchCommand,
  batchNoticeDetails,
  ...changeCommands,
  z.strictObject({ kind: z.literal('bootstrap'), plan: bootstrapPlanSchema }),
  readFinanceCommand,
  writeFinanceCommand,
  prepareImportCommand,
  applyFinanceCommand,
  paymentReminderCommand,
  readHouseholdCommand,
  writeHouseholdCommand,
  importHouseholdCommand,
  householdInviteCommand,
  householdProfileCommand,
  shareHouseholdCommand,
  readMerchantCommand,
  writeMerchantCommand,
]);

export type VaultCommand = z.input<typeof vaultCommand>;
export type HouseholdLedgerCommand = Extract<
  VaultCommand,
  { kind: 'household-read' | 'household-write' | 'household-import' | 'household-profile' }
>;

export function localVaultLockState(storage?: Pick<FileVaultStorage, 'enrollment' | 'revoked'>) {
  if (storage?.revoked) {
    return 'revoked';
  }

  return storage?.enrollment ? 'locked' : 'not_enrolled';
}

export function reportsPersonalRevocation(kind: string) {
  return kind === 'vault-status' || kind === 'bootstrap' || kind === 'payment-reminders' || isFinanceCommand(kind);
}

export function reportsVaultRevocation(kind: VaultCommand['kind'], revoked: boolean, household = false) {
  return revoked && (household || reportsPersonalRevocation(kind));
}

export function revokedVaultReply(kind: string, cause?: unknown) {
  if (kind === 'vault-status') {
    return { status: 'revoked' };
  }

  throw new Error('revoked', { cause });
}

export function isHouseholdLedgerCommand<T extends VaultCommand>(
  value: T,
): value is Extract<T, HouseholdLedgerCommand> {
  return (
    value.kind === 'household-read' ||
    value.kind === 'household-write' ||
    value.kind === 'household-import' ||
    value.kind === 'household-profile'
  );
}

export type Notice =
  | PairingNotice
  | { recoverySaved: true; passphrase: string }
  | { approvalDigest: string; householdReview?: HouseholdReview; financeReview?: string[] };
export type Approve = (
  digest: string,
  signal: AbortSignal,
  householdReview?: HouseholdReview,
  financeReview?: string[],
) => Promise<string | undefined>;

export function legacyVaultReply(result: object): object {
  if ('data' in result && result.data && typeof result.data === 'object' && 'capacity' in result.data) {
    // Published clients validate replies with strict schemas.
    const { capacity: _capacity, ...data } = result.data;

    return { ...result, data };
  }

  return result;
}

const batchNoticeRequest = z.strictObject({
  acceptBatchNotices: z.literal(true),
  acceptHouseholdCapacity: z.literal(true).optional(),
  acceptShoppingComparison: z.literal(true).optional(),
  command: z.unknown(),
});
const shoppingComparisonAction = z.object({
  kind: z.enum(['finance-read', 'household-read']),
  read: z.object({ query: z.literal('shopping-comparison') }),
});
const shoppingComparisonCommand = z.union([
  shoppingComparisonAction,
  z.object({ kind: z.literal('household'), command: shoppingComparisonAction }),
]);

export function decodeVaultRequest(frame: unknown) {
  const request = batchNoticeRequest.safeParse(frame);
  const command = request.success ? request.data.command : frame;

  if (!request.data?.acceptShoppingComparison && shoppingComparisonCommand.safeParse(command).success) {
    throw new Error('ledger_upgrade_required');
  }

  return { command, batchNotices: request.success, householdCapacity: request.data?.acceptHouseholdCapacity === true };
}

export function shoppingComparisonFrame(command: unknown) {
  if (shoppingComparisonCommand.safeParse(command).success) {
    return { acceptBatchNotices: true, acceptShoppingComparison: true, command };
  }

  return undefined;
}

export function clearActionPin(action: object) {
  if ('pin' in action) {
    action.pin = '';
  }
}

export async function requireShoppingComparisonReply<T extends object>(reply: Promise<T | undefined>): Promise<T> {
  const result = await reply.catch((error: unknown) => {
    // Older agents reject the new envelope before dispatching the read.
    if (error instanceof InvalidFinanceInput && ['kind', 'input'].includes(error.field)) {
      throw new Error('ledger_upgrade_required');
    }

    throw error;
  });

  if (
    !result ||
    !('data' in result) ||
    !result.data ||
    typeof result.data !== 'object' ||
    !('shoppingComparison' in result.data)
  ) {
    throw new Error('ledger_upgrade_required');
  }

  return result;
}

export function householdCapacityFailureReply(error: HouseholdCapacityError, acceptsCapacity: boolean) {
  return acceptsCapacity
    ? { error: error.code, capacity: error.capacity }
    : { error: 'invalid_input', field: 'operations' };
}

export function decodeVaultReply(frame: unknown) {
  const result = vaultReply.parse(frame);

  if ('error' in result) {
    if ('issues' in result) {
      throw new HouseholdImportRowsError(result.issues);
    }

    if ('capacity' in result) {
      throw new HouseholdCapacityError(result.error, result.capacity);
    }

    if (result.error === 'invalid_input' && result.field) {
      throw new InvalidFinanceInput(result.field);
    }

    throw new Error(result.error);
  }

  return result;
}
