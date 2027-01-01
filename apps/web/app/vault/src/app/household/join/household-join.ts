import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { HttpErrorResponse } from '@angular/common/http';
import { DOCUMENT, Location } from '@angular/common';
import {
  Component,
  DestroyRef,
  afterNextRender,
  afterRenderEffect,
  inject,
  signal as stateSignal,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { Router } from '@angular/router';
import {
  householdInviteLinkSchema,
  householdInvitePreviewSchema,
  householdLedgerObjectId,
  type HouseholdInviteLink,
} from '@nive/household';
import {
  VaultError,
  deviceChallengeSchema,
  keyDomainId,
  type DeviceProof,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { isVaultPin } from '@visomi-stack/web-frontend-db';
import { LoadingSkeleton, Button, Field, Heading, LinkButton, PinInput, Text } from '@nive/web-angular/ui';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Session } from '@nive/web-angular/auth/session/session';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';

import { type ExamplePairingDraft } from '../../db/example-pairing-draft';
import { type ExamplePairingEnrollment, withPairingPin } from '../../db/example-pairing-enrollment';
import { ExamplePairingExchange } from '../../db/example-pairing-exchange';
import { ExamplePairingPasskey } from '../../db/example-pairing-passkey';
import { clearCombinedPrf } from '../../shared/passkey/combined-prf';
import { pairedHouseholdReturn } from '../../vault/vault-navigation';
import { CreatePasskeyLink } from '../../shared/passkey/create-passkey-link';
import { VaultPinHelpLink } from '../../shared/vault/vault-pin-help-link/vault-pin-help-link';
import { vaultLocalKey, type VaultAddress, type VaultTarget } from '../../db/vault-contracts';
import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { DatabaseHttp } from '../../shared/db/http';
import { vaultMessage, vaultWorkspaceNotice } from '../../shared/vault/vault-messages';
import { VaultSession } from '../../shared/vault/vault-session';
import { HouseholdApi } from '../household-api';
import { vaultStorageKey } from '../../shared/storage/local-data';

const route = '/household/invite';
const storageKey = vaultStorageKey('nive:household-invite');
const disconnected = () => false;

type Pending = {
  context: WrappingContext;
  proof: DeviceProof;
  custody?: Awaited<ReturnType<VaultSession['device']>>;
};
type Preview = ReturnType<typeof householdInvitePreviewSchema.parse>;

function expiredInvite(error: unknown) {
  return (
    error instanceof HttpErrorResponse && error.status === 404 && error.error?.error === 'household_invite_unavailable'
  );
}

@Component({
  selector: 'app-household-join',
  imports: [
    ActionRow,
    AuthShell,
    CreatePasskeyLink,
    VaultPinHelpLink,
    LoadingSkeleton,
    Button,
    Field,
    Heading,
    LinkButton,
    PinInput,
    Text,
  ],
  providers: [AuthHttp, DatabaseHttp, VaultProfile, VaultWorkspaces, HouseholdApi],
  templateUrl: './household-join.html',
})
export class HouseholdJoin {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly location = inject(Location);
  private readonly router = inject(Router);
  private readonly api = inject(HouseholdApi);
  private readonly vault = inject(VaultSession);
  private readonly profile = inject(VaultProfile);
  private readonly workspaces = inject(VaultWorkspaces);
  private readonly destroy = inject(DestroyRef);

  private readonly focusStep = stateSignal(false);
  private readonly lifetime = new AbortController();
  private readonly passkey = new ExamplePairingPasskey(this.view!);
  private readonly exchange = new ExamplePairingExchange(
    this.view!,
    (proof, active, message) => this.call({ step: 'code', requestId: proof.requestId, message }, active),
    disconnected,
    expiredInvite,
    {
      cancelRequest: (proof) => this.call({ step: 'cancel', requestId: proof.requestId }),
    },
  );
  private readonly stepHeading = viewChild<ElementRef<HTMLElement>>('stepHeading');

  protected readonly pending = stateSignal<Pending | null>(null);

  private readonly cleanup = this.destroy.onDestroy(() => {
    this.exchange.clearRecipient();
    this.lifetime.abort();
    const pending = this.pending();

    if (pending) {
      this.vault.lockContext(pending.context);
    }
  });

  private link?: HouseholdInviteLink;
  private target?: VaultTarget;
  private drafts?: ExamplePairingDraft;
  private enrollment?: ExamplePairingEnrollment;
  private credentialIds?: readonly string[];

  protected readonly links = inject(SurfaceLinks);
  protected readonly session = inject(Session);

  protected readonly loading = stateSignal(true);
  protected readonly busy = stateSignal(false);
  protected readonly accepted = stateSignal(false);
  protected readonly preview = stateSignal<Preview | null>(null);
  protected readonly error = stateSignal('');
  protected readonly needsFirstPasskey = stateSignal(false);
  protected readonly pinSelected = stateSignal(false);
  protected readonly pin = stateSignal('');
  protected readonly confirmation = stateSignal('');
  protected readonly passkeyAction = this.passkey.action;
  protected readonly pairingCode = this.exchange.code;
  protected readonly approval = this.exchange.approval;
  protected readonly ended = this.exchange.recipientEnd;
  protected readonly returnTo = route;

  protected next(): void {
    this.accepted.set(true);
    this.focusStep.set(true);
  }

  protected continuePasskey(): void {
    this.passkey.continue();
  }

  protected async request(usePin: boolean): Promise<void> {
    const preview = this.preview();
    const session = this.session.user();
    const drafts = this.drafts;

    if (!this.accepted() || !this.view || !preview || !session || !drafts || this.busy()) {
      return;
    }

    const code = usePin ? this.takePin(true) : undefined;

    if (usePin && !code) {
      return;
    }

    await this.run(async (signal) => {
      const rpId = this.profile.rpId();
      const prf = usePin ? undefined : this.passkey.unlock(rpId, signal, 'continue');
      const localDraft = drafts.readDraft(session.id, preview.key);

      try {
        await withPairingPin(code, signal, async () => {
          const { context, custody, prepared } = await this.api.provision({
            rpId,
            drafts,
            backed: true,
            ownerId: session.id,
            key: preview.key,
            use: 'household',
            draft: localDraft,
            usePin,
            supplied: code,
            signal,
            prf,
            credentialIds: this.credentialIds,
          });

          try {
            const keys = await custody.publicKeys();
            const raw = await this.call({ step: 'request', device: { deviceId: context.deviceId, keys } }, signal);
            const challenge = deviceChallengeSchema.parse(raw);

            if (
              challenge.ownerId !== session.id ||
              challenge.deviceId !== context.deviceId ||
              challenge.keys.signing !== keys.signing ||
              challenge.keys.encryption !== keys.encryption ||
              keyDomainId(session.id, challenge.key) !== keyDomainId(session.id, context.key)
            ) {
              throw new VaultError('corrupt');
            }

            const proof = await custody.prove(challenge);

            drafts.save(context, { proof });

            this.exchange.approval.set('waiting');

            await this.exchange.startRecipient(proof, signal, {
              pin: code,
              prepared,
              publish: async (active) => {
                await this.call({ step: 'publish', proof }, active);
              },
            });

            const pending = { context, custody, proof };

            this.pending.set(pending);
            this.focusStep.set(true);
            this.watch(pending, signal);
          } catch (error) {
            prepared?.discard();
            this.vault.lockContext(context);

            throw error;
          }
        });
      } finally {
        prf?.cancel();
      }
    });
  }

  protected async finish(): Promise<void> {
    const pending = this.pending();
    const signer = this.exchange.authenticatedSigner;
    const enrollment = this.enrollment;
    const target = this.target;

    if (!pending || !signer || !enrollment || !target || this.approval() !== 'approved' || this.busy()) {
      return;
    }

    const provisioned = this.exchange.takePin();
    const usePin = pending.context.method === 'pin-argon2id';
    const pin = provisioned ?? (usePin ? this.takePin() : undefined);

    if (usePin && !pin) {
      return;
    }

    await this.run((signal) =>
      withPairingPin(pin, signal, async () => {
        const prf = usePin ? undefined : this.passkey.unlock(this.profile.rpId(), signal, 'finish');

        try {
          const completed = await enrollment.install(pending.context, pending.proof, {
            signer,
            signal,
            pin,
            verifyPin: !provisioned,
            prepared: this.exchange.wrappingCapability(),
            custodyReady: pending.custody?.ready,
            prf,
            exactSigner: true,
          });

          if (!completed) {
            throw new VaultError('unavailable');
          }

          this.clearLink();
          this.view?.localStorage.removeItem(this.drafts!.draftKey(pending.context.ownerId));
          this.exchange.clearRecipient();

          await this.router.navigate(['/household'], {
            queryParams: { tenantId: target.tenantId, scopeId: target.scopeId },
            replaceUrl: true,
            info: pairedHouseholdReturn,
          });
        } finally {
          prf?.cancel();
        }
      }),
    );
  }

  protected needsPin(): boolean {
    return this.pending()?.context.method === 'pin-argon2id' && !this.exchange.hasPin();
  }

  protected async startOver(): Promise<void> {
    const pending = this.pending();

    if (pending) {
      clearCombinedPrf(this.view);

      await this.call({ step: 'cancel', requestId: pending.proof.requestId }).catch(() => undefined);

      this.exchange.clearRecipient();
      this.exchange.authenticatedSigner = undefined;
      this.vault.lockContext(pending.context);
      this.drafts?.save(pending.context);
      this.pending.set(null);
    }

    this.error.set('');
    this.accepted.set(false);

    await this.loadPreview();

    this.focusStep.set(true);
  }

  protected async loadInvitation(): Promise<void> {
    this.loading.set(true);
    this.error.set('');

    try {
      this.readLink();

      await this.session.load();

      if (this.session.full()) {
        await this.loadPreview();

        return;
      }

      if (this.link && this.session.status() === 'ready' && this.session.snapshot().access === 'anonymous') {
        await this.router.navigate(['/passkey/sign-in'], { queryParams: { returnTo: route }, replaceUrl: true });
      }
    } catch (error) {
      this.error.set(vaultWorkspaceNotice(error, true, false));
    } finally {
      this.loading.set(false);
    }
  }

  private async loadPreview() {
    const link = this.link;
    const owner = this.session.user()?.id;

    if (!link || !owner || !this.view) {
      this.error.set(vaultMessage('household_invite_unavailable'));

      return;
    }

    const signal = this.signal();
    const address = { tenantId: link.tenantId, scopeId: link.scopeId, objectId: householdLedgerObjectId };
    const profile = await this.profile.hydrate();

    try {
      const { target, preview } = await this.readPreview(address, owner, signal);
      const { drafts } = this.prepareTarget(target, link.id, profile.rpId);
      const draft = await drafts.resume(owner, preview.key, signal);

      this.preview.set(preview);

      if (draft?.authenticatedSigner) {
        this.resume(draft, signal);

        return;
      }

      if (draft) {
        await this.call({ step: 'cancel', requestId: draft.proof.requestId }, signal).catch(() => undefined);

        drafts.save(draft.context);
      }

      const passkeys = await this.api.credentials(signal).catch(() => undefined);

      this.credentialIds = passkeys?.credentialIds;
      this.needsFirstPasskey.set(this.credentialIds?.length === 0);
    } catch (error) {
      if (!expiredInvite(error)) {
        throw error;
      }

      // An approved invitation is consumed before the browser can finish verifying and installing its key.
      const target = await this.workspaces.resolveTarget(address, signal).catch(() => {
        throw error;
      });
      const { drafts, enrollment } = this.prepareTarget(target, link.id, profile.rpId);
      const registry = await enrollment.roster(owner, signal).catch(() => undefined);
      const draft = await (registry && drafts.resume(owner, registry.key, signal));

      if (!draft?.authenticatedSigner) {
        throw error;
      }

      this.resume(draft, signal);
    }
  }

  private async readPreview(address: VaultAddress, owner: string, signal: AbortSignal) {
    const raw = await this.call({ step: 'preview' }, signal);
    const preview = householdInvitePreviewSchema.parse(raw);
    const target = { ...address, product: preview.key.product };
    const expected = { ...vaultLocalKey(target), generation: preview.key.generation };

    if (keyDomainId(owner, expected) !== keyDomainId(owner, preview.key)) {
      throw new VaultError('corrupt');
    }

    await this.workspaces.verifyTargetProducts([target], signal);

    return { target, preview };
  }

  private prepareTarget(target: VaultTarget, inviteId: string, rpId: string) {
    const drafts = this.api.draft(target, inviteId);
    const enrollment = this.api.enrollment(target, rpId);

    this.target = target;
    this.drafts = drafts;
    this.enrollment = enrollment;

    return { drafts, enrollment };
  }

  private resume(draft: NonNullable<Awaited<ReturnType<ExamplePairingDraft['resume']>>>, signal: AbortSignal) {
    this.exchange.resume(draft.authenticatedSigner, draft.proof);
    this.pending.set(draft);
    this.accepted.set(true);
    this.watch(draft, signal);
  }

  private watch({ context, proof }: Pending, signal: AbortSignal): void {
    this.exchange.watchRecipient(
      proof,
      signal,
      (signer) =>
        this.drafts?.save(context, {
          proof,
          ...(signer && { verifiedPairing: { requestId: proof.requestId, signer, verified: true } }),
        }),
      () => this.enrollment!.hasDelivery(context.deviceId, signal),
      () => this.focusStep.set(true),
    );
  }

  private takePin(confirm = false) {
    const value = this.pin();
    const pin = new TextEncoder().encode(value);
    const matches = !confirm || value === this.confirmation();

    this.pin.set('');
    this.confirmation.set('');

    if (isVaultPin(pin) && matches) {
      return pin;
    }

    pin.fill(0);
    this.error.set(vaultMessage('pin-invalid'));

    return undefined;
  }

  private call(body: object, signal = this.signal()): Promise<unknown> {
    const link = this.link;

    if (!link) {
      return Promise.reject(new VaultError('unavailable'));
    }

    return this.api.request(link, `/invites/${link.id}/enrollment`, {
      body: { ...body, secret: link.secret },
      abortSignal: signal,
    });
  }

  private signal(): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, this.session.cancellation()]);
  }

  private async run(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const signal = this.signal();

    this.busy.set(true);
    this.error.set('');

    try {
      await work(signal);
    } catch (error) {
      if (!this.lifetime.signal.aborted) {
        if (error instanceof VaultError && error.code === 'passkey-required') {
          this.needsFirstPasskey.set(true);
        }

        this.error.set(vaultWorkspaceNotice(error, true, false));
      }
    } finally {
      this.busy.set(false);
    }
  }

  private readLink() {
    const view = this.view;

    if (!view) {
      return;
    }

    const fragment = view.location.hash.slice(1);
    const encoded = fragment || (view.sessionStorage.getItem(storageKey) ?? '');
    const result = householdInviteLinkSchema.safeParse(Object.fromEntries(new URLSearchParams(encoded)));

    if (fragment) {
      this.location.replaceState(route);
    }

    if (!result.success) {
      return;
    }

    this.link = result.data;
    view.sessionStorage.setItem(storageKey, encoded);
  }

  private clearLink(): void {
    this.view?.sessionStorage.removeItem(storageKey);
    this.link = undefined;
  }

  private readonly load = afterNextRender(() => {
    void this.loadInvitation();
  });

  private readonly renderFocus = afterRenderEffect({
    write: () => {
      if (!this.focusStep()) {
        return;
      }

      this.stepHeading()?.nativeElement.focus();
      this.focusStep.set(false);
    },
  });
}
