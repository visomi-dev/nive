import { ok } from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

import express from 'express';
import session, { MemoryStore } from 'express-session';
import { io, type Socket } from 'socket.io-client';

import { attachRealtimeServer } from './app';

const origin = 'https://app.example.test';
const runtimeOrigin = 'https://vault.example.test';
const requestId = '9aef148d-8d52-4e4d-aace-18eabaeec543';
const vaultScope = 'a30fdb5e-a3f4-4392-89f0-dd2981992fb1';
const vaultDomain = 'private-resources';
const secondDomain = 'private-notes';
const ancestor = 'a7f1210d-51ef-409c-a263-45a9087a9d80';
const secondScope = 'c14ee0fd-744e-4e9e-b95e-94b3257924fa';

async function setup(requireOriginHost = false) {
  const app = express();
  const store = new MemoryStore();
  const readSession = session({ secret: 'synthetic-test-secret', store, resave: false, saveUninitialized: false });
  const server = createServer(app);
  const sockets: Socket[] = [];
  let owner: string | undefined;
  const vaultScopes = new Map<string, { scopeId: string; domain: string; keyScopeId: string }>();

  app.get('/fixture-session', readSession, (request, response) => {
    Object.assign(request.session, {
      fixture: true,
      csrf: 'synthetic-csrf',
      passport: { user: request.query['user'] },
    });
    response.json({ sessionId: request.sessionID });
  });
  const realtime = attachRealtimeServer(server, {
    origin,
    runtimeOrigin,
    requireOriginHost,
    readSession,
    readUser: async (user) => (typeof user === 'string' ? user : null),
    watchExpiration: async (sid, id) => (owner === sid && id === requestId ? Date.now() + 60_000 : 0),
    async watchVault({ id, csrf }, proof) {
      const scope = vaultScopes.get(id);

      if (proof === undefined) {
        throw Object.assign(new Error(), { code: 'device_approval_required' });
      }

      if (typeof proof !== 'string' || proof !== scope?.scopeId || csrf !== 'synthetic-csrf') {
        throw new Error('denied');
      }

      return scope;
    },
  });

  server.listen(0, '127.0.0.1');

  await once(server, 'listening');

  const address = server.address();

  if (!address || typeof address === 'string') {
    throw new Error('fixture_address_unavailable');
  }

  const url = `http://127.0.0.1:${address.port}`;

  return {
    ...realtime,
    vaultScopes,
    async newSession(ownsRequest: boolean, user?: string) {
      const path = new URL('/fixture-session', url);

      if (user) {
        path.searchParams.set('user', user);
      }

      const response = await fetch(path);
      const data: { sessionId: string } = await response.json();

      if (ownsRequest) {
        owner = data.sessionId;
      }

      return { id: data.sessionId, cookie: response.headers.getSetCookie()[0].split(';')[0] };
    },
    connect(cookie?: string, from = origin, namespace = '/', host?: string) {
      const socket = io(url + namespace, {
        autoConnect: false,
        reconnection: false,
        transports: ['websocket'],
        extraHeaders: { origin: from, ...(cookie ? { cookie } : {}), ...(host ? { host } : {}) },
        auth: { requestId, userId: 'forged-user', sessionId: 'forged-session' },
      });

      sockets.push(socket);

      return socket;
    },
    revoke(id = owner!) {
      return new Promise<void>((resolve) => store.destroy(id, () => resolve()));
    },
    async close() {
      await realtime.close();

      expect(server.listening).toBe(false);

      for (const socket of sockets) {
        socket.disconnect();
      }
    },
  };
}

it('allows connections and reconnection only for matching site and former Vault host and origin pairs', async () => {
  const fixture = await setup(true);

  try {
    const { cookie } = await fixture.newSession(true);
    const siteHost = new URL(origin).host;
    const runtimeHost = new URL(runtimeOrigin).host;

    for (const [from, host] of [
      [origin, siteHost],
      [runtimeOrigin, runtimeHost],
    ]) {
      const allowed = fixture.connect(cookie, from, '/', host);

      await once(allowed.connect(), 'connect');

      allowed.disconnect();

      await once(allowed.connect(), 'connect');

      expect(allowed.connected).toBe(true);
    }

    for (const [from, host] of [
      [origin, runtimeHost],
      [runtimeOrigin, siteHost],
    ]) {
      const denied = fixture.connect(cookie, from, '/', host);
      const error = new Promise<Error>((resolve) => denied.once('connect_error', resolve));

      denied.connect();

      await expect(error).resolves.toBeInstanceOf(Error);

      expect(denied.connected).toBe(false);
    }
  } finally {
    await fixture.close();
  }
});

