import { z } from 'zod';

export const runtimeTelemetryPath = '/telemetry/runtime';

export const runtimeCommands = [
  'login',
  'status',
  'logout',
  'init',
  'join',
  'unlock',
  'lock',
  'vault-status',
  'pair',
  'bootstrap',
  'accounts list',
  'accounts add',
  'accounts rename',
  'accounts archive',
  'accounts record-valuation',
  'accounts add-goal',
  'debt list',
  'debt propose',
  'debt cancel',
  'goals list',
  'goals propose',
  'tx list',
  'tx add',
  'tx edit',
  'tx void',
  'tx categorize',
  'budget list',
  'budget set',
  'budget carryover',
  'shopping list',
  'shopping create',
  'shopping edit',
  'shopping purchase',
  'summary',
  'apply',
  'import',
  'household status',
  'household link',
  'household unlock',
  'household lock',
  'household month',
  'household expense add',
  'household expense edit',
  'household expense void',
  'household contribution add',
  'household contribution edit',
  'household contribution void',
  'household recurring list',
  'household recurring due',
  'household recurring record',
  'household apply',
] as const;

export const runtimeTools = [
  'nive_import_file',
  'nive_list_accounts',
  'nive_add_account',
  'nive_record_valuation',
  'nive_add_goal',
  'nive_list_debts',
  'nive_propose_debt_plan',
  'nive_propose_debt_plan_cancellation',
  'nive_list_goals',
  'nive_propose_goal_contributions',
  'nive_list_transactions',
  'nive_add_transaction',
  'nive_edit_transaction',
  'nive_categorize_transaction',
  'nive_summary',
  'nive_daily_summary',
  'nive_list_budgets',
  'nive_set_budget',
  'nive_set_owner_rfc',
  'nive_list_shopping',
  'nive_create_shopping_list',
  'nive_update_shopping_list',
  'nive_record_purchase',
  'nive_propose_carryovers',
  'nive_household_status',
  'nive_household_month',
  'nive_household_expense_add',
  'nive_household_expense_edit',
  'nive_household_expense_void',
  'nive_household_contribution_add',
  'nive_household_contribution_edit',
  'nive_household_contribution_void',
  'nive_household_recurring_list',
  'nive_household_recurring_due',
  'nive_household_recurring_record',
  'nive_household_apply',
  'nive_apply_plan',
  'nive_bootstrap',
  'nive_prepare_import',
  'nive_preview_file',
] as const;

export const runtimeOutcomes = ['success', 'rejected', 'error', 'cancelled'] as const;
export const maximumRuntimeDurationMs = 3_600_000;

// The browser imports this package for consent. Construct the server-side object only when it is used.
export const runtimeActivitySchema = z.lazy(() =>
  z.strictObject({
    name: z.enum([...runtimeCommands, ...runtimeTools]),
    outcome: z.enum(runtimeOutcomes),
    durationMs: z.int().min(0).max(maximumRuntimeDurationMs),
  }),
);
export type RuntimeActivity = z.infer<typeof runtimeActivitySchema>;
export type RuntimeOutcome = RuntimeActivity['outcome'];

export function runtimeActivityFeature(name: RuntimeActivity['name']): 'runtime' | 'mcp' {
  return name.startsWith('nive_') ? 'mcp' : 'runtime';
}
