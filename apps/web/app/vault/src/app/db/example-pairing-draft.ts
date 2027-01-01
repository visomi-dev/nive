import {
  type KeyDomain,
  deviceProofSchema,
  deviceProofMessage,
  keyDomainId,
  VaultError,
  protocolIdSchema,
  signingPinSchema,
  wrappingContextSchema,
  type WrappingContext,
  type VaultPasskeyUse,
  type DeviceProof,
} from '@visomi-stack/shared-db';
import {
  WebCryptoCipher,
  WebCryptoDevices,
  type BrowserVaultUnlock,
  type PreparedKeyWrap,
  type PrfUnlock,
  createPinMethodId,
  deviceCustodyContext,
} from '@visomi-stack/web-frontend-db';
import { HttpErrorResponse } from '@angular/common/http';
import type { Location } from '@angular/common';
import { signal } from '@angular/core';
import type { Router } from '@angular/router';
import { z } from 'zod';
import type { AuthHttp } from '@nive/web-angular/auth/shared/http';

import { browserPrfUnlock } from '../shared/vault/local-unlock';
import type { VaultSession } from '../shared/vault/vault-session';
import { listVaultPasskeyIds } from '../shared/vault/unlock-passkeys';
import type { DatabaseHttp } from '../shared/db/http';
import { vaultStorageKey } from '../shared/storage/local-data';

import type { ExamplePairingEnrollment } from './example-pairing-enrollment';
import type { ExamplePairingPasskey } from './example-pairing-passkey';
import type { VaultRoster } from './example-membership';
import { requestPairingProof, refreshPairingProof } from './example-pairing-proof';
import {
  readRecovery,
  readRecoveryWords,
  requireRecoveryGeneration,
  requireSupportedRecoveryFile,
} from './example-vault-recovery';
import { registeredVaultMethod } from './vault-enrollment';
import { vaultLocalKey, vaultPrivatePath, vaultReviewParams, type VaultTarget } from './vault-contracts';

const verifiedPairingSchema = z.strictObject({
  requestId: protocolIdSchema,
  signer: signingPinSchema,
  verified: z.literal(true),
});

type VerifiedPairing = z.infer<typeof verifiedPairingSchema>;

export class ExamplePairingDraft {
  private preparedRequest?: { ownerId: string; roster: VaultRoster; credentialIds?: readonly string[] };

  readonly dedicated = signal(false);

  constructor(
    private readonly target: VaultTarget,
    private readonly view: Window,
    private readonly router: Router,
    private readonly location: Location,
    private readonly apiOptions: { api: DatabaseHttp; use: VaultPasskeyUse; inviteId?: string },
  ) {}

  prepare(ownerId: string, roster: VaultRoster, credentialIds?: readonly string[]): void {
    this.preparedRequest = { ownerId, roster, credentialIds };
  }

  async openRequest(options: {
    auth: AuthHttp;
    enrollment: ExamplePairingEnrollment;
    passkey: ExamplePairingPasskey;
    vault: VaultSession;
    rpId: string;
    backed: boolean;
    ownerId: string;
    usePin: boolean;
    supplied?: Uint8Array;
    recovery: File | string | null;
    passphrase?: string;
    words?: string;
    signal: AbortSignal;
    preparing: () => void;
    evaluate?: PairingDeviceOptions['evaluate'];
  }) {
    const { enrollment, passkey, ownerId, backed, usePin, recovery, signal: abortSignal } = options;
    const authority = await this.recoveryAuthority(ownerId, options);
    const cached = this.preparedForRequest({ ...options, recovery: recovery ?? options.words ?? null });
    const registry = await (cached?.roster ?? this.freshRoster(enrollment, ownerId, abortSignal));

    if (authority) {
      requireRecoveryGeneration(authority, registry);
    }

    const draft = backed ? this.readDraft(ownerId, registry.key) : undefined;
    const gesture = backed && !usePin ? passkey.gesture('continue', false) : undefined;
    const { context, custody, prepared } = await openPairingDevice({
      ...options,
      view: this.view,
      drafts: this,
      key: registry.key,
      use: this.apiOptions.use,
      draft,
      prf:
        gesture &&
        browserPrfUnlock(this.view, options.rpId, {
          cancellation: abortSignal,
          beforeAssertion: gesture,
        }),
      credentialIds: cached?.credentialIds,
      confirmBinding:
        cached &&
        (async () => {
          const current = await enrollment.roster(ownerId, abortSignal);
          const existing = await enrollment.registeredBinding(current);

          if (existing || keyDomainId(ownerId, current.key) !== keyDomainId(ownerId, registry.key)) {
            throw new VaultError('revision-conflict');
          }
        }),
    });

    try {
      options.preparing();
      const enrolled = registry.devices.some(
        (device) => device.id === context.deviceId && device.ownerId === ownerId && !device.revokedAt,
      );
      const proof = await this.proofFor(context, custody, {
        draft,
        registry,
        abortSignal,
        backed,
        enrolled,
        recovering: Boolean(authority),
      });

      prepared?.expireAt(Date.parse(proof.expiresAt));

      const fingerprint = await new WebCryptoDevices(this.view.crypto).fingerprint(proof);

      return { context, custody, proof, fingerprint, prepared, authority, registry, enrolled };
    } catch (error) {
      prepared?.discard();

      throw error;
    }
  }

