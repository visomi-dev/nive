import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod';

export const defaultWebOrigin = 'https://vault.gonive.com';

export function accountOrigin(raw: string): string {
  const url = URL.parse(raw);
  const hostname = url?.hostname ?? '';
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname) || hostname.endsWith('.localhost');
  const allowed = url?.protocol === 'https:' || (local && url?.protocol === 'http:');

  if (url?.origin !== raw || !allowed) {
    throw new Error('invalid_origin');
  }

  return raw;
}

function cookieName(origin: string): string {
  return origin.startsWith('https:') ? '__Host-visomi.sid' : 'visomi.sid';
}

export function validCredential(origin: string, credential: string): boolean {
  const prefix = `${cookieName(origin)}=`;

  return credential.startsWith(prefix) && /^s%3A[\w%+./=-]+$/.test(credential.slice(prefix.length));
}

const sessionSchema = z.object({
  authenticated: z.boolean(),
  access: z.string(),
  method: z.string().nullable(),
  csrfToken: z.string().min(1),
  user: z.object({ id: z.uuid(), email: z.string().nullable() }).nullable(),
});
const approvalSchema = z.object({
  requestId: z.uuid(),
  userCode: z.string().regex(/^\d{6}$/),
  expiresAt: z.iso.datetime(),
  reviewOrigin: z.url().optional(),
});
const statusSchema = z.object({
  status: z.enum(['pending', 'approved', 'denied', 'cancelled', 'consumed', 'expired']),
});

export type AccountSession = z.infer<typeof sessionSchema>;
type Approval = z.infer<typeof approvalSchema>;
type ApprovalStatus = z.infer<typeof statusSchema>['status'];

export class AccountHttpError extends Error {
  constructor(readonly status: number) {
    super('account_request_failed');
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export class AccountClient {
  private csrf = '';

  constructor(
    readonly origin: string,
    private credential = '',
  ) {
    accountOrigin(origin);
  }

  get sessionCsrf(): string {
    return this.csrf;
  }

  get sessionCredential(): string {
    return this.credential;
  }

  async session(signal: AbortSignal): Promise<AccountSession> {
    const data = await this.request('/session', signal);

    return this.readSession(data);
  }

  async requestApproval(email: string, signal: AbortSignal): Promise<Approval> {
    const data = await this.request('/device-approval/request', signal, { email, kind: 'local-agent' });

    return approvalSchema.parse(data);
  }

  async waitForApproval(
    { requestId, expiresAt }: Approval,
    signal: AbortSignal,
  ): Promise<Exclude<ApprovalStatus, 'pending'>> {
    const { io } = await import('socket.io-client');

    signal.throwIfAborted();

    const socket = io(this.origin, {
      autoConnect: false,
      forceNew: true,
      path: '/socket.io',
      transports: ['websocket'],
      extraHeaders: { Origin: this.origin, Cookie: this.credential },
      auth: { requestId },
      timeout: 1000,
      reconnection: false,
    });
    let changed = new AbortController();
    const wake = () => changed.abort();
    let backoff = 1000;
    let retry = false;
    const expiry = Date.parse(expiresAt);

    socket.on('connect', wake);
    socket.on('connect_error', wake);
    socket.on('disconnect', wake);
    socket.on('device-approval:changed', wake);
    socket.connect();

    try {
      for (;;) {
        const socketIsCurrent = socket.connected && !retry;
        const remaining = expiry - Date.now();
        // A Redis Pub/Sub notice can be missed while the socket stays connected.
        const interval = socketIsCurrent ? 30_000 : backoff;
        const wait = Math.min(remaining, interval);

        await delay(wait, undefined, { signal: AbortSignal.any([signal, changed.signal]) }).catch(() =>
          signal.throwIfAborted(),
        );

        changed = new AbortController();
        signal.throwIfAborted();

        if (Date.now() >= expiry) {
          return 'expired';
        }

        const status = await this.approvalStatus(requestId, signal);

        if (status && status !== 'pending') {
          return status;
        }

        retry = status === null;
        backoff = Math.min(backoff * 2, 15_000);
      }
    } finally {
      socket.removeAllListeners();
      socket.disconnect();
    }
  }

  async consume(approval: Approval, signal: AbortSignal): Promise<AccountSession> {
    const previous = this.credential;
    const { requestId, userCode } = approval;
    const data = await this.request('/device-approval/consume', signal, { requestId, userCode });
    const session = this.readSession(data);

    if (previous === this.credential) {
      throw new Error('session_not_rotated');
    }

    return session;
  }

  async cancel(requestId: string, signal: AbortSignal): Promise<void> {
    await this.request('/device-approval/cancel', signal, { requestId });
  }

  async logout(signal: AbortSignal): Promise<void> {
    await this.request('/logout', signal, {});
  }

  private async approvalStatus(requestId: string, signal: AbortSignal): Promise<ApprovalStatus | null> {
    try {
      const data = await this.request('/device-approval/status', signal, { requestId });

      return statusSchema.parse(data).status;
    } catch (error) {
      if (error instanceof AccountHttpError && error.retryable) {
        return null;
      }

      throw error;
    }
  }

  private readSession(value: unknown): AccountSession {
    const session = sessionSchema.parse(value);

    this.csrf = session.csrfToken;

    return session;
  }

  private async request(path: string, signal: AbortSignal, body?: object): Promise<unknown> {
    const headers = new Headers({ Origin: this.origin });

    if (this.credential) {
      headers.set('Cookie', this.credential);
    }

    if (body) {
      headers.set('Content-Type', 'application/json');
      headers.set('X-CSRF-Token', this.csrf);
    }

    const domain = path.startsWith('/device-approval/') ? '/api/vault/agent' : '/api/auth';
    const response = await fetch(new URL(domain + path, this.origin), {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch(() => {
      signal.throwIfAborted();

      throw new AccountHttpError(0);
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);

      throw new AccountHttpError(response.status);
    }

    for (const cookie of response.headers.getSetCookie()) {
      const [candidate] = cookie.split(';', 1);

      if (validCredential(this.origin, candidate)) {
        this.credential = candidate;
      }
    }

    if (response.status === 204) {
      return undefined;
    }

    return response.json().catch(() => {
      signal.throwIfAborted();

      throw new AccountHttpError(0);
    });
  }
}