it('sends a payload-free hint to the owning anonymous session and disconnects it after revocation', async () => {
  const fixture = await setup();

  try {
    const { cookie } = await fixture.newSession(true);
    const socket = fixture.connect(cookie);

    await new Promise<void>((resolve) => socket.once('connect', resolve).connect());

    const hint = new Promise<unknown[]>((resolve) =>
      socket.once('device-approval:changed', (...args: unknown[]) => resolve(args)),
    );

    await fixture.notifyDeviceApproval(requestId);

    await expect(hint).resolves.toEqual([]);

    const disconnected = new Promise<string>((resolve) => socket.once('disconnect', resolve));

    await fixture.revoke();

    await fixture.notifyDeviceApproval(requestId);

    await expect(disconnected).resolves.toBe('io server disconnect');
  } finally {
    await fixture.close();
  }
});

it('delivers only the Vault cursor in the approved scope and rechecks authority before notifying', async () => {
  const fixture = await setup();

  try {
    const first = await fixture.newSession(false, 'synthetic-user');
    const second = await fixture.newSession(false, 'synthetic-user');

    const otherDomain = await fixture.newSession(false, 'synthetic-user');

    fixture.vaultScopes.set(first.id, { scopeId: vaultScope, domain: vaultDomain, keyScopeId: ancestor });
    fixture.vaultScopes.set(second.id, { scopeId: secondScope, domain: vaultDomain, keyScopeId: ancestor });
    fixture.vaultScopes.set(otherDomain.id, { scopeId: vaultScope, domain: secondDomain, keyScopeId: ancestor });
    const denied = fixture.connect(second.cookie, origin, '/vault');

    denied.auth = { proof: vaultScope };

    const rejection = await new Promise<Error>((resolve) => denied.once('connect_error', resolve).connect());

    expect(rejection.message).toBe('subscription_unavailable');

    const missing = fixture.connect(undefined, origin, '/vault');
    const anonymous = await new Promise<Error>((resolve) => missing.once('connect_error', resolve).connect());

    expect(anonymous.message).toBe('subscription_unavailable');

    const unsigned = fixture.connect(first.cookie, origin, '/vault');
    const needsDevice = await new Promise<Error>((resolve) => unsigned.once('connect_error', resolve).connect());

    expect(needsDevice.message).toBe('device_approval_required');

    const approved = fixture.connect(first.cookie, origin, '/vault');
    const sibling = fixture.connect(second.cookie, origin, '/vault');
    const differentDomain = fixture.connect(otherDomain.cookie, origin, '/vault');

    approved.auth = { proof: vaultScope };
    sibling.auth = { proof: secondScope };
    differentDomain.auth = { proof: vaultScope };

    await Promise.all(
      [approved, sibling, differentDomain].map(
        (socket) => new Promise<void>((resolve) => socket.once('connect', resolve).connect()),
      ),
    );

    const hints: unknown[][] = [];

    approved.on('vault:changed', (...args: unknown[]) => hints.push(args));
    const siblingHints: unknown[][] = [];
    const otherHints: unknown[][] = [];

    sibling.on('vault:changed', (...args: unknown[]) => siblingHints.push(args));
    differentDomain.on('vault:changed', (...args: unknown[]) => otherHints.push(args));
    const firstHint = new Promise<unknown[]>((resolve) =>
      approved.once('vault:changed', (...args: unknown[]) => resolve(args)),
    );
    const { notifyVault } = fixture;

    ok(notifyVault);

    await notifyVault(vaultScope, vaultDomain, 4);

    await expect(firstHint).resolves.toEqual([4]);

    const invalidated = new Promise<unknown[]>((resolve) =>
      approved.once('vault:changed', (...args: unknown[]) => resolve(args)),
    );

    await notifyVault(ancestor, vaultDomain, 0);

    await expect(invalidated).resolves.toEqual([0]);

    fixture.vaultScopes.delete(first.id);
    const revoked = new Promise<string>((resolve) => approved.once('disconnect', resolve));

    await notifyVault(ancestor, vaultDomain, 0);

    await revoked;

    const otherHint = new Promise<unknown[]>((resolve) =>
      differentDomain.once('vault:changed', (...args: unknown[]) => resolve(args)),
    );

    await notifyVault(vaultScope, secondDomain, 7);

    await expect(otherHint).resolves.toEqual([7]);

    await vi.waitFor(() => expect(siblingHints).toEqual([[0], [0]]));

    expect(hints).toEqual([[4], [0]]);
    expect(otherHints).toEqual([[7]]);
    expect(sibling.connected).toBe(true);
    expect(differentDomain.connected).toBe(true);
  } finally {
    await fixture.close();
  }
});

