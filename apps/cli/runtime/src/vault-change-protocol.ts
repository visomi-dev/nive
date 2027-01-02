import { bootstrapPlanSchema } from '@nive/finance';
import { z } from 'zod';

import { applyFinanceCommand, prepareImportCommand, writeFinanceCommand } from './finance-protocol';
import { importHouseholdCommand, writeHouseholdCommand } from './household-protocol';
import { linkInvoicesCommand } from './invoice-link-protocol';
import { writeMerchantCommand } from './merchant-protocol';

export const retainedCommand = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bootstrap'), plan: bootstrapPlanSchema }),
  writeFinanceCommand,
  applyFinanceCommand,
  prepareImportCommand,
  writeHouseholdCommand,
  importHouseholdCommand,
  writeMerchantCommand,
  linkInvoicesCommand,
]);

export const changeCommands = [
  z.strictObject({ kind: z.literal('changes-list') }),
  z.strictObject({ kind: z.literal('changes-reapply'), id: z.uuid(), useMine: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('changes-discard'), id: z.uuid() }),
] as const;

export type RetainedCommand = z.output<typeof retainedCommand>;
export type ChangeCommand = z.output<(typeof changeCommands)[number]>;

export const changeReply = z.union([
  z.strictObject({
    status: z.literal('changes'),
    changes: z.array(
      z.strictObject({
        id: z.uuid(),
        state: z.enum(['to_review', 'unknown', 'locked', 'unavailable']),
        description: z.string().optional(),
      }),
    ),
  }),
  z.strictObject({ status: z.literal('change_conflict'), review: z.array(z.string()) }),
]);

export function isReappliedChangeStatus(status: string) {
  return ['applied', 'already_applied', 'imported', 'merchant_saved', 'merchant_already_applied'].includes(status);
}

export const changeErrors = [
  [
    'changes_full',
    'You have 16 changes waiting in this space. Review them with nive changes list before saving another.',
  ],
  [
    'changes_unreadable',
    'We couldn’t read the saved changes. Move vault.json.changes (Personal) or household-<scope-id>.json.changes (Household) to a backup name in the same private runtime directory, then retry.',
  ],
  ['change_unavailable', 'We couldn’t open this change. It may belong to a previous device or space.'],
  ['change_missing', 'This change is no longer waiting. Run nive changes list to refresh.'],
  ['change_unknown', 'We don’t know whether this change was saved. The available sync history may be incomplete.'],
  ['change_approval_required', 'Review this change in a terminal or an assistant that can ask for your approval.'],
  ['kept_change_pending', 'Review kept changes with nive changes list, then use nive changes discard.'],
] as const;
