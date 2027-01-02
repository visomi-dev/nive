import { expenseItemsTotalError, maxLedgerMovements, maxShoppingItems, maxShoppingLists } from '@nive/finance';
import { householdBlockEntryLimit, HouseholdCapacityError, maxHouseholdAccounts } from '@nive/household';
import { type z } from 'zod';

import { merchantCopy } from './merchant-copy';
import { householdCapacityErrorMessage } from './household-capacity-copy';
import { householdImportByteLimit, HouseholdImportRowsError } from './household-protocol';
import { importReviewCopy } from './import-review-copy';
import { changeErrors } from './vault-change-protocol';
import { remindersOffMessage } from './payment-reminder-protocol';

const copy = importReviewCopy();

export const vaultRelinkMessage =
  'Nive cannot open this local vault. Use a new runtime directory and link your vault again.';
export const ledgerUpgradeMessage = 'Update the Nive runtime to open your accounts.';

export const financeErrors = new Map([
  ...changeErrors,
  ['file_path_invalid', 'Use an absolute path to a local file.'],
  ['file_read_invalid', 'Choose a readable regular file up to 5 MB.'],
  ['file_approval_denied', 'Approve the file path to let Nive read the file.'],
  ['file_approval_unavailable', 'Use an MCP client that can ask you to approve the file path.'],
  ['file_encoding_invalid', 'Save the file using UTF-8 encoding and try again.'],
  ['file_format_invalid', 'Choose a CSV, XLSX, or CFDI XML file.'],
  ['file_xml_invalid', 'Choose a well-formed XML file without a document type declaration.'],
  ['file_cfdi_invalid', 'Choose a CFDI 4.0 or 3.3 invoice or payment complement.'],
  [
    'file_cfdi_allocations_limit',
    'This payment complement covers more than 50 invoice allocations. Choose a payment complement with 50 or fewer allocations.',
  ],
  ['file_table_invalid', 'Check the statement headers, delimiter, and columns.'],
  ['file_delimiter_ambiguous', 'Choose the CSV delimiter and try again.'],
  ['file_rows_limit', 'Split the files into batches of up to 2,000 rows.'],
  ['statement_rows_limit', copy.rowLimit],
  ['file_destination_required', copy.destination],
  ['file_batch_conflict', 'Use either --file or --batch.'],
  ['file_account_option', 'Use --account for an existing account or --new-account with --currency to create one.'],
  ['file_options_require_one', 'Use --mapping, --sheet and --delimiter with one --file at a time.'],
  ['file_reference_limit', copy.referenceLimit],
  ['file_mapping_invalid', 'Preview the statement and check the column mapping.'],
  ['file_sheet_required', 'Choose one worksheet per file entry.'],
  ['vault_relink_required', vaultRelinkMessage],
  ['locked', 'Vault locked. Run nive unlock in a terminal.'],
  ['login_required', 'Signed out. Run nive login.'],
  ['not_enrolled', 'Run nive init or nive join first.'],
  ['revoked', 'This runtime device was revoked. Run nive join to enroll again.'],
  ['ledger_missing', 'The personal ledger has been deleted from this vault.'],
  [
    'ledger_movement_limit',
    `This change would exceed your limit of ${maxLedgerMovements.toLocaleString('en-US')} transactions. Add fewer transactions or edit existing ones.`,
  ],
  ['ledger_upgrade_required', ledgerUpgradeMessage],
  ['merchant_write_unavailable', merchantCopy.errors.merchant_write_unavailable],
  ['merchant_not_found', merchantCopy.errors.merchant_not_found],
  ['merchant_archived', merchantCopy.errors.merchant_archived],
  ['merchant_expense_required', merchantCopy.errors.merchant_expense_required],
  ['merchant_limit', merchantCopy.errors.merchant_limit],
  ['merchant_conflict', merchantCopy.errors.merchant_conflict],
  ['ledger_not_empty', 'Bootstrap requires an empty ledger.'],
  [
    'import_opening_limit',
    'The adjusted starting balance is too large. Review these payments with the balance option turned off.',
  ],
  ['plan_changed', 'The plan changed after review. Review and approve the updated plan.'],
  ['busy', 'The vault runtime is handling another request. Retry shortly.'],
  ['rate_limited', 'The server request limit was reached. Retry in a minute.'],
  ['rotation_pending', 'Vault rotation is in progress. Retry when it finishes.'],
  ['sync_conflict', 'The vault changed during sync. Review the current ledger before retrying.'],
  [
    'sync_batch_discarded',
    'A group of changes could not sync and was discarded. Review your synced data before trying again.',
  ],
  ['sync_batch_unknown', 'We couldn’t confirm whether your changes synced. Check your data before trying again.'],
  [
    'sync_batch_pending',
    'We couldn’t confirm whether your changes synced. Review your synced data before using nive discard-pending-batch or nive household discard-pending-batch.',
  ],
  ['sync_push_deferred', 'This device couldn’t sync your changes. It will retry any changes that are still pending.'],
  ['sync_cleanup_pending', 'A saved change is still clearing old data. Sync this space before saving another change.'],
  ['sync_notices_full', 'Review the pending sync notices, then try again.'],
  ['account_duplicate', 'This accountId is already in use. Choose a new UUID.'],
  ['movement_conflict', 'This movementId is already in use. Choose a new UUID.'],
  ['account_archived', 'This operation requires an active account.'],
  ['account_debt', 'Choose an account without a debt profile.'],
  ['account_missing', 'Invalid accountId. List accounts and use an existing account ID.'],
  ['account_currency_mismatch', 'Invalid accountId. Choose an account with the original currency.'],
  ['transfer_invalid', 'Invalid destinationId. Choose a different account with the source currency.'],
  ['savings_account_required', 'Choose an active savings or investment account.'],
  ['savings_profile_in_use', 'Keep a savings or investment profile on an account with valuations or goals.'],
  [
    'debt_profile_in_use',
    'Cancel the approved debt plan or replace it with one that leaves out this account. Try again when the change takes effect.',
  ],
  ['valuation_stale', 'The value for this date needs a fresh review. Prepare and approve a new valuation plan.'],
  ['goal_currency_mismatch', 'Use the destination account currency for the goal.'],
  ['goal_date_invalid', 'Choose a target date on or after the start date.'],
  ['goal_duplicate', 'This goalId is already in use. Choose a new UUID.'],
  ['goal_transfer_invalid', 'Choose a goal for one of the transfer accounts in the transfer currency.'],
  ['movement_missing', 'Invalid movementId. List transactions and use an existing movement ID.'],
  ['movement_voided', 'The movement is void. Choose an active movement.'],
  ['household_withdrawal_invalid', 'Choose an income transaction without a Household link.'],
  [
    'request_conflict',
    'This requestId was used for a different write. Retry with the original payload or use a new UUID.',
  ],
  ['terminal_required', 'Approval requires an interactive terminal.'],
  ['invalid_plan', 'Enter a readable plan file containing valid JSON.'],
  ['plan_export_failed', 'Could not create the plan file. Choose an unused writable path.'],
  ['plan_cleanup_failed', 'The plan was applied. Remove the exported plaintext file.'],
  [
    'import_conflict',
    'This requestId was used for a different import plan. Retry with the original approved plan or use a new UUID.',
  ],
  ['import_plan_invalid', 'Prepare a fresh import plan from the original batch.'],
  [
    'cfdi_payment_selection_invalid',
    'Select the matching invoices and keep selected payments within each invoice balance.',
  ],
  ['import_decision_required', 'Choose an action for every row that requires review.'],
  ['import_decision_invalid', 'Choose one of the actions shown for each row.'],
  [
    'import_target_claimed',
    'Choose a different action. Use one link per movement, or one per statement side for a transfer.',
  ],
  ['import_source_conflict', 'Include each original file position only once in the batch.'],
  ['duplicate_reference', 'Choose at most one post or link for each repeated reference.'],
  ['match_invalid', 'The selected match is unavailable. Prepare a fresh plan and review the eligible targets.'],
  ['currency_mismatch', 'The import row currency must match its destination account.'],
  ['account_conflict', 'Use one import group per destination account.'],
  ['budget_basis_invalid', 'Use unique prior basis months with observed expenses in the budget category.'],
  ['budget_period_conflict', 'Use the existing period kind for this account and category.'],
  ['carryover_stale', 'Budget or spending data changed. Request and review a new carryover proposal.'],
  ['debt_plan_start', 'Choose a start month after the current month.'],
  ['debts_empty', 'No active debts with a balance are available in this currency.'],
  ['payment_reminders_unavailable', remindersOffMessage],
  ['payment_reminder_past', 'Choose a date and time in the future.'],
  ['payment_reminder_limit', 'Remove another reminder before adding this one.'],
  ['payment_reminder_missing', 'This debt has no saved reminder. List your reminders and try again.'],
  [
    'payment_reminder_ineligible',
    'Choose an active Personal debt with an eligible ID. Some older debt IDs cannot use reminders.',
  ],
  [
    'payment_reminders_server_upgrade',
    'This server version does not support runtime payment reminders. Manage reminders in the web app.',
  ],
  ['payment_reminders_agent_upgrade', 'Restart your local Nive runtime, then run nive unlock.'],
  ['payment_reminders_write_access', 'Use a runtime with write access to your Personal vault.'],
  ['debt_plan_stale', 'The debt plan inputs changed or its start month arrived. Request and review a new proposal.'],
  ['debt_plan_missing', 'There is no approved debt plan to cancel from that month onward.'],
  ['ledger_block_limit', 'This transaction and its saved history would exceed the storage limit.'],
  ['ledger_quota_exceeded', 'This change would exceed the storage limit for your accounts and saved plans.'],
  [
    'sync_write_quota_exceeded',
    'You’ve reached your storage limit. To discard the pending change, run nive discard-pending-batch or nive household discard-pending-batch.',
  ],
  ['goal_contribution_start', 'Choose a start month after the current month.'],
  [
    'goal_contribution_unaffordable',
    'Choose a monthly floor within the available residual and unfunded goal balances.',
  ],
  [
    'goal_contribution_stale',
    'The contribution inputs changed or its start month arrived. Request and review a new proposal.',
  ],
  ['shopping_list_duplicate', 'This listId is already in use. Choose a new UUID.'],
  ['shopping_list_missing', 'Invalid listId. List shopping lists and use an existing list ID.'],
  ['shopping_list_archived', 'The shopping list is archived. Choose an active list.'],
  ['shopping_list_limit', `The vault can hold up to ${maxShoppingLists} shopping lists, including archived lists.`],
  ['shopping_item_duplicate', 'This itemId is already in use in the list. Choose a new UUID.'],
  ['shopping_item_limit', `A shopping list can hold up to ${maxShoppingItems} items, including purchased items.`],
  ['shopping_item_missing', 'Invalid itemId. Use an item from the selected shopping list.'],
  ['shopping_item_purchased', 'The item already belongs to a recorded purchase. Select pending items.'],
]);

