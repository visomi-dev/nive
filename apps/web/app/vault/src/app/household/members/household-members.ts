import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { DOCUMENT, Location, NgTemplateOutlet } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  DestroyRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  signal as stateSignal,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import {
  HouseholdReadOnly,
  requireWritableHousehold,
  householdCreatedInviteSchema,
  householdInviteOriginSchema,
  householdLabelSchema,
  householdRemovalSchema,
  type HouseholdDirectory,
  type HouseholdRole,
} from '@nive/household';
import { VaultError, deviceProofSchema, type DeviceProof } from '@visomi-stack/shared-db';
import { isVaultPin } from '@visomi-stack/web-frontend-db';
import { LoadingSkeleton, Button, Field, Heading, Input, PinInput, Text } from '@nive/web-angular/ui';
import { Navigation } from '@nive/web-angular/shared/navigation';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Session } from '@nive/web-angular/auth/session/session';

import { ExamplePairingExchange } from '../../db/example-pairing-exchange';
import { ExamplePairingPasskey } from '../../db/example-pairing-passkey';
import { VaultProfile } from '../../db/vault-profile';
import { HouseholdRemovalUnconfirmed } from '../../db/vault-membership-removal';
import { VaultWorkspace } from '../../db/vault-workspace';
import {
  vaultErrorCode,
  vaultPrimaryMessage,
  vaultReload,
  vaultWorkspaceNotice,
} from '../../shared/vault/vault-messages';
import { HouseholdDirectoryState } from '../household-directory';
import { PairingRequestDetails } from '../../shared/vault/pairing-request-details/pairing-request-details';
import { HouseholdStore } from '../household-store';
import { HouseholdApi } from '../household-api';

type Member = HouseholdDirectory['members'][number];
type Review = { id: string; label: string; proof: DeviceProof } & ReturnType<typeof householdInviteOriginSchema.parse>;
const roleLabel: Record<HouseholdRole, () => string> = {
  owner: () => $localize`:@@householdRoleOwner:Owner`,
  'co-admin': () => $localize`:@@householdRoleCoAdmin:Co-admin`,
  member: () => $localize`:@@householdRoleMember:Member`,
};

@Component({
  selector: 'app-household-members',
  imports: [
    ActionRow,
    MoreOptions,
    NgTemplateOutlet,
    LoadingSkeleton,
    Button,
    Field,
    Heading,
    Input,
    PinInput,
    Text,
    PairingRequestDetails,
    NavigationHeading,
  ],
  templateUrl: './household-members.html',
})
export class HouseholdMembers {
  private readonly store = inject(HouseholdStore);
  private readonly api = inject(HouseholdApi);
  private readonly session = inject(Session);
  private readonly profile = inject(VaultProfile);
  private readonly navigation = inject(Navigation);
  private readonly location = inject(Location);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly lifetime = new AbortController();

  private readonly cancel = inject(DestroyRef).onDestroy(() => this.lifetime.abort());

  private readonly focus = stateSignal<'heading' | 'confirmation' | 'review' | 'copy' | null>(null);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('membersHeading');
  private readonly confirmation = viewChild<ElementRef<HTMLElement>>('confirmationHeading');
  private readonly reviewHeading = viewChild<ElementRef<HTMLElement>>('reviewHeading');
  private readonly copyButton = viewChild<ElementRef<HTMLElement>>('copyButton');
  private readonly passkey = new ExamplePairingPasskey(this.view!);
  private readonly unnamedMember = $localize`:@@householdUnnamedMember:Household member`;
  private readonly shareFailed = stateSignal(false);

  private invitationOpened = false;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly roster = inject(HouseholdDirectoryState);

  protected readonly primaryPin = computed(() => this.workspace.unlockMethod() === 'pin-argon2id');
  protected readonly phase = computed(() => this.workspace.privateResource.membership()?.registry.phase);
  protected readonly canShare = computed(() => typeof this.view?.navigator.share === 'function' && !this.shareFailed());
  protected readonly firstReadyInvite = computed(() =>
    this.phase() === 'ready'
      ? this.roster.directory()?.invites.find(({ enrollmentReady }) => enrollmentReady)
      : undefined,
  );

