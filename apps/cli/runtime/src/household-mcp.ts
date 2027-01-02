import { shoppingCategories, itemHistorySelection } from '@nive/finance';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { householdMonthSchema } from '@nive/household';
import { z } from 'zod';

import type { McpRequest } from './bootstrap-mcp';
import { financeInput, householdFailure, householdShareFailure } from './finance-errors';
import { householdCapacityMessage } from './household-capacity-copy';
import { householdInviteCancelInput, householdInviteInput } from './household-invite-protocol';
import { createHouseholdProfileInput, renameHouseholdOwnerInput } from './household-profile-protocol';
import {
  householdBatch,
  householdOperations,
  householdPurchaseBatch,
  householdScopeSelection,
  householdShareInput,
  type HouseholdOperation,
} from './household-protocol';
import { householdShoppingComparisonSelection } from './shopping-comparison-report';
import { spendingMonthSelection } from './spending-report';
import type { Notice } from './vault-protocol';
import { callVault, type HouseholdCommand } from './vault-socket';

function tool<T extends { scopeId?: string }>(
  description: string,
  schema: z.ZodType<T>,
  readOnlyHint: boolean,
  toCommand: (input: T) => HouseholdCommand['command'],
  { destructiveHint = false, idempotentHint = true } = {},
) {
  return {
    definition: {
      description,
      inputSchema: z.toJSONSchema(schema, { io: 'input' }),
      annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint: false },
    },
    command(input: unknown): HouseholdCommand {
      const value = financeInput(schema, input);

      return { kind: 'household', scopeId: value.scopeId, command: toCommand(value) };
    },
  };
}

