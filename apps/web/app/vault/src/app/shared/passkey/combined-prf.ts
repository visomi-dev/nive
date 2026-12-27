import type { BrowserVaultUnlock } from '@visomi-stack/web-frontend-db';
import {
  VaultError,
  wrappingAad,
  wrappingContextSchema,
  type VaultPasskeyUse,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { deviceCustodyContext } from '@visomi-stack/web-frontend-db';

import { vaultLockChannel } from '../vault/vault-auto-lock';
import { vaultStorageKey } from '../storage/local-data';

import type { CombinedEvaluation } from './combined-webauthn';

const pinKey = vaultStorageKey('nive:combined-signup-pin:');

export function combinedPinSetup(view: Window | null, ownerId?: string): boolean {
  return Boolean(view && ownerId && view.sessionStorage.getItem(pinKey + ownerId));
}

export function preferCombinedPin(view: Window, ownerId: string): void {
  view.sessionStorage.setItem(pinKey + ownerId, '1');
}

type PendingPrf = CombinedEvaluation & {
  ownerId: string;
  credentialId: string;
  claimed: Set<VaultPasskeyUse>;
  clear: () => void;
};

const pending = new WeakMap<Window, PendingPrf>();

export function clearCombinedPrf(view: Window | null): void {
  if (view) {
    pending.get(view)?.clear();
  }
}

export function clearCombinedPrfForOtherOwner(view: Window | null, ownerId: string | undefined): void {
  const entry = view && pending.get(view);

  if (entry && entry.ownerId !== ownerId) {
    entry.clear();
  }
}

/** Own verified keys only for this document and this authenticated session. */
export function retainCombinedPrf(
  view: Window,
  ownerId: string,
  credentialId: string,
  evaluation: CombinedEvaluation,
  session: AbortSignal,
): void {
  clearCombinedPrf(view);

  if (session.aborted || Date.now() >= evaluation.expiresAt) {
    evaluation.discard();

    return;
  }

  const clear = () => {
    entry.discard();
    view.clearTimeout(timer);
    channel?.close();
    view.removeEventListener('pagehide', clear);
    session.removeEventListener('abort', clear);

    if (pending.get(view) === entry) {
      pending.delete(view);
    }
  };
  const entry: PendingPrf = { ...evaluation, ownerId, credentialId, claimed: new Set(), clear };
  const timer = view.setTimeout(clear, entry.expiresAt - Date.now());
  const channel = Object.keys(entry.keys).length ? vaultLockChannel(ownerId, clear) : undefined;

  pending.set(view, entry);
  view.addEventListener('pagehide', clear, { once: true });
  session.addEventListener('abort', clear, { once: true });
}

function currentPrf(view: Window, ownerId: string): PendingPrf | undefined {
  const entry = pending.get(view);

  if (entry && (entry.ownerId !== ownerId || Date.now() >= entry.expiresAt)) {
    entry.clear();

    return undefined;
  }

  return entry;
}

function availablePrf(view: Window, ownerId: string, use: VaultPasskeyUse): PendingPrf | undefined {
  const entry = currentPrf(view, ownerId);

  return entry?.keys[use] && !entry.claimed.has(use) ? entry : undefined;
}

export function combinedPrfUnavailable(view: Window, binding: WrappingContext): boolean {
  const entry = currentPrf(view, binding.ownerId);

  if (!binding.use || entry?.credentialId !== binding.methodId) {
    return false;
  }

  return binding.use === 'personal' ? entry.personalUnavailable : entry.householdUnavailable;
}

export function pendingCombinedCredential(view: Window, ownerId: string, use: VaultPasskeyUse): string | undefined {
  return availablePrf(view, ownerId, use)?.credentialId;
}

export function takeCombinedPrf(
  view: Window | null,
  context: WrappingContext,
  signal: AbortSignal,
): BrowserVaultUnlock | undefined {
  if (!view || signal.aborted || !pending.has(view)) {
    return undefined;
  }

  const binding = wrappingContextSchema.parse(context);
  const { use } = binding;

  if (!use || binding.origin !== view.location.origin) {
    return undefined;
  }

  const entry = availablePrf(view, binding.ownerId, use);

  if (entry?.credentialId !== binding.methodId) {
    return undefined;
  }

  entry.claimed.add(use);

  return evaluatedVaultUnlock(binding, entry, signal, () => {
    delete entry.keys[use];

    if (!entry.personalUnavailable && !entry.householdUnavailable && !Object.keys(entry.keys).length) {
      entry.clear();
    }
  });
}

export function evaluatedVaultUnlock(
  binding: WrappingContext,
  evaluation: CombinedEvaluation,
  signal: AbortSignal,
  onConsumed: () => void = () => undefined,
): BrowserVaultUnlock {
  const use = binding.use;

  if (!use || !evaluation.keys[use]) {
    throw new VaultError('unsupported-prf');
  }

  const allowed = new Set([wrappingAad(binding), wrappingAad(deviceCustodyContext(binding))]);
  const clear = () => {
    allowed.clear();
    signal.removeEventListener('abort', clear);
    onConsumed();
  };

  signal.addEventListener('abort', clear, { once: true });

  return {
    secret: async (requested) => {
      const key = Date.now() < evaluation.expiresAt && evaluation.keys[use];

      if (!key || signal.aborted || !allowed.delete(wrappingAad(requested))) {
        throw new VaultError('stale-operation');
      }

      if (!allowed.size) {
        clear();
      }

      return key;
    },
    cancel: clear,
  };
}
