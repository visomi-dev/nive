import {
  BrowserVault,
  type BrowserVaultUnlock,
  DeviceCustody,
  isVaultPin,
  PinUnlock,
  type PrfUnlock,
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

import { takeCombinedPrf } from '../passkey/combined-prf';
import type { ClientDatabase } from '../db/database';

import { vaultLockChannel } from './vault-auto-lock';
import { browserPrfUnlock, evaluateLocalPasskey } from './local-passkey-unlock';
import type { VaultSession } from './vault-session';
import { WaitingPinFailed } from './waiting-pin';

export { browserPrfUnlock, devicePrfUnlock, requireVaultView } from './local-passkey-unlock';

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
    retainPin?: boolean;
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

    await vault.connect(binding, rpId, initialize, {
      unlock,
      initialKey: options.initialKey,
      ...(options.retainPin && { retainPin: true }),
    });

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

type LocalOpen = {
  vault: VaultSession;
  database: ClientDatabase;
  memory?: boolean;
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
  localGesture?: boolean;
  heldPasskeyOnly?: boolean;
  waitingPin?: boolean;
  waitingPasskey?: (publish: () => void, discard: () => void) => void;
  opening?: { primary: WrappingContext; method: WrappingContext; cancel: () => void };
};

type LocalPasskey = Awaited<ReturnType<typeof evaluateLocalPasskey>>;

async function readLocalWrappers({ vault, key, ownerId, current, pin, method, waitingPin, opening }: LocalOpen) {
  const binding = await vault.localLatestBinding(key);

  current();

  if (binding?.ownerId !== ownerId) {
    throw waitingPin ? new WaitingPinFailed() : new VaultError('recovery-required');
  }

  const requested = method ?? (pin ? 'pin-argon2id' : undefined);
  const alternate = await requestedAlternate(vault, binding, method, requested).catch((error: unknown) => {
    if (waitingPin) {
      vault.dropWaitingFor(binding);

      throw new WaitingPinFailed();
    }

    throw error;
  });

  current();

  if (
    opening &&
    (wrappingAad(binding) !== wrappingAad(opening.primary) ||
      wrappingAad(alternate ?? binding) !== wrappingAad(opening.method))
  ) {
    opening.cancel();

    throw new VaultError('stale-operation');
  }

  return { binding, alternate, explicit: requested !== undefined };
}

async function prepareLocalUnlock(
  options: LocalOpen,
  { binding, alternate, explicit }: Awaited<ReturnType<typeof readLocalWrappers>>,
  credentials: CredentialsContainer | undefined,
): Promise<{ unlock?: BrowserVaultUnlock; prf?: LocalPasskey }> {
  const { vault, rpId, pin, view, signal, allowPasskey, localGesture, waitingPin } = options;
  const selected = alternate ?? binding;

  if (waitingPin) {
    const unlock = takeWaitingPin(vault, selected);

    if (options.opening) {
      signal.addEventListener('abort', unlock.cancel, { once: true });
    }

    return { unlock };
  }

  if (pin || (!explicit && !allowPasskey && vault.canResume(binding))) {
    return {};
  }

  const combined = takeHeldPasskey(options, selected);

  if (combined) {
    return { unlock: combined };
  }

  const alreadyOpen = !alternate && vault.openedWithPrimary(binding);

  if (!localGesture || !allowPasskey || selected.method !== 'passkey-prf' || alreadyOpen) {
    return {};
  }

  const prf = await evaluateLocalPasskey(vault, selected, rpId, { signal, view: view ?? null, credentials });

  return { unlock: prf.unlock, prf };
}

function takeHeldPasskey(
  { view, signal, localGesture, heldPasskeyOnly = false, opening }: LocalOpen,
  binding: WrappingContext,
): BrowserVaultUnlock | undefined {
  const unlock = takeCombinedPrf(view ?? null, binding, signal, heldPasskeyOnly || localGesture, opening?.cancel);

  if (!unlock && heldPasskeyOnly) {
    throw new VaultError('unavailable');
  }

  return unlock;
}

function takeWaitingPin(vault: VaultSession, binding: WrappingContext): BrowserVaultUnlock {
  const unlock = vault.takeWaitingPin(binding);

  if (!unlock) {
    throw new WaitingPinFailed();
  }

  return unlock;
}

/** Transfer connection ownership only after local custody and persisted generation checks succeed. */
export async function openLocalVault(options: LocalOpen) {
  const { vault, rpId, pin, allowPasskey, signal, current, waitingPin } = options;
  const wrappers = await readLocalWrappers(options);
  const { binding, alternate } = wrappers;
  let storage: Awaited<ReturnType<ClientDatabase['replica']>> | undefined;
  let prepared: Awaited<ReturnType<typeof prepareLocalUnlock>> | undefined;

  try {
    const credentials = acceptedCredentials(options.view, options.accepted);
    const request = await prepareLocalUnlock(options, wrappers, credentials);

    prepared = request;

    const custody = await openLocalDevice(vault, binding, rpId, {
      ...wrappers,
      pin,
      allowPasskey,
      credentials,
      evaluated: request.unlock,
      retainPin: Boolean(waitingPin && !alternate),
      signal,
      current,
    });

    current();

    const connection = await openLocalReplica(options, binding);

    storage = connection;

    const pinned = await checkLocalGeneration(connection, wrappers, options);

    commitLocalPasskey(request.prf, binding, options.waitingPasskey);

    return { binding, custody, storage, pinned };
  } catch (error) {
    storage?.close();
    prepared?.unlock?.cancel();
    prepared?.prf?.cancel();

    if (!(error instanceof WaitingPinFailed) && !signal.aborted) {
      vault.lockContext(binding);
    }

    throw waitingPin ? new WaitingPinFailed() : error;
  } finally {
    if (options.opening && waitingPin && prepared?.unlock) {
      signal.removeEventListener('abort', prepared.unlock.cancel);
    }
  }
}

function openLocalReplica({ database, ownerId, signal, memory }: LocalOpen, binding: WrappingContext) {
  return memory ? database.replica(ownerId, signal, binding) : database.replica(ownerId, signal);
}

async function checkLocalGeneration(
  storage: Awaited<ReturnType<ClientDatabase['replica']>>,
  { binding, alternate }: Awaited<ReturnType<typeof readLocalWrappers>>,
  { vault, ownerId, waitingPin, current }: LocalOpen,
) {
  current();
  const id = replicaId(ownerId, binding.key, binding.key.scope);
  const pinned = await storage.pin(id);

  current();

  if ((alternate || waitingPin) && pinned.generation > binding.key.generation) {
    throw new VaultError('primary-required');
  }

  if (alternate) {
    await completeLocalAlternate(vault, binding, alternate, current);
  }

  return pinned;
}

function commitLocalPasskey(
  prf: LocalPasskey | undefined,
  binding: WrappingContext,
  keep: LocalOpen['waitingPasskey'],
): void {
  if (!prf) {
    return;
  }

  if (keep) {
    keep(() => prf.retain(binding), prf.cancel);
  } else {
    prf.cancel();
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
    credentials,
    explicit,
    pin,
    allowPasskey,
    signal,
    current,
    evaluated,
    retainPin,
  }: {
    alternate?: WrappingContext;
    credentials?: CredentialsContainer;
    explicit: boolean;
    pin?: Uint8Array;
    allowPasskey?: boolean;
    signal: AbortSignal;
    current: () => void;
    evaluated?: BrowserVaultUnlock;
    retainPin: boolean;
  },
) {
  if (alternate) {
    return vault.openAlternate(binding, alternate, rpId, signal, { pin, credentials, ...(evaluated && { evaluated }) });
  }

  if (!explicit && !allowPasskey && vault.canResume(binding)) {
    vault.resume(binding);

    return vault.device(binding, rpId);
  }

  if (evaluated) {
    try {
      const opened = await openVaultDevice(vault, binding, rpId, { evaluated, signal, current, retainPin });

      return opened;
    } finally {
      if (!retainPin) {
        evaluated.cancel();
      }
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
  retainPin,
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
  retainPin?: boolean;
  changedMethod: boolean;
  openStorage: OpenStorage;
  onLock: () => void;
  onState: (vault: BrowserVault, state: VaultState) => void;
}) {
  if (!alternate && !retainPin && context.method === 'pin-argon2id' && (!pin || !isVaultPin(pin))) {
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
    if (!unlock) {
      requirePin(pin);
    }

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
