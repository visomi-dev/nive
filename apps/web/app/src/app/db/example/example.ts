import type { ElementRef } from '@angular/core';
import { afterRenderEffect, Component, computed, inject, signal, viewChild, viewChildren } from '@angular/core';
import { DatePipe, DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';

import { NavigationHeading } from '../../shared/navigation-heading';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Dialog,
  Disclosure,
  Field,
  Heading,
  Link,
  LinkButton,
  PinInput,
  Text,
  Textarea,
} from '../../ui';
import { ExampleWorkspace } from '../example-workspace';
import type { ExampleRoster } from '../example-membership';
import { exampleWorkspaceProviders } from '../example-workspace-providers';

@Component({
  selector: 'app-database-example',
  host: { '(keydown.escape)': 'cancelAccess($event)' },
  imports: [
    Alert,
    Badge,
    Card,
    Checkbox,
    Dialog,
    Disclosure,
    PinInput,
    Button,
    Field,
    Link,
    LinkButton,
    Heading,
    Text,
    Textarea,
    NavigationHeading,
    RouterLink,
    DatePipe,
    NgTemplateOutlet,
  ],
  templateUrl: './example.html',
})
export class DatabaseExample {
  private readonly document = inject(DOCUMENT);

  private readonly localPinControl = viewChild<PinInput>('localPinControl');
  private readonly accessDialog = viewChild<Dialog>('accessDialog');

  private readonly accessFocus = signal<string | null>(null);

  private readonly accessTriggers = viewChildren<ElementRef<HTMLButtonElement>>('accessTrigger');
  private readonly recoveryHeading = viewChild<ElementRef<HTMLHeadingElement>>('recoveryHeading');
  private readonly noteHeading = viewChild<ElementRef<HTMLHeadingElement>>('noteHeading');
  private readonly accessHeading = viewChild<ElementRef<HTMLHeadingElement>>('accessHeading');

  private focusRecoveryResult = false;
  private accessInvoker = '';

  protected readonly decision = signal<
    | { kind: 'secure'; ids: string[]; affected: string[]; checkpoint: string }
    | { kind: 'upgrade'; roster: ExampleRoster; deviceId: string }
    | null
  >(null);
  protected readonly legacyRecoveryIds = signal<string[]>([]);
  protected readonly accessError = signal(false);
  protected readonly accessSubmitting = signal(false);

  readonly workspace = inject(ExampleWorkspace);
  protected readonly canEnrollRecovery = computed(
    () => this.workspace.privateResource.membership()?.registry.phase === 'ready',
  );
  protected readonly accessMembers = computed(() => {
    const access = this.workspace.privateResource.membership();

    return (
      access?.registry.devices
        .filter(({ revokedAt }) => !revokedAt)
        .map((row) => ({
          ...row,
          current: row.id === access.deviceId,
          kind: access.verified?.head.members.get(row.id)?.memberKind,
        })) ?? []
    );
  });
  protected readonly needsRecoveryFile = computed(() => {
    const head = this.workspace.privateResource.membership()?.verified?.head;

    return Boolean(
      head &&
      head.key.generation > 1 &&
      !head.rotating &&
      [...head.members.values()].every(({ memberKind }) => !(memberKind === 'recovery')),
    );
  });
  protected readonly autoUnlockPin = computed(() => !this.workspace.backedSample && this.workspace.hasBinding());

  protected reviewAccess(invoker: HTMLButtonElement, deviceId?: string, upgrade = false): void {
    const access = this.workspace.privateResource.membership();

    if (!access) {
      return;
    }

    this.accessInvoker = invoker.id;
    this.accessFocus.set(null);
    this.accessError.set(false);

    if (upgrade && !access.verified) {
      this.legacyRecoveryIds.set([]);
      this.decision.set({ kind: 'upgrade', roster: access.registry, deviceId: access.deviceId });
    } else if (access.verified) {
      const ids = deviceId
        ? [deviceId]
        : this.accessMembers()
            .filter((row) => !row.current && (row.removalRequested === true || row.kind === 'recovery'))
            .map(({ id }) => id);
      const affected = ids.length
        ? [
            ...new Set([
              ...ids,
              ...this.accessMembers()
                .filter((row) => row.kind === 'recovery')
                .map(({ id }) => id),
            ]),
          ]
        : [];

      this.decision.set({ kind: 'secure', ids, affected, checkpoint: access.verified.head.pin.checkpoint });
    }
  }

  protected markLegacyRecovery(id: string, selected: boolean): void {
    this.legacyRecoveryIds.update((ids) => (selected ? [...ids, id] : ids.filter((entry) => entry !== id)));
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
    if (this.accessSubmitting() || !this.decision()) {
      return;
    }

    dialog.close();
    this.decision.set(null);
    this.accessFocus.set(confirmed ? '' : this.accessInvoker);
  }

  protected async confirmAccess(dialog: Dialog): Promise<void> {
    const decision = this.decision();

    if (!decision || this.workspace.busy()) {
      return;
    }

    this.accessError.set(false);

    this.accessSubmitting.set(true);

    const done = await (
      decision.kind === 'upgrade'
        ? this.workspace.changeMembership(
            { ...decision, recoveryIds: this.legacyRecoveryIds() },
            $localize`:@@vaultMembershipUpgraded:Vault access upgraded. Create a new recovery file for future recovery.`,
          )
        : this.workspace.changeMembership(
            decision,
            $localize`:@@vaultRotationComplete:Vault secured. Save a new recovery file. Earlier recovery files no longer work.`,
          )
    ).finally(() => this.accessSubmitting.set(false));

    if (done) {
      this.closeAccess(dialog, true);
    } else {
      this.accessError.set(true);
    }
  }

  protected confirmRecovery(): void {
    this.focusRecoveryResult = this.workspace.backedSample;
    this.workspace.privateResource.recovery.confirmRecovery();
  }

  private readonly focusVaultStep = afterRenderEffect({
    write: () => {
      const recovery = this.recoveryHeading();
      const note = this.noteHeading();
      const pin = this.localPinControl();
      const busy = this.workspace.busy();
      const enteringPin = this.workspace.backedSample && this.workspace.pinSetupSelected();
      const recoveryFinished = this.focusRecoveryResult && !busy && !recovery;

      if (recoveryFinished) {
        this.focusRecoveryResult = false;
      }

      if (this.document.activeElement !== this.document.body) {
        return;
      }

      if (recovery) {
        recovery.nativeElement.focus();
      } else if (recoveryFinished && this.workspace.vaultReady()) {
        note?.nativeElement.focus();
      } else if (enteringPin && !busy) {
        pin?.focus();
      }
    },
  });

  private readonly renderAccessDialog = afterRenderEffect({
    write: () => {
      if (this.decision()) {
        this.accessDialog()?.showModal();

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

  private readonly refocusAfterUnlockError = afterRenderEffect({
    write: () => {
      const pin = this.localPinControl();

      if (
        pin &&
        this.autoUnlockPin() &&
        !this.workspace.busy() &&
        this.workspace.notice() &&
        this.document.activeElement === this.document.body
      ) {
        pin.focus();
      }
    },
  });
}

@Component({
  selector: 'app-database-example-route',
  imports: [DatabaseExample],
  providers: exampleWorkspaceProviders,
  template: '<app-database-example />',
})
export class DatabaseExampleRoute {}
