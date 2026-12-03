import {
  type VaultUnlock,
  type KeyDomain,
  deviceProofSchema,
  deviceProofMessage,
  keyDomainId,
  VaultError,
  protocolIdSchema,
  signingPinSchema,
  wrappingContextSchema,
  type WrappingContext,
  type DeviceProof,
} from '@visomi-stack/shared-db';
import {
  WebCryptoDevices,
  createPinMethodId,
  createPrfCredential,
  deviceCustodyContext,
} from '@visomi-stack/web-frontend-db';
import { HttpErrorResponse } from '@angular/common/http';
import type { Location } from '@angular/common';
import { signal } from '@angular/core';
import type { Router } from '@angular/router';
import { z } from 'zod';

import type { VaultSession } from '../shared/vault/vault-session';
import type { AuthHttp } from '../auth/shared/http';
import type { DatabaseHttp } from '../shared/db/http';

import { registeredVaultMethod } from './example-vault-enrollment';
import { examplePrivatePath, vaultReviewParams, type ExampleTarget } from './example-contracts';

const verifiedPairingSchema = z.strictObject({
  requestId: protocolIdSchema,
  signer: signingPinSchema,
  verified: z.literal(true),
});

type VerifiedPairing = z.infer<typeof verifiedPairingSchema>;

export class ExamplePairingDraft {
  readonly dedicated = signal(false);

  constructor(
    private readonly target: ExampleTarget,
    private readonly view: Window,
    private readonly router: Router,
    private readonly location: Location,
    private readonly api: DatabaseHttp,
  ) {}

  draftKey(owner: string) {
    return `visomi.vault-pairing.v1:${owner}:${this.target.tenantId}:${this.target.scopeId}`;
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

    if (!draft.success) {
      return;
    }

    const { context, proof, verifiedPairing } = draft.data;
    const contextDomain = keyDomainId(ownerId, context.key);

    if (
      context.ownerId !== ownerId ||
      context.origin !== this.view.location.origin ||
      context.key.generation > key.generation ||
      contextDomain !== keyDomainId(ownerId, { ...key, generation: context.key.generation })
    ) {
      return;
    }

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
    const link = this.router.createUrlTree(['/security'], {
      queryParams: vaultReviewParams({ ...this.target, requestId: proof.requestId }),
    });

    return new URL(this.location.prepareExternalUrl(this.router.serializeUrl(link)), this.view.location.origin).href;
  }

  async publish(context: WrappingContext, proof: DeviceProof, abortSignal: AbortSignal) {
    const published = await this.api
      .vault(`${examplePrivatePath(this.target)}/devices/pairing`, proof, abortSignal)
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
}

export async function openPairingDevice(options: {
  auth: AuthHttp;
  view: Window;
  rpId: string;
  vault: VaultSession;
  drafts: ExamplePairingDraft;
  backed: boolean;
  ownerId: string;
  key: KeyDomain;
  draft: ReturnType<ExamplePairingDraft['readDraft']>;
  usePin: boolean;
  createNew: boolean;
  supplied?: Uint8Array;
  signal: AbortSignal;
}) {
  const {
    auth,
    view,
    rpId,
    vault,
    drafts,
    backed,
    ownerId,
    key,
    draft,
    usePin,
    createNew,
    supplied,
    signal: abortSignal,
  } = options;
  const base = {
    key,
    ownerId,
    deviceId: view.crypto.randomUUID(),
    method: usePin ? ('pin-argon2id' as const) : ('passkey-prf' as const),
    origin: view.location.origin,
  };
  let context: WrappingContext;
  let unlock: VaultUnlock | undefined;

  if (draft?.context.method === base.method && (!createNew || draft.dedicated)) {
    context = draft.context;
  } else if (usePin) {
    context = { ...base, methodId: createPinMethodId(view.crypto) };
  } else if (backed && !createNew) {
    const selected = await registeredVaultMethod(view, rpId, base, auth, abortSignal);

    context = selected.binding;
    unlock = selected.unlock;
  } else {
    const methodId = await createPrfCredential(
      {
        origin: base.origin,
        rpId,
        credentials: view.navigator.credentials,
        crypto: view.crypto,
      },
      abortSignal,
    );

    context = { ...base, methodId };
  }

  try {
    abortSignal.throwIfAborted();

    if (backed && context.deviceId !== draft?.context.deviceId) {
      drafts.save(context, { dedicated: createNew });
    }

    const previous = await vault.localBinding(deviceCustodyContext(context).key);

    const custody = await vault.device(context, rpId, previous ? 'resume' : true, supplied, unlock);

    return { context, custody };
  } finally {
    unlock?.cancel();
  }
}
