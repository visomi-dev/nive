import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { VaultError } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { financeErrors, financeInput, householdOperationErrors, InvalidFinanceInput } from './finance-errors';
import { isFinanceCommand, type financeReply } from './finance-protocol';
import { householdScopeSelection, type householdReply } from './household-protocol';
import { AccountHttpError } from './account-client';
import { AccountCredentials } from './account-credential';
import { VaultAgent } from './vault-agent';
import { householdActions, vaultReply, type Notice, type VaultCommand, type vaultStatusReply } from './vault-protocol';
import { authenticateServer } from './ipc-handshake';
import { ensureIpcIdentity, readIpcIdentity, rotateIpcIdentity, type IpcIdentity } from './ipc-identity';
import { connectAgent, frames, listen, listenForAgent, send, sendMessage, socketPath } from './ipc-transport';
import type { RuntimeKeychain } from './vault-keychain';
import { VaultHttp, VaultHttpError } from './vault-http';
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
const batchNoticeRequest = z.strictObject({ acceptBatchNotices: z.literal(true), command: z.unknown() });
// Runtime 0.1.1 rejects the envelope at the root kind discriminator, before dispatch.
const legacyRequestRejection = z.strictObject({ error: z.literal('invalid_input'), field: z.literal('kind') });
const noticeAcknowledgmentTimeoutMs = 1_000;

const confirmation = z.strictObject({ saved: z.literal(true) });
const approval = z.strictObject({ digest: z.hash('sha256') });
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
    return error.code;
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
]);

type OnNotice = (value: Notice) => Promise<boolean | string | void>;
export type ReportBatch = (
  notices: readonly BatchNotice[],
  acknowledge: (ids: readonly string[], signal?: AbortSignal) => Promise<void>,
) => Promise<void>;

async function unavailableVault(directory: string, command: SocketCommand): Promise<z.infer<typeof vaultStatusReply>> {
  if (command.kind === 'household') {
    await AccountCredentials.open(directory);

    const scope = await localHouseholdScope(directory, command.scopeId);
    const storage = await (scope ? FileVaultStorage.open(directory, scope) : undefined);
    const status = householdLockState(storage);

    if (command.command.kind === 'vault-status') {
      return { status };
    }

    throw new Error(status);
  }

  if (isFinanceCommand(command.kind)) {
    const storage = await FileVaultStorage.open(directory);
    const credentials = await AccountCredentials.open(directory);

    if (storage.revoked) {
      throw new Error('revoked');
    }

    const signedIn = await credentials.read();

    if (!signedIn) {
      throw new Error('login_required');
    }

    if (!storage.enrollment) {
      throw new Error('not_enrolled');
    }
  }

  throw new VaultError('locked');
}

function householdLockState(storage?: FileVaultStorage) {
  if (storage?.revoked) {
    return 'revoked';
  }

  return storage?.enrollment ? 'locked' : 'not_enrolled';
}

function decodeReply(frame: unknown) {
  const result = vaultReply.parse(frame);

  if ('error' in result) {
    if (result.error === 'invalid_input' && result.field) {
      throw new InvalidFinanceInput(result.field);
    }

    throw new Error(result.error);
  }

  return result;
}

async function answerNotice(socket: Duplex, notice: Notice, onNotice?: OnNotice) {
  const confirmed = await onNotice?.(notice);

  if ('approvalDigest' in notice) {
    if (typeof confirmed !== 'string') {
      return false;
    }

    send(socket, { digest: confirmed });
  }

  if ('recoverySaved' in notice) {
    if (!confirmed) {
      throw new Error('cancelled');
    }

    send(socket, { saved: true });
  }

  return true;
}

export function callVault(
  directory: string,
  command: HouseholdCommand,
  signal: AbortSignal,
  onNotice?: OnNotice,
  reportBatch?: ReportBatch,
): Promise<z.infer<typeof householdReply | typeof vaultStatusReply>>;
export function callVault(
  directory: string,
  command: Exclude<SocketCommand, HouseholdCommand>,
  signal: AbortSignal,
  onNotice?: OnNotice,
  reportBatch?: ReportBatch,
): Promise<z.infer<typeof financeReply | typeof vaultStatusReply>>;

export async function callVault(
  directory: string,
  command: SocketCommand,
  signal: AbortSignal,
  onNotice?: OnNotice,
  reportBatch?: ReportBatch,
) {
  try {
    const result = await requestVault(directory, command, signal, onNotice, reportBatch);

    if (result) {
      return result;
    }

    // The first connection has closed. The legacy request gets a fresh connection.
    const response = await requestVault(directory, command, signal, onNotice);

    if (!response) {
      throw new Error('unavailable');
    }

    return response;
  } finally {
    clearCommandPin(command);
  }
}

