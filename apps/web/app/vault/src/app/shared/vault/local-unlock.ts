import {
  BrowserVault,
  type BrowserVaultUnlock,
  DeviceCustody,
  isVaultPin,
  PinUnlock,
  PrfUnlock,
  WebCryptoCipher,
  replicaId,
} from '@visomi-stack/web-frontend-db';
import {
  VaultError,
  wrappingAad,
  type VaultState,
  type WrappingContext,
  type KeyDomain,
} from '@visomi-stack/shared-db';

import { clearCombinedPrf, takeCombinedPrf } from '../passkey/combined-prf';
import type { ClientDatabase } from '../db/database';

import { vaultLockChannel } from './vault-auto-lock';
import { verifyVaultPasskey } from './unlock-passkeys';
import type { VaultSession } from './vault-session';

export function browserPrfUnlock(
  view: Window,
  rpId: string,
  options?: Partial<
    Pick<ConstructorParameters<typeof PrfUnlock>[0], 'cancellation' | 'beforeAssertion' | 'credentials'>
  >,
): PrfUnlock {
  const { location, navigator, crypto } = view;

  if (!view.isSecureContext || view.top !== view || location.hostname !== rpId) {
    throw new VaultError('origin-mismatch');
  }

  return new PrfUnlock({
    origin: location.origin,
    verification: verifyVaultPasskey(view),
    rpId,
    credentials: navigator.credentials,
    crypto,
    requireOfflineOwner: true,
    onCancel: () => clearCombinedPrf(view),
    ...options,
  });
}

export function devicePrfUnlock(
  view: Window | null,
  binding: WrappingContext,
  rpId: string,
  signal: AbortSignal,
  credentials?: CredentialsContainer,
) {
  if (!vaultOriginMatches(view, binding.origin)) {
    throw new VaultError('origin-mismatch');
  }

  return browserPrfUnlock(view, rpId, credentials && { credentials }).forDevice(binding, signal);
}

function vaultBindingUnlock(view: Window, rpId: string, pin?: Uint8Array) {
  return pin ? new PinUnlock(async () => Uint8Array.from(pin)) : browserPrfUnlock(view, rpId);
}

function createBrowserVault(
  view: Window,
  rpId: string,
  context: WrappingContext,
  {
    storage,
    pin,
    onLock,
    onState,
  }: {
    storage: Awaited<ReturnType<ClientDatabase['vault']>>;
    pin: Uint8Array | undefined;
    onLock: () => void;
    onState: (state: VaultState) => void;
  },
): BrowserVault {
  const channel = vaultLockChannel(context.ownerId, onLock);
  const unlock = vaultBindingUnlock(view, rpId, pin);

  return new BrowserVault(context.ownerId, storage, unlock, new WebCryptoCipher(view.crypto), {
    changed: onState,
    channel,
  });
}

/** Open the note and its signing identity under the same explicit gesture. */
export async function openVaultDevice(
  vault: VaultSession,
  binding: WrappingContext,
  rpId: string,
  options: {
    initialKey?: Uint8Array;
    initialize?: boolean;
    provision?: boolean | 'resume';
    pin?: Uint8Array;
    combinePrf?: boolean;
    evaluated?: BrowserVaultUnlock;
    credentials?: CredentialsContainer;
    prf?: PrfUnlock;
    signal: AbortSignal;
    current: () => void;
  },
) {
  const { pin, signal, current, evaluated } = options;
  const initialize = options.initialize ?? false;
  const provision = options.provision ?? false;

  if (!evaluated && (!options.combinePrf || pin || vault.openedWithPrimary(binding))) {
    await vault.connect(binding, rpId, initialize, {
      pin,
      initialKey: options.initialKey,
      ...(options.prf && { unlock: options.prf }),
    });

    current();

    return vault.device(binding, rpId, provision, pin, options.prf);
  }

  let unlock = evaluated;

  if (!unlock) {
    const requested = await vault.deviceUnlock(binding, rpId, signal, options.credentials);

    unlock = requested;
  }

  try {
    current();

    await vault.connect(binding, rpId, initialize, { unlock, initialKey: options.initialKey });

    current();

    const custody = await vault.device(binding, rpId, provision, undefined, unlock);

    return custody;
  } catch (error) {
    current();
    vault.lockContext(binding);

    throw error;
  } finally {
    if (!evaluated) {
      unlock.cancel();
    }
  }
}

