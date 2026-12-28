import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectorRef,
  Component,
  afterRenderEffect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { Alert, Button, CenteredLoader, Checkbox, Divider, Field, Heading, PinInput, Text } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../db/vault-workspace';
import { VaultSyncStatus } from '../../shared/vault/vault-sync-status';
import { VaultPinHelpLink } from '../../shared/vault/vault-pin-help-link/vault-pin-help-link';
import { CreatePasskeyLink } from '../../shared/passkey/create-passkey-link';

@Component({
  selector: 'app-vault-ceremony',
  host: { '(window:pagehide)': 'hideRecoveryWords()' },
  imports: [
    ActionRow,
    CreatePasskeyLink,
    Alert,
    Button,
    CenteredLoader,
    Checkbox,
    Divider,
    Field,
    Heading,
    PinInput,
    Text,
    NgTemplateOutlet,
    VaultPinHelpLink,
    WelcomeArt,
  ],
  templateUrl: './vault-ceremony.html',
})
export class VaultCeremony {
  private readonly document = inject(DOCUMENT);
  private readonly changeDetector = inject(ChangeDetectorRef);

  private readonly localPinControl = viewChild<PinInput>('localPinControl');

  private readonly setupFocus = signal<'pin' | 'passkey' | null>(null);

  private readonly passkeySetupButton = viewChild<ElementRef<HTMLButtonElement>>('passkeySetupButton');
  private readonly recoveryHeading = viewChild<ElementRef<HTMLHeadingElement>>('recoveryHeading');

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly networkOnline = inject(VaultSyncStatus).networkOnline;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly householdSetupHeading = input('', { alias: 'household-setup-heading' });
  readonly guided = input(false);
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly shortSetup = input(false, { alias: 'short-setup' });
  readonly recoveryConfirmed = output();

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly preparePin = input<(() => Promise<void>) | undefined>(undefined, { alias: 'prepare-pin' });

  protected copyWords(): Promise<void> {
    return this.workspace.privateResource.recovery.copyWords(this.document.defaultView?.navigator.clipboard);
  }

  protected confirmRecovery(): void {
    if (this.workspace.privateResource.recovery.confirmRecovery()) {
      this.recoveryConfirmed.emit();
    }
  }

  protected hideRecoveryWords(): void {
    if (!this.recoveryHeading()) {
      return;
    }

    this.workspace.privateResource.recovery.interruptWords();
    this.changeDetector.detectChanges();
  }

  protected choosePinSetup(): void {
    this.workspace.selectPinSetup();
    this.setupFocus.set('pin');
  }

  protected async setupPin(): Promise<void> {
    const prepare = this.preparePin();

    if (prepare) {
      await prepare();

      this.workspace.selectPinSetup();
    }

    if (this.workspace.canInitialize()) {
      await this.workspace.unlockWithPin(true);
    }
  }

  protected choosePasskeySetup(): void {
    this.workspace.selectPinSetup(false);
    this.workspace.pinDraft.set('');
    this.workspace.pinConfirmation.set('');
    this.setupFocus.set('passkey');
  }

  private readonly focusActiveStep = afterRenderEffect({
    write: () => {
      const setupFocus = this.setupFocus();
      const pin = this.localPinControl();
      const passkey = this.passkeySetupButton()?.nativeElement;
      const recovery = this.recoveryHeading()?.nativeElement;
      const busy = this.workspace.busy();

      if (setupFocus && !busy) {
        this.setupFocus.set(null);
        (setupFocus === 'pin' ? pin : passkey)?.focus();
      } else if (this.document.activeElement === this.document.body) {
        if (recovery) {
          recovery.focus();
        } else if (pin && !busy && (this.workspace.pinSetupSelected() || this.workspace.resumingPinSetup())) {
          pin.focus();
        }
      }
    },
  });
}