const monthSelection = householdScopeSelection.extend({ month: householdMonthSchema.optional() });
const write = (...operations: HouseholdOperation[]) => ({ kind: 'household-write' as const, operations });
const householdAccountInstructions = 'Never infer a Household account from a Personal account.';
const accountLabelInstructions = `Optional account is a label visible to Household members. Use only a label the person explicitly provides. To use a balance, choose accountId from nive_household_accounts with the person and omit account. ${householdAccountInstructions}`;
const tools = new Map(
  Object.entries({
    nive_share_household_expenses: {
      definition: {
        description:
          'Share one or more Personal expenses with Household members after one human approval. Both vaults must be unlocked. Choose scopeId when several Households are available. For an expense, account is an optional label visible to members. For a contribution, accountId is an optional receiving Household account. Choose labels and accounts with the person. Retry the same input to finish an interrupted share.',
        inputSchema: z.toJSONSchema(householdShareInput, { io: 'input' }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      command: (input: unknown) => ({
        kind: 'share-household' as const,
        share: financeInput(householdShareInput, input),
      }),
    },
    nive_household_status: tool(
      'Check the Household vault status and space usage when available. Specify scopeId when several Households are linked.',
      householdScopeSelection,
      true,
      () => ({ kind: 'vault-status', space: 'include' }),
    ),
    nive_household_create_profile: tool(
      'Create the profile for an already linked and unlocked Household with no ledger. Only the owner can create it. Choose the owner name, currency, and optional Household name with the person. Household members will see these details. Requires human approval. If a newer save prevents this change from syncing, review the current profile and enter the change again.',
      householdScopeSelection.extend(createHouseholdProfileInput.shape),
      false,
      ({ name, currency, householdName }) => ({
        kind: 'household-profile',
        profile: { kind: 'create', name, currency, householdName },
      }),
      { idempotentHint: false },
    ),
    nive_household_rename_owner: tool(
      'Change your visible name as the Household owner. Choose the new name with the person. Household members will see it. Requires human approval. If a newer save prevents this change from syncing, review the current profile and enter the change again.',
      householdScopeSelection.extend(renameHouseholdOwnerInput.shape),
      false,
      ({ name }) => ({ kind: 'household-profile', profile: { kind: 'rename', name } }),
    ),
    nive_household_accounts: tool(
      'Read Household account IDs, names, opening dates, archive status and current balances in exact minor units.',
      householdScopeSelection,
      true,
      () => ({ kind: 'household-read', read: { query: 'accounts' } }),
    ),
    nive_household_account_add: tool(
      `Add a Household account after human approval. Choose its name and opening balance with the person. Supply a stable UUID in value.id and reuse it on retry. Use a signed minor-unit string for openingMinor (default "0"). openingDate defaults to today in the local time zone. ${householdAccountInstructions}`,
      householdScopeSelection.extend(householdOperations['add-account'].omit({ kind: true }).shape),
      false,
      ({ value }) => write({ kind: 'add-account', value }),
    ),
    nive_household_account_edit: tool(
      `Edit a Household account after human approval. Choose the account and changes with the person. Provide at least one of name, openingMinor (a signed minor-unit string), or openingDate. The review shows how the balance changes. ${householdAccountInstructions}`,
      householdScopeSelection.extend(householdOperations['edit-account'].omit({ kind: true }).shape),
      false,
      ({ id, changes }) => write({ kind: 'edit-account', id, changes }),
    ),
    nive_household_account_archive: tool(
      `Archive a Household account after human approval and keep its history. Choose the account ID with the person. ${householdAccountInstructions}`,
      householdScopeSelection.extend(householdOperations['archive-account'].omit({ kind: true }).shape),
      false,
      ({ id }) => write({ kind: 'archive-account', id }),
      { destructiveHint: true },
    ),
    nive_household_item_history: tool(
      'Read the latest Household expense item price or amount and purchase count. Match one item name. Defaults to 3 calendar months, up to 12.',
      householdScopeSelection.extend(itemHistorySelection.shape),
      true,
      ({ name, months }) => ({ kind: 'household-read', read: { query: 'item-history', name, months } }),
    ),
    nive_household_month: tool(
      'Read Household monthly totals, entries and participant IDs. The default is the current local month.',
      monthSelection,
      true,
      ({ month }) => ({ kind: 'household-read', read: { query: 'month', month } }),
    ),
    nive_household_spending: tool(
      'Compare Household spending totals and groups with the previous month. Defaults to the current local month, with the previous month counted through the same day or its end. Amounts are exact minor-unit strings. Use scopeId when several Households are linked.',
      householdScopeSelection.extend(spendingMonthSelection.shape),
      true,
      ({ month }) => ({ kind: 'household-read', read: { query: 'spending', month } }),
    ),
    nive_household_shopping_comparison: tool(
      'See what changed in a recorded Household purchase. Use an expenseId from nive_household_month and choose scopeId when several Households are linked. Amounts are exact minor-unit strings with a currency code. Optional rules name an item and set cadence (fortnightly, monthly or occasional) or oneOff: true. Rules apply to this answer only. Nothing is saved.',
      householdScopeSelection.extend(householdShoppingComparisonSelection.shape),
      true,
      ({ scopeId: _scopeId, ...input }) => ({
        kind: 'household-read',
        read: { query: 'shopping-comparison', ...input },
      }),
    ),
    nive_household_months: tool(
      'List Household months with expense or contribution activity, newest first, with both totals in exact minor units. Use scopeId when several Households are linked.',
      householdScopeSelection,
      true,
      () => ({ kind: 'household-read', read: { query: 'months' } }),
    ),
    nive_household_members: tool(
      'List active Household participants and the available roles. The owner and your own role are known. Other roles are null. Use scopeId when several Households are linked.',
      householdScopeSelection,
      true,
      () => ({ kind: 'household-read', read: { query: 'members' } }),
    ),
    nive_household_invites: tool(
      'List pending Household invitations and whether anyone has asked to join. Use scopeId when several Households are linked.',
      householdScopeSelection,
      true,
      () => ({ kind: 'household-invites', command: { action: 'list' } }),
    ),
    nive_household_invite: tool(
      'Create a Household invitation after human approval. Ask for the email and display name. Set language to en or es using the invitee’s language, or the conversation language if you don’t know the invitee’s. The link appears once in the result. A Household admin must still approve the request to join in the Nive app.',
      householdScopeSelection.extend(householdInviteInput),
      false,
      ({ email, name, language }) => ({
        kind: 'household-invites',
        command: { action: 'create', email, name, language },
      }),
      { idempotentHint: false },
    ),
    nive_household_invite_cancel: tool(
      'Cancel a pending Household invitation after human approval. Get the invitation ID from nive_household_invites.',
      householdScopeSelection.extend(householdInviteCancelInput),
      false,
      ({ id }) => ({ kind: 'household-invites', command: { action: 'cancel', id } }),
      { destructiveHint: true, idempotentHint: false },
    ),
    nive_household_to_pay: tool(
      'Read pending Household payments for the half-month containing date and the next half-month. Defaults to local today. Totals sum known amounts in minor units and each period reports how many payments have no amount.',
      householdScopeSelection.extend({ date: z.iso.date().optional() }),
      true,
      ({ date }) => ({ kind: 'household-read', read: { query: 'to-pay', date } }),
    ),
    nive_household_purchase_plan: tool(
      'Read the Household shopping plan for the half-month containing date. The default is today. Items include effectiveCategory and categoryExplicit.',
      householdScopeSelection.extend({ date: z.iso.date().optional() }),
      true,
      ({ date }) => ({ kind: 'household-read', read: { query: 'purchase-plan', date } }),
    ),
    nive_household_purchase_create: tool(
      `Create one or more planned Household purchases with items in one reviewed write. Supply stable UUIDs for purchases and items. Amounts are minor-unit strings and quantities are decimal strings. Item category keys are ${shoppingCategories.join(', ')}. Use automatic to follow the item name.`,
      householdScopeSelection.extend({ purchases: householdPurchaseBatch }),
      false,
      ({ purchases }) => write(...purchases.map((value) => ({ kind: 'create-purchase' as const, value }))),
    ),
    nive_household_purchase_edit: tool(
      'Edit planned purchase details after approval. Set group or manualEstimateMinor to null to clear it.',
      householdScopeSelection.extend(householdOperations['edit-purchase'].omit({ kind: true }).shape),
      false,
      ({ id, changes }) => write({ kind: 'edit-purchase', id, changes }),
    ),
    nive_household_purchase_item_add: tool(
      `Add one item to an open Household purchase after approval. Supply a stable item.id. Choose the name, quantity, optional unit, and optional unit price with the person. Use decimal strings for quantities and minor-unit strings for unit prices. Item category keys are ${shoppingCategories.join(', ')}. Use automatic to follow the item name.`,
      householdScopeSelection.extend(householdOperations['add-purchase-item'].omit({ kind: true }).shape),
      false,
      ({ id, item }) => write({ kind: 'add-purchase-item', id, item }),
    ),
    nive_household_purchase_item_edit: tool(
      `Edit one item on an open Household purchase after approval. Provide at least one changed field. Set unit or unitPriceMinor to null to clear it. Item category keys are ${shoppingCategories.join(', ')}. Use automatic to follow the item name.`,
      householdScopeSelection.extend(householdOperations['edit-purchase-item'].omit({ kind: true }).shape),
      false,
      ({ id, itemId, changes }) => write({ kind: 'edit-purchase-item', id, itemId, changes }),
    ),
    nive_household_purchase_item_remove: tool(
      'Remove one item from an open Household purchase after approval.',
      householdScopeSelection.extend(householdOperations['remove-purchase-item'].omit({ kind: true }).shape),
      false,
      ({ id, itemId }) => write({ kind: 'remove-purchase-item', id, itemId }),
      { destructiveHint: true, idempotentHint: false },
    ),
    nive_household_purchase_item_tick: tool(
      'Tick one item on an open Household purchase after approval.',
      householdScopeSelection.extend(householdOperations['tick-purchase-item'].pick({ id: true, itemId: true }).shape),
      false,
      ({ id, itemId }) => write({ kind: 'tick-purchase-item', id, itemId, done: true }),
    ),
    nive_household_purchase_item_untick: tool(
      'Untick one item on an open Household purchase after approval.',
      householdScopeSelection.extend(householdOperations['tick-purchase-item'].pick({ id: true, itemId: true }).shape),
      false,
      ({ id, itemId }) => write({ kind: 'tick-purchase-item', id, itemId, done: false }),
    ),
    nive_household_purchase_archive: tool(
      'Archive a Household purchase after approval. Keep the purchase and any linked expense.',
      householdScopeSelection.extend(householdOperations['archive-purchase'].pick({ id: true }).shape),
      false,
      ({ id }) => write({ kind: 'archive-purchase', id, archived: true }),
      { destructiveHint: true },
    ),
    nive_household_purchase_restore: tool(
      'Restore an archived Household purchase after approval. A recorded purchase keeps its linked expense.',
      householdScopeSelection.extend(householdOperations['archive-purchase'].pick({ id: true }).shape),
      false,
      ({ id }) => write({ kind: 'archive-purchase', id, archived: false }),
    ),
    nive_household_purchase_repeat: tool(
      'Copy a Household purchase into another half-month with all items unticked. Supply a new purchase UUID.',
      householdScopeSelection.extend(householdOperations['repeat-purchase'].omit({ kind: true }).shape),
      false,
      ({ id, newId, date }) => write({ kind: 'repeat-purchase', id, newId, date }),
      { idempotentHint: false },
    ),
    nive_household_purchase_record: tool(
      `Record the actual total as one Household expense after approval. Only ticked items with unit prices can become the expense breakdown. Nive includes the breakdown when it fits within the actual total. Supply a stable expenseId and reuse it on retry. ${accountLabelInstructions}`,
      householdScopeSelection.extend(householdOperations['record-purchase'].omit({ kind: true }).shape),
      false,
      ({ scopeId: _scopeId, ...input }) => write({ kind: 'record-purchase', ...input }),
    ),
    nive_household_purchase_delete: tool(
      'Delete a planned Household purchase after approval. Keep its recorded expense.',
      householdScopeSelection.extend(householdOperations['delete-purchase'].omit({ kind: true }).shape),
      false,
      ({ id }) => write({ kind: 'delete-purchase', id }),
      { destructiveHint: true, idempotentHint: false },
    ),
    nive_household_expense_add: tool(
      `Record a Household expense in exact minor units. Supply a stable UUID for value.id and reuse it on retry. ${accountLabelInstructions}`,
      householdScopeSelection.extend(householdOperations['add-expense'].omit({ kind: true }).shape),
      false,
      ({ value }) => write({ kind: 'add-expense', value }),
    ),
    nive_household_expense_edit: tool(
      `Edit selected expense fields. Set account to null to clear the label or accountId to null to remove the balance link. Changing an account or label or editing outside the current and previous month requires human approval. ${accountLabelInstructions}`,
      householdScopeSelection.extend(householdOperations['edit-expense'].omit({ kind: true }).shape),
      false,
      ({ id, changes }) => write({ kind: 'edit-expense', id, changes }),
    ),
    nive_household_expense_void: tool(
      'Void a Household expense after human approval.',
      householdScopeSelection.extend(householdOperations['void-expense'].omit({ kind: true }).shape),
      false,
      ({ id }) => write({ kind: 'void-expense', id }),
      { destructiveHint: true },
    ),
    nive_household_contribution_add: tool(
      'Record a Household contribution in exact minor units. Choose an optional accountId from nive_household_accounts with the person. Supply a stable UUID for value.id and reuse it on retry.',
      householdScopeSelection.extend(householdOperations['add-contribution'].omit({ kind: true }).shape),
      false,
      ({ value }) => write({ kind: 'add-contribution', value }),
    ),
    nive_household_contribution_edit: tool(
      'Edit selected contribution fields. Set accountId to null to remove the balance link. Account-linked changes and edits outside the current and previous month require human approval.',
      householdScopeSelection.extend(householdOperations['edit-contribution'].omit({ kind: true }).shape),
      false,
      ({ id, changes }) => write({ kind: 'edit-contribution', id, changes }),
    ),
    nive_household_contribution_void: tool(
      'Void a Household contribution after human approval.',
      householdScopeSelection.extend(householdOperations['void-contribution'].omit({ kind: true }).shape),
      false,
      ({ id }) => write({ kind: 'void-contribution', id }),
      { destructiveHint: true },
    ),
    nive_household_transfer_add: tool(
      'Move money between two Household accounts after approval. Supply a stable value.id and choose both account IDs with the person.',
      householdScopeSelection.extend(householdOperations['add-transfer'].omit({ kind: true }).shape),
      false,
      ({ value }) => write({ kind: 'add-transfer', value }),
    ),
    nive_household_transfer_edit: tool(
      'Edit a Household transfer after approval. Read transfer IDs from nive_household_month.',
      householdScopeSelection.extend(householdOperations['edit-transfer'].omit({ kind: true }).shape),
      false,
      ({ id, changes }) => write({ kind: 'edit-transfer', id, changes }),
    ),
    nive_household_transfer_void: tool(
      'Void a Household transfer after approval and reverse its effect on both balances.',
      householdScopeSelection.extend(householdOperations['void-transfer'].omit({ kind: true }).shape),
      false,
      ({ id }) => write({ kind: 'void-transfer', id }),
      { destructiveHint: true, idempotentHint: false },
    ),
    nive_household_recurring_list: tool(
      'List Household recurring expense templates, including paused templates.',
      householdScopeSelection,
      true,
      () => ({ kind: 'household-read', read: { query: 'recurring-list' } }),
    ),
    nive_household_recurring_due: tool(
      'List recurring Household expenses due for a month (current local month by default).',
      monthSelection,
      true,
      ({ month }) => ({ kind: 'household-read', read: { query: 'recurring-due', month } }),
    ),
    nive_household_recurring_add: tool(
      `Create an active recurring Household expense after human approval. Supply a stable UUID in value.id and reuse it on retry. Choose the description, payer, exact minor-unit amount, day of month (1 to 28), and optional Household account with the person. ${householdAccountInstructions}`,
      householdScopeSelection.extend(householdOperations['add-recurring'].omit({ kind: true }).shape),
      false,
      ({ value }) => write({ kind: 'add-recurring', value }),
    ),
    nive_household_recurring_edit: tool(
      `Edit a recurring Household expense after human approval. Provide at least one changed field. Choose the payer, amount and optional Household account with the person. Set accountId to null to clear it. ${householdAccountInstructions}`,
      householdScopeSelection.extend(householdOperations['edit-recurring'].omit({ kind: true }).shape),
      false,
      ({ id, changes }) => write({ kind: 'edit-recurring', id, changes }),
    ),
    nive_household_recurring_pause: tool(
      'Pause a recurring Household expense after human approval. Keep any recorded expenses.',
      householdScopeSelection.extend(householdOperations['pause-recurring'].omit({ kind: true }).shape),
      false,
      ({ id }) => write({ kind: 'pause-recurring', id }),
    ),
    nive_household_recurring_resume: tool(
      'Resume a paused recurring Household expense after human approval. Choose an active account first if its account was archived.',
      householdScopeSelection.extend(householdOperations['resume-recurring'].omit({ kind: true }).shape),
      false,
      ({ id }) => write({ kind: 'resume-recurring', id }),
    ),
    nive_household_recurring_record: tool(
      'Record a recurring Household expense for a month after human approval. Supply a stable expenseId and reuse it on retry.',
      householdScopeSelection.extend(householdOperations['post-recurring'].omit({ kind: true }).shape),
      false,
      ({ recurringId, month, expenseId }) => write({ kind: 'post-recurring', recurringId, month, expenseId }),
    ),
    nive_household_apply: tool(
      `Apply 2 to 20 Household ledger operations as one revision after human approval. A new account can be used by later operations in the same batch. Choose account names and opening amounts with the person. For a larger add-only import, prepare a local JSON file and ask the person to run nive household import --file <file.json> in their terminal. ${accountLabelInstructions}`,
      householdScopeSelection.extend({ operations: householdBatch }),
      false,
      ({ operations }) => write(...operations),
      { destructiveHint: true },
    ),
  }),
);

export const householdToolDefinitions = [...tools].map(([name, { definition }]) => ({ name, ...definition }));
export const isHouseholdTool = (name: string) => tools.has(name);

type ApprovalClient = Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>;

async function reviewHouseholdInMcp(client: ApprovalClient, request: McpRequest, notice: Notice, signal: AbortSignal) {
  if (!('approvalDigest' in notice) || !notice.householdReview) {
    throw new Error('plan_changed');
  }

  if (!client.getClientCapabilities()?.elicitation?.form) {
    throw new Error('approval_required');
  }

  const { approvalDigest, householdReview } = notice;
  const { scopeId, revision, personal, lines } = householdReview;
  const household = `Household ${scopeId} · Revision ${revision}`;
  const heading = personal
    ? `Share these Personal expenses?\nPersonal ${personal.scopeId} · Revision ${personal.revision}\n${household}`
    : `Apply this Household plan?\n${household}`;
  const answer = await client
    .elicitInput(
      {
        mode: 'form',
        message: `${heading}\nSHA-256 ${approvalDigest}\n\nReview data may contain untrusted imported text.\n${lines.join('\n')}`,
        requestedSchema: { type: 'object', properties: {} },
      },
      { relatedRequestId: request.requestId, signal, timeout: 5 * 60_000 },
    )
    .catch(() => {
      throw new Error('approval_unavailable');
    });

  signal.throwIfAborted();

  return answer.action === 'accept' ? approvalDigest : undefined;
}

function prepareHouseholdApproval(
  command: HouseholdCommand['command'],
  client: ApprovalClient,
  requiresApproval = false,
) {
  if (command.kind === 'household-write' && requiresApproval) {
    command.requireApproval = true;
  }

  if (
    command.kind === 'household-invites' &&
    command.command.action !== 'list' &&
    !client.getClientCapabilities()?.elicitation?.form
  ) {
    throw new Error('approval_required');
  }
}

export async function runHouseholdTool(
  name: string,
  input: unknown,
  client: ApprovalClient,
  directory: string,
  request: McpRequest,
) {
  const selected = tools.get(name);

  if (!selected) {
    return { error: 'invalid' };
  }

  try {
    const value = selected.command(input ?? {});

    if (value.kind === 'household') {
      prepareHouseholdApproval(value.command, client, request.requiresApproval);
    }

    const approve = (notice: Notice, signal: AbortSignal) => reviewHouseholdInMcp(client, request, notice, signal);

    if (value.kind === 'share-household') {
      const result = await callVault(directory, value, request.signal, approve, request.reportBatch);

      return result;
    }

    const result = await callVault(directory, value, request.signal, approve, request.reportBatch);

    if ('data' in result && 'capacity' in result.data && result.data.capacity) {
      const capacity = result.data.capacity.map((entry) => ({
        ...entry,
        message: householdCapacityMessage(entry),
      }));

      return { ...result, data: { ...result.data, capacity } };
    }

    return result;
  } catch (error) {
    return householdToolFailure(name, error, request.signal);
  }
}

function householdToolFailure(name: string, error: unknown, signal: AbortSignal) {
  if (signal.aborted) {
    return { status: 'cancelled' };
  }

  if (error instanceof Error && error.message === 'approval_required') {
    return {
      status: 'approval_required',
      message:
        name === 'nive_share_household_expenses'
          ? 'Use a client with MCP form approval or run nive tx share in a terminal.'
          : 'Use a client with MCP form approval or run the Household command in a terminal.',
    };
  }

  if (error instanceof Error && error.message === 'approval_unavailable') {
    return { error: 'approval_unavailable' };
  }

  return name === 'nive_share_household_expenses' ? householdShareFailure(error) : householdFailure(error);
}
