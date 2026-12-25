import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  afterRenderEffect,
  Component,
  computed,
  inject,
  signal,
  viewChild,
  viewChildren,
  type ElementRef,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Alert, Button, Dialog, Heading, Link, LinkButton, LoadingSkeleton, Text } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../db/vault-workspace';
import { recoveryApprovedBy } from '../../db/vault-membership-removal';
import { PinRetirement } from '../pin-reset/pin-retirement/pin-retirement';
import { vaultSelectionFragment } from '../vault-selection';

@Component({
  selector: 'app-vault-devices',
  host: { class: 'grid gap-4', '(keydown.escape)': 'cancelAccess($event)' },
  imports: [
    Alert,
    Button,
    DatePipe,
    Dialog,
    Heading,
    Link,
    LinkButton,
    LoadingSkeleton,
    NavigationHeading,
    NgTemplateOutlet,
    PinRetirement,
    RouterLink,
    Text,
  ],
  templateUrl: './vault-devices.html',
})
export class VaultDevices {
  private readonly router = inject(Router);

  private readonly accessDialog = viewChild<Dialog>('accessDialog');

  private readonly accessFocus = signal<string | null>(null);

  protected readonly workspace = inject(VaultWorkspace);

  private readonly ownAccess = computed(() => {
    const access = this.workspace.privateResource.membership();

    if (!access) {
      return [];
    }

    const members = access.verified.head.members;
    const owner = members.get(access.deviceId)?.challenge.ownerId;

    return access.registry.devices
      .filter(({ id, revokedAt }) => !revokedAt && members.get(id)?.challenge.ownerId === owner)
      .map((device) => ({
        ...device,
        current: device.id === access.deviceId,
        kind: members.get(device.id)?.memberKind,
      }))
      .sort(
        (left, right) =>
          Number(right.current) - Number(left.current) ||
          Number(left.kind === 'recovery') - Number(right.kind === 'recovery'),
      );
  });

  private readonly accessTriggers = viewChildren<ElementRef<HTMLButtonElement>>('accessTrigger');
  private readonly accessHeading = viewChild<ElementRef<HTMLHeadingElement>>('accessHeading');

  private accessInvoker = '';

  protected readonly decision = signal<{
    ids: string[];
    backups: number;
    checkpoint: string;
    cancellation: AbortSignal;
  } | null>(null);
  protected readonly backupRemoved = signal(false);
  protected readonly accessError = signal(false);
  protected readonly accessProgress = signal<'waiting' | 'updating' | null>(null);

  protected readonly selectedVault = computed(() => vaultSelectionFragment(this.workspace.target()));
  protected readonly pairingReturn = computed(() => ({
    workspaceReturn: this.router.lastSuccessfulNavigation()?.finalUrl?.toString(),
  }));
  protected readonly vaultName = computed(() => {
    if (this.workspace.household || this.workspace.privateResource.membership()?.registry.household) {
      return $localize`:@@vaultHouseholdTitle:Household vault`;
    }

    return $localize`:@@vaultPersonalTitle:Personal vault`;
  });
  protected readonly devices = computed(() => this.ownAccess().filter(({ kind }) => kind === 'device'));

  protected reviewAccess(invoker: HTMLButtonElement, deviceId?: string): void {
    const access = this.workspace.privateResource.membership();

    if (!access) {
      return;
    }

    this.accessInvoker = invoker.id;
    this.accessFocus.set(null);
    this.accessError.set(false);

    const ids = deviceId
      ? [deviceId]
      : this.ownAccess()
          .filter((row) => !row.current && row.removalRequested === true)
          .map(({ id }) => id);

    this.decision.set({
      ids,
      backups: recoveryApprovedBy(access.verified, ids).length,
      checkpoint: access.verified.head.pin.checkpoint,
      cancellation: this.workspace.vault.cancellation(),
    });
  }

  protected cancelAccess(event: Event): void {
    const dialog = this.accessDialog();

    if (!(dialog && this.decision())) {
      return;
    }

    event.preventDefault();
    this.closeAccess(dialog);
  }

  protected closeAccess(dialog: Dialog, confirmed = false): void {
    if (this.accessProgress() === 'updating' || !this.decision()) {
      return;
    }

    dialog.close();
    this.decision.set(null);
    this.accessFocus.set(confirmed ? '' : this.accessInvoker);
  }

  protected async confirmAccess(dialog: Dialog, lostOrStolen = false): Promise<void> {
    const decision = this.decision();

    if (!decision || this.accessProgress() || this.accessError()) {
      return;
    }

    const { ids, checkpoint, cancellation } = decision;
    const stillReviewing = () =>
      this.decision() === decision && this.accessDialog() === dialog && !cancellation.aborted;

    this.accessProgress.set('waiting');

    const done = await this.workspace
      .changeMembership(
        { ids, checkpoint, lostOrStolen },
        $localize`:@@vaultRotationComplete:Vault access updated.`,
        () => {
          const access = this.workspace.privateResource.membership();

          if (
            !stillReviewing() ||
            !this.workspace.vaultReady() ||
            access?.verified.head.pin.checkpoint !== checkpoint
          ) {
            return false;
          }

          this.accessProgress.set('updating');

          return true;
        },
      )
      .finally(() => this.accessProgress.set(null));

    if (!stillReviewing()) {
      return;
    }

    if (done) {
      this.backupRemoved.set(lostOrStolen && decision.backups > 0);
      this.closeAccess(dialog, true);
    } else {
      this.accessError.set(true);
    }
  }

  private readonly renderAccessDialog = afterRenderEffect({
    write: () => {
      const decision = this.decision();
      const dialog = this.accessDialog();

      if (decision) {
        if (dialog && !decision.cancellation.aborted) {
          dialog.showModal();
        } else {
          dialog?.close();
          this.decision.set(null);
        }

        return;
      }

      const id = this.accessFocus();

      if (id === null) {
        return;
      }

      const trigger = this.accessTriggers().find(({ nativeElement }) => nativeElement.id === id);
      const target = trigger?.nativeElement ?? this.accessHeading()?.nativeElement;

      target?.focus();
      this.accessFocus.set(null);
    },
  });
}