export const householdOperationErrors = new Map([
  ['household_invite_admin_required', 'Ask a Household owner or co-admin to manage invitations.'],
  [
    'household_invites_server_upgrade',
    'This server does not support Household invitations from the runtime yet. Use the Nive app.',
  ],
  ['household_invite_unavailable', 'This invitation is no longer available. List pending invitations again.'],
  ['household_invite_quota', 'This Household has 32 pending invitations. Cancel one before creating another.'],
  [
    'household_invite_change_unknown',
    'We couldn’t confirm the invitation change. Check pending invitations in the Nive app before trying again.',
  ],
  [
    'household_history_unshareable',
    'This Household’s data can’t be shared with a new member. Open the Nive app to review it.',
  ],
  ['household_history_limit', 'This Household has reached its history limit for new members.'],
  ['email_invalid', 'Enter a valid email address.'],
  ['household_storage_limit', 'This change would exceed your Household storage limit.'],
  ['household_locked', 'Household vault locked. Run nive household unlock in a terminal.'],
  ['household_not_enrolled', 'Link this Household with nive household link before sharing.'],
  ['household_share_locked', 'Unlock both vaults and run the same share command again.'],
  [
    'household_copy_unavailable',
    'Choose active Personal expenses that have not been shared. Expenses with items can only be shared as expenses.',
  ],
  ['household_copy_currency', 'Choose Personal expenses in the Household currency.'],
  [
    'household_copy_already_shared',
    'A selected transaction already has a Household link. Check nive tx list before sharing again.',
  ],
  ['household_copy_pending', 'Finish sharing with the Household and entry kind already reserved for this transaction.'],
  ['household_copy_kind', 'The reserved Household ID is in use by a different kind of entry.'],
  ['household_import_scope', 'Choose the Household scope specified in the import file.'],
  ['household_read_only', 'Update Nive to save changes to your Household.'],
  ['household_ledger_missing', 'Start the Household ledger in the web app or run nive household profile create.'],
  [
    'household_profile_exists',
    'This Household already has a profile. To change your name, run nive household profile rename.',
  ],
  ['household_owner_required', 'Only the Household owner can create the profile or change the owner name.'],
  ['household_purchase_limit', 'Delete an old purchase to make room.'],
  ['household_purchase_items_limit', 'Delete an old purchase to make room for more items.'],
  ['household_purchase_unavailable', 'Choose an open Household purchase.'],
  ['household_purchase_item_unavailable', 'This item is no longer on the purchase.'],
  ['household_purchase_item_conflict', 'This purchase item ID is already in use with different values.'],
  ['household_purchase_repeat_period', 'Choose a date in another half-month.'],
  ['expense_items_kind', 'Items can only be saved on expenses.'],
  ['expense_items_total', 'Enter an amount that covers the expense items.'],
  ['household_account_conflict', 'Choose either a Household account or an account label.'],
  [
    'household_accounts_disabled',
    'Adding the first Household account is unavailable. Try again when your server enables Household accounts.',
  ],
  ['household_account_id_conflict', 'This Household account ID is already in use with different values.'],
  ['household_account_duplicate', 'Choose a name that another active Household account does not use.'],
  ['household_account_limit', `This Household already has the limit of ${maxHouseholdAccounts} accounts.`],
  ['household_account_recurring', 'Active recurring expenses must use an available Household account.'],
  ['household_account_unavailable', 'Choose an available Household account.'],
  ['household_account_before_opening', 'The account opening date must be on or before every linked entry date.'],
  ['household_transfer_same_account', 'Choose two different Household accounts.'],
  ['household_entry_unavailable', 'This Household entry is missing, voided or inactive.'],
  ['household_entry_conflict', 'This Household entry ID is already in use.'],
  ['household_participant_unavailable', 'Choose an active Household participant from the month view.'],
  ['household_recurring_posted', 'This recurring expense has already been recorded.'],
  ['household_recurring_id_conflict', 'This recurring expense ID is already in use with different values.'],
  ['household_recurring_month', 'Choose a date in the original month for this recurring expense.'],
]);

