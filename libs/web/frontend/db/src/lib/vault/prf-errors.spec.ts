import { expect, it, vi } from 'vitest';
import { wrappingContextSchema } from '@visomi-stack/shared-db';

import { encodeBytes } from '../crypto/cipher';

import { PrfUnlock } from './prf';
import { createPrfCredential } from './prf-credential';

const binding = wrappingContextSchema.parse({
  key: {
    product: 'synthetic-example',
    domain: 'private-resources',
    scope: {
      kind: 'resource',
      tenantId: '11111111-1111-4111-8111-111111111111',
      groupId: null,
      resourceId: '22222222-2222-4222-8222-222222222222',
    },
    generation: 1,
  },
  ownerId: '33333333-3333-4333-8333-333333333333',
  deviceId: '44444444-4444-4444-8444-444444444444',
  method: 'passkey-prf',
  use: 'personal' as const,
  methodId: 'AQ',
  origin: 'https://synthetic.example.test',
});

it.each([
  { use: 'personal', outcome: 'valid' },
  { use: 'household', outcome: 'valid' },
  { use: 'personal', outcome: 'single' },
  { use: 'personal', outcome: 'malformed-peer' },
  { use: 'personal', outcome: 'malformed-requested' },
  { use: 'personal', outcome: 'equal' },
  { use: 'personal', outcome: 'bad-owner' },
  { use: 'personal', outcome: 'server-rejected' },
] as const)('evaluates $use first and handles $outcome outputs in local unlock', async ({ use, outcome }) => {
  const rpId = 'synthetic.example.test';
  const signal = new AbortController().signal;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const peer = use === 'personal' ? 'household' : 'personal';
  const first = new Uint8Array(outcome === 'malformed-requested' ? 31 : 32).fill(7);
  const second = new Uint8Array(outcome === 'malformed-peer' ? 31 : 32).fill(outcome === 'equal' ? 7 : 8);
  const get = vi.fn(async ({ publicKey }: CredentialRequestOptions) => {
    const auth = new Uint8Array(37);
    const rpHash = await crypto.subtle.digest('SHA-256', encoder.encode(rpId));

    auth.set(new Uint8Array(rpHash));
    auth[32] = 5;

    return {
      id: binding.methodId,
      rawId: Uint8Array.of(1).buffer,
      type: 'public-key',
      response: {
        authenticatorData: auth.buffer,
        userHandle: encoder.encode(outcome === 'bad-owner' ? 'another-owner' : binding.ownerId),
        clientDataJSON: encoder.encode(
          JSON.stringify({
            type: 'webauthn.get',
            challenge: encodeBytes(new Uint8Array(publicKey!.challenge as ArrayBuffer)),
            origin: binding.origin,
          }),
        ),
      },
      getClientExtensionResults: () => ({
        prf: { results: { first, second: outcome === 'single' ? undefined : second } },
      }),
    };
  });
  const method = new PrfUnlock({
    origin: binding.origin,
    rpId,
    credentials: { get } as unknown as CredentialsContainer,
    crypto,
    requireOfflineOwner: true,
    ...(outcome === 'server-rejected' && {
      verification: async () => ({
        challenge: 'AQ',
        verify: async () => {
          throw new Error('Synthetic rejection');
        },
      }),
    }),
  });
  const context = { ...binding, use };
  const open = method.forLocalDevice(context, signal, async () => peer);

  const errors: Record<string, string | undefined> = {
    'malformed-requested': 'unsupported-prf',
    equal: 'unsupported-prf',
    'bad-owner': 'origin-mismatch',
    'server-rejected': 'unavailable',
  };

  if (errors[outcome]) {
    await expect(open).rejects.toHaveProperty('code', errors[outcome]);
  } else {
    const { unlock, other } = await open;

    await expect(unlock.secret(context)).resolves.toEqual(new Uint8Array(32).fill(7));

    expect(other).toEqual(outcome === 'valid' ? new Uint8Array(32).fill(8) : undefined);
    unlock.cancel();
    other?.fill(0);
  }

  const request = get.mock.calls[0][0].publicKey;
  const evaluation = request?.extensions?.prf?.eval;

  expect(decoder.decode(evaluation?.first)).toBe(`nive.vault.prf.${use}.v1`);
  expect(decoder.decode(evaluation?.second)).toBe(`nive.vault.prf.${peer}.v1`);
  expect(first.every((value) => value === 0)).toBe(true);

  if (outcome !== 'single') {
    expect(second.every((value) => value === 0)).toBe(true);
  }
});

