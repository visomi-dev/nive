import {
  VaultError,
  keyDomainId,
  type VaultStorage,
  wrappingAad,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';

import type { BrowserVaultUnlock, VaultWrappingSecret, WebCryptoCipher } from '../crypto/cipher';

import { withUnwrappedKey } from './stored-key';
import { deviceCustodyContext } from './device-custody';

export type AlternateWrapper = { primary: WrappedKey; alternate: WrappedKey };
export type AlternatePair = { resource: AlternateWrapper; custody: AlternateWrapper };

export type LocalPasskeyStorage = {
  getPair: (binding: WrappingContext) => Promise<AlternatePair | undefined>;
  addPair: (pair: AlternatePair, signal: AbortSignal) => Promise<void>;
  get: (id: string) => Promise<WrappedKey | undefined>;
  add: (pin: WrappedKey, passkey: WrappedKey, signal: AbortSignal) => Promise<void>;
};

export function isLocalPinOf(passkey: WrappingContext, pin: WrappingContext): boolean {
  return isLocalPasskeyOf(pin, passkey);
}

export function isLocalPasskeyOf(pin: WrappingContext, passkey: WrappingContext): boolean {
  return (
    pin.method === 'pin-argon2id' &&
    passkey.method === 'passkey-prf' &&
    wrappingAad({ ...pin, method: passkey.method, methodId: passkey.methodId, use: passkey.use }) ===
      wrappingAad(passkey)
  );
}

/** One enrollment operation per unlocked scope. The transaction owns the commit point. */
export class LocalPasskeyEnrollment {
  private pending?: AbortController;

  async add(options: {
    storage: LocalPasskeyStorage;
    original: WrappedKey;
    context: WrappingContext;
    pin: BrowserVaultUnlock;
    passkey: BrowserVaultUnlock;
    crypto: WebCryptoCipher;
    signal: AbortSignal;
    current: () => void;
  }): Promise<WrappingContext> {
    const { storage, original, context, pin, passkey, crypto, signal, current } = options;

    return this.run(signal, current, async (cancellation, assertCurrent) => {
      const wrapped = await wrapAlternateKey(original, context, pin, passkey, {
        crypto,
        signal: cancellation,
        current: assertCurrent,
      });

      assertCurrent();

      await storage.add(original, wrapped, cancellation);

      return context;
    });
  }

  async addPair(options: {
    storage: VaultStorage;
    pairs: LocalPasskeyStorage;
    original: WrappedKey;
    context: WrappingContext;
    primary: BrowserVaultUnlock;
    alternate: BrowserVaultUnlock;
    crypto: WebCryptoCipher;
    signal: AbortSignal;
    current: () => void;
  }): Promise<void> {
    const { storage, pairs, original, context, primary, alternate, crypto, signal, current } = options;

    await this.run(signal, current, async (cancellation, assertCurrent) => {
      const device = deviceCustodyContext(original.context);
      const custody = await storage.getKey(keyDomainId(device.ownerId, device.key));

      assertCurrent();

      if (!custody || wrappingAad(custody.context) !== wrappingAad(device)) {
        throw new VaultError('recovery-required');
      }

      const wrapping = { crypto, signal: cancellation, current: assertCurrent };
      const resource = await wrapAlternateKey(original, context, primary, alternate, wrapping);
      const wrappedDevice = await wrapAlternateKey(
        custody,
        deviceCustodyContext(context),
        primary,
        alternate,
        wrapping,
      );

      assertCurrent();

      await pairs.addPair(
        {
          resource: { primary: original, alternate: resource },
          custody: { primary: custody, alternate: wrappedDevice },
        },
        cancellation,
      );
    });
  }

  async run<T>(
    signal: AbortSignal,
    current: () => void,
    work: (signal: AbortSignal, current: () => void) => Promise<T>,
  ): Promise<T> {
    if (this.pending) {
      throw new VaultError('revision-conflict');
    }

    const controller = new AbortController();
    const cancellation = AbortSignal.any([signal, controller.signal]);
    const assertCurrent = () => {
      current();

      if (cancellation.aborted) {
        throw new VaultError('cancelled');
      }
    };

    this.pending = controller;

    try {
      assertCurrent();

      const result = await work(cancellation, assertCurrent);

      return result;
    } finally {
      this.pending = undefined;
    }
  }

  cancel(): void {
    this.pending?.abort();
  }
}

async function wrapAlternateKey(
  original: WrappedKey,
  context: WrappingContext,
  primary: BrowserVaultUnlock,
  alternate: BrowserVaultUnlock,
  { crypto, signal, current }: { crypto: WebCryptoCipher; signal: AbortSignal; current: () => void },
): Promise<WrappedKey> {
  const cancel = () => alternate.cancel();
  let secret: VaultWrappingSecret | undefined;

  signal.addEventListener('abort', cancel, { once: true });

  try {
    current();
    const verified = await alternate.secret(context);

    secret = verified;
    current();

    const wrapped = await withUnwrappedKey(primary, crypto, original.context, {
      envelope: original,
      current,
      work: (raw) => crypto.wrap(verified, raw, context),
    });

    return wrapped;
  } finally {
    if (secret instanceof Uint8Array) {
      secret.fill(0);
    }

    signal.removeEventListener('abort', cancel);
  }
}

export function validatePair(pair: AlternatePair): boolean {
  const { resource, custody } = pair;
  const pinPrimary = resource.primary.context.method === 'pin-argon2id';

  return (
    (pinPrimary ? isLocalPasskeyOf : isLocalPinOf)(resource.primary.context, resource.alternate.context) &&
    wrappingAad(deviceCustodyContext(resource.primary.context)) === wrappingAad(custody.primary.context) &&
    wrappingAad(deviceCustodyContext(resource.alternate.context)) === wrappingAad(custody.alternate.context) &&
    keyDomainId(resource.primary.context.ownerId, resource.primary.context.key) !==
      keyDomainId(custody.primary.context.ownerId, custody.primary.context.key)
  );
}