it('rejects the same request ID from a different session, an unsigned client or another origin', async () => {
  const fixture = await setup();

  try {
    const { cookie } = await fixture.newSession(true);
    const other = await fixture.newSession(false);
    const sockets = [
      fixture.connect(other.cookie),
      fixture.connect(),
      fixture.connect(cookie, 'https://other.example.test'),
    ];

    for (const socket of sockets) {
      const rejected = new Promise<Error>((resolve) => socket.once('connect_error', resolve));

      socket.connect();

      await expect(rejected).resolves.toBeInstanceOf(Error);

      expect(socket.connected).toBe(false);
    }
  } finally {
    await fixture.close();
  }
});

it('routes session and user notices separately and rechecks the persisted session before replying', async () => {
  const fixture = await setup();

  try {
    const first = await fixture.newSession(false, 'synthetic-user');
    const second = await fixture.newSession(false, 'synthetic-user');
    const other = await fixture.newSession(false, 'other-user');
    const received = [vi.fn(), vi.fn(), vi.fn()];
    const pairing = [vi.fn(), vi.fn(), vi.fn()];
    const sockets = [first, second, other].map(({ cookie }, index) => {
      const socket = fixture.connect(cookie, origin, '/session');

      socket.on('session:changed', received[index]);
      socket.on('vault-pairing:changed', pairing[index]);

      return socket;
    });

    await Promise.all(
      sockets.map((socket) => new Promise<void>((resolve) => socket.once('connect', resolve).connect())),
    );

    await fixture.notifySession(first.id);

    await Promise.all(
      sockets.map((socket) => expect(socket.timeout(1000).emitWithAck('session:check')).resolves.toBe(true)),
    );

    expect(received.map((listener) => listener.mock.calls.length)).toEqual([1, 0, 0]);

    await fixture.notifyUser('synthetic-user');

    await Promise.all(
      sockets.map((socket) => expect(socket.timeout(1000).emitWithAck('session:check')).resolves.toBe(true)),
    );

    expect(received.map((listener) => listener.mock.calls.length)).toEqual([2, 1, 0]);
    expect(received[0].mock.calls).toEqual([[], []]);

    await fixture.notifyVaultPairing('synthetic-user');

    await Promise.all(
      sockets.map((socket) => expect(socket.timeout(1000).emitWithAck('session:check')).resolves.toBe(true)),
    );

    expect(pairing.map((listener) => listener.mock.calls)).toEqual([[[]], [[]], []]);
    expect(received.map((listener) => listener.mock.calls.length)).toEqual([2, 1, 0]);

    await fixture.revoke(first.id);

    await expect(sockets[0].timeout(1000).emitWithAck('session:check')).resolves.toBe(false);

    const disconnected = new Promise<string>((resolve) => sockets[1].once('disconnect', resolve));

    await fixture.revoke(second.id);

    await fixture.notifyVaultPairing('synthetic-user');

    await expect(disconnected).resolves.toBe('io server disconnect');

    expect(received[1]).toHaveBeenCalledOnce();
    expect(pairing[1]).toHaveBeenCalledOnce();
  } finally {
    await fixture.close();
  }
});

it('rejects an anonymous session on the authenticated namespace even with forged IDs', async () => {
  const fixture = await setup();

  try {
    const { cookie } = await fixture.newSession(false);
    const socket = fixture.connect(cookie, origin, '/session');
    const rejected = new Promise<Error>((resolve) => socket.once('connect_error', resolve));

    socket.connect();

    await expect(rejected).resolves.toMatchObject({ message: 'session_unavailable' });
  } finally {
    await fixture.close();
  }
});
