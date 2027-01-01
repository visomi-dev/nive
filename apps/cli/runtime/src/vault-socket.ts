import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';

import { HouseholdCapacityError } from '@nive/household';
import { VaultError } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { financeErrors, financeInput, householdOperationErrors, InvalidFinanceInput } from './finance-errors';
import { isFinanceCommand, type financeReply } from './finance-protocol';
import { HouseholdImportRowsError, householdScopeSelection, type householdReply } from './household-protocol';
import type { PaymentReminderCommand, PaymentReminderReply } from './payment-reminder-protocol';
import { AccountHttpError } from './account-client';
import { AccountCredentials } from './account-credential';
import { VaultAgent } from './vault-agent';
import {
  clearActionPin,
  decodeVaultReply,
  decodeVaultRequest,
  householdActions,
  householdCapacityFailureReply,
  isHouseholdLedgerCommand,
  legacyVaultReply,
  localVaultLockState,
  reportsPersonalRevocation,
  requireShoppingComparisonReply,
  revokedVaultReply,
  shoppingComparisonFrame,
  type Notice,
  type VaultCommand,
  type vaultStatusReply,
} from './vault-protocol';
import { authenticateServer } from './ipc-handshake';
import { ensureIpcIdentity, readIpcIdentity, rotateIpcIdentity, type IpcIdentity } from './ipc-identity';
import { connectAgent, frames, listen, listenForAgent, send, sendMessage, socketPath } from './ipc-transport';
import type { RuntimeKeychain } from './vault-keychain';
import { readAfterNotice, waitForApproval, type OnNotice } from './vault-review';
import { VaultHttp, VaultHttpError } from './vault-http';
import { acknowledgeBatchNotices } from './vault-notice-acknowledgment';
import type { BatchNotice } from './vault-outbox';
import { FileVaultStorage, localHouseholdScope } from './vault-storage';

export { agentAvailable, socketPath } from './ipc-transport';

export class ReportedBatchNotice extends Error {}

const householdCommand = householdScopeSelection.extend({
  kind: z.literal('household'),
  command: z.discriminatedUnion('kind', householdActions),
});

export type HouseholdCommand = z.input<typeof householdCommand>;

type SocketCommand = VaultCommand | HouseholdCommand | { kind: 'lock-all' | 'rotate-ipc' };
const lockAll = z.strictObject({ kind: z.literal('lock-all') });
const rotateIpc = z.strictObject({ kind: z.literal('rotate-ipc') });
// The 0.3.0 agent rejects the Household capacity extension before dispatch.
const householdFrameRejected = z.strictObject({ error: z.literal('invalid_input'), field: z.literal('kind') });

const confirmation = z.strictObject({ saved: z.literal(true) });
const defaultConnectionIdleMs = 6 * 60_000;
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

export type ReportBatch = (
  notices: readonly BatchNotice[],
  acknowledge: (ids: readonly string[], signal?: AbortSignal) => Promise<void>,
) => Promise<void>;

async function unavailableVault(directory: string, command: SocketCommand): Promise<z.infer<typeof vaultStatusReply>> {
  if (command.kind === 'household') {
    await AccountCredentials.open(directory);

    const scope = await localHouseholdScope(directory, command.scopeId);
    const storage = await (scope ? FileVaultStorage.open(directory, scope) : undefined);
    const status = localVaultLockState(storage);

    if (command.command.kind === 'vault-status') {
      return { status };
    }

    throw new Error(status);
  }

  if (reportsPersonalRevocation(command.kind)) {
    const storage = await FileVaultStorage.open(directory);

    if (command.kind === 'vault-status' || storage.revoked) {
      return command.kind === 'vault-status'
        ? { status: localVaultLockState(storage) }
        : revokedVaultReply(command.kind);
    }

    if (isFinanceCommand(command.kind) || command.kind === 'payment-reminders') {
      const credentials = await AccountCredentials.open(directory);
      const signedIn = await credentials.read();

      if (!signedIn) {
        throw new Error('login_required');
      }

      if (!storage.enrollment) {
        throw new Error('not_enrolled');
      }
    }
  }

  throw new VaultError('locked');
}

type VaultCallTail = [signal: AbortSignal, onNotice?: OnNotice, reportBatch?: ReportBatch];
export function callVault(
  directory: string,
  command: HouseholdCommand,
  ...options: VaultCallTail
): Promise<z.infer<typeof householdReply | typeof vaultStatusReply>>;
export function callVault(
  directory: string,
  command: PaymentReminderCommand,
  ...options: VaultCallTail
): Promise<PaymentReminderReply | z.infer<typeof vaultStatusReply>>;
export function callVault(
  directory: string,
  command: Exclude<SocketCommand, HouseholdCommand | PaymentReminderCommand>,
  ...options: VaultCallTail
): Promise<z.infer<typeof financeReply | typeof vaultStatusReply>>;

