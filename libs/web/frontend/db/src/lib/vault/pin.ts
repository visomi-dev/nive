import { argon2id } from 'hash-wasm';
import { VaultError, wrappingContextSchema, type VaultUnlock, type WrappingContext } from '@visomi-stack/shared-db';

import { decodeBytes, encodeBytes } from '../crypto/cipher';

// A fixed method name versions the KDF profile; stored data cannot choose weaker or unbounded parameters.
export const pinMethod = 'pin-argon2id' as const;
export const vaultArgon2idParameters = {
  parallelism: 1,
  iterations: 3,
  memorySize: 65536,
  hashLength: 32,
  outputType: 'binary' as const,
};
let derivations = Promise.resolve();

export function isVaultPin(pin: Uint8Array): boolean {
  return pin.length === 6 && pin.every((byte) => byte >= 48 && byte <= 57);
}

export function createPinMethodId(crypto: Crypto): string {
  return encodeBytes(crypto.getRandomValues(new Uint8Array(32)));
}

/** Short PINs remain guessable offline. This increases attack cost, not PIN entropy. */
export class PinUnlock implements VaultUnlock {
  private epoch = 0;
  private secretBytes: Uint8Array | undefined;
  private identity: string | undefined;
  private controller = new AbortController();

  constructor(private readonly readDisposablePin: (signal: AbortSignal) => Promise<Uint8Array>) {}

  async secret(input: WrappingContext): Promise<Uint8Array> {
    const parsed = wrappingContextSchema.safeParse(input);

    if (!parsed.success || parsed.data.method !== pinMethod || parsed.data.methodId.length !== 43) {
      throw new VaultError('pin-invalid');
    }

    const context = parsed.data;
    const identity = JSON.stringify([context.ownerId, context.deviceId, context.origin, context.methodId]);

    const cached = this.cachedSecret(identity);

    if (cached) {
      return cached;
    }

    const epoch = this.epoch;
    const signal = this.controller.signal;
    let pin: Uint8Array | undefined;
    let secret: Uint8Array | undefined;

    try {
      const suppliedPin = await this.readDisposablePin(signal);

      pin = suppliedPin;

      this.current(epoch, signal);

      if (!isVaultPin(pin)) {
        throw new VaultError('pin-invalid');
      }

      const result = await queueDerivation(signal, async () => {
        this.current(epoch, signal);
        // Another call on this instance may have populated the cache while this one waited.
        const queuedCache = this.cachedSecret(identity);

        if (queuedCache) {
          return queuedCache;
        }

        const derived = await argon2id({
          ...vaultArgon2idParameters,
          password: suppliedPin,
          salt: decodeBytes(context.methodId, 32),
        });

        try {
          this.current(epoch, signal);
          this.identity = identity;
          this.secretBytes = Uint8Array.from(derived);

          return Uint8Array.from(derived);
        } finally {
          derived.fill(0);
        }
      });

      secret = result;
      this.current(epoch, signal);

      return result;
    } catch (error) {
      secret?.fill(0);
      this.current(epoch, signal);

      throw error instanceof VaultError ? error : new VaultError('unavailable');
    } finally {
      pin?.fill(0);
    }
  }

  cancel(): void {
    this.epoch++;
    this.controller.abort();
    this.controller = new AbortController();
    this.secretBytes?.fill(0);
    this.secretBytes = undefined;
    this.identity = undefined;
  }

  private cachedSecret(identity: string): Uint8Array | undefined {
    if (this.secretBytes && this.identity !== identity) {
      throw new VaultError('unavailable');
    }

    return this.secretBytes && Uint8Array.from(this.secretBytes);
  }

  private current(epoch: number, signal: AbortSignal): void {
    if (epoch !== this.epoch || signal.aborted) {
      throw new VaultError('cancelled');
    }
  }
}

function queueDerivation(signal: AbortSignal, derive: () => Promise<Uint8Array>): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new VaultError('cancelled'));

    signal.addEventListener('abort', cancel, { once: true });
    // Each Argon2id run uses 64 MiB. A running derivation keeps its slot until it finishes.
    derivations = derivations.then(async () => {
      signal.removeEventListener('abort', cancel);

      if (signal.aborted) {
        return;
      }

      try {
        const result = await derive();

        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
  });
}
