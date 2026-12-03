import type { ElementRef } from '@angular/core';
import {
  afterNextRender,
  afterRenderEffect,
  Component,
  computed,
  inject,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { DatePipe, DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';

import { NavigationHeading } from '../../shared/navigation-heading';
import {
  Alert,
  Button,
  Card,
  Dialog,
  Disclosure,
  Divider,
  Field,
  Heading,
  Link,
  LinkButton,
  PinInput,
  Text,
  Textarea,
} from '../../ui';
import { ExampleWorkspace } from '../example-workspace';
import { exampleWorkspaceProviders } from '../example-workspace-providers';

@Component({
  selector: 'app-database-example',
  host: { '(keydown.escape)': 'cancelAccess($event)' },
  imports: [
    Alert,
    Card,
    Dialog,
    Disclosure,
    Divider,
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

  private readonly setupFocus = signal<'pin' | 'passkey' | null>(null);
  private readonly accessFocus = signal<string | null>(null);

  private readonly passkeySetupButton = viewChild<ElementRef<HTMLButtonElement>>('passkeySetupButton');
  private readonly accessTriggers = viewChildren<ElementRef<HTMLButtonElement>>('accessTrigger');
  private readonly recoveryHeading = viewChild<ElementRef<HTMLHeadingElement>>('recoveryHeading');
  private readonly noteHeading = viewChild<ElementRef<HTMLHeadingElement>>('noteHeading');
  private readonly accessHeading = viewChild<ElementRef<HTMLHeadingElement>>('accessHeading');

  private focusRecoveryResult = false;
  private accessInvoker = '';

  protected readonly decision = signal<{ ids: string[]; affected: string[]; checkpoint: string } | null>(null);
  protected readonly accessError = signal(false);
  protected readonly accessSubmitting = signal(false);
  protected readonly prefersRecoveryCopy = signal(false);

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
          kind: access.verified.head.members.get(row.id)?.memberKind,
        }))
        .sort(
          (left, right) =>
            Number(right.current) - Number(left.current) ||
            Number(left.kind === 'recovery') - Number(right.kind === 'recovery'),
        ) ?? []
    );
  });
  protected readonly recoveryMember = computed(() => this.accessMembers().find(({ kind }) => kind === 'recovery'));
  protected readonly needsRecoveryFile = computed(() => {
    const head = this.workspace.privateResource.membership()?.verified.head;

    return Boolean(
      head &&
      head.key.generation > 1 &&
      !head.rotating &&
      [...head.members.values()].every(({ memberKind }) => !(memberKind === 'recovery')),
    );
  });
  protected readonly autoUnlockPin = computed(() => !this.workspace.backedSample && this.workspace.hasBinding());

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

    this.decision.set({ ids, affected, checkpoint: access.verified.head.pin.checkpoint });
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

    const done = await this.workspace
      .changeMembership(
        decision,
        $localize`:@@vaultRotationComplete:Vault secured. Save a new recovery file. Earlier recovery files no longer work.`,
      )
      .finally(() => this.accessSubmitting.set(false));

    if (done) {
      this.closeAccess(dialog, true);
    } else {
      this.accessError.set(true);
    }
  }

  protected copyRecoveryKey(): void {
    void this.workspace.privateResource.recovery.copyRecoveryKey(this.document.defaultView?.navigator.clipboard);
  }

  protected confirmRecovery(): void {
    this.focusRecoveryResult = this.workspace.backedSample;
    this.workspace.privateResource.recovery.confirmRecovery();
  }

  protected choosePinSetup(): void {
    this.workspace.selectPinSetup();
    this.setupFocus.set('pin');
  }

  protected choosePasskeySetup(): void {
    this.workspace.selectPinSetup(false);
    this.workspace.pinDraft.set('');
    this.workspace.pinConfirmation.set('');
    this.setupFocus.set('passkey');
  }

  private readonly detectRecoveryCopyPreference = afterNextRender(() => {
    this.prefersRecoveryCopy.set(
      this.document.defaultView?.matchMedia?.('(pointer: coarse) and (hover: none)').matches ?? false,
    );
  });

  private readonly focusSetupMethod = afterRenderEffect({
    write: () => {
      const setupFocus = this.setupFocus();

      if (!setupFocus || this.workspace.busy()) {
        return;
      }

      const target = setupFocus === 'pin' ? this.localPinControl() : this.passkeySetupButton()?.nativeElement;

      this.setupFocus.set(null);
      target?.focus();
    },
  });

  private readonly focusVaultStep = afterRenderEffect({
    write: () => {
      const recovery = this.recoveryHeading();
      const note = this.noteHeading();
      const pin = this.localPinControl();
      const busy = this.workspace.busy();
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
      } else if (
        pin &&
        !busy &&
        this.workspace.backedSample &&
        (this.workspace.pinSetupSelected() || this.workspace.resumingPinSetup())
      ) {
        pin.focus();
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
