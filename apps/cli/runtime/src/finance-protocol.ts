import {
  accountRecord,
  accountSavingsView,
  budgetPeriodKind,
  budgetPeriodLine,
  budgetPeriodSchema,
  carryoverProposal,
  changePlanDigest,
  changePlanSchema,
  currency,
  dailySummarySchema,
  debtForecast,
  debtListing,
  debtPaymentLine,
  debtPlanInput,
  debtPlanPeriod,
  goalContributionEstimate,
  goalContributionInput,
  importSource,
  goalContributionLine,
  savingsGoalListing,
  financeOperation,
  movementFilters,
  movementRecord,
  maxPersonalImportRows,
  ownerRfc,
  period,
  positiveMinor,
  shoppingListViewSchema,
  shoppingPrefix,
  shoppingSuggestionSchema,
  summarySchema,
  writeReference,
  expenseItemHistoryResult,
  itemHistorySelection,
  type ChangePlan,
} from '@nive/finance';
import { z } from 'zod';

import {
  importApprovalDigest,
  importBatchInput,
  importSelectionsSchema,
  runtimeImportPlanDigest,
  runtimeImportPlanSchema,
  type ImportSelections,
} from './import-plan';
import { invoiceLinksReply } from './invoice-link-protocol';
import { reportMinor, spendingMonthSelection, spendingReportSchema } from './spending-report';
import { personalShoppingComparisonSelection, shoppingComparisonData } from './shopping-comparison-report';

export const budgetSelection = z
  .strictObject({ month: period.optional(), periodKind: budgetPeriodKind.optional(), date: z.iso.date().optional() })
  .refine(({ month, periodKind = 'monthly', date }) => !month || (!date && periodKind === 'monthly'), {
    path: ['month'],
  });

export const shoppingSelection = z.strictObject({ prefix: shoppingPrefix.optional() });
export const currencyDateSelection = z.strictObject({ currency: currency.optional(), asOf: z.iso.date().optional() });
export const personalSpendingSelection = spendingMonthSelection.extend({ currency: currency.optional() });
export const movementSelection = z.strictObject({ movementId: z.uuid() });
const invoiceFolio = z.uuid();

export const financeQuery = z.discriminatedUnion('query', [
  z.strictObject({ query: z.literal('import-profile') }),
  z.strictObject({
    query: z.literal('invoice-folios'),
    folios: z.array(invoiceFolio).min(1).max(maxPersonalImportRows),
  }),
  z.strictObject({ query: z.literal('accounts'), asOf: z.iso.date().optional() }),
  currencyDateSelection.extend({ query: z.literal('debts') }),
  debtPlanInput.extend({ query: z.literal('debt-plan') }),
  debtPlanPeriod.extend({ query: z.literal('debt-plan-cancellation') }),
  currencyDateSelection.extend({ query: z.literal('goals') }),
  goalContributionInput.extend({ query: z.literal('goal-contributions') }),
  z.strictObject({ query: z.literal('transactions'), filters: movementFilters }),
  movementSelection.extend({ query: z.literal('transaction-source') }),
  movementSelection.extend({ query: z.literal('transaction-history') }),
  personalShoppingComparisonSelection.extend({ query: z.literal('shopping-comparison') }),
  personalSpendingSelection.extend({ query: z.literal('spending') }),
  z.strictObject({ query: z.literal('months') }),
  budgetSelection.safeExtend({ query: z.literal('budgets') }),
  z.strictObject({ query: z.literal('carryovers') }),
  z.strictObject({ query: z.literal('summary'), month: period.optional() }),
  z.strictObject({ query: z.literal('to-pay'), date: z.iso.date().optional() }),
  z.strictObject({ query: z.literal('daily-summary') }),
  shoppingSelection.extend({ query: z.literal('shopping') }),
  itemHistorySelection.extend({ query: z.literal('item-history') }),
]);

export const readFinanceCommand = z.strictObject({ kind: z.literal('finance-read'), read: financeQuery });
export const writeFinanceCommand = z.strictObject({
  kind: z.literal('finance-write'),
  requestId: z.uuid(),
  operation: financeOperation,
  requireApproval: z.literal(true).optional(),
});
export const prepareImportCommand = z.strictObject({
  kind: z.literal('prepare-import'),
  batch: importBatchInput,
  expectedOwnerRfc: ownerRfc.nullable().optional(),
  readOnly: z.literal(true).optional(),
  rejectRecordedCfdi: z.literal(true).optional(),
});
export const financePlan = z.union([changePlanSchema, runtimeImportPlanSchema]);
export const applyFinanceCommand = z.strictObject({
  kind: z.literal('apply-plan'),
  plan: financePlan,
  importSelections: importSelectionsSchema.optional(),
});

export function hasBalanceChange(plan: ChangePlan): boolean {
  return plan.operations.some(({ kind }) => kind === 'set_account_balance');
}

