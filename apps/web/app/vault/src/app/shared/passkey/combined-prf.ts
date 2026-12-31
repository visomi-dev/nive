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

type Retention = CombinedEvaluation & {
  bindings?: readonly WrappingContext[];
  source?: WrappingContext;
};

type PendingPrf = Retention & {
  ownerId: string;
  credentialId: string;
  claimed: Set<VaultPasskeyUse>;
  invalidated: AbortController;
  clear: () => void;
  active?: () => boolean;
  extend: (active: () => boolean) => void;
  restoreExpiry: () => void;
};

const pending = new WeakMap<Window, PendingPrf>();
const singleInput = new WeakMap<Window, Set<string>>();

export function useSinglePrf(view: Window, binding: WrappingContext): boolean {
  return singleInput.get(view)?.has(wrappingAad(binding)) ?? false;
}

export function retrySinglePrf(view: Window, binding: WrappingContext): void {
  const retry = singleInput.get(view) ?? new Set<string>();

  retry.add(wrappingAad(binding));
  singleInput.set(view, retry);
}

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
  evaluation: Retention,
  session: AbortSignal,
): void {
  clearCombinedPrf(view);

  if (session.aborted || Date.now() >= evaluation.expiresAt) {
    evaluation.discard();

    return;
  }

  let timer: number | undefined;
  const clear = () => {
    entry.discard();
    view.clearTimeout(timer);
    channel?.close();
    view.removeEventListener('pagehide', clear);
    session.removeEventListener('abort', clear);

    if (pending.get(view) === entry) {
      pending.delete(view);
    }

    entry.invalidated.abort();
  };
  const armExpiry = () => {
    const remaining = evaluation.expiresAt - Date.now();

    if (remaining <= 0) {
      clear();
    } else {
      timer = view.setTimeout(clear, remaining);
    }
  };
  const entry: PendingPrf = {
    ...evaluation,
    ownerId,
    credentialId,
    claimed: new Set(),
    invalidated: new AbortController(),
    clear,
    extend: (active) => {
      entry.active = active;
      entry.stopExpiry?.();
      view.clearTimeout(timer);
    },
    restoreExpiry: () => {
      if (!entry.active) {
        return;
      }

      if (entry.source) {
        clear();

        return;
      }

      entry.active = undefined;
      armExpiry();
    },
  };
  const channel = Object.keys(entry.keys).length ? vaultLockChannel(ownerId, clear) : undefined;

  pending.set(view, entry);
  view.addEventListener('pagehide', clear, { once: true });
  session.addEventListener('abort', clear, { once: true });
  armExpiry();
}

export function extendCombinedPrf(view: Window | null, ownerId: string, active: () => boolean): void {
  if (view) {
    currentPrf(view, ownerId)?.extend(active);
  }
}

export function restoreCombinedPrfExpiry(view: Window | null): void {
  if (view) {
    pending.get(view)?.restoreExpiry();
  }
}

export function clearCombinedPrfForBinding(view: Window | null, binding: WrappingContext): void {
  const entry = view && pending.get(view);

  if (entry?.ownerId !== binding.ownerId) {
    return;
  }

  const affectedSource = entry.source && sameScope(entry.source.key, binding.key);

  if (affectedSource || entry.bindings?.some(({ key }) => sameScope(key, binding.key))) {
    entry.clear();
  }
}

export function recheckCombinedPrf(
  view: Window | null,
  primary: WrappingContext,
  alternate: WrappingContext | undefined,
): void {
  const entry = view && pending.get(view);
  const changed = entry?.bindings?.some(
    (binding) =>
      sameScope(binding.key, primary.key) &&
      [primary, alternate].every((current) => !(current && wrappingAad(current) === wrappingAad(binding))),
  );

  if (changed) {
    entry?.clear();
  }
}

function sameScope(first: WrappingContext['key'], second: WrappingContext['key']): boolean {
  return (
    first.product === second.product &&
    first.domain === second.domain &&
    first.scope.kind === 'resource' &&
    second.scope.kind === 'resource' &&
    first.scope.tenantId === second.scope.tenantId &&
    first.scope.resourceId === second.scope.resourceId
  );
}

function valid(entry: PendingPrf): boolean {
  return entry.active ? entry.active() : Date.now() < entry.expiresAt;
}

function currentPrf(view: Window, ownerId: string): PendingPrf | undefined {
  const entry = pending.get(view);

  if (entry && (entry.ownerId !== ownerId || !valid(entry))) {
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

  if (!binding.use || entry?.credentialId !== binding.methodId || !matchesBinding(entry, binding)) {
    return false;
  }

  return binding.use === 'personal' ? entry.personalUnavailable : entry.householdUnavailable;
}

export function pendingCombinedCredential(
  view: Window,
  ownerId: string,
  use: VaultPasskeyUse,
  binding?: WrappingContext,
): string | undefined {
  const entry = availablePrf(view, ownerId, use);

  return entry && (binding ? matchesBinding(entry, binding) : !entry.bindings) ? entry.credentialId : undefined;
}

function matchesBinding(entry: PendingPrf, binding: WrappingContext): boolean {
  return !entry.bindings || entry.bindings.some((item) => wrappingAad(item) === wrappingAad(binding));
}

export function takeCombinedPrf(
  view: Window | null,
  context: WrappingContext,
  signal: AbortSignal,
  local = false,
  invalidated?: () => void,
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

  if (entry?.credentialId !== binding.methodId || (entry.bindings && !local) || !matchesBinding(entry, binding)) {
    return undefined;
  }

  entry.claimed.add(use);

  if (invalidated) {
    entry.invalidated.signal.addEventListener('abort', invalidated, { once: true });
  }

  return evaluatedVaultUnlock(
    binding,
    entry,
    signal,
    () => {
      if (invalidated) {
        entry.invalidated.signal.removeEventListener('abort', invalidated);
      }

      delete entry.keys[use];

      if (!entry.personalUnavailable && !entry.householdUnavailable && !Object.keys(entry.keys).length) {
        entry.clear();
      }
    },
    () => valid(entry),
  );
}

export function evaluatedVaultUnlock(
  binding: WrappingContext,
  evaluation: CombinedEvaluation,
  signal: AbortSignal,
  onConsumed: () => void = () => undefined,
  current: () => boolean = () => Date.now() < evaluation.expiresAt,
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
      const key = current() && evaluation.keys[use];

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
