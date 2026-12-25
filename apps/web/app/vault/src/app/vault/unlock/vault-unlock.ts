import { DOCUMENT } from '@angular/common';
import { afterRenderEffect, Component, signal, inject, input, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Loader, Button, Card, Field, Heading, Link, PinInput, Text } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../../db/vault-workspace';
import { chainedVaultUnlock } from '../vault-navigation';

@Component({
  selector: 'app-vault-unlock',
  imports: [Loader, Button, Card, Field, Heading, Link, NavigationHeading, PinInput, RouterLink, Text],
  templateUrl: './vault-unlock.html',
})
export class VaultUnlock {
  private readonly document = inject(DOCUMENT);
  private startUnlock = inject(Router).currentNavigation()?.extras.info === chainedVaultUnlock;
  private readonly route = inject(ActivatedRoute);

  private readonly pin = viewChild(PinInput);

  protected readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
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

  private readonly tryChainedUnlock = afterRenderEffect(() => {
    if (!(
      (this.embedded() || this.params().has('tenantId')) &&
      (this.startUnlock || this.workspace.canUseCombinedPasskey?.()) &&
      this.workspace.available() &&
      !this.workspace.busy() &&
      this.workspace.showPrf()
    )) {
      return;
    }

    this.startUnlock = false;
    void this.workspace.unlock(false, true);
  });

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