  draftKey(owner: string) {
    const key = vaultStorageKey(`visomi.vault-pairing.v1:${owner}:${this.target.tenantId}:${this.target.scopeId}`);

    return this.apiOptions.inviteId ? `${key}:${this.apiOptions.inviteId}` : key;
  }

  readDraft(ownerId: string, key: WrappingContext['key']) {
    const raw = this.view.localStorage.getItem(this.draftKey(ownerId));

    if (!raw) {
      return;
    }

    let value: unknown;

    try {
      value = JSON.parse(raw);
    } catch {
      return;
    }
    const draft = z
      .strictObject({
        context: wrappingContextSchema,
        proof: deviceProofSchema.optional(),
        dedicated: z.literal(true).optional(),
        published: z.boolean().optional(),
        recovering: z.boolean().optional(),
        verifiedPairing: verifiedPairingSchema.optional(),
      })
      .safeParse(value);

    if (draft.success && draft.data.context.key.product !== key.product) {
      throw new VaultError('unsupported-version');
    }

    if (!draft.success || !this.matchesDraftContext(draft.data.context, ownerId, key)) {
      return;
    }

    const { context, proof, verifiedPairing } = draft.data;
    const contextDomain = keyDomainId(ownerId, context.key);

    const staleRequest = verifiedPairing && verifiedPairing.requestId !== proof?.requestId;
    const proofMismatch =
      proof &&
      (proof.deviceId !== context.deviceId ||
        proof.ownerId !== ownerId ||
        keyDomainId(ownerId, proof.key) !== contextDomain);

    if (staleRequest || proofMismatch) {
      return;
    }

    return draft.data;
  }

  save(
    context: WrappingContext,
    state: {
      proof?: DeviceProof;
      published?: boolean;
      recovering?: boolean;
      dedicated?: boolean;
      verifiedPairing?: VerifiedPairing;
    } = {},
  ) {
    const previous = this.readDraft(context.ownerId, context.key);
    const retained = previous?.context.deviceId === context.deviceId && previous.dedicated === true;
    const dedicated = state.dedicated === true || retained;

    this.dedicated.set(dedicated);

    this.view.localStorage.setItem(
      this.draftKey(context.ownerId),
      JSON.stringify({ ...state, context, dedicated: dedicated ? true : undefined }),
    );
  }

  clearRecovery(context: WrappingContext, proof: DeviceProof): void {
    const draft = this.readDraft(context.ownerId, context.key);

    if (draft?.context.deviceId === context.deviceId && draft.proof?.requestId === proof.requestId) {
      this.view.localStorage.removeItem(this.draftKey(context.ownerId));
    }
  }

  retired(error: unknown) {
    return (
      error instanceof HttpErrorResponse && error.status === 404 && error.error?.error === 'device_challenge_invalid'
    );
  }

