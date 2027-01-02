/* eslint-disable max-lines -- Enrollment, bootstrap and roster checks share the vault setup transaction. */
import {
  type BrowserVaultUnlock,
  type DeviceCustody,
  replicaId,
  createPinMethodId,
  deviceCustodyContext,
  isVaultPin,
} from '@visomi-stack/web-frontend-db';
import { HttpErrorResponse } from '@angular/common/http';
import {
  keyDomainId,
  VaultError,
  wrappingAad,
  type KeyDomain,
  type MembershipHead,
  type VaultPasskeyUse,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import type { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { pendingCombinedCredential, takeCombinedPrf } from '../shared/passkey/combined-prf';
import type { ClientDatabase } from '../shared/db/database';
import { listVaultPasskeyIds } from '../shared/vault/unlock-passkeys';
import { browserPrfUnlock, openVaultDevice } from '../shared/vault/local-unlock';
import { LocalCombinedPrfUnavailable } from '../shared/vault/local-passkey-unlock';
import type { VaultSession } from '../shared/vault/vault-session';
import { VaultUnlockPaused } from '../shared/db/vault-retry';
import type { DatabaseHttp } from '../shared/db/http';

import { removeUnlinkedReviewCopies } from './kept-change-storage';
import { vaultLocalKey, rosterSchema, type VaultTarget } from './vault-contracts';
import { rollbackVaultDenial } from './vault-workspace-product';
import { checkMembership, matchesCurrentDevice, type VaultRoster } from './example-membership';
import type { VaultResource } from './vault-resource';
import type { VaultWorkspace } from './vault-workspace';
import type { VaultWorkspaces } from './vault-workspaces';
import type { ExampleRecoverySetup } from './example-recovery-setup';
import { recoveryDeferralStatus } from './deferred-recovery';

export async function openWorkspaceDevice(options: {
  view: Window;
  key: KeyDomain;
  ownerId: string;
  rpId: string;
  signal: AbortSignal;
  existing?: WrappingContext;
  heldPasskeyOnly?: boolean;
  pin?: Uint8Array;
  initialKey?: Uint8Array;
  enrolled: boolean;
  backedSample: boolean;
  use: VaultPasskeyUse;
  auth: AuthHttp;
  vault: VaultSession;
  current: () => void;
}) {
  const { rpId, signal, existing, pin, enrolled, backedSample, vault, current } = options;
  let binding = existing;
  let evaluated: BrowserVaultUnlock | undefined;

  try {
    if (!binding) {
      const selected = await createVaultBinding(options);

      binding = selected.binding;
      evaluated = selected.evaluated;

      current();
    }

    requirePasskeyBindingUse(binding, options.use);

    if ((binding.method === 'pin-argon2id') !== Boolean(pin)) {
      throw new VaultError(pin ? 'pin-invalid' : 'unsupported-prf');
    }

    const custodyExists = await vault.localBinding(deviceCustodyContext(binding).key);

    current();

    if (!custodyExists && enrolled) {
      throw new VaultError('device-approval-required');
    }

    const existingProvision = backedSample && !enrolled ? 'resume' : false;
    const provision = custodyExists ? existingProvision : true;
    const custody = await openVaultDevice(vault, binding, rpId, {
      initialize: !existing,
      initialKey: options.initialKey,
      provision,
      pin,
      combinePrf: backedSample,
      evaluated,
      signal,
      current,
    });

    return { binding, custody };
  } catch (error) {
    if (binding && backedSample && !enrolled && !signal.aborted) {
      vault.lockContext(binding);
    }

    throw error;
  } finally {
    evaluated?.cancel();
  }
}

async function createVaultBinding({
  view,
  key,
  ownerId,
  rpId,
  signal,
  pin,
  use,
  auth,
  heldPasskeyOnly,
}: Parameters<typeof openWorkspaceDevice>[0]): Promise<{ binding: WrappingContext; evaluated?: BrowserVaultUnlock }> {
  const context = {
    key,
    ownerId,
    deviceId: view.crypto.randomUUID(),
    method: pin ? 'pin-argon2id' : 'passkey-prf',
    ...(pin ? {} : { use }),
    origin: view.location.origin,
  } satisfies Omit<WrappingContext, 'methodId'>;

  if (pin) {
    return { binding: { ...context, methodId: createPinMethodId(view.crypto) } };
  }

  const { credentialIds } = await listVaultPasskeyIds(auth, signal);
  const combinedId = pendingCombinedCredential(view, ownerId, use);

  if (combinedId && credentialIds.includes(combinedId)) {
    const binding = { ...context, methodId: combinedId };
    const evaluated = takeCombinedPrf(view, binding, signal);

    if (evaluated) {
      return { binding, evaluated };
    }
  }

  // The retained result can expire while enrollment checks which credentials are registered.
  if (heldPasskeyOnly) {
    throw new VaultError('unavailable');
  }

  const prf = browserPrfUnlock(view, rpId);
  const selected = await registeredVaultMethod(prf, context, auth, signal, { credentialIds });

  return { binding: selected.binding, evaluated: selected.unlock };
}

export async function registeredVaultMethod(
  prf: ReturnType<typeof browserPrfUnlock>,
  context: Omit<WrappingContext, 'methodId'>,
  auth: AuthHttp,
  signal: AbortSignal,
  {
    credentialIds,
    consumeResource,
  }: {
    credentialIds?: readonly string[];
    consumeResource?: (binding: WrappingContext, secret: Uint8Array) => Promise<void>;
  } = {},
) {
  const credentials = await (credentialIds ? undefined : listVaultPasskeyIds(auth, signal));
  const ids = credentialIds ?? credentials?.credentialIds ?? [];

  signal.throwIfAborted();

  if (!ids.length) {
    throw new VaultError('passkey-required');
  }

  const selected = await prf.forRegisteredDevice(context, ids, signal, consumeResource);

  try {
    const active = await listVaultPasskeyIds(auth, signal);

    signal.throwIfAborted();

    if (!active.credentialIds.includes(selected.binding.methodId)) {
      throw new VaultError('passkey-not-registered');
    }

    return selected;
  } catch (error) {
    selected.unlock.cancel();

    throw error;
  }
}

/** Install only after verifying the recipient delivery and the independent approver pin. */
export async function installApprovedKey(options: {
  database: ClientDatabase;
  vault: VaultSession;
  context: WrappingContext;
  signal: AbortSignal;
  backed: boolean;
  roster: () => Promise<ReturnType<typeof rosterSchema.parse>>;
  install: (resume: boolean) => Promise<void>;
  invitation?: MembershipHead;
  epoch: number;
}) {
  const { database, vault, context, signal, backed, roster, install, epoch } = options;
  const storage = await database.replica(context.ownerId, signal);
  const id = replicaId(context.ownerId, context.key, context.key.scope);

  try {
    const registry = await (backed ? roster() : undefined);

    if (registry?.household && options.invitation) {
      await retireRevokedCustody(vault, database, context, options.invitation, signal);
    }

    const installed = await vault.localBinding(context.key);
    const resume = options.invitation && installed && wrappingAad(installed) === wrappingAad(context);

    if (installed && !resume) {
      const previouslyVerified = await storage.hasVerifiedControl(id);

      if (
        !registry ||
        registry.devices.some((device) => device.id === installed.deviceId) ||
        registry.devices.every(
          (device) => !(device.id === context.deviceId && device.ownerId === context.ownerId && !device.revokedAt),
        ) ||
        previouslyVerified
      ) {
        throw new VaultError('revision-conflict');
      }

      const local = await database.vault(context.ownerId, signal);

      try {
        await local.discardUnusedBinding(installed);
      } finally {
        local.close();
      }
    }

    signal.throwIfAborted();

    await install(Boolean(resume));

    await storage.advanceControl(id, {
      generation: context.key.generation,
      epoch,
    });
  } finally {
    storage.close();
  }
}

async function retireRevokedCustody(
  vault: VaultSession,
  database: ClientDatabase,
  next: WrappingContext,
  head: MembershipHead,
  signal: AbortSignal,
) {
  const previous = await vault.localLatestBinding(next.key);

  if (!previous || previous.deviceId === next.deviceId) {
    return;
  }

  if (
    previous.ownerId !== next.ownerId ||
    previous.key.generation >= next.key.generation ||
    !head.previouslyEnrolled.has(previous.deviceId) ||
    head.members.has(previous.deviceId)
  ) {
    throw new VaultError('revision-conflict');
  }

  database.discardReplica?.(previous.ownerId, previous.key);

  const local = await database.vault(previous.ownerId, signal);

  try {
    signal.throwIfAborted();

    await local.deleteWorkspace(previous, next.key.generation);

    await removeUnlinkedReviewCopies(database, previous, signal).catch(() => undefined);
  } finally {
    local.close();
  }
}

type InitializeVaultOptions = {
  path: string;
  target: VaultTarget;
  view: Window;
  ownerId: string;
  rpId: string;
  pin?: Uint8Array;
  api: DatabaseHttp;
  auth: AuthHttp;
  vault: VaultSession;
  backedSample: boolean;
  use: VaultPasskeyUse;
  deferred?: boolean;
  heldPasskeyOnly?: boolean;
  recovery: ExampleRecoverySetup;
  signal: AbortSignal;
  current: () => void;
};

export async function initializeVault(options: InitializeVaultOptions) {
  const { view, ownerId, target, signal } = options;
  const lock = `nive:bootstrap:${keyDomainId(ownerId, { ...vaultLocalKey(target), generation: 1 })}`;
  const initialize = () => initializeVaultLocked(options);

  return view.navigator.locks ? view.navigator.locks.request(lock, { signal }, initialize) : initialize();
}

async function initializeVaultLocked(options: InitializeVaultOptions) {
  const { path, target, view, ownerId, pin, api, vault, backedSample, recovery, signal, current } = options;
  const registry = await initialRegistry(api, target, path, signal, current);
  const key = initialWorkspaceKey(target, ownerId, options.use, registry);
  const existing = await vault.localBinding(key);

  current();

  if (options.heldPasskeyOnly && (existing || registry)) {
    throw new VaultError('unavailable');
  }

  if (!existing && registry) {
    throw new VaultError('device-approval-required');
  }

  const initialKey =
    backedSample && !registry && !existing ? view.crypto.getRandomValues(new Uint8Array(32)) : undefined;

  try {
    const { binding, custody } = await openWorkspaceDevice({
      ...options,
      key,
      existing,
      initialKey,
      enrolled: Boolean(registry),
    });

    current();

    if (registry) {
      return { binding, custody, registry };
    }

    try {
      const deferred = await canDeferRecovery(api, path, signal, options.deferred);
      const committed = await recovery.bootstrap(path, binding, custody, {
        abortSignal: signal,
        backupNow: backedSample && options.use === 'personal',
        deferred,
        initialKey,
        pin,
      });

      return { ...committed, binding, custody };
    } catch (error) {
      if (backedSample && !signal.aborted) {
        vault.lockContext(binding);
      }

      throw error;
    }
  } finally {
    initialKey?.fill(0);
  }
}

function initialWorkspaceKey(
  target: VaultTarget,
  ownerId: string,
  use: VaultPasskeyUse,
  registry: VaultRoster | undefined,
): KeyDomain {
  const key = registry?.key ?? { ...vaultLocalKey(target), generation: 1 };
  const expected = { ...vaultLocalKey(target), generation: key.generation };

  if (
    keyDomainId(ownerId, key) !== keyDomainId(ownerId, expected) ||
    (registry && Boolean(registry.household) !== (use === 'household'))
  ) {
    throw new VaultError('corrupt');
  }

  return key;
}

export function requirePasskeyBindingUse(binding: WrappingContext | undefined, use: VaultPasskeyUse): void {
  if (binding?.method === 'passkey-prf' && binding.use !== use) {
    throw new VaultError('recovery-required');
  }
}

async function canDeferRecovery(api: DatabaseHttp, path: string, signal: AbortSignal, requested?: boolean) {
  if (!requested) {
    return false;
  }

  try {
    const response = await api.vault(`${path}/recovery-deferral`, undefined, signal);

    return recoveryDeferralStatus.parse(response).eligible;
  } catch (error) {
    if (error instanceof HttpErrorResponse && error.status === 404) {
      return false;
    }

    throw error;
  }
}

async function initialRegistry(
  api: DatabaseHttp,
  target: VaultTarget,
  path: string,
  signal: AbortSignal,
  current: () => void,
) {
  let registry;

  try {
    const response = await api.vault(`${path}/devices`, undefined, signal);

    current();
    registry = rosterSchema.parse(response);
  } catch (error) {
    if (rollbackVaultDenial(error, target.product)) {
      throw new VaultError('unsupported-version');
    }

    if (!(error instanceof HttpErrorResponse) || error.error?.error !== 'key_scope_uninitialized') {
      throw error;
    }
  }

  if (registry?.phase === 'rotating') {
    throw new VaultError('unavailable');
  }

  return registry;
}

export async function withVaultPin(value: string, expected: string, work: (pin: Uint8Array) => Promise<void>) {
  const pin = new TextEncoder().encode(value);

  try {
    if (value !== expected || !isVaultPin(pin)) {
      throw new VaultError('pin-invalid');
    }

    await work(pin);
  } finally {
    pin.fill(0);
  }
}

export async function openWithBindingRefresh(
  open: () => Promise<void>,
  refresh: () => Promise<void>,
  current: () => void,
  unsupportedPrf: () => void,
): Promise<void> {
  try {
    await open();
  } catch (error) {
    try {
      current();

      if (
        error instanceof VaultError &&
        error.code === 'unsupported-prf' &&
        !(error instanceof LocalCombinedPrfUnavailable)
      ) {
        unsupportedPrf();
      }

      await (error instanceof VaultUnlockPaused ? undefined : refresh());
    } catch {
      // Keep the open failure even if the view or binding refresh failed.
    }

    throw error;
  }

  current();

  await refresh();
}

export function openVaultBinding({
  resource,
  target,
  rpId,
  initialize,
  backed,
  deferred,
  deferServer,
  pin,
  heldPasskeyOnly,
  returnRequest,
  accepted,
  localGesture,
  waitingPin,
  sharedOpening,
  opened,
  refresh,
  current,
  unsupportedPrf,
}: {
  resource: VaultResource;
  target: VaultTarget;
  rpId: string;
  initialize: boolean;
  backed: boolean;
  deferred?: boolean;
  deferServer: boolean;
  pin?: Uint8Array;
  heldPasskeyOnly?: boolean;
  returnRequest?: AbortSignal;
  accepted?: () => void;
  localGesture?: boolean;
  waitingPin?: boolean;
  sharedOpening?: { primary: WrappingContext; method: WrappingContext };
  opened?: () => void;
  refresh: () => Promise<void>;
  current: () => void;
  unsupportedPrf: () => void;
}): Promise<void> {
  const explicit = backed && !initialize;
  const method = pin || waitingPin ? 'pin-argon2id' : 'passkey-prf';
  const syncMode = explicit && (method === 'passkey-prf' || waitingPin) ? 'verify' : 'sync';

  return openWithBindingRefresh(
    async () => {
      await resource.unlock(target, rpId, initialize, pin, {
        mode: deferServer ? 'local' : syncMode,
        method: explicit ? method : undefined,
        ...(deferred && { deferred }),
        ...(heldPasskeyOnly && { heldPasskeyOnly }),
        ...(returnRequest && { returnRequest }),
        ...(accepted && { accepted }),
        ...(localGesture && { localGesture }),
        ...(waitingPin && { waitingPin }),
        ...(sharedOpening && { sharedOpening }),
      });

      opened?.();
    },
    refresh,
    current,
    pin ? () => undefined : unsupportedPrf,
  );
}

export async function pinInitializedVault({
  database,
  vault,
  ownerId,
  target,
  binding,
  custody,
  registry,
  abortSignal,
  current,
}: {
  database: ClientDatabase;
  vault: VaultSession;
  ownerId: string;
  target: VaultTarget;
  binding: WrappingContext;
  custody: DeviceCustody;
  registry: VaultRoster;
  abortSignal: AbortSignal;
  current: () => void;
}) {
  const matches = await matchesCurrentDevice(registry, binding, custody);

  current();

  if (!matches) {
    vault.lockContext(binding);

    throw new VaultError('recovery-required');
  }

  const storage = await database.replica(ownerId, abortSignal);

  try {
    current();
    const { key } = binding;
    const id = replicaId(ownerId, key, key.scope);
    const verified = await checkMembership(registry, ownerId, storage, vaultLocalKey(target));

    await storage.advanceControl(id, { epoch: registry.epoch, generation: key.generation });

    current();

    return { storage, verified };
  } catch (error) {
    storage.close();

    throw error;
  }
}

export async function readVaultBinding({
  vault,
  directory,
  target,
  abortSignal,
  localOnly,
  backed,
  pauseUnlock,
  current,
}: {
  vault: VaultSession;
  directory: VaultWorkspaces;
  target: VaultTarget;
  abortSignal: AbortSignal;
  localOnly: boolean;
  backed: boolean;
  pauseUnlock?: boolean;
  current: () => void;
}) {
  const binding = await vault.localLatestBinding(vaultLocalKey(target));

  if (!backed) {
    current();

    return { state: { binding, phase: 'unknown' as const }, alternate: undefined };
  }

  const state = await (localOnly
    ? directory.verifiedEnrollment(binding, abortSignal)
    : directory.enrollment(target, binding, abortSignal, pauseUnlock));

  current();
  const paired = state?.phase === 'enrolled' && state.binding;
  const alternate = await (paired ? vault.localAlternate(paired) : undefined);

  current();

  return { state, alternate };
}

export function openWithVaultPin(
  choices: Pick<
    VaultWorkspace,
    'showPin' | 'canInitialize' | 'resumingPinSetup' | 'pinSetupSelected' | 'backedSample' | 'enrolled'
  >,
  { value, confirmation, initialize }: { value: string; confirmation: string; initialize: boolean },
  open: (pin: Uint8Array) => Promise<void>,
): Promise<void> {
  const resuming = choices.resumingPinSetup();
  const pinSelected = resuming || choices.pinSetupSelected();
  const backedSetup = !choices.backedSample || (choices.canInitialize() && pinSelected);

  if (initialize && (!choices.showPin() || !backedSetup)) {
    throw new VaultError('unsupported-prf');
  }

  if (!initialize && choices.backedSample && !choices.enrolled()) {
    throw new VaultError('unavailable');
  }

  return withVaultPin(value, initialize && !resuming ? confirmation : value, open);
}