export async function financePlanDigest(
  plan: z.infer<typeof financePlan>,
  selections?: ImportSelections,
): Promise<string> {
  if ('batch' in plan) {
    const digest = await runtimeImportPlanDigest(plan);

    return importApprovalDigest(digest, selections);
  }

  if (selections) {
    throw new Error('import_decision_invalid');
  }

  return changePlanDigest(plan);
}

export const publicTransaction = movementRecord.omit({ sources: true, merchantIssuer: true });

const transactionFacts = z.strictObject({
  revision: z.int().nonnegative(),
  kind: z.enum(['income', 'expense', 'transfer']),
  accountName: z.string(),
  destination: z.string().optional(),
  currency,
  amountMinor: positiveMinor,
  date: z.iso.date(),
  category: z.string().optional(),
  note: z.string().optional(),
  goalName: z.string().optional(),
  merchantId: z.uuid().optional(),
});

const paymentAmount = z.string().regex(/^(0|[1-9][0-9]*)$/);
const paymentGroup = z.strictObject({
  period: budgetPeriodSchema.extend({ kind: z.literal('biweekly') }),
  items: z.array(
    z.strictObject({
      accountId: z.uuid(),
      kind: z.enum(['plan', 'minimum', 'payment']),
      name: z.string(),
      date: z.iso.date(),
      currency,
      amountMinor: paymentAmount,
    }),
  ),
  totals: z.array(z.strictObject({ currency, totalMinor: paymentAmount })),
  withoutAmount: z.literal(0),
});

export const financeData = z.union([
  shoppingComparisonData,
  z.strictObject({ itemHistory: z.array(expenseItemHistoryResult.extend({ currency })).max(5) }),
  z.strictObject({
    accounts: z.array(accountRecord.extend({ balanceMinor: z.string(), savings: accountSavingsView.optional() })),
  }),
  z.strictObject({ transactions: z.array(publicTransaction) }),
  z.strictObject({ movementId: z.uuid(), untrusted: z.literal(true), sources: z.array(importSource).max(32) }),
  z.strictObject({
    movementId: z.uuid(),
    current: transactionFacts,
    revisions: z.array(transactionFacts),
    earlierUnavailable: z.boolean(),
  }),
  spendingReportSchema,
  z.strictObject({
    months: z.array(
      z.strictObject({ month: period, totals: z.array(z.strictObject({ currency, minor: reportMinor })) }),
    ),
  }),
  z.strictObject({ asOf: z.iso.date(), debts: z.array(debtListing) }),
  z.strictObject({ debtTerms: debtPlanInput, forecast: debtForecast, plan: changePlanSchema.nullable() }),
  z.strictObject({ cancellation: debtPlanPeriod, plan: changePlanSchema }),
  z.strictObject({ asOf: z.iso.date(), goals: z.array(savingsGoalListing) }),
  z.strictObject({
    goalTerms: goalContributionInput,
    estimate: goalContributionEstimate,
    plan: changePlanSchema.nullable(),
  }),
  z.strictObject({
    period: budgetPeriodSchema,
    budgets: z.array(budgetPeriodLine),
    debtPayments: z.array(debtPaymentLine),
    goalContributions: z.array(goalContributionLine),
  }),
  z.strictObject({
    proposals: z.array(carryoverProposal.extend({ explanation: z.string() })),
    plan: changePlanSchema.nullable(),
  }),
  z.strictObject({ summary: summarySchema }),
  z.strictObject({
    current: paymentGroup,
    next: paymentGroup,
    shopping: z.array(
      z.strictObject({
        id: z.uuid(),
        kind: z.literal('shopping'),
        name: z.string(),
        currency,
        amountMinor: paymentAmount.optional(),
      }),
    ),
  }),
  z.strictObject({ dailySummary: dailySummarySchema }),
  z.strictObject({ shoppingLists: z.array(shoppingListViewSchema), suggestions: z.array(shoppingSuggestionSchema) }),
  z.strictObject({ results: z.array(writeReference) }),
]);

export const financeReply = z.union([
  invoiceLinksReply,
  z.strictObject({ status: z.literal('import_profile'), ownerRfc: ownerRfc.nullable() }),
  z.strictObject({
    status: z.literal('invoice_folios'),
    invoiceFolios: z.array(z.strictObject({ folio: invoiceFolio, onExpense: z.boolean() })).max(maxPersonalImportRows),
  }),
  z.strictObject({ status: z.enum(['ok', 'applied']), data: financeData }),
  z.strictObject({ status: z.literal('approval_required'), summary: z.string(), plan: changePlanSchema.optional() }),
  z.strictObject({ status: z.literal('prepared'), plan: runtimeImportPlanSchema }),
  z.strictObject({
    status: z.literal('needs_review'),
    unresolved: z.array(z.strictObject({ group: z.number(), account: z.boolean(), rows: z.array(z.number()) })),
    message: z.string(),
  }),
]);

export type FinanceQuery = z.infer<typeof financeQuery>;

export function isFinanceCommand(kind: string): boolean {
  return [
    'finance-read',
    'finance-write',
    'apply-plan',
    'prepare-import',
    'link-invoices',
    'share-household',
    'merchant-read',
    'merchant-write',
  ].includes(kind);
}
