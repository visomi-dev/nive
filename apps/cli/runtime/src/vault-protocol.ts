import { isAbsolute } from 'node:path';

import { bootstrapPlanSchema } from '@nive/finance';
import { z } from 'zod';

import {
  applyFinanceCommand,
  financeReply,
  prepareImportCommand,
  readFinanceCommand,
  writeFinanceCommand,
} from './finance-protocol';
import {
  householdReply,
  householdReview,
  readHouseholdCommand,
  writeHouseholdCommand,
  type HouseholdReview,
} from './household-protocol';
import type { PairingNotice } from './vault-membership';
import { batchNotices, maxBatchNotices } from './vault-outbox';
import { pinWrappingSchema } from './vault-snapshot';

const noticeSchema = z.union([
  z.strictObject({ pairingCode: z.string().regex(/^\d{8}$/), reviewUrl: z.url() }),
  z.strictObject({ recoverySaved: z.literal(true), passphrase: z.string().regex(/^[a-z-]+(?: [a-z-]+){5}$/) }),
  z.strictObject({ approvalDigest: z.hash('sha256'), householdReview: householdReview.optional() }),
]);

export const vaultStatusReply = z.strictObject({
  status: z.string(),
  accounts: z.number().optional(),
  transactions: z.number().optional(),
  budgets: z.number().optional(),
  pinWrapping: pinWrappingSchema.optional(),
});
export const vaultReply = z.union([
  z.strictObject({ notice: noticeSchema }),
  z.strictObject({ batchNotices }),
  z.strictObject({ error: z.string(), field: z.string().optional() }),
  financeReply,
  householdReply,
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
const statusCommand = z.strictObject({ kind: z.literal('vault-status') });
const discardBatchCommand = z.strictObject({ kind: z.literal('discard-pending-batch') });
const acknowledgeBatchCommand = z.strictObject({
  kind: z.literal('acknowledge-batch-notices'),
  ids: z.array(z.uuid()).min(1).max(maxBatchNotices),
});

export const householdActions = [
  joinCommand,
  unlockCommand,
  lockCommand,
  statusCommand,
  discardBatchCommand,
  acknowledgeBatchCommand,
  readHouseholdCommand,
  writeHouseholdCommand,
] as const;

export const vaultCommand = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('check-init') }),
  z.strictObject({ kind: z.literal('init'), pin: pinSchema, recoveryPath: z.string().max(4096).refine(isAbsolute) }),
  joinCommand,
  z.strictObject({ kind: z.literal('pair'), requestId: z.uuid(), code: z.string().regex(/^\d{8}$/) }),
  unlockCommand,
  lockCommand,
  statusCommand,
  discardBatchCommand,
  acknowledgeBatchCommand,
  z.strictObject({ kind: z.literal('bootstrap'), plan: bootstrapPlanSchema }),
  readFinanceCommand,
  writeFinanceCommand,
  prepareImportCommand,
  applyFinanceCommand,
  readHouseholdCommand,
  writeHouseholdCommand,
]);

export type VaultCommand = z.input<typeof vaultCommand>;
export type HouseholdLedgerCommand = Extract<VaultCommand, { kind: 'household-read' | 'household-write' }>;

export function isHouseholdLedgerCommand(value: VaultCommand): value is HouseholdLedgerCommand {
  return value.kind === 'household-read' || value.kind === 'household-write';
}

export type Notice =
  | PairingNotice
  | { recoverySaved: true; passphrase: string }
  | { approvalDigest: string; householdReview?: HouseholdReview };
export type Approve = (digest: string, signal: AbortSignal, review?: HouseholdReview) => Promise<string | undefined>;
