import {
  afterRenderEffect,
  Component,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { DatePipe, DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Alert, Button, Field, Heading, Link, LinkButton, LoadingSkeleton, PinInput, Text } from '@nive/web-angular/ui';

import type { VaultWorkspacePage } from '../db/vault-contracts';
import { VaultWorkspace } from '../db/vault-workspace';
import { WorkspaceBackLink } from '../shared/workspace-back-link';

import { VaultCeremony } from './ceremony/vault-ceremony';
import { PinRetirement } from './pin-reset/pin-retirement/pin-retirement';
import { VaultDevices } from './devices/vault-devices';
import { vaultSetupReturn } from './vault-navigation';
import { vaultSelectionFragment } from './vault-selection';

@Component({
  selector: 'app-vault-page',
  imports: [
    Alert,
    Button,
    DatePipe,
    Field,
    Heading,
    Link,
    LinkButton,
    LoadingSkeleton,
    NavigationHeading,
    NgTemplateOutlet,
    PinInput,
    PinRetirement,
    RouterLink,
    Text,
    VaultCeremony,
    VaultDevices,
    WorkspaceBackLink,
  ],
  templateUrl: './vault-page.html',
})
export class VaultPage {
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  private readonly params = toSignal(this.route.queryParamMap);
  private readonly fragment = toSignal(this.route.fragment);

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('heading');

  protected readonly focusRecoveryResult = signal(false);
  protected readonly addingRecovery = signal(false);
  protected readonly replacingRecovery = linkedSignal({
    source: () => this.workspace.target(),
    computation: () => undefined as string | undefined,
  });

  readonly workspace = inject(VaultWorkspace);
  protected readonly ownedVaults = computed(
    () => this.workspace.workspaces()?.items.filter(({ owner }) => owner) ?? [],
  );
  protected readonly deletionTarget = computed(() =>
    this.ownedVaults().find((item) => this.vaultKey(item) === this.fragment()),
  );
  protected readonly fragmentPending = computed(() => Boolean(this.fragment() && this.workspace.workspaces()?.next));
  protected readonly selectedVault = computed(() => vaultSelectionFragment(this.workspace.target()));
  protected readonly householdAddress = computed(() => {
    const target = this.workspace.target();

    return target && { tenantId: target.tenantId, scopeId: target.scopeId };
  });
  protected readonly pairingReturn = computed(() => ({
    workspaceReturn: this.router.lastSuccessfulNavigation()?.finalUrl?.toString(),
  }));
  protected readonly recoveryCopies = computed(() => {
    const access = this.workspace.privateResource.membership();

    if (!access) {
      return [];
    }

    const members = access.verified.head.members;
    const owner = members.get(access.deviceId)?.challenge.ownerId;

    return access.registry.devices.filter(({ id, revokedAt, removalRequested }) => {
      const member = members.get(id);

      return (
        !revokedAt &&
        !removalRequested &&
        member?.memberKind === 'recovery' &&
        Boolean(owner) &&
        member.challenge.ownerId === owner
      );
    });
  });
  protected readonly backupReady = computed(() =>
    this.workspace.privateResource.membership()
      ? this.recoveryCopies().length > 0
      : this.workspace.recoveryWordsAvailable(),
  );
  protected readonly personalSetup = computed(() => {
    const step = this.params()?.get('personalSetup');

    return step === 'choose' || step === 'local' || step === 'agent' || step === 'web' ? step : null;
  });
  protected readonly returnToAgent = computed(() => this.params()?.get('personalSetup') === 'connect-agent');
  protected readonly setupReturnPath = computed(() => vaultSetupReturn(this.params()?.get('returnTo') ?? null));
  protected readonly setupReturn = computed(() => {
    const path = this.setupReturnPath();

    return path ? this.router.parseUrl(path) : null;
  });
  protected readonly recoveryWords = computed(() => this.workspace.privateResource.recovery?.passphrase());
  protected readonly hasPersonalWorkspaces = computed(
    () => this.workspace.workspaces()?.items.some(({ kind }) => kind !== 'family') === true,
  );
  protected readonly canEnrollRecovery = computed(
    () => this.workspace.privateResource.membership()?.registry.phase === 'ready',
  );
  protected readonly householdAccess = computed(() => this.workspace.privateResource.membership()?.registry.household);
  protected readonly needsRecoveryBackup = computed(() => {
    const head = this.workspace.privateResource.membership()?.verified.head;

    return Boolean(
      head &&
      head.key.generation > 1 &&
      !head.rotating &&
      [...head.members.values()].every(({ memberKind }) => !(memberKind === 'recovery')),
    );
  });

  protected readonly section = this.route.snapshot.data['vaultSection'];
  protected readonly recoveredBackup = this.router.currentNavigation()?.extras.state?.['replaceRecoveryId'];
  protected readonly setupReturnState = { returningFromVaultSetup: true };

  protected vaultKey(item: { tenantId: string; scopeId: string }): string {
    return `${item.tenantId}/${item.scopeId}`;
  }

  protected async deleteVault(item: VaultWorkspacePage['items'][number]): Promise<void> {
    const start = this.router.lastSuccessfulNavigation();

    this.workspace.deleting.set(item);

    await this.workspace.deleteSelected();

    if (!this.workspace.deleting() && this.router.lastSuccessfulNavigation() === start) {
      await this.router.navigate(['/vault'], { replaceUrl: true });
    }
  }

  protected async replaceBackup(deviceId: string): Promise<void> {
    await this.workspace.enrollRecovery(deviceId);

    this.replacingRecovery.set(undefined);
  }

  protected async setUpBackup(): Promise<void> {
    await this.workspace.enrollRecovery();

    if (this.recoveryWords()) {
      this.addingRecovery.set(false);
    }
  }

  private readonly loadDeletionTarget = effect(() => {
    const next = this.workspace.workspaces()?.next;

    if (
      this.section === 'delete' &&
      this.fragment() &&
      !this.deletionTarget() &&
      next &&
      !this.workspace.busy() &&
      !this.workspace.discoveryFailure()
    ) {
      untracked(() => void this.workspace.discoverWorkspaces(next));
    }
  });

  private readonly focusVaultStep = afterRenderEffect({
    write: () => {
      if (!this.focusRecoveryResult() || this.workspace.busy() || this.recoveryWords()) {
        return;
      }

      this.focusRecoveryResult.set(false);

      const destination = this.setupReturn();

      if (this.workspace.vaultReady() && destination) {
        void this.router.navigateByUrl(destination, { state: this.setupReturnState });

        return;
      }

      if (this.workspace.vaultReady() && this.document.activeElement === this.document.body) {
        this.heading()?.nativeElement.focus();
      }
    },
  });
}
