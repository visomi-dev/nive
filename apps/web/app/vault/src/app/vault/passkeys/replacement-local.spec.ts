import { TestBed } from '@angular/core/testing';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError, keyDomainId, type WrappingContext } from '@visomi-stack/shared-db';
import { PinUnlock, WebCryptoCipher, createPinMethodId, deviceCustodyContext } from '@visomi-stack/web-frontend-db';

import { ClientDatabase } from '../../shared/db/database';
import { VaultSession } from '../../shared/vault/vault-session';

import { ReplacementLocal } from './replacement-local';

const passkey: WrappingContext = {
  ownerId: '11111111-1111-4111-8111-111111111111',
  deviceId: '22222222-2222-4222-8222-222222222222',
  key: {
    product: 'synthetic-example',
    domain: 'private-resources',
    scope: { kind: 'tenant', tenantId: '33333333-3333-4333-8333-333333333333' },
    generation: 1,
  },
  origin: window.location.origin,
  method: 'passkey-prf',
  methodId: 'AQ',
  use: 'personal',
};

const pinBytes = (pin = '048261') => new TextEncoder().encode(pin);

async function fixture(pinPrimary: boolean) {
  const cipher = new WebCryptoCipher(crypto);
  const pinBinding = {
    ...passkey,
    method: 'pin-argon2id' as const,
    methodId: createPinMethodId(crypto),
    use: undefined,
  };
  const resourceBytes = new Uint8Array(32).fill(18);
  const custodyBytes = new Uint8Array(32).fill(36);
  const pin = new PinUnlock(async () => pinBytes());
  const secret = await pin.secret(pinBinding);
  const oldKey = new Uint8Array(32).fill(23);
  const sealed = async (binding: WrappingContext, wrappingKey: Uint8Array) => {
    const resource = await cipher.wrap(wrappingKey, resourceBytes, binding);
    const custody = await cipher.wrap(wrappingKey, custodyBytes, deviceCustodyContext(binding));

    return { resource, custody };
  };
  const pinned = await sealed(pinBinding, secret);

  secret.fill(0);
  pin.cancel();

  const old = await sealed(passkey, oldKey);
  const [primary, alternate] = pinPrimary ? [pinned, old] : [old, pinned];
  const previous = {
    resource: { primary: primary.resource, alternate: alternate.resource },
    custody: { primary: primary.custody, alternate: alternate.custody },
  };
  let pair = previous;
  const storage = {
    getKey: async (id: string) =>
      [pair.resource.primary, pair.custody.primary].find(
        ({ context }) => keyDomainId(context.ownerId, context.key) === id,
      ),
    localPasskeys: { getPair: async () => pair },
    replaceLocalPasskey: vi.fn(async (_previous: typeof previous, updated: typeof previous) => {
      pair = updated;
    }),
    close: vi.fn(),
  };
  const lock = vi.fn();
  const session = new AbortController();

  TestBed.configureTestingModule({
    providers: [
      ReplacementLocal,
      {
        provide: Session,
        useValue: { full: () => true, user: () => ({ id: passkey.ownerId }), cancellation: () => session.signal },
      },
      { provide: VaultSession, useValue: { cancellation: () => session.signal, lockContext: lock } },
      {
        provide: ClientDatabase,
        useValue: {
          vault: async () => storage,
          replica: async () => ({ pin: async () => ({ generation: 1 }), close: vi.fn() }),
        },
      },
    ],
  });

  const newKey = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(41), 'HKDF', false, ['deriveKey']);
  const next = {
    id: 'Ag',
    use: 'personal' as const,
    evaluation: {
      keys: { personal: newKey },
      expiresAt: Date.now() + 60_000,
      discard: vi.fn(),
      personalUnavailable: false,
      householdUnavailable: false,
    },
  };

  return {
    service: TestBed.inject(ReplacementLocal),
    storage,
    lock,
    cipher,
    next,
    pinned,
    previous,
    binding: primary.resource.context,
    pair: () => pair,
    resourceBytes,
    custodyBytes,
    oldKey,
    newKey,
  };
}

afterEach(() => vi.restoreAllMocks());