  protected readonly removal = stateSignal<Member | null>(null);
  protected readonly manageableMembers = computed(() => {
    const directory = this.roster.directory();

    return (
      directory?.members.filter((member) => {
        const canChangeRole = directory.role === 'owner' && member.role !== 'owner';

        return this.removal()?.id !== member.id && (canChangeRole || this.canRemove(directory.role, member));
      }) ?? []
    );
  });

  protected readonly error = stateSignal('');
  protected readonly status = stateSignal('');
  protected readonly newLink = stateSignal<{ url: string; name: string } | null>(null);
  protected readonly review = stateSignal<Review | null>(null);
  protected readonly pin = stateSignal('');
  protected readonly passkeyAction = this.passkey.action;

  readonly ownerLabel = input.required<string>();
  readonly ledgerReady = input.required<boolean>();
  readonly guided = input(false);
  readonly section = input<'people' | 'invitations' | 'rotation'>('people');

  readonly busy = stateSignal(false);
  readonly hasCreatedInvite = stateSignal(false);

  protected roleName(role: HouseholdRole): string {
    return roleLabel[role]();
  }

  protected canRemove(role: HouseholdRole, member: Member): boolean {
    if (member.role === 'owner') {
      return false;
    }

    return role === 'owner' || (role === 'co-admin' && member.role === 'member');
  }

  protected name(member: Member): string {
    return (
      this.store.ledger()?.members.find(({ id }) => id === member.id)?.name ??
      (member.role === 'owner' ? this.ownerLabel() : this.unnamedMember)
    );
  }

  protected inviteName(invite: { id: string }): string {
    return this.store.ledger()?.inviteLabels?.[invite.id]?.name ?? this.unnamedMember;
  }

  protected openInvitation(): void {
    if (this.invitationOpened) {
      return;
    }

    this.invitationOpened = true;
  }

  protected async invite(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const data = new FormData(form);

    await this.run(async () => {
      const target = this.requiredTarget();

      requireWritableHousehold(this.store.ledger(), this.store.blocksEnabled());
      const name = householdLabelSchema.parse(data.get('label'));
      const raw = await this.api.request(target, '/invites', {
        body: { email: data.get('email') },
        abortSignal: this.lifetime.signal,
      });
      const result = householdCreatedInviteSchema.parse(raw);

      try {
        await this.store.saveInviteLabel(result.id, name);
      } catch (error) {
        await this.api
          .request(target, this.invitePath(result.id), {
            method: 'DELETE',
            abortSignal: this.lifetime.signal,
          })
          .catch(() => undefined);

        throw error;
      }

      const link = new URL(this.location.prepareExternalUrl('/household/invite'), this.view!.location.origin);

      link.hash = new URLSearchParams({ tenantId: target.tenantId, scopeId: target.scopeId, ...result }).toString();
      this.shareFailed.set(false);
      this.newLink.set({ url: link.href, name });
      this.hasCreatedInvite.set(true);
      this.focus.set('copy');
      form.reset();

      await this.roster.refresh();
    });
  }

