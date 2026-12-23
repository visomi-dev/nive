import { DatePipe, DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Session } from '@nive/web-angular/auth/session/session';
import { SurfaceLinks } from '@nive/web-angular/shared/surface-links';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { Button, Field, Heading, LinkButton, PinInput, Select, Textarea } from '@nive/web-angular/ui';
import { checkRecoveryWords } from '@visomi-stack/web-frontend-db';

import { RecoveryWordsRejected } from '../../db/example-vault-recovery';
import type { VaultTarget } from '../../db/vault-contracts';
import { VaultWorkspace } from '../../db/vault-workspace';
import { VaultWorkspaces } from '../../db/vault-workspaces';
import { watchVaultActivity } from '../../shared/vault/vault-auto-lock';
import { vaultWorkspaceNotice } from '../../shared/vault/vault-messages';
import { HouseholdDirectoryState } from '../household-directory';

type Setup = { replaceId?: string } & (
  { mode: 'pending' } | { mode: 'new' } | { mode: 'verify' } | { mode: 'personal'; target: VaultTarget }
);

@Component({
  selector: 'app-household-recovery',
  imports: [Button, DatePipe, Field, Heading, LinkButton, PinInput, RouterLink, Select, Textarea, WelcomeArt],
  templateUrl: './household-recovery.html',
})
export class HouseholdRecovery {
  private readonly document = inject(DOCUMENT);
  private readonly directory = inject(VaultWorkspaces);
  private readonly session = inject(Session);
  private readonly router = inject(Router);
  private readonly links = inject(SurfaceLinks);

  private readonly lifetime = new AbortController();
  private readonly cleanup = inject(DestroyRef).onDestroy(() => {
    this.lifetime.abort();
    this.clear();
  });

  private activity?: ReturnType<typeof watchVaultActivity>;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly roster = inject(HouseholdDirectoryState);

  protected readonly form = signal<Setup | null>(null);
  protected readonly words = signal('');
  protected readonly retireId = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected readonly canRetire = computed(() => this.roster.canManage());
  protected readonly returnTo = computed(() => this.links.reauthenticate(this.router.url));
  protected readonly backups = computed(() => {
    const owner = this.session.user()?.id;
    const access = this.workspace.privateResource.membership();

    return (
      access?.registry.devices.filter(
        ({ ownerId, id, revokedAt, removalRequested }) =>
          ownerId === owner &&
          !revokedAt &&
          !removalRequested &&
          access.verified.head.members.get(id)?.memberKind === 'recovery',
      ) ?? []
    );
  });
  protected readonly oldBackups = computed(() => {
    const access = this.workspace.privateResource.membership();
    const owner = this.session.user()?.id;
    const latest = new Map<string, string>();
    const active = new Map(
      access?.registry.devices
        .filter(({ ownerId, revokedAt, removalRequested }) => ownerId !== owner && !revokedAt && !removalRequested)
        .map((device) => [device.id, device]),
    );

    return [...(access?.verified.records ?? [])].reverse().flatMap(({ payload: { change } }) => {
      if (change.kind !== 'approve' || change.memberKind !== 'recovery') {
        return [];
      }

      const backup = active.get(change.proof.deviceId);

      if (!backup) {
        return [];
      }

      const { id, ownerId, approvedAt } = backup;
      const replacement = latest.get(ownerId);

      latest.set(ownerId, replacement ?? id);

      return replacement ? [{ id, replacement, approvedAt }] : [];
    });
  });

  protected begin(replaceId?: string): Promise<void> {
    return this.run(async () => {
      this.clear();

      const setup = await this.directory.personalRecovery(this.lifetime.signal);

      if (setup.mode === 'new') {
        await this.directory.verifyRecoveryAccount(this.lifetime.signal);
      }

      this.form.set({ ...setup, replaceId });
    });
  }

  protected draftChanged(): void {
    this.activity ??= watchVaultActivity(this.document, () => this.clear());
  }

  protected clear(): void {
    this.activity?.stop();
    this.activity = undefined;
    this.words.set('');
    this.retireId.set('');
    this.workspace.recoveryPin?.set('');
    this.form.set(null);
  }

  protected save(event: Event): Promise<void> {
    event.preventDefault();

    return this.run(async () => {
      const setup = this.form();

      if (setup?.mode !== 'new' && setup?.mode !== 'personal') {
        return;
      }

      await this.directory.verifyRecoveryAccount(this.lifetime.signal);

      const retire = this.canRetire() ? setup.replaceId : undefined;

      if (setup.mode === 'new') {
        await this.workspace.enrollRecovery(retire);

        this.clear();

        return;
      }

      const checked = checkRecoveryWords(this.words());

      this.words.set('');

      if (checked.kind !== 'valid') {
        throw new RecoveryWordsRejected();
      }

      const abortSignal = AbortSignal.any([this.lifetime.signal, this.workspace.vault.cancellation()]);

      await this.directory.verifyPersonalRecovery(setup.target, checked.normalized, abortSignal);

      await this.workspace.enrollRecovery(retire, { words: checked.normalized });

      this.clear();
    });
  }

  protected retire(event: Event): Promise<void> {
    event.preventDefault();

    return this.run(async () => {
      const oldId = this.retireId();
      const selected = this.oldBackups().find(({ id }) => id === oldId);
      const head = this.workspace.privateResource.membership()?.verified.head;

      if (!selected || !head || !this.canRetire()) {
        throw Object.assign(new Error(), { code: 'household_retirement_unavailable' });
      }

      await this.directory.verifyRecoveryAccount(this.lifetime.signal);

      const changed = await this.workspace.changeMembership(
        {
          recoveryReplacement: {
            oldId,
            newId: selected.replacement,
            checkpoint: head.pin.checkpoint,
            memberBackup: true,
          },
        },
        $localize`:@@householdBackupRetired:Household backup removed.`,
      );

      if (changed) {
        this.clear();
      }
    });
  }

  private async run(work: () => Promise<void>) {
    if (this.busy()) {
      return;
    }

    this.error.set('');
    this.busy.set(true);
    this.draftChanged();

    try {
      await work();
    } catch (error) {
      if (this.lifetime.signal.aborted) {
        return;
      }

      if (error instanceof HttpErrorResponse && error.status === 401) {
        this.clear();
        this.form.set({ mode: 'verify' });
      } else if (error instanceof RecoveryWordsRejected) {
        this.error.set($localize`:@@householdRecoveryWordsWrong:Check your 12 Personal words and try again.`);
      } else {
        this.error.set(vaultWorkspaceNotice(error, true, false, this.workspace.unlockMethod() ?? undefined));
      }
    } finally {
      this.busy.set(false);
    }
  }
}