/** Transfer connection ownership only after local custody and persisted generation checks succeed. */
export async function openLocalVault(options: {
  vault: VaultSession;
  database: ClientDatabase;
  key: Omit<KeyDomain, 'generation'>;
  rpId: string;
  pin?: Uint8Array;
  /** Use only on an explicit unlock action. Passive resume requires already-open custody. */
  allowPasskey?: boolean;
  view?: Window | null;
  method?: WrappingContext['method'];
  ownerId: string;
  signal: AbortSignal;
  current: () => void;
  accepted?: () => void;
}) {
  const { vault, database, key, rpId, pin, allowPasskey, method, ownerId, signal, current } = options;
  const binding = await vault.localLatestBinding(key);

  current();

  if (binding?.ownerId !== ownerId) {
    throw new VaultError('recovery-required');
  }

  const requested = method ?? (pin ? 'pin-argon2id' : undefined);
  const alternate = await requestedAlternate(vault, binding, method, requested);

  current();

  let storage: Awaited<ReturnType<ClientDatabase['replica']>> | undefined;

  try {
    const identity = await openLocalDevice(vault, binding, rpId, {
      alternate,
      view: options.view,
      explicit: requested !== undefined,
      pin,
      allowPasskey,
      credentials: acceptedCredentials(options.view, options.accepted),
      signal,
      current,
    });

    current();

    const connection = await database.replica(ownerId, signal);

    storage = connection;
    current();
    const id = replicaId(ownerId, binding.key, binding.key.scope);
    const pinned = await storage.pin(id);

    current();

    if (alternate && pinned.generation > binding.key.generation) {
      throw new VaultError('primary-required');
    }

    if (alternate) {
      await completeLocalAlternate(vault, binding, alternate, current);
    }

    return { binding, custody: identity, storage, pinned };
  } catch (error) {
    storage?.close();

    if (!signal.aborted) {
      vault.lockContext(binding);
    }

    throw error;
  }
}

function acceptedCredentials(view: Window | null | undefined, accepted?: () => void): CredentialsContainer | undefined {
  if (!accepted) {
    return undefined;
  }

  const credentials = view?.navigator?.credentials;

  if (!credentials) {
    return undefined;
  }

  return {
    async get(options) {
      const result = await credentials.get(options);

      if (result?.type === 'public-key' && !options?.signal?.aborted) {
        accepted();
      }

      return result;
    },
    create: (options) => credentials.create(options),
    preventSilentAccess: () => credentials.preventSilentAccess(),
    store: (value) => credentials.store(value),
  };
}

async function completeLocalAlternate(
  vault: VaultSession,
  binding: WrappingContext,
  alternate: WrappingContext,
  current: () => void,
): Promise<void> {
  const retained = await vault.localAlternate(binding);

  current();

  if (!retained || wrappingAad(retained) !== wrappingAad(alternate)) {
    throw new VaultError('primary-required');
  }

  vault.completeAlternate(binding);
}

async function openLocalDevice(
  vault: VaultSession,
  binding: WrappingContext,
  rpId: string,
  {
    alternate,
    view,
    credentials,
    explicit,
    pin,
    allowPasskey,
    signal,
    current,
  }: {
    alternate?: WrappingContext;
    view?: Window | null;
    credentials?: CredentialsContainer;
    explicit: boolean;
    pin?: Uint8Array;
    allowPasskey?: boolean;
    signal: AbortSignal;
    current: () => void;
  },
) {
  if (alternate) {
    const evaluated = pin ? undefined : takeCombinedPrf(view ?? null, alternate, signal);

    return vault.openAlternate(binding, alternate, rpId, signal, { pin, credentials, ...(evaluated && { evaluated }) });
  }

  if (!explicit && !allowPasskey && vault.canResume(binding)) {
    vault.resume(binding);

    return vault.device(binding, rpId);
  }

  const combined = !pin && takeCombinedPrf(view ?? null, binding, signal);

  if (combined) {
    try {
      const opened = await openVaultDevice(vault, binding, rpId, { evaluated: combined, signal, current });

      return opened;
    } finally {
      combined.cancel();
    }
  }

  if (!pin && !allowPasskey) {
    throw new VaultError('recovery-required');
  }

  return openVaultDevice(vault, binding, rpId, { pin, combinePrf: allowPasskey, signal, current, credentials });
}

