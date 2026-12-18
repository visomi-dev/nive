import { Component, afterNextRender, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Button, Card, Heading, Input, Link, Text } from '@nive/web-angular/ui';

import { DatabaseHttp } from '../../shared/db/http';

import { UnlockPasskeyDirectory, type UnlockPasskey } from './unlock-passkey-directory';

@Component({
  selector: 'app-unlock-passkeys',
  imports: [AuthFeedback, Button, Card, Heading, Input, Link, Text, RouterLink],
  providers: [Action, DatabaseHttp, UnlockPasskeyDirectory],
  templateUrl: './passkeys.html',
})
export class UnlockPasskeys {
  private readonly directory = inject(UnlockPasskeyDirectory);

  protected readonly action = inject(Action);
  protected readonly links = inject(SurfaceLinks);

  protected readonly passkeys = signal<UnlockPasskey[]>([]);
  protected readonly confirm = signal<string | null>(null);

  protected readonly name = $localize`:@@vaultUnlockPasskeyName:Vault passkey`;

  protected rename(id: string, label: string): void {
    void this.action.run(
      async () => {
        await this.directory.rename(id, label);

        await this.load();
      },
      { name: 'rename' },
    );
  }

  protected revoke(id: string): void {
    void this.action.run(
      async () => {
        await this.directory.revoke(id);

        this.confirm.set(null);

        await this.load();
      },
      { name: 'revoke' },
    );
  }

  private async load(): Promise<void> {
    const entries = await this.directory.list();

    this.passkeys.set(entries);
  }

  private readonly initialize = afterNextRender(() => void this.action.run(() => this.load(), { name: 'load' }));
}