  async resume(ownerId: string, key: KeyDomain, abortSignal: AbortSignal) {
    const draft = this.readDraft(ownerId, key);

    this.dedicated.set(draft?.dedicated === true);

    if (draft?.proof && !draft.recovering) {
      const fingerprint = await new WebCryptoDevices(this.view.crypto).fingerprint(draft.proof);

      abortSignal.throwIfAborted();

      return {
        context: draft.context,
        proof: draft.proof,
        fingerprint,
        token: JSON.stringify(draft.proof),
        reviewLink: this.reviewLink(draft.proof),
        authenticatedSigner: draft.verifiedPairing?.signer,
      };
    }

    return null;
  }

  reviewLink(proof: DeviceProof) {
    const link = this.router.createUrlTree(['/vault/pairing'], {
      queryParams: vaultReviewParams({ ...this.target, requestId: proof.requestId }),
    });

    return new URL(this.location.prepareExternalUrl(this.router.serializeUrl(link)), this.view.location.origin).href;
  }

  async publish(context: WrappingContext, proof: DeviceProof, abortSignal: AbortSignal) {
    const published = await this.apiOptions.api
      .vault(`${vaultPrivatePath(this.target)}/devices/pairing`, proof, abortSignal, 'POST', { waitIfLimited: true })
      .catch((error: unknown) => {
        if (this.retired(error)) {
          this.save(context);
        }

        throw error;
      });
    const confirmed = deviceProofSchema.parse(published);

    if (deviceProofMessage(confirmed) !== deviceProofMessage(proof) || confirmed.proof !== proof.proof) {
      throw new VaultError('corrupt');
    }

    this.save(context, { proof, published: true });
  }

  private matchesDraftContext(context: WrappingContext, ownerId: string, key: KeyDomain): boolean {
    return (
      context.ownerId === ownerId &&
      (context.method !== 'passkey-prf' || context.use === this.apiOptions.use) &&
      context.origin === this.view.location.origin &&
      context.key.generation <= key.generation &&
      keyDomainId(ownerId, context.key) === keyDomainId(ownerId, { ...key, generation: context.key.generation })
    );
  }

  private preparedForRequest({
    ownerId,
    recovery,
    usePin,
  }: {
    ownerId: string;
    recovery: File | string | null;
    usePin: boolean;
  }) {
    const prepared = this.preparedRequest;

    this.preparedRequest = undefined;

    return !recovery && !usePin && prepared?.ownerId === ownerId ? prepared : undefined;
  }

  private async freshRoster(enrollment: ExamplePairingEnrollment, ownerId: string, abortSignal: AbortSignal) {
    const roster = await enrollment.roster(ownerId, abortSignal);
    const existing = await enrollment.registeredBinding(roster);

    if (existing) {
      throw new VaultError('revision-conflict');
    }

    return roster;
  }

  private async recoveryAuthority(
    ownerId: string,
    {
      recovery,
      passphrase,
      words,
      signal: abortSignal,
    }: {
      recovery: File | string | null;
      passphrase?: string;
      words?: string;
      signal: AbortSignal;
    },
  ) {
    if (words !== undefined) {
      return readRecoveryWords(
        this.apiOptions.api,
        vaultPrivatePath(this.target),
        { ownerId, origin: this.view.location.origin, key: vaultLocalKey(this.target) },
        words,
        abortSignal,
      );
    }

    if (!recovery) {
      return;
    }

    const key = vaultLocalKey(this.target);

    await requireSupportedRecoveryFile(recovery);

    return readRecovery(recovery, key, ownerId, this.view.location.origin, passphrase).catch(() => {
      throw new VaultError('recovery-file-invalid');
    });
  }

  private async proofFor(
    context: WrappingContext,
    custody: Awaited<ReturnType<VaultSession['device']>>,
    options: {
      draft: ReturnType<ExamplePairingDraft['readDraft']>;
      registry: VaultRoster;
      abortSignal: AbortSignal;
      backed: boolean;
      enrolled: boolean;
      recovering: boolean;
    },
  ) {
    const { draft, registry, abortSignal, backed, enrolled, recovering } = options;
    const proof = draft?.context.deviceId === context.deviceId ? draft.proof : undefined;

    if (proof && !refreshPairingProof(proof, backed, recovering, enrolled)) {
      return proof;
    }

    const keys = await custody.publicKeys();

    return requestPairingProof(this.apiOptions.api, vaultPrivatePath(this.target), custody, {
      ownerId: context.ownerId,
      deviceId: context.deviceId,
      keys,
      key: registry.key,
      backed,
      abortSignal,
    });
  }
}