async function requestedAlternate(
  vault: VaultSession,
  binding: WrappingContext,
  method?: WrappingContext['method'],
  requested?: WrappingContext['method'],
) {
  const alternate = await (method && method !== binding.method ? vault.localAlternate(binding) : undefined);

  if (requested && requested !== (alternate ?? binding).method) {
    throw new VaultError('recovery-required');
  }

  return alternate;
}

type OpenStorage = () => ReturnType<ClientDatabase['vault']>;

export type BrowserVaultScope = { vault: BrowserVault; storage: Awaited<ReturnType<OpenStorage>> };

export async function openBrowserScope({
  scopes,
  id,
  context,
  view,
  rpId,
  pin,
  alternate,
  changedMethod,
  openStorage,
  onLock,
  onState,
}: {
  scopes: Map<string, BrowserVaultScope>;
  id: string;
  context: WrappingContext;
  view: Window;
  rpId: string;
  pin?: Uint8Array;
  alternate?: WrappingContext;
  changedMethod: boolean;
  openStorage: OpenStorage;
  onLock: () => void;
  onState: (vault: BrowserVault, state: VaultState) => void;
}) {
  if (!alternate && context.method === 'pin-argon2id' && (!pin || !isVaultPin(pin))) {
    throw new VaultError('pin-invalid');
  }

  if ((alternate ?? context).method === 'pin-argon2id' || changedMethod) {
    scopes.get(id)?.vault.close(false);
    scopes.delete(id);
  }

  const existing = scopes.get(id);

  if (existing) {
    return existing;
  }

  const storage = await openStorage();
  const vault = createBrowserVault(view, rpId, context, {
    storage,
    pin,
    onLock,
    onState: (state) => onState(vault, state),
  });

  const scope = { vault, storage };

  scopes.set(id, scope);

  return scope;
}

type DeviceUnlock =
  BrowserVaultUnlock | { primary: WrappingContext; binding: WrappingContext; unlock: BrowserVaultUnlock };

export async function openDeviceCustody({
  devices,
  id,
  binding,
  view,
  rpId,
  provision,
  pin,
  unlock,
  openStorage,
}: {
  devices: Map<string, DeviceCustody>;
  id: string;
  binding: WrappingContext;
  view: Window;
  rpId: string;
  provision: boolean | 'resume';
  pin?: Uint8Array;
  unlock?: DeviceUnlock;
  openStorage: OpenStorage;
}): Promise<DeviceCustody> {
  const alternate = unlock && 'binding' in unlock ? unlock : undefined;
  const cached = devices.get(id);
  const usePin = binding.method === 'pin-argon2id';
  const verifyPin = provision === 'resume' && usePin;

  if (!alternate && cached?.ready && provision !== true && !verifyPin) {
    return cached;
  }

  if (!alternate && binding.method === 'pin-argon2id') {
    requirePin(pin);
    cached?.close();
    devices.delete(id);
  }

  const device = await restoreDevice(devices, id, binding, { openStorage, pin, view, rpId });

  await device.unlock(provision, unlock && 'secret' in unlock ? unlock : undefined, alternate);

  return device;
}

async function restoreDevice(
  devices: Map<string, DeviceCustody>,
  id: string,
  binding: WrappingContext,
  { openStorage, pin, view, rpId }: { openStorage: OpenStorage; pin?: Uint8Array; view: Window; rpId: string },
): Promise<DeviceCustody> {
  const existing = devices.get(id);

  if (existing) {
    return existing;
  }

  const storage = await openStorage();
  const credential = vaultBindingUnlock(view, rpId, pin);
  const device = new DeviceCustody(storage, binding, credential, view.crypto);

  devices.set(id, device);

  return device;
}

function requirePin(pin: Uint8Array | undefined): void {
  if (!pin || !isVaultPin(pin)) {
    throw new VaultError('pin-invalid');
  }
}

function vaultOriginMatches(view: Window | null, origin: string): view is Window {
  return Boolean(view?.isSecureContext && view.location.origin === origin);
}

export function requireVaultView(view: Window | null, origin: string): Window {
  if (!vaultOriginMatches(view, origin)) {
    throw new VaultError('unavailable');
  }

  return view;
}
