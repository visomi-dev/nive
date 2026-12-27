import { Component, DestroyRef, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Text, Link, Card } from '@nive/web-angular/ui';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { ChangeConfirmation } from '@nive/web-angular/auth/shared/change-proof/confirmation';
import { ChangeProof, type ConfirmedChange } from '@nive/web-angular/auth/shared/change-proof/change-proof';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';

import { Totp } from '../totp';
import { BackupDisplay } from '../backup-display/backup-display';

@Component({
  selector: 'app-backup-codes',
  imports: [
    NavigationHeading,
    Button,
    Heading,
    Text,
    Link,
    RouterLink,
    AuthFeedback,
    BackupDisplay,
    Card,
    ChangeConfirmation,
  ],
  providers: [Action, AuthHttp, Totp, ChangeProof],
  templateUrl: './backup-codes.html',
})
export class BackupCodes {
  private readonly api = inject(Totp);
  private readonly destroyRef = inject(DestroyRef);

  readonly codes = signal<string[]>([]);

  private readonly cleanup = this.destroyRef.onDestroy(() => this.codes.set([]));

  protected readonly proof = inject(ChangeProof);

  protected readonly focusStep = signal(false);

  readonly action = inject(Action);

  readonly confirm = signal(false);

  regenerate(): void {
    this.action.reset();
    this.confirm.set(false);
    this.proof.begin({ action: 'regenerate-recovery-codes' });
  }

  protected confirmed({ proof }: ConfirmedChange): void {
    void this.action.run(
      async () => {
        const result = await this.api.regenerate(proof);

        this.codes.set(result.recoveryCodes);
        this.confirm.set(false);
      },
      { name: 'regenerate' },
    );
  }

  protected cancelReplacement(trigger: HTMLButtonElement): void {
    this.confirm.set(false);
    trigger.focus();
  }

  protected toggleReplacementConfirmation(): void {
    this.confirm.update((value) => !value);
  }
}
