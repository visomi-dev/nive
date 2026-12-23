import { VaultError, wrappingAad, type VaultUnlock, type WrappingContext } from '@visomi-stack/shared-db';
import { deviceCustodyContext } from '@visomi-stack/web-frontend-db';

// This input belongs only to combined passkeys. Wrappers add their own salt, nonce and context.
export const combinedPrfInput = new TextEncoder().encode('nive.vault.combined-passkey.prf.v1');
const pinKey = 'nive:combined-signup-pin:';

export function combinedPinSetup(view: Window | null, ownerId?: string): boolean {
  return Boolean(view && ownerId && view.sessionStorage.getItem(pinKey + ownerId));
}

export function preferCombinedPin(view: Window, ownerId: string): void {
  view.sessionStorage.setItem(pinKey + ownerId, '1');
}

type CombinedSecret = {
  ownerId: string;
  credentialId: string;
  clear: () => void;
  bind: (binding: WrappingContext, signal: AbortSignal) => VaultUnlock;
};

const pending = new WeakMap<Window, CombinedSecret>();

/** Own an already verified evaluation until the matching account and binding consume it. */
export function retainCombinedPrf(
  view: Window,
  ownerId: string,
  credentialId: string,
  output: Uint8Array,
  session: AbortSignal,
): void {
  pending.get(view)?.clear();

  let cleared = false;
  const clear = () => {
    cleared = true;
    output.fill(0);
    view.clearTimeout(timer);
    view.removeEventListener('pagehide', clear);
    session.removeEventListener('abort', clear);

    if (pending.get(view) === evaluation) {
      pending.delete(view);
    }
  };

  const evaluation: CombinedSecret = {
    ownerId,
    credentialId,
    clear,
    bind: (binding, signal) => {
      const usable = new Set([wrappingAad(binding), wrappingAad(deviceCustodyContext(binding))]);

      pending.delete(view);

      return {
        secret: async (context) => {
          if (cleared || signal.aborted || session.aborted || !usable.delete(wrappingAad(context))) {
            throw new VaultError('stale-operation');
          }

          const result = Uint8Array.from(output);

          if (!usable.size) {
            clear();
          }

          return result;
        },
        cancel: clear,
      };
    },
  };

  const timer = view.setTimeout(clear, 5 * 60_000);

  pending.set(view, evaluation);
  view.addEventListener('pagehide', clear, { once: true });
  session.addEventListener('abort', clear, { once: true });

  if (session.aborted) {
    clear();
  }
}

export function pendingCombinedCredential(view: Window, ownerId: string): string | undefined {
  const evaluation = pending.get(view);

  return evaluation?.ownerId === ownerId ? evaluation.credentialId : undefined;
}

export function takeCombinedPrf(
  view: Window | null,
  binding: WrappingContext,
  signal: AbortSignal,
): VaultUnlock | undefined {
  if (!view || signal.aborted || binding.method !== 'passkey-prf') {
    return undefined;
  }

  const evaluation = pending.get(view);

  if (
    evaluation?.ownerId === binding.ownerId &&
    evaluation.credentialId === binding.methodId &&
    binding.origin === view.location.origin
  ) {
    return evaluation.bind(binding, signal);
  }

  return undefined;
}