it.each([
  { name: 'AbortError', code: 'cancelled' },
  { name: 'NotAllowedError', code: 'cancelled' },
  { name: 'NotSupportedError', code: 'unavailable' },
  { name: 'UnknownError', code: 'unavailable' },
])('reports $name during local PRF ceremonies as $code', async ({ name, code }) => {
  const fail = vi.fn().mockRejectedValue(new DOMException('Synthetic failure', name));
  const environment = {
    origin: binding.origin,
    rpId: 'synthetic.example.test',
    credentials: { create: fail, get: fail, preventSilentAccess: vi.fn(), store: vi.fn() },
    crypto: globalThis.crypto,
  };

  await expect(createPrfCredential(environment, new AbortController().signal)).rejects.toMatchObject({ code });

  await expect(new PrfUnlock(environment).secret(binding)).rejects.toMatchObject({ code });
});

it.each([false, true])('uses one result for resource and custody (registered %s)', async (registered) => {
  const { deviceCustodyContext } = await import('./device-custody');
  const rpId = 'synthetic.example.test';
  const origin = binding.origin;
  const encoder = new TextEncoder();
  const salts: string[][] = [];
  const get = vi.fn(async (request: CredentialRequestOptions) => {
    const options = request.publicKey!;
    const evaluation = options.extensions!.prf!.eval!;

    const inputs = [evaluation.first, evaluation.second].filter((value) => value !== undefined);

    salts.push(inputs.map((input) => encodeBytes(new Uint8Array(input as ArrayBuffer))));
    const auth = new Uint8Array(37);
    const hash = await crypto.subtle.digest('SHA-256', encoder.encode(rpId));

    auth.set(new Uint8Array(hash));
    auth[32] = 5;

    return {
      id: 'AQ',
      rawId: Uint8Array.of(1).buffer,
      type: 'public-key',
      response: {
        authenticatorData: auth.buffer,
        clientDataJSON: encoder.encode(
          JSON.stringify({
            type: 'webauthn.get',
            challenge: encodeBytes(new Uint8Array(options.challenge as ArrayBuffer)),
            origin,
          }),
        ),
      },
      getClientExtensionResults: () => ({
        prf: {
          results: {
            first: new Uint8Array(32).fill(salts.length === 1 ? 1 : 2),
          },
        },
      }),
    };
  });
  const provider = new PrfUnlock({
    origin,
    rpId,
    credentials: { get } as unknown as CredentialsContainer,
    crypto,
  });
  const cancel = new AbortController();
  const method = await (registered
    ? provider.forRegisteredDevice(binding, ['Ag', 'AQ'], cancel.signal).then(({ unlock }) => unlock)
    : provider.forDevice(binding, cancel.signal));
  const device = deviceCustodyContext(binding);

  if (registered) {
    const options = get.mock.calls[0][0].publicKey!;

    expect(options.allowCredentials?.map(({ id }) => encodeBytes(new Uint8Array(id as ArrayBuffer)))).toEqual([
      'Ag',
      'AQ',
    ]);
  }

  await expect(method.secret({ ...binding, origin: 'https://other.example.test' })).rejects.toMatchObject({
    code: 'stale-operation',
  });

  await expect(method.secret(binding)).resolves.toEqual(new Uint8Array(32).fill(1));

  await expect(method.secret(binding)).rejects.toMatchObject({ code: 'stale-operation' });

  await expect(method.secret({ ...device, use: 'household' })).rejects.toMatchObject({ code: 'stale-operation' });

  await expect(method.secret(device)).resolves.toEqual(new Uint8Array(32).fill(1));

  expect(salts).toEqual([[encodeBytes(encoder.encode('nive.vault.prf.personal.v1'))]]);
  expect(get).toHaveBeenCalledOnce();

  method.cancel();
  const interrupted = await provider.forDevice(binding, cancel.signal);

  cancel.abort();

  await expect(interrupted.secret(binding)).rejects.toMatchObject({ code: 'stale-operation' });

  interrupted.cancel();
});
