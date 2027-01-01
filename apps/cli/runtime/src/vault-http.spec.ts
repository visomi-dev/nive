import { EventEmitter } from 'node:events';

import { expect, it, vi } from 'vitest';
import { vaultLocalKey } from '@visomi-stack/shared-db';

import { AccountClient } from './account-client';
import type { AccountCredentials } from './account-credential';
import { vaultPath, VaultHttp, VaultHttpError } from './vault-http';
import { initialRoster } from './vault-membership';
import type { Enrollment } from './vault-storage';

const origin = 'http://127.0.0.1:8080';
const accountId = '11111111-1111-4111-8111-111111111111';
const family = {
  product: 'nive' as const,
  tenantId: '22222222-2222-4222-8222-222222222222',
  scopeId: '33333333-3333-4333-8333-333333333333',
  owner: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  kind: 'family',
};
const personal = {
  product: 'synthetic-example' as const,
  kind: 'personal',
  tenantId: '44444444-4444-4444-8444-444444444444',
  scopeId: '55555555-5555-4555-8555-555555555555',
  owner: true,
  createdAt: '2026-02-01T00:00:00.000Z',
};

async function runtime(signal: AbortSignal) {
  vi.spyOn(AccountClient.prototype, 'session').mockResolvedValueOnce({
    authenticated: true,
    access: 'full',
    method: 'local-agent',
    csrfToken: 'synthetic',
    user: { id: accountId, email: null },
  });
  const credentials = {
    read: async () => ({ credential: { credential: 'synthetic-credential', origin, accountId } }),
  } as AccountCredentials;

  return VaultHttp.open(credentials, origin, signal);
}

it('ignores an older, deleting Family entry and finds Personal on the next page', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const request = vi
    .spyOn(http, 'request')
    .mockResolvedValueOnce({ items: [{ ...family, deletingBackup: true }], next: family.scopeId })
    .mockResolvedValueOnce({ items: [personal], next: null });

  await expect(http.workspace(signal)).resolves.toEqual({
    tenantId: personal.tenantId,
    scopeId: personal.scopeId,
    product: personal.product,
  });

  expect(request).toHaveBeenCalledTimes(2);
});

it('rejects workspace discovery without an explicit kind', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const { kind: _kind, ...untyped } = personal;

  vi.spyOn(http, 'request').mockResolvedValueOnce({ items: [untyped], next: null });

  await expect(http.workspace(signal)).rejects.toThrow();
});

it('reads old directory and setup responses as legacy and refuses to replace a saved product', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const { tenantId, scopeId, product, ...item } = personal;
  const target = { tenantId, scopeId };
  const directory = { items: [{ ...item, ...target }], next: null };
  const request = vi
    .spyOn(http, 'request')
    .mockResolvedValueOnce({ items: [], next: null })
    .mockResolvedValueOnce(target)
    .mockResolvedValue(directory);

  await expect(http.workspace(signal, { create: true })).resolves.toEqual({ ...target, product });

  await expect(http.workspace(signal)).resolves.toEqual({ ...target, product });

  const key = { ...vaultLocalKey({ ...target, product: family.product }), generation: 1 };

  request.mockClear();

  await expect(http.workspace(signal, { create: true, stored: key })).rejects.toMatchObject({
    code: 'unsupported-version',
  });

  expect(request).toHaveBeenCalledExactlyOnceWith('/workspaces?includeDeleting=true', signal);
});

it('reads only the normal roster when opening a saved vault and refuses a product mismatch before a write', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const key = { ...vaultLocalKey(family), generation: 1 };
  const path = vaultPath(key);
  const enrollment = { binding: { key } } as Enrollment;
  const roster = {
    key,
    epoch: 1,
    phase: 'ready' as const,
    membership: { ownerId: accountId, records: [] },
    devices: [],
  };
  const read = vi
    .spyOn(http, 'roster')
    .mockResolvedValueOnce(roster)
    .mockResolvedValueOnce({
      ...roster,
      key: { ...key, product: personal.product },
    });
  const request = vi.spyOn(http, 'request');

  await expect(initialRoster(http, path, enrollment, signal)).resolves.toBe(roster);

  expect(read).toHaveBeenCalledExactlyOnceWith(path, signal);

  await expect(initialRoster(http, path, enrollment, signal)).rejects.toMatchObject({ code: 'unsupported-version' });

  expect(request).not.toHaveBeenCalled();
});

