import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import { Component, afterRenderEffect, computed, inject, input, output, signal, viewChild } from '@angular/core';
import type { ElementRef } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { currency, type Currency } from '@nive/finance';
import { createHouseholdLedger } from '@nive/household';
import { LoadingSkeleton, Button, Card, Field, Heading, Input, LinkButton, Select, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

import type { VaultTarget } from '../db/vault-contracts';
import { VaultWorkspace } from '../db/vault-workspace';
import { householdVaultScope } from '../db/vault-resource';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';
import { VaultCeremony } from '../vault/ceremony/vault-ceremony';
import { VaultUnlock } from '../vault/unlock/vault-unlock';
import { PinRetirement } from '../vault/pin-reset/pin-retirement/pin-retirement';
import { PinRecoveryReview } from '../vault/pin-reset/pin-recovery-review/pin-recovery-review';

import { HouseholdApi } from './household-api';
import { HouseholdStore } from './household-store';
import { HouseholdDirectoryState } from './household-directory';
import { HouseholdLedgerView } from './ledger/household-ledger-view';
import { HouseholdCopyForm } from './ledger/household-copy-form';
import { shareMovement } from './ledger/household-copy';
import { HouseholdMembers } from './members/household-members';

@Component({
  selector: 'app-household',
  imports: [
    PinRetirement,
    PinRecoveryReview,
    LoadingSkeleton,
    NgTemplateOutlet,
    Button,
    Card,
    Field,
    Heading,
    Input,
    LinkButton,
    NavigationHeading,
    RouterLink,
    Select,
    Text,
    HouseholdLedgerView,
    HouseholdCopyForm,
    HouseholdMembers,
    VaultCeremony,
    VaultUnlock,
  ],
  providers: [
    ...vaultWorkspaceProviders,
    HouseholdStore,
    HouseholdDirectoryState,
    HouseholdApi,
    { provide: householdVaultScope, useValue: true },
  ],
  templateUrl: './household.html',
})
export class Household {
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);

  private readonly members = viewChild(HouseholdMembers);

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('heading');
  private readonly householdName = viewChild<ElementRef<HTMLInputElement>>('householdName');
  private readonly profileName = viewChild<ElementRef<HTMLInputElement>>('profileName');

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly store = inject(HouseholdStore);
  protected readonly sync = inject(VaultSyncStatus);

  protected readonly ledgerView = viewChild(HouseholdLedgerView);

  protected readonly copyTarget = signal<{ target: VaultTarget; currency: Currency } | null>(null);
  protected readonly discovery = signal<'create' | 'retry' | null>(null);
  protected readonly profileError = signal(false);

  protected readonly backupPrimary = computed(() =>
    Boolean(this.workspace.privateResource.recovery.passphrase() || this.members()?.backupPrimary()),
  );
  protected readonly canCreateHousehold = computed(
    () => this.workspace.bindingLoaded() && !this.workspace.target() && this.workspace.objectBackups(),
  );

  protected readonly sharedMovementId = this.takeSharedMovement();
  protected readonly currencies = currency.options;
  protected readonly defaultOwner = $localize`:@@householdRoleOwner:Owner`;

  readonly step = input<'household' | 'household-invite' | 'household-bring'>();
  readonly completed = output<void>();

  readonly onboardingBusy = computed(
    () => this.workspace.busy() || this.discovery() !== null || this.members()?.busy(),
  );
  readonly hideAppNavigation = computed(
    () => this.workspace.canInitialize() || Boolean(this.workspace.privateResource.recovery.passphrase()),
  );

  protected async discover(setup: boolean): Promise<void> {
    if (this.discovery() || this.workspace.busy()) {
      return;
    }

    this.discovery.set(setup ? 'create' : 'retry');

    try {
      await this.workspace.detectHousehold(setup);
    } finally {
      this.discovery.set(null);
    }
  }

  protected async saveProfile(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();

    if (!this.store.needsProfile() || !this.store.canWrite()) {
      return;
    }

    const fields = new FormData(form);

    this.profileError.set(false);

    try {
      await this.store.save((current) => {
        if (current) {
          throw new Error('household_already_configured');
        }

        return createHouseholdLedger(
          currency.parse(fields.get('currency')),
          { id: crypto.randomUUID(), name: String(fields.get('name') ?? '') },
          fields.get('householdName')?.toString(),
        );
      });

      if (this.step() === 'household' && this.store.ledger()) {
        this.completed.emit();
      }
    } catch {
      this.profileError.set(true);
    }
  }

  protected lock(): void {
    this.workspace.lock();
    this.profileError.set(false);
    this.heading()?.nativeElement.focus();
  }

  protected finishCopy(): void {
    if (this.step()) {
      this.completed.emit();
    } else {
      void this.router.navigate(['/personal'], { replaceUrl: true });
    }
  }

  private takeSharedMovement(): string | undefined {
    const navigation = this.router.currentNavigation();
    const info =
      navigation?.trigger === 'imperative'
        ? (navigation.extras.info as { [shareMovement]?: string } | undefined)
        : undefined;
    const id = info?.[shareMovement];

    if (info) {
      delete info[shareMovement];
    }

    return id;
  }

  private readonly startCopy = afterRenderEffect({
    write: () => {
      const ledger = this.store.ledger();
      const target = this.workspace.target();

      if (!this.copyTarget() && ledger && target && (this.step() === 'household-bring' || this.sharedMovementId)) {
        this.copyTarget.set({ target, currency: ledger.currency });
      }
    },
  });

  private readonly focusAfterUnlock = afterRenderEffect({
    write: () => {
      const ready = this.workspace.vaultReady();
      const profile = (this.householdName() ?? this.profileName())?.nativeElement;
      const ledger = this.ledgerView();

      if (ready && this.document.activeElement === this.document.body) {
        if (profile) {
          profile.focus();
        } else {
          ledger?.focusHeading();
        }
      }
    },
  });
}