export async function callVault(
  directory: string,
  command: SocketCommand,
  signal: AbortSignal,
  onNotice?: OnNotice,
  reportBatch?: ReportBatch,
) {
  try {
    const comparisonFrame = shoppingComparisonFrame(command);

    if (comparisonFrame) {
      const reply = await requireShoppingComparisonReply(
        requestVault(directory, command, signal, undefined, { frame: comparisonFrame }),
      );

      return reply;
    }

    const capacity = command.kind === 'household' && isHouseholdLedgerCommand(command.command);

    if (capacity || command.kind === 'share-household') {
      const frame = { acceptBatchNotices: true, acceptHouseholdCapacity: true, command };
      const options = { frame, reportBatch, retryHouseholdFrame: true as const };
      const result = await requestVault(directory, command, signal, onNotice, options);

      if (result) {
        return result;
      }
    }

    const frame = capacity || reportBatch ? { acceptBatchNotices: true, command } : command;
    const result = await requestVault(directory, command, signal, onNotice, { frame, reportBatch });

    if (!result) {
      throw new Error('unavailable');
    }

    return result;
  } finally {
    clearActionPin(command.kind === 'household' ? command.command : command);
  }
}

async function requestVault(
  directory: string,
  command: SocketCommand,
  signal: AbortSignal,
  onNotice: OnNotice | undefined,
  {
    frame: request,
    reportBatch,
    retryHouseholdFrame,
  }: {
    frame: unknown;
    reportBatch?: ReportBatch;
    retryHouseholdFrame?: true;
  },
) {
  const socket = await connectAgent(directory, signal);

  if (!socket) {
    return unavailableVault(directory, command);
  }

  let reportedNotices: readonly BatchNotice[] = [];
  const iterator = frames(socket);

  try {
    await sendMessage(socket, request);

    clearActionPin(command.kind === 'household' ? command.command : command);

    let frame = await iterator.next();

    if (retryHouseholdFrame && !frame.done && householdFrameRejected.safeParse(frame.value).success) {
      return undefined;
    }

    while (!frame.done) {
      signal.throwIfAborted();

      const result = decodeVaultReply(frame.value);

      if ('batchNotices' in result) {
        await reportBatch?.(result.batchNotices, (ids, lifetime = signal) =>
          acknowledgeBatchNotices(directory, ids, lifetime, command.kind === 'household' ? command : undefined),
        );

        reportedNotices = reportBatch ? result.batchNotices : [];
        const next = await iterator.next();

        frame = next;

        continue;
      }

      if ('status' in result) {
        return result;
      }

      const next = await readAfterNotice(socket, iterator, result.notice, signal, onNotice);

      if (!next) {
        return { status: 'declined' };
      }

      frame = next;
    }

    throw new Error('unavailable');
  } catch (error) {
    if (error instanceof Error && reportedNotices.some(({ code }) => code === error.message)) {
      throw new ReportedBatchNotice(error.message);
    }

    throw error;
  } finally {
    socket.destroy();

    await iterator.return(undefined);
  }
}