const householdErrors = new Map([
  ...householdOperationErrors,
  ['household_import_file', `Choose a readable UTF-8 JSON file up to ${householdImportByteLimit / 1024 ** 2} MiB.`],
  [
    'household_import_format',
    `Enter a Household scope ID and an array of 1 to ${householdBlockEntryLimit.toLocaleString('en-US')} rows.`,
  ],
  [
    'household_import_locked',
    'Your Household vault locked during review, so unlock it and run the same command again.',
  ],
  ['household_ledger_unreadable', 'The Household ledger could not be verified.'],
  ['household_scope_required', 'Several Household vaults match. Specify a Household scope ID.'],
  ['household_missing', 'Choose a Household you belong to.'],
  ['device_approval_required', 'This device needs Household approval. Check its membership in the web app.'],
  ['vault_relink_required', vaultRelinkMessage],
  ['locked', 'Household vault locked. Run nive household unlock in a terminal.'],
  ['not_enrolled', 'Run nive household link in a terminal first.'],
  ['revoked', 'This runtime no longer has access to the Household vault.'],
]);

const householdImportIssueMessages = {
  invalid_row: 'Check the entry kind, currency and fields.',
  currency_mismatch: 'Use the Household currency.',
  participant_unavailable: 'Use an active Household participant ID.',
  entry_conflict: 'This UUID already identifies a different entry.',
};