it('refuses a different product for a saved vault before requesting setup', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const stored = { ...vaultLocalKey(personal), generation: 1 };
  const request = vi.spyOn(http, 'request').mockResolvedValueOnce({
    items: [{ ...personal, product: family.product }],
    next: null,
  });

  await expect(http.workspace(signal, { create: true, stored })).rejects.toMatchObject({ code: 'unsupported-version' });

  expect(request).toHaveBeenCalledExactlyOnceWith('/workspaces?includeDeleting=true', signal);
});

it('reports missing or requests personal setup when the account only has a Family vault', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const target = { tenantId: personal.tenantId, scopeId: personal.scopeId, product: personal.product };
  const request = vi
    .spyOn(http, 'request')
    .mockResolvedValueOnce({ items: [family], next: null })
    .mockResolvedValueOnce({ items: [family], next: null })
    .mockResolvedValueOnce(target);

  await expect(http.workspace(signal)).rejects.toThrow('vault_missing');

  await expect(http.workspace(signal, { create: true })).resolves.toEqual(target);

  expect(request).toHaveBeenLastCalledWith('/workspaces/setup', signal, {});
});

it('finds a Household membership on a later page and excludes Personal from scope matching', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const request = vi
    .spyOn(http, 'request')
    .mockResolvedValueOnce({ items: [personal], next: personal.scopeId })
    .mockResolvedValueOnce({ items: [{ ...family, owner: false }], next: null });

  await expect(http.household(signal)).resolves.toEqual({
    tenantId: family.tenantId,
    scopeId: family.scopeId,
    product: family.product,
  });

  expect(request).toHaveBeenLastCalledWith(`/workspaces?includeDeleting=true&after=${personal.scopeId}`, signal);

  request.mockResolvedValueOnce({ items: [personal], next: null });

  await expect(http.household(signal, personal.scopeId)).rejects.toThrow('household_missing');
});

it('requires an explicit scope when owner and member Households both match', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const member = { ...family, tenantId: personal.tenantId, scopeId: personal.scopeId, owner: false };
  const request = vi
    .spyOn(http, 'request')
    .mockResolvedValueOnce({ items: [family], next: family.scopeId })
    .mockResolvedValueOnce({ items: [member], next: null })
    .mockResolvedValueOnce({ items: [family], next: family.scopeId })
    .mockResolvedValueOnce({ items: [member], next: null });

  await expect(http.household(signal)).rejects.toThrow('household_scope_required');

  await expect(http.household(signal, member.scopeId)).resolves.toEqual({
    tenantId: member.tenantId,
    scopeId: member.scopeId,
    product: member.product,
  });

  expect(request).toHaveBeenCalledTimes(4);
});

it('keeps waiting for a pairing answer after the account limit and reports other failures', async () => {
  const signal = new AbortController().signal;
  const http = await runtime(signal);
  const socket = Object.assign(new EventEmitter(), { connected: false, connect: vi.fn(), disconnect: vi.fn() });

  vi.spyOn(http, 'socket').mockResolvedValue(socket as unknown as Awaited<ReturnType<VaultHttp['socket']>>);
  const read = vi
    .fn<() => Promise<string | undefined>>()
    .mockRejectedValueOnce(new VaultHttpError(429, 'rate_limited'))
    .mockResolvedValueOnce('answer');

  await expect(http.waitForPairing(read, signal)).resolves.toBe('answer');

  expect(read).toHaveBeenCalledTimes(2);

  read.mockRejectedValueOnce(new VaultHttpError(404));

  await expect(http.waitForPairing(read, signal)).rejects.toMatchObject({ status: 404 });

  expect(socket.disconnect).toHaveBeenCalledTimes(2);
});
