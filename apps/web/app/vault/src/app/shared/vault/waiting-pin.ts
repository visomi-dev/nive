import { VaultError, wrappingAad, type WrappingContext } from '@visomi-stack/shared-db';
import { PinUnlock, deviceCustodyContext, type BrowserVaultUnlock } from '@visomi-stack/web-frontend-db';

/** An opportunistic PIN unlock ends at the regular unlock screen on failure. */
export class WaitingPinFailed extends Error {}

export async function deriveWaitingPin(
  crypto: Crypto,
  binding: WrappingContext,
  pin: Uint8Array,
  signal: AbortSignal,
): Promise<CryptoKey> {
  const unlock = new PinUnlock(async () => pin);
  const cancel = () => unlock.cancel();
  let bytes: Uint8Array | undefined;
  let input: Uint8Array<ArrayBuffer> | undefined;

  signal.addEventListener('abort', cancel, { once: true });

  try {
    signal.throwIfAborted();

    const derived = await unlock.secret(binding);

    bytes = derived;
    signal.throwIfAborted();
    input = Uint8Array.from(bytes);

    const key = await crypto.subtle.importKey('raw', input, 'HKDF', false, ['deriveKey']);

    signal.throwIfAborted();

    return key;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    bytes?.fill(0);
    input?.fill(0);
    pin.fill(0);
  }
}

/** Transfer a claimed root to the open PIN vault, including its own historical resource wrappers. */
export function claimedPinUnlock(binding: WrappingContext, root: CryptoKey, closed: AbortSignal): BrowserVaultUnlock {
  let key: CryptoKey | undefined = root;
  const resource = wrappingAad(binding);
  const custody = wrappingAad(deviceCustodyContext(binding));
  const cancel = () => {
    key = undefined;
    closed.removeEventListener('abort', cancel);
  };

  closed.addEventListener('abort', cancel, { once: true });

  return {
    secret: async (context) => {
      const normalized = wrappingAad({ ...context, key: { ...context.key, generation: binding.key.generation } });

      if (!key || closed.aborted || (normalized !== resource && wrappingAad(context) !== custody)) {
        throw new VaultError('stale-operation');
      }

      return key;
    },
    cancel,
  };
}
