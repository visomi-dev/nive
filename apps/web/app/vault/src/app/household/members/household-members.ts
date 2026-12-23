import { DatePipe, DOCUMENT, Location } from '@angular/common';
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
import { Router, RouterLink } from '@angular/router';
import {
  householdCreatedInviteSchema,
  householdInviteOriginSchema,
  householdLabelSchema,
  householdRemovalSchema,
  type HouseholdDirectory,
  type HouseholdRole,
} from '@nive/household';
import { VaultError, deviceProofSchema, type DeviceProof } from '@visomi-stack/shared-db';
import { isVaultPin } from '@visomi-stack/web-frontend-db';
import { LoadingSkeleton, Button, Card, Field, Heading, Input, LinkButton, PinInput } from '@nive/web-angular/ui';
import { Session } from '@nive/web-angular/auth/session/session';

import { ExamplePairingExchange } from '../../db/example-pairing-exchange';
import { ExamplePairingPasskey } from '../../db/example-pairing-passkey';
import { VaultProfile } from '../../db/vault-profile';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceNotice } from '../../shared/vault/vault-messages';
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
    DatePipe,
    LoadingSkeleton,
    Button,
    Card,
    Field,
    Heading,
    Input,
    LinkButton,
    PinInput,
    RouterLink,
    PairingRequestDetails,
  ],
  templateUrl: './household-members.html',
})
export class HouseholdMembers {
  private readonly store = inject(HouseholdStore);
  private readonly api = inject(HouseholdApi);
  private readonly session = inject(Session);
  private readonly router = inject(Router);
  private readonly profile = inject(VaultProfile);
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

  private invitationOpened = false;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly roster = inject(HouseholdDirectoryState);

  protected readonly primaryPin = computed(() => this.workspace.unlockMethod() === 'pin-argon2id');
  protected readonly phase = computed(() => this.workspace.privateResource.membership()?.registry.phase);
  protected readonly recoveryBackups = computed(() => {
    const ownerId = this.session.user()?.id;
    const access = this.workspace.privateResource.membership();

    return (
      access?.registry.devices.filter(
        (device) =>
          device.ownerId === ownerId &&
          !device.revokedAt &&
          !device.removalRequested &&
          access.verified.head.members.get(device.id)?.memberKind === 'recovery',
      ) ?? []
    );
  });
  protected readonly needsRecovery = computed(
    () => this.roster.canManage() && this.phase() === 'ready' && this.recoveryBackups().length === 0,
  );
  protected readonly recoveredBackup = computed(
    () => this.router.lastSuccessfulNavigation()?.extras.state?.['replaceRecoveryId'],
  );

  protected readonly replacingRecovery = stateSignal<string | undefined>(undefined);
  protected readonly error = stateSignal('');
  protected readonly status = stateSignal('');
  protected readonly newLink = stateSignal('');
  protected readonly removal = stateSignal<Member | null>(null);
  protected readonly review = stateSignal<Review | null>(null);
  protected readonly pin = stateSignal('');
  protected readonly passkeyAction = this.passkey.action;

  readonly ownerLabel = input.required<string>();
  readonly ledgerReady = input.required<boolean>();
  readonly guided = input(false);

  readonly busy = stateSignal(false);
  readonly hasCreatedInvite = stateSignal(false);

  protected async replaceBackup(deviceId: string): Promise<void> {
    await this.workspace.enrollRecovery(deviceId);

    this.replacingRecovery.set(undefined);
  }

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
      member.label ??
      (member.role === 'owner' ? this.ownerLabel() : this.unnamedMember)
    );
  }

  protected inviteName(invite: { id: string; label: string | null }): string {
    return this.store.ledger()?.inviteLabels?.[invite.id]?.name ?? invite.label ?? this.unnamedMember;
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
      this.newLink.set(link.href);
      this.hasCreatedInvite.set(true);
      this.focus.set('copy');
      form.reset();

      await this.roster.refresh();
    });
  }

  protected async copy(): Promise<void> {
    try {
      await this.view?.navigator.clipboard.writeText(this.newLink());

      this.status.set($localize`:@@householdInviteCopied:Invitation link copied.`);
      this.clearLink();
    } catch {
      this.error.set($localize`:@@householdInviteCopyError:We couldn’t copy the link. Select it and copy it.`);
    }
  }

  protected clearLink(): void {
    this.newLink.set('');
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

  protected loadReview(invite: { id: string; label: string | null }): Promise<void> {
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
                const pending = this.store.ledger()?.inviteLabels?.[review.id];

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

        this.status.set(
          $localize`:@@householdMemberApproved:You approved the device. Ask the invitee to finish linking it.`,
        );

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
    this.focus.set('heading');
  }

  protected remove(): Promise<void> {
    const member = this.removal();

    return this.run(async () => {
      if (!member) {
        return;
      }

      const path = `/members/${member.id}/removal`;
      const raw = await this.api.request(this.requiredTarget(), path, { abortSignal: this.lifetime.signal });
      const decision = householdRemovalSchema.parse(raw);

      await this.workspace.changeMembership({ ...decision, householdMemberId: member.id }, this.rotated());

      this.cancelRemoval();

      await this.roster.refresh();
    });
  }

  protected rotate(): Promise<boolean> {
    return this.workspace.changeMembership({ ids: [], checkpoint: '' }, this.rotated());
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
        this.error.set(vaultWorkspaceNotice(error, true, false, this.workspace.unlockMethod() ?? undefined));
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