export function householdFailure(error: unknown, locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  if (error instanceof HouseholdImportRowsError) {
    return {
      error: error.message,
      issues: error.issues,
      message: [
        'Fix these rows and run the import again.',
        ...error.issues.map(({ row, reason }) => `Row ${row}. ${householdImportIssueMessages[reason]}`),
      ].join('\n'),
    };
  }

  if (error instanceof HouseholdCapacityError) {
    return { error: error.code, capacity: error.capacity, message: householdCapacityErrorMessage(error, locale) };
  }

  const code = error instanceof Error ? error.message : '';

  if (code === 'household_storage_limit' && /^es(?:-|$)/i.test(locale)) {
    return { error: code, message: 'Este cambio superaría el límite de almacenamiento de tu Hogar.' };
  }

  if (code === 'household_read_only' && /^es(?:-|$)/i.test(locale)) {
    return { error: code, message: 'Actualiza Nive para guardar cambios en el Hogar.' };
  }

  const message = householdErrors.get(code);

  return message ? { error: code, message } : financeFailure(error);
}

export function householdShareFailure(error: unknown) {
  if (error instanceof Error && ['locked', 'not_enrolled', 'revoked'].includes(error.message)) {
    return financeFailure(error);
  }

  return householdFailure(error);
}

export class InvalidFinanceInput extends Error {
  constructor(readonly field: string) {
    super('invalid_input');
  }
}