type PairingDeviceOptions = {
  auth: AuthHttp;
  view: Window;
  rpId: string;
  vault: VaultSession;
  drafts: ExamplePairingDraft;
  backed: boolean;
  ownerId: string;
  key: KeyDomain;
  use: VaultPasskeyUse;
  draft: ReturnType<ExamplePairingDraft['readDraft']>;
  usePin: boolean;
  supplied?: Uint8Array;
  signal: AbortSignal;
  prf?: PrfUnlock;
  credentials?: CredentialsContainer;
  credentialIds?: readonly string[];
  evaluate?: (
    context: Omit<WrappingContext, 'methodId'>,
    retained?: WrappingContext,
  ) => Promise<{
    binding: WrappingContext;
    unlock: BrowserVaultUnlock;
  }>;
  confirmBinding?: () => Promise<void>;
};

function pairingContext({ key, ownerId, view, usePin, use }: PairingDeviceOptions): Omit<WrappingContext, 'methodId'> {
  return {
    key,
    ownerId,
    deviceId: view.crypto.randomUUID(),
    method: usePin ? 'pin-argon2id' : 'passkey-prf',
    ...(usePin ? {} : { use }),
    origin: view.location.origin,
  };
}

async function selectPairingBinding(options: PairingDeviceOptions) {
  const { draft, usePin, view } = options;
  const base = pairingContext(options);
  const retained = draft?.context.method === base.method && draft.context.use === base.use ? draft.context : undefined;

  if (usePin) {
    return { context: retained ?? { ...base, methodId: createPinMethodId(view.crypto) } };
  }

  if (options.evaluate) {
    const { binding, unlock } = await options.evaluate(base, retained);
    const cipher = new WebCryptoCipher(view.crypto);

    try {
      const secret = await unlock.secret(binding);
      const prepared = await cipher.prepareWrap(secret, binding, options.signal);

      return { context: binding, unlock, prepared };
    } catch (error) {
      unlock.cancel();

      throw error;
    }
  }

  return selectRegisteredPairing(options, base, retained);
}

async function selectRegisteredPairing(
  options: PairingDeviceOptions,
  base: Omit<WrappingContext, 'methodId'>,
  retained: WrappingContext | undefined,
) {
  const { view, rpId, auth, signal: cancellation } = options;
  let credentialIds = options.credentialIds;

  if (!credentialIds?.length) {
    const directory = await listVaultPasskeyIds(auth, cancellation);

    credentialIds = directory.credentialIds;
  }

  const context = retained && credentialIds.includes(retained.methodId) ? retained : base;
  let prepared: PreparedKeyWrap | undefined;

  try {
    const prf =
      options.prf ?? browserPrfUnlock(view, rpId, options.credentials && { credentials: options.credentials });
    const selected = await registeredVaultMethod(prf, context, auth, cancellation, {
      credentialIds,
      consumeResource: async (binding, secret) => {
        const wrap = await new WebCryptoCipher(view.crypto).prepareWrap(secret, binding, cancellation);

        prepared = wrap;
      },
    });

    return { context: selected.binding, unlock: selected.unlock, prepared };
  } catch (error) {
    prepared?.discard();

    throw error;
  }
}

export async function openPairingDevice(options: PairingDeviceOptions) {
  const { rpId, vault, drafts, backed, draft, supplied, signal: abortSignal } = options;
  const { context, unlock, prepared } = await selectPairingBinding(options);

  try {
    await options.confirmBinding?.();

    abortSignal.throwIfAborted();

    if (backed && context.deviceId !== draft?.context.deviceId) {
      drafts.save(context);
    }

    const previous = await vault.localBinding(deviceCustodyContext(context).key);
    const custody = await vault.device(context, rpId, previous ? 'resume' : true, supplied, unlock);

    abortSignal.throwIfAborted();

    return { context, custody, prepared };
  } catch (error) {
    prepared?.discard();

    throw error;
  } finally {
    unlock?.cancel();
  }
}
