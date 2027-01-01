import type { Socket } from 'node:net';

import { HouseholdCapacityError } from '@nive/household';
import { VaultError } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { AccountHttpError } from './account-client';
import { financeErrors, householdOperationErrors, InvalidFinanceInput } from './finance-errors';
import { HouseholdImportRowsError } from './household-protocol';
import { frames, send, sendMessage } from './ipc-transport';
import type { VaultAgent } from './vault-agent';
import { VaultHttpError } from './vault-http';
import type { ReportedNotice } from './vault-outbox';
import { householdCapacityFailureReply, legacyVaultReply } from './vault-protocol';
import { waitForApproval } from './vault-review';

const batchNoticeRequest = z.strictObject({
  acceptBatchNotices: z.literal(true),
  acceptHouseholdCapacity: z.literal(true).optional(),
  command: z.unknown(),
});

const confirmation = z.strictObject({ saved: z.literal(true) });
const publicCodes = new Set([
  'account_mismatch',
  'busy',
  'cancelled',
  'init_resume',
  'keychain_unavailable',
  'household_missing',
  'household_scope_required',
  'household_ledger_unreadable',
  'invalid',
  'ledger_missing',
  'ledger_not_empty',
  'login_required',
  'not_enrolled',
  'plan_changed',
  'recovery_exists',
  'recovery_write_failed',
  'revoked',
  'rotation_pending',
  'sync_conflict',
  'unlock_existing',
  'vault_exists',
  'vault_missing',
]);

function safeError(error: unknown) {
  if (error instanceof VaultHttpError && error.code) {
    const code = vaultHttpCodes.get(error.code);

    if (code) {
      return code;
    }
  }

  if (error instanceof VaultHttpError || error instanceof AccountHttpError) {
    if (error.status === 401) {
      return 'login_required';
    }

    if (error.status === 429) {
      return 'rate_limited';
    }
  }

  if (error instanceof VaultError) {
    return error.code === 'unsupported-version' ? 'ledger_upgrade_required' : error.code;
  }

  if (
    error instanceof Error &&
    (publicCodes.has(error.message) || financeErrors.has(error.message) || householdOperationErrors.has(error.message))
  ) {
    return error.message;
  }

  return 'unavailable';
}

const vaultHttpCodes = new Map([
  ['household_history_limit', 'household_history_limit'],
  ['rotation_required', 'rotation_pending'],
  ['device_approval_required', 'device_approval_required'],
  ['device_state_conflict', 'sync_conflict'],
  ['sync_protocol_unsupported', 'ledger_upgrade_required'],
  ['policy_migration_required', 'ledger_upgrade_required'],
  ['vault_migration_retained', 'ledger_upgrade_required'],
]);

export async function handleVaultSocket(socket: Socket, invoke: VaultAgent['invoke'], connectionIdleMs: number) {
  const controller = new AbortController();
  const iterator = frames(socket);
  const abort = () => socket.destroy();
  let notices: readonly ReportedNotice[] = [];
  let response: object | undefined;
  let acceptHouseholdCapacity = false;

  socket.on('error', () => controller.abort());
  socket.once('close', () => controller.abort());

  try {
    const first = await iterator.next();

    if (first.done) {
      return;
    }

    const request = batchNoticeRequest.safeParse(first.value);

    acceptHouseholdCapacity = request.data?.acceptHouseholdCapacity === true;

    const result = await invoke(
      request.success ? request.data.command : first.value,
      (value) => send(socket, { notice: value }),
      async (signal, passphrase?: string) => {
        send(socket, { notice: { recoverySaved: true, passphrase } });
        signal.addEventListener('abort', abort, { once: true });

        try {
          signal.throwIfAborted();
          const frame = await iterator.next();

          if (frame.done || !confirmation.safeParse(frame.value).success) {
            throw new Error('cancelled');
          }

          signal.throwIfAborted();
        } finally {
          signal.removeEventListener('abort', abort);
        }
      },
      controller.signal,
      {
        onBatchNotices: request.success
          ? (value) => {
              notices = value;
            }
          : undefined,
        approve: (digest, signal, householdReview, financeReview) =>
          waitForApproval(
            socket,
            iterator,
            { approvalDigest: digest, householdReview, financeReview },
            {
              signal,
              connectionSignal: controller.signal,
              connectionIdleMs,
            },
          ),
      },
    );

    response = acceptHouseholdCapacity ? result : legacyVaultReply(result);
  } catch (error) {
    if (error instanceof HouseholdCapacityError) {
      response = householdCapacityFailureReply(error, acceptHouseholdCapacity);
    } else if (error instanceof HouseholdImportRowsError) {
      response = { error: error.message, issues: error.issues };
    } else if (error instanceof InvalidFinanceInput) {
      response = { error: 'invalid_input', field: error.field };
    } else {
      response = { error: safeError(error) };
    }
  } finally {
    if (notices.length) {
      send(socket, { batchNotices: notices });
    }

    if (response) {
      await sendMessage(socket, response).catch(() => socket.destroy());
    }

    socket.end();

    await iterator.return(undefined);
  }
}