async function handle(socket: Socket, invoke: VaultAgent['invoke'], connectionIdleMs: number) {
  const controller = new AbortController();
  const iterator = frames(socket);
  const abort = () => socket.destroy();
  let notices: readonly BatchNotice[] = [];
  let response: object | undefined;
  let acceptHouseholdCapacity = false;

  socket.on('error', () => controller.abort());
  socket.once('close', () => controller.abort());

  try {
    const first = await iterator.next();

    if (first.done) {
      return;
    }

    const { command, batchNotices, householdCapacity } = decodeVaultRequest(first.value);

    acceptHouseholdCapacity = householdCapacity;

    const result = await invoke(
      command,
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
        onBatchNotices: batchNotices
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

export async function startVaultSocket(
  directory: string,
  origin: string,
  keychain?: RuntimeKeychain,
  connectionIdleMs = defaultConnectionIdleMs,
) {
  const credentials = await AccountCredentials.open(directory);
  const canonicalDirectory = await realpath(directory);
  const unixPath = socketPath(canonicalDirectory);
  // Linux abstract sockets act as an OS-released startup lock, so stale pathname cleanup is serialized.
  const guard = createServer((socket) => socket.destroy());

  if (process.platform === 'linux') {
    const identity = createHash('sha256').update(unixPath).digest('hex');

    await listen(guard, `\0nive-${process.getuid?.()}-${identity}`);
  }

  let personal: VaultAgent | undefined;
  const households = new Map<string, Promise<VaultAgent>>();
  let operations = new AbortController();
  const lockVaults = async () => {
    operations.abort();
    operations = new AbortController();
    personal?.lock();

    await Promise.allSettled(
      [...households.values()].map(async (opening) => {
        const agent = await opening;

        agent.lock();
      }),
    );
  };
  const householdAgent = (scopeId: string) => {
    let opening = households.get(scopeId);

    if (!opening) {
      opening = FileVaultStorage.open(canonicalDirectory, scopeId).then(
        (storage) => new VaultAgent(credentials, origin, storage, true, keychain),
        (error: unknown) => {
          households.delete(scopeId);

          throw error;
        },
      );
      households.set(scopeId, opening);
    }

    return opening;
  };
  const invoke: VaultAgent['invoke'] = async (input, notify, confirm, signal, options) => {
    if (lockAll.safeParse(input).success) {
      await lockVaults();

      return { status: 'locked' };
    }

    const lifetime = AbortSignal.any([signal, operations.signal]);

    if (!input || typeof input !== 'object' || !('kind' in input) || input.kind !== 'household') {
      return personal!.invoke(input, notify, confirm, lifetime, { ...options, householdAgent });
    }

    const { command, scopeId: requested } = financeInput(householdCommand, input);
    const target = await (command.kind === 'join'
      ? VaultHttp.householdForJoin(credentials, origin, lifetime, requested, householdAgent)
      : undefined);
    const scopeId = await (target?.scopeId ?? localHouseholdScope(canonicalDirectory, requested));

    if (!scopeId) {
      if (command.kind === 'lock' || command.kind === 'vault-status') {
        return { status: command.kind === 'lock' ? 'locked' : 'not_enrolled' };
      }

      throw new Error('not_enrolled');
    }

    const agent = await householdAgent(scopeId);

    lifetime.throwIfAborted();

    return agent.invoke(command, notify, confirm, lifetime, { ...options, target });
  };
  let identity: IpcIdentity | undefined;
  let ready = false;
  let retiring = false;
  let closed = false;
  const clients = new Map<Socket, Promise<void>>();
  const retire = async (socket: Socket) => {
    retiring = true;

    try {
      const pending: Promise<void>[] = [];

      for (const [client, work] of clients) {
        if (client !== socket) {
          pending.push(work);
          client.destroy();
        }
      }

      await lockVaults();

      await Promise.allSettled(pending);

      // A watcher may already be finishing a local write when its signal is aborted.
      const agents = await Promise.allSettled([personal, ...households.values()]);

      await Promise.allSettled(
        agents.map((agent) => agent.status === 'fulfilled' && agent.value?.waitForReconciliation()),
      );

      // Publish the new identity while this instance still holds the old endpoint.
      await rotateIpcIdentity(canonicalDirectory);

      return { status: 'locked' };
    } finally {
      if (socket.destroyed) {
        close();
      } else {
        socket.once('close', close);
      }
    }
  };
  const server = createServer((socket) => {
    socket.on('error', () => undefined);

    if (!ready || retiring) {
      socket.destroy();

      return;
    }

    socket.setTimeout(connectionIdleMs, () => socket.destroy());

    const handling = authenticateServer(socket, identity!.secret)
      .then(async () => {
        await handle(
          socket,
          (input, notify, confirm, signal, options) => {
            if (retiring) {
              return Promise.reject(new Error('busy'));
            }

            if (rotateIpc.safeParse(input).success) {
              return retire(socket);
            }

            return invoke(input, notify, confirm, signal, options);
          },
          connectionIdleMs,
        );
      })
      .catch(() => {
        socket.destroy();
      })
      .finally(() => {
        clients.delete(socket);
      });

    clients.set(socket, handling);
  });
  const close = () => {
    if (closed) {
      return;
    }

    closed = true;
    ready = false;

    void lockVaults();
    for (const socket of clients.keys()) {
      socket.destroy();
    }
    identity?.secret.fill(0);
    server.close();
    guard.close();
  };

  try {
    const opening = await ensureIpcIdentity(canonicalDirectory);

    identity = opening;

    await listenForAgent(server, unixPath, opening);

    const current = await readIpcIdentity(canonicalDirectory);
    const matches = current?.name === identity.name && current.secret.equals(identity.secret);

    current?.secret.fill(0);

    if (!matches) {
      throw new Error('agent_unavailable');
    }

    const storage = await FileVaultStorage.open(directory);

    personal = new VaultAgent(credentials, origin, storage, false, keychain);
    ready = true;

    return close;
  } catch (error) {
    close();

    throw error;
  }
}

export function approveReviewedPlan(notice: Notice, digest: string) {
  const isReview = 'approvalDigest' in notice;

  if (isReview && notice.approvalDigest !== digest) {
    throw new Error('plan_changed');
  }

  return isReview ? digest : undefined;
}

export type CallPersonalVault = (...args: Parameters<typeof callVault>) => ReturnType<typeof callVault>;