  protected async share(): Promise<void> {
    const link = this.newLink();

    if (!link || !this.canShare() || !this.view) {
      return;
    }

    try {
      await this.view.navigator.share({ url: link.url });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return;
      }

      this.shareFailed.set(true);
      this.focus.set('copy');
      this.error.set($localize`:@@householdInviteShareError:We couldn’t share the link. Copy it to send it yourself.`);
    }
  }

  protected async copy(): Promise<void> {
    const link = this.newLink();

    if (!link || !this.view) {
      return;
    }

    this.error.set('');

    try {
      await this.view.navigator.clipboard.writeText(link.url);

      this.status.set($localize`:@@householdInviteCopied:Invitation link copied.`);
    } catch {
      this.error.set($localize`:@@householdInviteCopyError:We couldn’t copy the link. Select it and copy it.`);
    }
  }

  protected clearLink(): void {
    this.newLink.set(null);
    this.focus.set('heading');
  }

  protected revokeInvite(id: string): Promise<void> {
    return this.run(async () => {
      await this.api.request(this.requiredTarget(), this.invitePath(id), {
        abortSignal: this.lifetime.signal,
        method: 'DELETE',
      });

      this.clearLink();

      await this.roster.refresh();
    });
  }

  protected loadReview(invite: { id: string }): Promise<void> {
    return this.run(async () => {
      const raw = await this.api.request(this.requiredTarget(), `${this.invitePath(invite.id)}/review`, {
        abortSignal: this.lifetime.signal,
      });
      const exchange = this.exchange(invite.id);
      const parsed = deviceProofSchema.parse(raw);
      const result = await exchange.readReview(parsed.requestId, this.lifetime.signal, () => Promise.resolve(raw));

      if (!result || typeof result === 'string') {
        throw new VaultError('unavailable');
      }

      const details = await this.api.request(this.requiredTarget(), `${this.invitePath(invite.id)}/origin`, {
        abortSignal: this.lifetime.signal,
      });

      this.review.set({
        id: invite.id,
        label: this.inviteName(invite),
        proof: result,
        ...householdInviteOriginSchema.parse(details),
      });

      this.focus.set('review');
    });
  }

  protected async approve(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();
    const review = this.review();
    const code = String(new FormData(form).get('code') ?? '').replaceAll(/[\s-]/g, '');

    if (!review || !/^[0-9]{8}$/.test(code)) {
      return;
    }

    const pin = this.primaryPin() ? new TextEncoder().encode(this.pin()) : undefined;

    this.pin.set('');
    form.reset();

    try {
      await this.run(async () => {
        const target = this.requiredTarget();

        requireWritableHousehold(this.store.ledger(), this.store.blocksEnabled());
        const ownerId = this.session.user()?.id;

        if (!ownerId || !this.view || (pin && !isVaultPin(pin))) {
          throw new VaultError('pin-invalid');
        }

        const rpId = this.profile.rpId();
        const enrollment = this.api.enrollment(target, rpId);
        const existing = await enrollment.openApprover(ownerId);

        if (!existing) {
          throw new VaultError('locked');
        }

        const exchange = this.exchange(review.id);
        const result = await exchange.review(code, review.proof, this.lifetime.signal, async (attempt, signal) => {
          const prf = pin ? undefined : this.passkey.unlock(rpId, signal, 'approve');

          try {
            await enrollment.approve(review.proof, ownerId, signal, {
              existing,
              verification: (signer) => exchange.authenticateRecipient(review.proof, signer, attempt, signal),
              takePin: () => pin,
              prf,
              submit: async (record) => {
                const ledger = this.store.ledger();

                requireWritableHousehold(ledger, this.store.blocksEnabled());

                const pending = ledger?.inviteLabels?.[review.id];

                if (!pending || (pending.memberId ?? review.id) !== review.memberId) {
                  await this.store.saveInviteLabel(review.id, review.label, review.memberId);
                }

                return this.api.request(target, `${this.invitePath(review.id)}/approve`, {
                  body: record,
                  abortSignal: signal,
                });
              },
            });
          } finally {
            prf?.cancel();
          }
        });

        if (result !== 'approved') {
          throw new VaultError('corrupt');
        }

        this.status.set($localize`:@@householdMemberApproved:Done. Ask ${review.label}:name: to tap “Finish joining.”`);

        this.closeReview();

        await this.roster.refresh();
      });
    } finally {
      pin?.fill(0);
    }
  }

  protected closeReview(): void {
    this.review.set(null);
    this.pin.set('');
    this.focus.set('heading');
  }

  protected continuePasskey(): void {
    this.passkey.continue();
  }

  protected changeRole(member: Member, role: Exclude<HouseholdRole, 'owner'>): Promise<void> {
    return this.run(async () => {
      await this.api.request(this.requiredTarget(), `/members/${member.id}/role`, {
        body: { role },
        abortSignal: this.lifetime.signal,
      });

      this.focus.set('heading');

      await this.roster.refresh();
    });
  }

  protected confirmRemoval(member: Member): void {
    this.removal.set(member);
    this.focus.set('confirmation');
  }

  protected cancelRemoval(): void {
    this.removal.set(null);
    this.error.set('');
    this.focus.set('heading');
  }

  protected remove(): Promise<void> {
    return this.run(async () => {
      const member = this.removal();

      if (!member) {
        return;
      }

      const abortSignal = AbortSignal.any([
        this.lifetime.signal,
        this.workspace.vault.cancellation(),
        this.session.cancellation(),
        this.navigation.context().cancellation,
      ]);
      const stillReviewing = () => !abortSignal.aborted && this.removal() === member;
      let failure: unknown;

      try {
        const raw = await this.api.request(this.requiredTarget(), `/members/${member.id}/removal`, { abortSignal });
        const decision = householdRemovalSchema.parse(raw);

        if (!stillReviewing()) {
          return;
        }

        if (!decision.ids.length) {
          throw new VaultError('revision-conflict');
        }

        const committed = await this.workspace.changeMembership(
          { ...decision, householdMemberId: member.id, retrySignal: abortSignal },
          this.rotated(),
          stillReviewing,
          (error) => {
            failure = error;
          },
        );

        if (committed && stillReviewing()) {
          this.cancelRemoval();

          await this.roster.refresh();

          return;
        }
      } catch (error) {
        failure = error;
      }

      if (stillReviewing()) {
        this.error.set(this.removalFailure(failure));
      }
    });
  }

  protected rotate(): Promise<boolean> {
    return this.workspace.changeMembership({ ids: [], checkpoint: '' }, this.rotated());
  }

  private removalFailure(error: unknown): string {
    if (error instanceof HouseholdRemovalUnconfirmed) {
      return $localize`:@@householdRemovalUnconfirmed:We couldn’t confirm the change. Reload the page and check the member list.`;
    }

    const code = vaultErrorCode(error);
    let next = $localize`:@@householdRemovalTryAgain:Try again.`;

    if (code === 'vault_reload' || (error instanceof HttpErrorResponse && error.status === 403)) {
      next = vaultReload();
    } else if (code === 'primary-required') {
      next = vaultPrimaryMessage(this.workspace.unlockMethod() ?? undefined);
    }

    return $localize`:@@householdRemovalFailed:We couldn’t remove this member. ${next}:nextStep:`;
  }

  private rotated() {
    return $localize`:@@householdRotated:Household access updated. Check whether you need new recovery words.`;
  }

  private requiredTarget() {
    const target = this.workspace.target();

    if (!target || !this.workspace.vaultReady()) {
      throw new VaultError('locked');
    }

    return target;
  }

  private invitePath(id: string) {
    return `/invites/${id}`;
  }

  private exchange(id: string) {
    return new ExamplePairingExchange(
      this.view!,
      (_proof, signal, message) =>
        this.api.request(this.requiredTarget(), `${this.invitePath(id)}/code`, {
          body: { message },
          abortSignal: signal,
        }),
      () => false,
      () => false,
      { cancelRequest: () => Promise.resolve() },
    );
  }

  private async run(work: () => Promise<void>): Promise<void> {
    if (this.busy()) {
      return;
    }

    this.busy.set(true);
    this.error.set('');
    this.status.set('');

    try {
      await work();
    } catch (error) {
      if (!this.lifetime.signal.aborted) {
        this.error.set(
          error instanceof HouseholdReadOnly
            ? $localize`:@@householdReadOnly:Update Nive to save changes to your Household.`
            : vaultWorkspaceNotice(error, true, false, this.workspace.unlockMethod() ?? undefined),
        );
      }
    } finally {
      this.busy.set(false);
    }
  }

  private readonly focusAfterAction = afterRenderEffect({
    write: () => {
      const next = this.focus();

      if (!next) {
        return;
      }

      const views = {
        heading: this.heading(),
        confirmation: this.confirmation(),
        review: this.reviewHeading(),
        copy: this.copyButton(),
      };

      views[next]?.nativeElement.focus();
      this.focus.set(null);
    },
  });
}
