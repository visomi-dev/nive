import { DOCUMENT } from '@angular/common';
import { afterRenderEffect, Component, signal, inject, input, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import {
  Alert,
  LoadingSkeleton,
  Loader,
  Button,
  Card,
  Field,
  Heading,
  Link,
  PinInput,
  Text,
} from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../db/vault-workspace';

@Component({
  selector: 'app-vault-unlock',
  imports: [
    Alert,
    LoadingSkeleton,
    Loader,
    Button,
    Card,
    Field,
    Heading,
    Link,
    NavigationHeading,
    PinInput,
    RouterLink,
    Text,
  ],
  templateUrl: './vault-unlock.html',
})
export class VaultUnlock {
  private readonly document = inject(DOCUMENT);

  private readonly pin = viewChild(PinInput);

  protected readonly pinSelected = signal(false);
  protected readonly pinPending = signal(false);

  readonly workspace = inject(VaultWorkspace);

  readonly embedded = input(false);

  protected showPinFallback(): void {
    this.pinSelected.set(true);
  }

  protected async unlockPin(): Promise<void> {
    if (this.workspace.busy()) {
      return;
    }

    this.pinPending.set(true);

    try {
      await this.workspace.unlockWithPin();
    } finally {
      this.pinPending.set(false);
    }
  }

  private readonly refocusAfterUnlockError = afterRenderEffect({
    write: () => {
      const pin = this.pin();

      if (pin && this.pinSelected() && this.document.activeElement === this.document.body) {
        pin.focus();
      } else if (
        pin &&
        !this.workspace.busy() &&
        this.workspace.notice() &&
        this.document.activeElement === this.document.body
      ) {
        pin.focus();
      }
    },
  });
}
