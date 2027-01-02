import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { VaultError } from '@visomi-stack/shared-db';
import { z } from 'zod';

import type { McpRequest } from './bootstrap-mcp';
import { financeFailure, InvalidFinanceInput } from './finance-errors';
import { localVaultLockState, pendingBatchReply } from './vault-protocol';
import { callVault, type ReportBatch } from './vault-socket';
import { vaultSpaceStatusFields } from './vault-space-status';
import { FileVaultStorage, pinWrappingSchema } from './vault-storage';

const noInput = z.strictObject({});
const tools = new Map(
  Object.entries({
    nive_vault_status: {
      kind: 'vault-status',
      description:
        'Check Personal vault status and PIN protection. While unlocked, see account, transaction, and budget counts and space usage when available.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    nive_lock_vault: {
      kind: 'lock',
      description: 'Lock the Personal vault on this computer. To unlock it, run nive unlock in your terminal.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    nive_discard_pending_changes: {
      kind: 'discard-pending-batch',
      description:
        'Discard a pending Personal write after approval. If it has a kept copy, use nive_list_unsaved_changes and nive_discard_change to review and discard it.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
  } as const),
);

export const vaultToolDefinitions = [...tools].map(([name, { description, annotations }]) => ({
  name,
  description,
  inputSchema: z.toJSONSchema(noInput, { io: 'input' }),
  annotations: { ...annotations, openWorldHint: false },
}));
export const isVaultTool = (name: string) => tools.has(name);

type ApprovalClient = Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>;

const lockReply = z.object({ status: z.literal('locked') });
const vaultStatus = z.discriminatedUnion('status', [
  lockReply.extend({ pinWrapping: pinWrappingSchema.optional() }),
  z.object({ status: z.enum(['revoked', 'not_enrolled']) }),
  z.object({
    status: z.literal('unlocked'),
    pinWrapping: pinWrappingSchema.optional(),
    accounts: z.number().int().nonnegative(),
    transactions: z.number().int().nonnegative(),
    budgets: z.number().int().nonnegative(),
    ...vaultSpaceStatusFields,
  }),
]);

const discardMessages = new Map([
  ['pending_batch_saved', 'Your pending changes were already saved.'],
  ['pending_batch_discarded', 'Pending changes discarded from this computer.'],
  [
    'pending_batch_changed',
    'Nothing was discarded because the change you reviewed is no longer pending. Review your pending changes again.',
  ],
]);

export async function runVaultTool(
  name: string,
  input: unknown,
  client: ApprovalClient,
  directory: string,
  request: McpRequest,
) {
  const tool = tools.get(name);

  if (!tool) {
    return { error: 'invalid' };
  }

  if (!noInput.safeParse(input ?? {}).success) {
    return { error: 'invalid_input' };
  }

  const { signal } = request;

  try {
    signal.throwIfAborted();

    const operation =
      tool.kind === 'discard-pending-batch'
        ? discardPendingChanges(client, directory, request)
        : readOrLockVault(directory, tool.kind, signal, request.reportBatch);
    const result = await operation;

    return result;
  } catch (error) {
    if (signal.aborted) {
      return { status: 'cancelled' };
    }

    if (error instanceof InvalidFinanceInput) {
      if (tool.kind === 'discard-pending-batch') {
        return {
          error: 'approval_unavailable',
          message: 'Nothing was discarded. Restart the Nive agent and try again.',
        };
      }

      return { error: 'invalid_input' };
    }

    return financeFailure(error);
  }
}

async function readOrLockVault(
  directory: string,
  kind: 'lock' | 'vault-status',
  signal: AbortSignal,
  reportBatch?: ReportBatch,
) {
  try {
    const options = [signal, undefined, reportBatch] as const;

    if (kind === 'lock') {
      const result = await callVault(directory, { kind }, ...options);

      return lockReply.parse(result);
    }

    const result = await callVault(directory, { kind, space: 'include' }, ...options).catch((error: unknown) => {
      // An agent predating space usage accepts the original status command.
      if (error instanceof InvalidFinanceInput && ['input', 'space'].includes(error.field)) {
        return callVault(directory, { kind }, ...options);
      }

      throw error;
    });

    return vaultStatus.parse(result);
  } catch (error) {
    // The socket client uses a VaultError for an absent agent. Agent replies use plain Errors.
    if (!(error instanceof VaultError) || error.code !== 'locked') {
      throw error;
    }
  }

  signal.throwIfAborted();

  if (kind === 'lock') {
    return { status: 'locked' };
  }

  const storage = await FileVaultStorage.open(directory);
  const status = localVaultLockState(storage);

  signal.throwIfAborted();

  return status === 'locked' ? { status, pinWrapping: storage.pinWrapping } : { status };
}

async function discardPendingChanges(
  client: ApprovalClient,
  directory: string,
  { requestId, signal, reportBatch }: McpRequest,
) {
  const pending = await callVault(directory, { kind: 'pending-batch-status' }, signal, undefined, reportBatch);

  signal.throwIfAborted();

  if (pending.status === 'no_pending_batch') {
    return { status: pending.status, message: 'No pending changes.' };
  }

  if (pending.status === 'kept_change_pending') {
    return {
      status: pending.status,
      message: 'Review kept changes with nive_list_unsaved_changes before using nive_discard_change.',
    };
  }

  const { operationId } = pendingBatchReply.parse(pending);

  if (!client.getClientCapabilities()?.elicitation?.form) {
    return { status: 'approval_required', command: 'nive discard-pending-batch' };
  }

  const answer = await client
    .elicitInput(
      {
        mode: 'form',
        message:
          'Discard pending Personal changes? Changes waiting to sync on this computer will be lost. Changes already saved will stay.',
        requestedSchema: { type: 'object', properties: {} },
      },
      { relatedRequestId: requestId, signal, timeout: 5 * 60_000 },
    )
    .catch(() => undefined);

  signal.throwIfAborted();

  if (!answer) {
    return { error: 'approval_unavailable' };
  }

  if (answer.action !== 'accept') {
    return { status: answer.action };
  }

  const { status } = await callVault(
    directory,
    { kind: 'discard-pending-batch', expectedOperationId: operationId },
    signal,
    undefined,
    reportBatch,
  );
  const message = discardMessages.get(status);

  if (!message) {
    throw new Error('unavailable');
  }

  return { status, message };
}
