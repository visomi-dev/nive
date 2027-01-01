import { setTimeout as delay } from 'node:timers/promises';

import {
  rosterSchema,
  SyncBatchRejected,
  syncBatchPushTimeoutMs,
  syncPushReceiptSchema,
  vaultProductHeader,
  vaultProductProtocol,
  vaultWorkspacePageSchema,
  vaultWorkspaceResponseSchema,
  VaultError,
  type KeyDomain,
  type SyncBatch,
  type VaultWorkspaceTarget,
} from '@visomi-stack/shared-db';
import { z } from 'zod';

import { AccountClient, AccountHttpError } from './account-client';
import type { AccountCredentials } from './account-credential';

const errorSchema = z.object({ error: z.string() });

export type Target = VaultWorkspaceTarget;
type Workspace = z.infer<typeof vaultWorkspacePageSchema>['items'][number];

export class VaultHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super('vault_request_failed');
  }
}

export class RetryablePushError extends Error {
  constructor(override readonly cause: unknown) {
    super('sync_push_deferred', { cause });
  }
}

export class VaultHttp {
  private constructor(
    private readonly account: AccountClient,
    readonly ownerId: string,
  ) {}

  static async open(credentials: AccountCredentials, origin: string, signal: AbortSignal) {
    const sessionFile = await credentials.read();
    const stored = sessionFile?.credential;

    if (stored?.origin !== origin) {
      throw new Error('login_required');
    }

    const account = new AccountClient(origin, stored.credential);
    const session = await account.session(signal).catch((error: unknown) => {
      if (error instanceof AccountHttpError && error.status === 401) {
        throw new Error('login_required', { cause: error });
      }

      throw error;
    });

    if (
      !session.authenticated ||
      session.access !== 'full' ||
      session.method !== 'local-agent' ||
      session.user?.id !== stored.accountId
    ) {
      throw new Error('login_required');
    }

    return new VaultHttp(account, stored.accountId);
  }

  get origin() {
    return this.account.origin;
  }

  get csrf() {
    return this.account.sessionCsrf;
  }

