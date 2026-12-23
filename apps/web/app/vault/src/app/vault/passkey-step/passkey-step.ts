import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AuthShell } from '@nive/web-angular/auth/shared/auth-shell/auth-shell';
import { Session } from '@nive/web-angular/auth/session/session';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text } from '@nive/web-angular/ui';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';

import { enrollVaultPasskey } from '../../shared/vault/unlock-passkeys';

@Component({
  selector: 'app-vault-passkey-step',
  imports: [AuthShell, Button, Heading, NavigationHeading, Text, WelcomeArt],
  templateUrl: './passkey-step.html',
})
export class VaultPasskeyStep {
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly router = inject(Router);
  private readonly session = inject(Session);

  private readonly lifetime = new AbortController();
  private readonly cleanup = inject(DestroyRef).onDestroy(() => this.lifetime.abort());

  private readonly cancellation = AbortSignal.any([this.lifetime.signal, this.session.cancellation()]);

  protected async create(): Promise<void> {
    try {
      await enrollVaultPasskey(this.view!, this.cancellation);
    } catch {
      // Enrollment is optional, including on browsers without a usable authenticator.
    }

    await this.finish();
  }

  protected async finish(): Promise<void> {
    if (!this.cancellation.aborted) {
      await this.router.navigateByUrl('/welcome', { replaceUrl: true });
    }
  }
}