export function financeInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);

  if (!result.success) {
    const [issue] = result.error.issues;

    if (issue?.message === expenseItemsTotalError) {
      throw new Error(expenseItemsTotalError);
    }

    // A record key rejected by Zod can appear in the issue path.
    const field = issue?.code === 'invalid_key' ? 'input' : issue?.path.join('.') || 'input';

    throw new InvalidFinanceInput(field);
  }

  return result.data;
}

export function financeFailure(error: unknown) {
  if (error instanceof InvalidFinanceInput) {
    return { error: 'invalid_input', field: error.field, message: `Invalid input for ${error.field}.` };
  }

  const code = error instanceof Error ? error.message : '';
  const message = financeErrors.get(code);

  return message
    ? { error: code, message }
    : {
        error: 'unavailable',
        message: 'Nive could not complete the request. Check the connection and runtime directory.',
      };
}

export function itemJson(value: string | undefined): unknown {
  if (value === undefined) {
    return undefined;
  }

  try {
    return JSON.parse(value);
  } catch {
    throw new InvalidFinanceInput('items');
  }
}

export function comparisonRulesJson(value: string | undefined): unknown {
  if (value === undefined) {
    return undefined;
  }

  if (value.length <= 16_384) {
    try {
      return JSON.parse(value);
    } catch {
      throw new InvalidFinanceInput('rules');
    }
  }

  throw new InvalidFinanceInput('rules');
}

export function historyMonths(raw: string | undefined): number | undefined {
  if (raw !== undefined && !/^([1-9]|1[0-2])$/.test(raw)) {
    throw new InvalidFinanceInput('months');
  }

  return raw === undefined ? undefined : Number(raw);
}

export function stringOption(values: Record<string, unknown>) {
  return (key: string): string | undefined => {
    const value = values[key];

    return typeof value === 'string' ? value : undefined;
  };
}
