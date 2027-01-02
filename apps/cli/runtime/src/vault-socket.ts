import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';

import { VaultError } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { financeInput } from './finance-errors';
import { isFinanceCommand, type financeReply } from './finance-protocol';
import { householdScopeSelection, type householdReply } from './household-protocol';
import type { PaymentReminderCommand, PaymentReminderReply } from './payment-reminder-protocol';
import { AccountCredentials } from './account-credential';
import { VaultAgent } from './vault-agent';
import {
  clearActionPin,
  decodeVaultReply,
  householdActions,
  isHouseholdLedgerCommand,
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
import { connectAgent, frames, listen, listenForAgent, sendMessage, socketPath } from './ipc-transport';
import type { RuntimeKeychain } from './vault-keychain';
import { readAfterNotice, type OnNotice } from './vault-review';
import { VaultHttp } from './vault-http';
import { acknowledgeBatchNotices } from './vault-notice-acknowledgment';
import type { ReportedNotice } from './vault-outbox';
import { handleVaultSocket } from './vault-socket-handler';
import { readChangeNoticeDetails } from './vault-change-notices';
import { VaultChanges } from './vault-changes';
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
const defaultConnectionIdleMs = 6 * 60_000;

export type ReportBatch = (
  notices: readonly ReportedNotice[],
  acknowledge: (ids: readonly string[], signal?: AbortSignal) => Promise<void>,
) => Promise<void>;

async function unavailableVault(directory: string, command: SocketCommand) {
  if (command.kind === 'changes-list') {
    const storage = await FileVaultStorage.open(directory);

    return new VaultChanges(storage).list();
  }

  if (command.kind === 'household') {
    await AccountCredentials.open(directory);

    const scope = await localHouseholdScope(directory, command.scopeId);
    const storage = await (scope ? FileVaultStorage.open(directory, scope) : undefined);

    if (command.command.kind === 'changes-list') {
      return storage ? new VaultChanges(storage).list() : { status: 'changes', changes: [] };
    }

    const status = localVaultLockState(storage);

    if (command.command.kind === 'vault-status') {
      return { status };
    }

    throw new Error(status);
  }

  if (reportsPersonalRevocation(command.kind)) {
    const storage = await FileVaultStorage.open(directory);

    if (storage.revoked) {
      return revokedVaultReply(command.kind);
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
        requestVault(directory, command, signal, undefined, { frame: comparisonFrame, reportBatch }),
      );

      return reply;
    }

    const capacity =
      (command.kind === 'household' && isHouseholdLedgerCommand(command.command)) || command.kind === 'share-household';

    if (capacity) {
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

  let reportedNotices: readonly ReportedNotice[] = [];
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
        const delivered = await reportReceivedNotices(directory, command, result.batchNotices, signal, reportBatch);

        reportedNotices = delivered;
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

async function reportReceivedNotices(
  directory: string,
  command: SocketCommand,
  pending: readonly ReportedNotice[],
  signal: AbortSignal,
  report?: ReportBatch,
) {
  if (!report) {
    return [];
  }

  const scope = command.kind === 'household' ? command : undefined;
  const notices = await readChangeNoticeDetails(directory, pending, signal, scope);

  await report(notices, (ids, lifetime = signal) => acknowledgeBatchNotices(directory, ids, lifetime, scope));

  return notices;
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
        await handleVaultSocket(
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
  if ('approvalDigest' in notice) {
    if (notice.approvalDigest !== digest) {
      throw new Error('plan_changed');
    }

    return digest;
  }

  return undefined;
}

export type CallPersonalVault = (...args: Parameters<typeof callVault>) => ReturnType<typeof callVault>;
