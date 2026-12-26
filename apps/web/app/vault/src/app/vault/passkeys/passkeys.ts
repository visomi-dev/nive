import { Component, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { Button, Heading, Input, Link, LinkButton, Text } from '@nive/web-angular/ui';

import { WorkspaceBackLink } from '../../shared/workspace-back-link';
import { vaultSelectionFragment } from '../vault-selection';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { DatabaseHttp } from '../../shared/db/http';

import { ReplacementScreen } from './replacement-screen';
import { UnlockPasskeyDirectory, type UnlockPasskey } from './unlock-passkey-directory';

@Component({
  selector: 'app-unlock-passkeys',
  imports: [
    AuthFeedback,
    Button,
    Heading,
    Input,
    Link,
    LinkButton,
    Text,
    RouterLink,
    NavigationHeading,
    WorkspaceBackLink,
    ReplacementScreen,
  ],
  providers: [Action, DatabaseHttp, UnlockPasskeyDirectory, VaultWorkspaces],
  templateUrl: './passkeys.html',
})
export class UnlockPasskeys {
  private readonly directory = inject(UnlockPasskeyDirectory);

  private readonly replacement = viewChild(ReplacementScreen);

  protected readonly action = inject(Action);
  protected readonly links = inject(SurfaceLinks);

  protected readonly passkeys = signal<UnlockPasskey[]>([]);
  protected readonly confirm = signal<string | null>(null);
  protected readonly backupTarget = signal<{ tenantId: string; scopeId: string; objectId: string } | null>(null);

  protected readonly backupFragment = computed(() => vaultSelectionFragment(this.backupTarget()));
  protected readonly combinedId = computed(() => this.passkeys().find(({ combined }) => combined)?.credentialId);
  protected readonly hasCombined = computed(() => Boolean(this.combinedId()));
  protected readonly replacing = computed(() => this.replacement()?.replacing() ?? false);

  protected readonly name = $localize`:@@vaultUnlockPasskeyName:Vault passkey`;

  protected reviewRemoval(id: string): void {
    this.backupTarget.set(null);

    void this.action.run(
      async () => {
        await this.checkRemoval(id);

        this.confirm.set(id);
      },
      { name: 'check-removal' },
    );
  }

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
        const allowed = await this.checkRemoval(id);

        if (!allowed) {
          return;
        }

        await this.directory.revoke(id);

        this.confirm.set(null);

        await this.load();
      },
      { name: 'revoke' },
    );
  }

  protected refresh(): void {
    void this.action.run(() => this.load(), { name: 'load' });
  }

  private async checkRemoval(id: string) {
    const target = await this.directory.backupRequired(id);

    this.backupTarget.set(target && { ...target, objectId: target.scopeId });

    return !target;
  }

  private async load(): Promise<void> {
    const entries = await this.directory.list();

    this.passkeys.set(entries);
  }

  private readonly initialize = afterNextRender(() => void this.action.run(() => this.load(), { name: 'load' }));
}
