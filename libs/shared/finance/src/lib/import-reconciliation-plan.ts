import { z } from 'zod';

import { cfdiSettlementReasons } from './import-cfdi-settlement';
import { maxPersonalImportCandidates, maxPersonalImportRows } from './import-limits';
import { importTransferReview } from './import-reconciliation-targets';
import { importInput } from './imports';
import {
  fileImportIdentity,
  importPlanPosition,
  importRowOutcome,
  importSourceIdentity,
  positiveMinor,
  type ImportRowOutcome,
} from './ledger';

const importDecision = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['post', 'settle', 'skip']) }),
  z.strictObject({ action: z.literal('link'), targetId: z.uuid() }),
]);

export type ImportReconciliationDecision = z.infer<typeof importDecision>;

export const rowOptionsSchema = z.strictObject({
  position: importPlanPosition,
  file: fileImportIdentity.optional(),
  // Evidence may link to a proposed ID if that bank row is approved for posting.
  movementId: z.uuid().optional(),
});

export type ImportReconciliationRowOptions = z.infer<typeof rowOptionsSchema>;

const planRow = z.strictObject({
  position: importPlanPosition,
  sourceIdentity: importSourceIdentity,
  reason: z.enum([
    'new',
    'recorded_bank_reference',
    'voided_bank_reference',
    'recorded_cfdi_reference',
    'cfdi_items_available',
    'voided_cfdi_reference',
    'repeated_reference',
    'possible_match',
    'too_many_matches',
    'historical_match',
    'competing_match',
    'cfdi_evidence',
    'cfdi_owner_rfc_required',
    ...cfdiSettlementReasons,
    'legacy_transfer_match',
    'transfer_account_invalid',
    'account_unavailable',
    'currency_mismatch',
    'incomplete',
    'replay',
  ]),
  allowedChoices: z.array(z.enum(['post', 'settle', 'skip', 'link'])).max(3),
  candidateIds: z.array(z.uuid()).max(maxPersonalImportCandidates),
  competingPositions: z.array(importPlanPosition).max(1),
  decision: importDecision.optional(),
  transferReferenceTargetId: z.uuid().optional(),
  recordedOutcome: importRowOutcome.optional(),
  transfer: importTransferReview.optional(),
  paymentKind: z.enum(['income', 'expense']).optional(),
  settlementAmountMinor: positiveMinor.optional(),
});

export type ImportReconciliationRow = z.infer<typeof planRow>;

export const importReconciliationPlanSchema = z.strictObject({
  version: z.literal(1),
  batch: importInput,
  batchEffectsRecorded: z.literal(true).optional(),
  rowOptions: z.array(rowOptionsSchema).max(maxPersonalImportRows),
  rows: z.array(planRow).min(1).max(maxPersonalImportRows),
});
export type ImportReconciliationPlan = z.infer<typeof importReconciliationPlanSchema>;

export type FinalizedImportReconciliationPlan = Omit<ImportReconciliationPlan, 'rows'> & {
  rows: (ImportReconciliationRow &
    ({ decision: ImportReconciliationDecision } | { recordedOutcome: ImportRowOutcome }))[];
};
