import { financeOperations, movementFilters, period, type FinanceOperation } from '@nive/finance';
import { z } from 'zod';

import { applyPlanInput } from './bootstrap-mcp';
import { financeFailure, financeInput } from './finance-errors';
import type { VaultCommand } from './vault-agent';
import { callVault } from './vault-socket';

function financeTool<T>(
  description: string,
  schema: z.ZodType<T>,
  readOnlyHint: boolean,
  toCommand: (input: T) => VaultCommand,
) {
  return {
    definition: {
      description,
      inputSchema: z.toJSONSchema(schema),
      annotations: { readOnlyHint, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    command: (input: unknown) => toCommand(financeInput(schema, input)),
  };
}

const write = (requestId: string, operation: FinanceOperation): VaultCommand => ({
  kind: 'finance-write',
  requestId,
  operation,
});

const tools = new Map(
  Object.entries({
    nive_list_accounts: financeTool(
      'List vault accounts and balances. Supply asOf (YYYY-MM-DD) to calculate balances through that date.',
      z.strictObject({ asOf: z.iso.date().optional() }),
      true,
      ({ asOf }) => ({ kind: 'finance-read', read: { query: 'accounts', asOf } }),
    ),
    nive_add_account: financeTool(
      'Add one account to the unlocked vault. Use a UUID requestId and reuse it with the same input on retry. Amounts are exact minor-unit strings.',
      financeOperations.add_account.omit({ kind: true, accountId: true }).extend({ requestId: z.uuid() }),
      false,
      ({ requestId, account }) => write(requestId, { kind: 'add_account', account }),
    ),
    nive_list_transactions: financeTool(
      'List vault transactions, including void records. Filter by accountId, month, category or kind.',
      movementFilters,
      true,
      (filters) => ({ kind: 'finance-read', read: { query: 'transactions', filters } }),
    ),
    nive_add_transaction: financeTool(
      'Add one income, expense or transfer. Use a UUID requestId and reuse it on retry. amountMinor is a positive exact minor-unit string.',
      financeOperations.add_transaction.omit({ kind: true, movementId: true }).extend({ requestId: z.uuid() }),
      false,
      ({ requestId, movement, category }) => write(requestId, { kind: 'add_transaction', movement, category }),
    ),
    nive_edit_transaction: financeTool(
      'Edit a transaction. If approval_required is returned, call nive_apply_plan with the same requestId and an edit_transaction operation using the same movementId and changes.',
      financeOperations.edit_transaction.omit({ kind: true }).extend({ requestId: z.uuid() }),
      false,
      ({ requestId, movementId, changes }) => write(requestId, { kind: 'edit_transaction', movementId, changes }),
    ),
    nive_categorize_transaction: financeTool(
      'Set a transaction category, or clear it with null. Reuse the same UUID requestId and payload on retry.',
      financeOperations.categorize_transaction.omit({ kind: true }).extend({ requestId: z.uuid() }),
      false,
      ({ requestId, movementId, category }) =>
        write(requestId, { kind: 'categorize_transaction', movementId, category }),
    ),
    nive_summary: financeTool(
      'Read vault balances and income and expense totals by currency for a month (current local month by default).',
      z.strictObject({ month: period.optional() }),
      true,
      ({ month }) => ({ kind: 'finance-read', read: { query: 'summary', month } }),
    ),
  }),
);

export const financeToolDefinitions = [
  ...[...tools].map(([name, tool]) => ({ name, ...tool.definition })),
  {
    name: 'nive_apply_plan',
    description:
      'Review and apply an ordered finance plan after human approval in the MCP client. If the client cannot display the form, exports an owner-only plan for terminal approval.',
    inputSchema: z.toJSONSchema(applyPlanInput),
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

export function isFinanceTool(name: string): boolean {
  return tools.has(name);
}

export async function runFinanceTool(
  name: string,
  input: unknown,
  directory: string,
  signal: AbortSignal,
  invoke: typeof callVault = callVault,
) {
  try {
    const tool = tools.get(name);

    if (!tool) {
      return { error: 'unknown_tool' };
    }

    const result = await invoke(directory, tool.command(input ?? {}), signal);

    if (result.status === 'approval_required' && 'summary' in result) {
      return {
        ...result,
        message: 'Call nive_apply_plan with the same requestId and operation to request human approval.',
      };
    }

    return result;
  } catch (error) {
    return financeFailure(error);
  }
}