function clearCommandPin(command: SocketCommand) {
  const action = command.kind === 'household' ? command.command : command;

  if ('pin' in action) {
    action.pin = '';
  }
}

async function requestVault(
  directory: string,
  command: SocketCommand,
  signal: AbortSignal,
  onNotice?: OnNotice,
  reportBatch?: ReportBatch,
) {
  const socket = await connectAgent(directory, signal);

  if (!socket) {
    return unavailableVault(directory, command);
  }

  let reportedNotices: readonly BatchNotice[] = [];

  try {
    const iterator = frames(socket);

    await sendMessage(socket, reportBatch ? { acceptBatchNotices: true, command } : command);

    if (!reportBatch) {
      clearCommandPin(command);
    }

    let canRetry = reportBatch !== undefined;

    for await (const frame of iterator) {
      signal.throwIfAborted();

      if (canRetry && legacyRequestRejection.safeParse(frame).success) {
        return undefined;
      }

      canRetry = false;
      clearCommandPin(command);

      const result = decodeReply(frame);

      if ('batchNotices' in result) {
        await reportBatch?.(result.batchNotices, async (ids, lifetime = signal) => {
          const ack = { kind: 'acknowledge-batch-notices' as const, ids: [...ids] };
          const deadline = new AbortController();
          const timeout = setTimeout(() => deadline.abort(), noticeAcknowledgmentTimeoutMs);
          const ackSignal = AbortSignal.any([lifetime, deadline.signal]);

          try {
            const response = await (command.kind === 'household'
              ? callVault(directory, { ...command, command: ack }, ackSignal)
              : callVault(directory, ack, ackSignal));

            if (response.status !== 'acknowledged') {
              throw new Error('unavailable');
            }
          } finally {
            clearTimeout(timeout);
          }
        });

        reportedNotices = reportBatch ? result.batchNotices : [];

        continue;
      }

      if ('status' in result) {
        return result;
      }

      const proceed = await answerNotice(socket, result.notice, onNotice);

      if (!proceed) {
        return { status: 'declined' };
      }
    }

    throw new Error('unavailable');
  } catch (error) {
    if (error instanceof Error && reportedNotices.some(({ code }) => code === error.message)) {
      throw new ReportedBatchNotice(error.message);
    }

    throw error;
  } finally {
    socket.destroy();
  }
}

async function handle(socket: Socket, invoke: VaultAgent['invoke']) {
  const controller = new AbortController();
  const iterator = frames(socket);
  let notices: readonly BatchNotice[] = [];
  let response: object | undefined;

  socket.on('error', () => controller.abort());
  socket.once('close', () => controller.abort());

  try {
    const first = await iterator.next();

    if (first.done) {
      return;
    }

    const request = batchNoticeRequest.safeParse(first.value);

    const result = await invoke(
      request.success ? request.data.command : first.value,
      (value) => send(socket, { notice: value }),
      async (signal, passphrase?: string) => {
        const abort = () => socket.destroy();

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
        approve: async (digest, signal, review) => {
          const abort = () => socket.destroy();

          send(socket, { notice: { approvalDigest: digest, householdReview: review } });
          signal.addEventListener('abort', abort, { once: true });

          try {
            signal.throwIfAborted();
            const frame = await iterator.next();

            signal.throwIfAborted();

            return approval.safeParse(frame.value).data?.digest;
          } finally {
            signal.removeEventListener('abort', abort);
          }
        },
      },
    );

    response = result;
  } catch (error) {
    response =
      error instanceof InvalidFinanceInput
        ? { error: 'invalid_input', field: error.field }
        : { error: safeError(error) };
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

export async function startVaultSocket(directory: string, origin: string, keychain?: RuntimeKeychain) {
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
      return personal!.invoke(input, notify, confirm, lifetime, options);
    }

    const { command, scopeId: requested } = financeInput(householdCommand, input);
    const target = await (command.kind === 'join'
      ? VaultHttp.open(credentials, origin, lifetime).then((api) => api.household(lifetime, requested))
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

    socket.setTimeout(6 * 60_000, () => socket.destroy());

    const handling = authenticateServer(socket, identity!.secret)
      .then(async () => {
        await handle(socket, (input, notify, confirm, signal, options) => {
          if (retiring) {
            return Promise.reject(new Error('busy'));
          }

          if (rotateIpc.safeParse(input).success) {
            return retire(socket);
          }

          return invoke(input, notify, confirm, signal, options);
        });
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
  if ('approvalDigest' in notice) {
    if (notice.approvalDigest !== digest) {
      throw new Error('plan_changed');
    }

    return digest;
  }

  return undefined;
}

export type CallPersonalVault = (...args: Parameters<typeof callVault>) => ReturnType<typeof callVault>;