  async request(
    path: string,
    signal: AbortSignal,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
    timeoutMs = 15_000,
  ) {
    const response = await fetch(new URL(`/api/vault${path}`, this.origin), {
      method,
      headers: {
        Origin: this.origin,
        Cookie: this.account.sessionCredential,
        'X-CSRF-Token': this.csrf,
        [vaultProductHeader]: vaultProductProtocol,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    const value: unknown = await (response.status === 204 ? undefined : response.json().catch(() => undefined));

    signal.throwIfAborted();

    if (!response.ok) {
      throw new VaultHttpError(response.status, errorSchema.safeParse(value).data?.error);
    }

    return value;
  }

  async recoveryOrigin(signal: AbortSignal): Promise<string> {
    const value = await this.request('/policy', signal);
    const policy = z.object({ origin: z.url() }).parse(value);

    return policy.origin;
  }

  async workspace(
    signal: AbortSignal,
    { create = false, stored }: { create?: boolean; stored?: KeyDomain } = {},
  ): Promise<Target> {
    let primary: Workspace | undefined;

    for await (const item of this.workspaces(signal)) {
      if (stored && productMismatch(item, stored)) {
        throw new VaultError('unsupported-version');
      }

      if (item.owner && item.kind === 'personal' && (!primary || item.createdAt < primary.createdAt)) {
        primary = item;
      }
    }

    if (primary?.deletingBackup) {
      throw new Error('unavailable');
    }

    if (primary) {
      return { tenantId: primary.tenantId, scopeId: primary.scopeId, product: primary.product };
    }

    if (!create) {
      throw new Error('vault_missing');
    }

    const value = await this.request('/workspaces/setup', signal, {});
    const target = vaultWorkspaceResponseSchema.nullable().parse(value);

    return target ?? this.workspace(signal);
  }

  async household(signal: AbortSignal, scopeId?: string): Promise<Target> {
    let match: Workspace | undefined;

    for await (const item of this.workspaces(signal)) {
      if (item.kind !== 'family' || (scopeId && item.scopeId !== scopeId)) {
        continue;
      }

      if (scopeId) {
        match = item;
        break;
      }

      if (match) {
        throw new Error('household_scope_required');
      }

      match = item;
    }

    if (!match) {
      throw new Error('household_missing');
    }

    if (match.deletingBackup) {
      throw new Error('unavailable');
    }

    return { tenantId: match.tenantId, scopeId: match.scopeId, product: match.product };
  }

  async roster(path: string, signal: AbortSignal) {
    try {
      const response = await this.request(`${path}/devices`, signal);

      return rosterSchema.parse(response);
    } catch (error) {
      if (error instanceof VaultHttpError && error.code === 'key_scope_uninitialized') {
        return undefined;
      }

      throw error;
    }
  }

  async waitForPairing<T>(read: () => Promise<T | undefined>, signal: AbortSignal): Promise<T> {
    const socket = await this.socket('/session');
    let changed = new AbortController();
    const wake = () => changed.abort();
    let interval = 750;

    socket.on('connect', wake);
    socket.on('disconnect', wake);
    socket.on('connect_error', wake);
    socket.on('vault-pairing:changed', wake);
    socket.connect();

    try {
      for (;;) {
        signal.throwIfAborted();
        changed = new AbortController();
        // The browser approving this request shares the account limit. Keep waiting for its answer.
        const value = await read().catch((error: unknown) => {
          if (error instanceof VaultHttpError && error.status === 429) {
            return undefined;
          }

          throw error;
        });

        if (value !== undefined) {
          return value;
        }

        // Reconcile occasionally if a notification was missed.
        await delay(socket.connected ? 15_000 : interval, undefined, {
          signal: AbortSignal.any([signal, changed.signal]),
        }).catch(() => signal.throwIfAborted());

        interval = Math.min(interval * 2, 5000);
      }
    } finally {
      socket.disconnect();
      socket.removeAllListeners();
    }
  }

  async socket(namespace: '/session' | '/vault', auth?: Record<string, unknown>) {
    const { io } = await import('socket.io-client');

    return io(this.origin + namespace, {
      auth: namespace === '/vault' ? { ...auth, protocol: vaultProductProtocol } : auth,
      autoConnect: false,
      forceNew: true,
      transports: ['websocket'],
      extraHeaders: { Origin: this.origin, Cookie: this.account.sessionCredential },
      timeout: 2000,
      reconnection: false,
    });
  }

  private async *workspaces(signal: AbortSignal) {
    let after: string | null = null;

    do {
      const query = new URLSearchParams({ includeDeleting: 'true' });

      if (after) {
        query.set('after', after);
      }

      const response = await this.request(`/workspaces?${query}`, signal);
      const page = vaultWorkspacePageSchema.parse(response);

      yield* page.items;
      after = page.next;
    } while (after);
  }
}

export function workspaceTarget({ scope }: Pick<KeyDomain, 'scope'>): Pick<Target, 'tenantId' | 'scopeId'> {
  if (scope.kind !== 'resource' || scope.groupId !== null) {
    throw new Error('invalid');
  }

  return { tenantId: scope.tenantId, scopeId: scope.resourceId };
}

function productMismatch(workspace: Workspace, key: KeyDomain): boolean {
  const { tenantId, scopeId } = workspaceTarget(key);

  return workspace.tenantId === tenantId && workspace.scopeId === scopeId && workspace.product !== key.product;
}

export function vaultPath(key: Pick<KeyDomain, 'scope'>) {
  const { tenantId, scopeId } = workspaceTarget(key);

  return `/tenants/${tenantId}/scopes/${scopeId}/domains/private-resources`;
}

export function signedOut(error: unknown) {
  return (
    (error instanceof VaultHttpError && error.status === 401) ||
    (error instanceof Error && error.message === 'login_required')
  );
}

// These statuses explicitly reject a vault push. Other failures leave its outcome open.
const terminalPushStatuses = new Set([400, 403, 409, 413]);

export async function pushRuntimeWrite(api: VaultHttp, path: string, signal: AbortSignal, value: SyncBatch) {
  const request = api.request(
    `${path}/sync/push`,
    signal,
    { ...value, protocols: [2] },
    'POST',
    syncBatchPushTimeoutMs,
  );
  const response = await request.catch((error: unknown) => {
    signal.throwIfAborted();

    if (error instanceof VaultHttpError && terminalPushStatuses.has(error.status)) {
      throw new SyncBatchRejected(error);
    }

    throw new RetryablePushError(error);
  });

  const receipt = syncPushReceiptSchema.safeParse(response);

  if (!receipt.success) {
    throw new RetryablePushError(new VaultError('unsupported-version'));
  }

  return receipt.data;
}
