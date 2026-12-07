import { DOCUMENT } from '@angular/common';
import { Component, afterRenderEffect, inject, signal, viewChild } from '@angular/core';
import type { ElementRef } from '@angular/core';
import { RouterLink } from '@angular/router';
import { currency } from '@nive/finance';
import { createHouseholdLedger } from '@nive/household';

import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { NavigationHeading } from '../shared/navigation-heading';
import { VaultSyncStatus } from '../shared/vault/vault-sync-status';
import { Button, Card, Field, Heading, Input, LinkButton, Select, Text } from '../ui';
import { VaultCeremony } from '../vault/ceremony/vault-ceremony';
import { VaultUnlock } from '../vault/unlock/vault-unlock';

import { HouseholdStore } from './household-store';
import { HouseholdLedgerView } from './ledger/household-ledger-view';

@Component({
  selector: 'app-household',
  imports: [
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
    VaultCeremony,
    VaultUnlock,
  ],
  providers: [...vaultWorkspaceProviders, HouseholdStore],
  templateUrl: './household.html',
})
export class Household {
  private readonly document = inject(DOCUMENT);

  private readonly ledgerHeading = viewChild(HouseholdLedgerView);

  private readonly heading = viewChild<ElementRef<HTMLHeadingElement>>('heading');
  private readonly profileName = viewChild<ElementRef<HTMLInputElement>>('profileName');

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly store = inject(HouseholdStore);
  protected readonly sync = inject(VaultSyncStatus);

  protected readonly profileError = signal(false);

  protected readonly currencies = currency.options;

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

        return createHouseholdLedger(currency.parse(fields.get('currency')), {
          id: crypto.randomUUID(),
          name: String(fields.get('name') ?? ''),
        });
      });
    } catch {
      this.profileError.set(true);
    }
  }

  protected lock(): void {
    this.workspace.lock();
    this.profileError.set(false);
    this.heading()?.nativeElement.focus();
  }

  private readonly focusAfterUnlock = afterRenderEffect({
    write: () => {
      const ready = this.workspace.vaultReady();
      const profile = this.profileName()?.nativeElement;
      const ledger = this.ledgerHeading();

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
