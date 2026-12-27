import { DatePipe } from '@angular/common';
import { Component, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { ChangeConfirmation } from '@nive/web-angular/auth/shared/change-proof/confirmation';
import {
  ChangeProof,
  localPasskeyConfirmation,
  type ConfirmedChange,
} from '@nive/web-angular/auth/shared/change-proof/change-proof';
import { Action } from '@nive/web-angular/auth/shared/action';
import { AuthFeedback } from '@nive/web-angular/auth/shared/feedback/feedback';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Heading, Input, Link, LinkButton, Text } from '@nive/web-angular/ui';

import { WorkspaceBackLink } from '../../shared/workspace-back-link';
import { vaultSelectionFragment } from '../vault-selection';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { DatabaseHttp } from '../../shared/db/http';
import { VaultChangeProof } from '../change-proof/passkey-confirmation';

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
    DatePipe,
    ChangeConfirmation,
  ],
  providers: [
    Action,
    AuthHttp,
    ChangeProof,
    DatabaseHttp,
    UnlockPasskeyDirectory,
    VaultWorkspaces,
    VaultChangeProof,
    {
      provide: localPasskeyConfirmation,
      useFactory: () => {
        const proof = inject(VaultChangeProof);

        return (launchRef: string) => proof.confirm(launchRef);
      },
    },
  ],
  templateUrl: './passkeys.html',
})
export class UnlockPasskeys {
  private readonly directory = inject(UnlockPasskeyDirectory);

  private readonly replacement = viewChild(ReplacementScreen);

  protected readonly action = inject(Action);
  protected readonly proof = inject(ChangeProof);

  protected readonly passkey = signal<UnlockPasskey | null>(null);
  protected readonly confirm = signal<string | null>(null);
  protected readonly backupTarget = signal<{ tenantId: string; scopeId: string; objectId: string } | null>(null);
  protected readonly focusStep = signal(false);

  protected readonly backupFragment = computed(() => vaultSelectionFragment(this.backupTarget()));
  protected readonly replacing = computed(() => this.replacement()?.replacing() ?? false);

  protected readonly name = $localize`:@@accountPasskey:Passkey`;
  protected readonly syncedLabel = $localize`:@@authPasskeySynced:Saved to your Apple or Google account`;
  protected readonly deviceBoundLabel = $localize`:@@authPasskeyDeviceBound:Device-bound passkey`;

  protected kind(passkey: UnlockPasskey): string {
    return passkey.backupEligible || passkey.backupState ? this.syncedLabel : this.deviceBoundLabel;
  }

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
    this.action.reset();
    this.proof.begin({ action: 'remove-passkey', target: id });
  }

  protected confirmed({ intent, proof }: ConfirmedChange): void {
    if (intent.action !== 'remove-passkey') {
      return;
    }

    const id = intent.target;

    this.confirm.set(null);
    void this.action.run(
      async () => {
        const allowed = await this.checkRemoval(id);

        if (!allowed) {
          return;
        }

        await this.directory.revoke(id, proof);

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
    const passkey = await this.directory.get();

    this.passkey.set(passkey);
  }

  private readonly initialize = afterNextRender(() => void this.action.run(() => this.load(), { name: 'load' }));
}
