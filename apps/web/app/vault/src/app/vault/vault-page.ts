import type { ElementRef } from '@angular/core';
import {
  afterRenderEffect,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { DatePipe, DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import {
  LoadingSkeleton,
  Alert,
  Button,
  Card,
  Dialog,
  Disclosure,
  Field,
  Heading,
  LinkButton,
  PinInput,
  Text,
} from '@nive/web-angular/ui';

import { VaultWorkspace } from '../db/vault-workspace';
import { recoveryApprovedBy } from '../db/vault-membership-removal';
import { PinRetirement } from '../vault/pin-reset/pin-retirement/pin-retirement';

import { RecoveryReminder } from './ceremony/recovery-reminder';
import { VaultCeremony } from './ceremony/vault-ceremony';
import { vaultSetupReturn } from './vault-navigation';

@Component({
  selector: 'app-vault-page',
  host: { '(keydown.escape)': 'cancelAccess($event)' },
  imports: [
    PinRetirement,
    RecoveryReminder,
    LoadingSkeleton,
    Alert,
    Card,
    Dialog,
    Disclosure,
    PinInput,
    Button,
    Field,
    LinkButton,
    Heading,
    Text,
    NavigationHeading,
    RouterLink,
    DatePipe,
    NgTemplateOutlet,
    VaultCeremony,
  ],
  templateUrl: './vault-page.html',
})
export class VaultPage {
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);

  private readonly accessDialog = viewChild<Dialog>('accessDialog');

  private readonly accessFocus = signal<string | null>(null);
  private readonly params = toSignal(inject(ActivatedRoute).queryParamMap);

  readonly workspace = inject(VaultWorkspace);
  private readonly backupDevice = computed(() => this.workspace.privateResource.membership()?.deviceId);

  private readonly accessTriggers = viewChildren<ElementRef<HTMLButtonElement>>('accessTrigger');
  private readonly accessHeading = viewChild<ElementRef<HTMLHeadingElement>>('accessHeading');

  private accessInvoker = '';

  protected readonly openBackup = inject(ActivatedRoute).snapshot.fragment === 'vault-backup';

  protected readonly decision = signal<{
    ids: string[];
    backups: number;
    checkpoint: string;
    cancellation: AbortSignal;
  } | null>(null);
  protected readonly backupRemoved = signal(false);
  protected readonly accessError = signal(false);
  protected readonly accessProgress = signal<'waiting' | 'updating' | null>(null);
  protected readonly focusRecoveryResult = signal(false);
  protected readonly replacingRecovery = signal<string | undefined>(undefined);
  protected readonly backupOpened = linkedSignal({
    source: () => [this.workspace.target(), this.backupDevice()],
    computation: () => false,
  });

  protected readonly personalSetup = computed(() => {
    const step = this.params()?.get('personalSetup');

    return step === 'choose' || step === 'local' || step === 'agent' || step === 'web' ? step : null;
  });
  protected readonly returnToAgent = computed(() => this.params()?.get('personalSetup') === 'connect-agent');
  protected readonly setupReturnPath = computed(() => vaultSetupReturn(this.params()?.get('returnTo') ?? null));
  protected readonly setupReturn = computed(() => {
    const path = this.setupReturnPath();

    return path ? this.router.parseUrl(path) : null;
  });
  protected readonly recoveryWords = computed(() => this.workspace.privateResource.recovery?.passphrase());
  protected readonly hasPersonalWorkspaces = computed(
    () => this.workspace.workspaces()?.items.some(({ kind }) => kind !== 'family') === true,
  );
  protected readonly canEnrollRecovery = computed(
    () => this.workspace.privateResource.membership()?.registry.phase === 'ready',
  );
  protected readonly householdAccess = computed(() => this.workspace.privateResource.membership()?.registry.household);
  protected readonly accessMembers = computed(() => {
    const access = this.workspace.privateResource.membership();

    const owner = access?.verified.head.members.get(access.deviceId)?.challenge.ownerId;

    return (
      access?.registry.devices
        .filter(({ id, revokedAt }) => !revokedAt && access.verified.head.members.get(id)?.challenge.ownerId === owner)
        .map((row) => ({
          ...row,
          current: row.id === access.deviceId,
          kind: access.verified.head.members.get(row.id)?.memberKind,
          canReplace:
            !access.registry.household &&
            access.registry.phase === 'ready' &&
            !row.removalRequested &&
            access.verified.head.members.get(row.id)?.memberKind === 'recovery',
        }))
        .sort(
          (left, right) =>
            Number(right.current) - Number(left.current) ||
            Number(left.kind === 'recovery') - Number(right.kind === 'recovery'),
        ) ?? []
    );
  });
  protected readonly needsRecoveryBackup = computed(() => {
    const head = this.workspace.privateResource.membership()?.verified.head;

    return Boolean(
      head &&
      head.key.generation > 1 &&
      !head.rotating &&
      [...head.members.values()].every(({ memberKind }) => !(memberKind === 'recovery')),
    );
  });

  protected readonly recoveredBackup = this.router.currentNavigation()?.extras.state?.['replaceRecoveryId'];
  protected readonly setupReturnState = { returningFromVaultSetup: true };

  protected async replaceBackup(deviceId: string): Promise<void> {
    await this.workspace.enrollRecovery(deviceId);

    this.replacingRecovery.set(undefined);
  }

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
      : this.accessMembers()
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

  private readonly focusVaultStep = afterRenderEffect({
    write: () => {
      if (!this.focusRecoveryResult() || this.workspace.busy() || this.recoveryWords()) {
        return;
      }

      this.focusRecoveryResult.set(false);

      const destination = this.setupReturn();

      if (this.workspace.vaultReady() && destination) {
        void this.router.navigateByUrl(destination, { state: this.setupReturnState });

        return;
      }

      if (this.workspace.vaultReady() && this.document.activeElement === this.document.body) {
        this.accessHeading()?.nativeElement.focus();
      }
    },
  });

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
