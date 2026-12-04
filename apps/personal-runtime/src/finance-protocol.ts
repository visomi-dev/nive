import {
  accountRecord,
  changePlanSchema,
  financeOperation,
  movementFilters,
  movementRecord,
  period,
  periodBudget,
  summarySchema,
  writeReference,
} from '@nive/finance';
import { z } from 'zod';

export const financeQuery = z.discriminatedUnion('query', [
  z.strictObject({ query: z.literal('accounts'), asOf: z.iso.date().optional() }),
  z.strictObject({ query: z.literal('transactions'), filters: movementFilters }),
  z.strictObject({ query: z.literal('budgets'), month: period.optional() }),
  z.strictObject({ query: z.literal('summary'), month: period.optional() }),
]);

export const readFinanceCommand = z.strictObject({ kind: z.literal('finance-read'), read: financeQuery });
export const writeFinanceCommand = z.strictObject({
  kind: z.literal('finance-write'),
  requestId: z.uuid(),
  operation: financeOperation,
});
export const applyFinanceCommand = z.strictObject({ kind: z.literal('apply-plan'), plan: changePlanSchema });

export const publicTransaction = movementRecord.omit({ sources: true, proposalDigest: true });
export const financeData = z.union([
  z.strictObject({
    accounts: z.array(accountRecord.extend({ balanceMinor: z.string() })),
  }),
  z.strictObject({ transactions: z.array(publicTransaction) }),
  z.strictObject({ budgets: z.array(periodBudget) }),
  z.strictObject({ summary: summarySchema }),
  z.strictObject({ results: z.array(writeReference) }),
]);

export const financeReply = z.union([
  z.strictObject({ status: z.enum(['ok', 'applied']), data: financeData }),
  z.strictObject({ status: z.literal('approval_required'), summary: z.string() }),
]);

export type FinanceQuery = z.infer<typeof financeQuery>;

export function isFinanceCommand(kind: string): boolean {
  return kind === 'finance-read' || kind === 'finance-write' || kind === 'apply-plan';
}