it.each([true, false])(
  'opens both wrappers with the PIN and replaces only the passkey (PIN primary: %s)',
  async (pinPrimary) => {
    const {
      service,
      storage,
      lock,
      binding,
      pair,
      previous,
      pinned,
      next,
      cipher,
      newKey,
      resourceBytes,
      custodyBytes,
    } = await fixture(pinPrimary);
    const plaintext: Uint8Array[] = [];
    const secrets: Uint8Array[] = [];
    const unwrap = WebCryptoCipher.prototype.unwrap;
    const cancel = vi.spyOn(PinUnlock.prototype, 'cancel');

    vi.spyOn(WebCryptoCipher.prototype, 'unwrap').mockImplementation(async function (
      this: WebCryptoCipher,
      key,
      context,
      wrapped,
    ) {
      const bytes = await unwrap.call(this, key, context, wrapped);

      if (key instanceof Uint8Array) {
        secrets.push(key);
        plaintext.push(bytes);
      }

      return bytes;
    });

    const signal = new AbortController().signal;
    const pin = pinBytes();

    await service.usePin(binding, pin, signal);

    expect(storage.replaceLocalPasskey).not.toHaveBeenCalled();
    expect(pair()).toEqual(previous);
    expect(plaintext).toHaveLength(2);

    await service.usePin(binding, pin, signal, next);

    expect(storage.replaceLocalPasskey).toHaveBeenCalledExactlyOnceWith(previous, pair(), expect.any(AbortSignal));
    expect(lock).toHaveBeenCalledExactlyOnceWith(binding);
    const updated = pair();
    const resource = pinPrimary ? updated.resource.alternate : updated.resource.primary;
    const custody = pinPrimary ? updated.custody.alternate : updated.custody.primary;

    expect(pinPrimary ? updated.resource.primary : updated.resource.alternate).toEqual(pinned.resource);
    expect(pinPrimary ? updated.custody.primary : updated.custody.alternate).toEqual(pinned.custody);
    expect(resource.context.methodId).toBe(next.id);
    expect(custody.context).toEqual(deviceCustodyContext(resource.context));

    await expect(cipher.unwrap(newKey, resource.context, resource)).resolves.toEqual(resourceBytes);

    await expect(cipher.unwrap(newKey, custody.context, custody)).resolves.toEqual(custodyBytes);

    expect(plaintext).toHaveLength(4);
    expect(secrets).toHaveLength(4);
    expect([...plaintext, ...secrets].every((bytes) => bytes.every((value) => value === 0))).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(storage.close).toHaveBeenCalledTimes(2);
  },
);

it('leaves the exact previous pair usable after a wrong PIN, interrupted wrap or revision conflict', async () => {
  const { service, storage, lock, cipher, binding, pair, previous, oldKey, next, resourceBytes, custodyBytes } =
    await fixture(false);
  const abort = new AbortController();
  const wrap = WebCryptoCipher.prototype.wrap;
  const interruptedPlaintext: Uint8Array[] = [];
  const reject = async (attempt: Promise<void>, error: object) => {
    await expect(attempt).rejects.toMatchObject(error);

    expect(pair()).toEqual(previous);

    await expect(cipher.unwrap(oldKey, previous.resource.primary.context, previous.resource.primary)).resolves.toEqual(
      resourceBytes,
    );

    await expect(cipher.unwrap(oldKey, previous.custody.primary.context, previous.custody.primary)).resolves.toEqual(
      custodyBytes,
    );
  };
  const signal = new AbortController().signal;

  await reject(service.usePin(binding, pinBytes('999999'), signal, next), { code: 'pin-invalid' });

  const wrapping = vi.spyOn(WebCryptoCipher.prototype, 'wrap').mockImplementationOnce(async function (
    this: WebCryptoCipher,
    key,
    bytes,
    context,
  ) {
    interruptedPlaintext.push(bytes);

    const result = await wrap.call(this, key, bytes, context);

    abort.abort();

    return result;
  });

  await reject(service.usePin(binding, pinBytes(), abort.signal, next), { code: 'stale-operation' });

  expect(wrapping).toHaveBeenCalledOnce();
  expect(interruptedPlaintext[0]).toEqual(new Uint8Array(32));
  expect(storage.replaceLocalPasskey).not.toHaveBeenCalled();

  storage.replaceLocalPasskey.mockRejectedValueOnce(new VaultError('revision-conflict'));

  await reject(service.usePin(binding, pinBytes(), signal, next), { code: 'revision-conflict' });

  await expect(service.usePin(binding, pinBytes(), signal)).resolves.toBeUndefined();

  expect(storage.replaceLocalPasskey).toHaveBeenCalledOnce();
  expect(lock).not.toHaveBeenCalled();
}, 30_000);
