import { NgTemplateOutlet } from '@angular/common';
import { Component, afterNextRender, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { type Currency } from '@nive/finance';
import { Button, Heading, Select, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

import type { VaultTarget } from '../../db/vault-contracts';
import { householdVaultScope } from '../../db/vault-resource';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { LedgerDate, LedgerMoney } from '../../finance/personal/ledger-view';
import { VaultUnlock } from '../../vault/unlock/vault-unlock';
import { HouseholdDirectoryState } from '../household-directory';
import { HouseholdStore } from '../household-store';

import {
  copyHouseholdEntries,
  householdCopyEntries,
  isCopyKind,
  linkHouseholdCopies,
  prepareHouseholdCopies,
  sameHousehold,
  type HouseholdCopyKind,
} from './household-copy';

@Component({
  selector: 'app-household-copy-form',
  imports: [Button, Heading, LedgerDate, LedgerMoney, NavigationHeading, NgTemplateOutlet, Select, Text, VaultUnlock],
  providers: [...vaultWorkspaceProviders('personal'), LedgerStore, { provide: householdVaultScope, useValue: false }],
  templateUrl: './household-copy-form.html',
})
export class HouseholdCopyForm {
  private readonly directory = inject(HouseholdDirectoryState);
  private readonly householdStore = inject(HouseholdStore);
  private readonly personal = inject(LedgerStore);

  private readonly requested = signal(false);

  private readonly selection = signal<ReadonlyMap<string, HouseholdCopyKind>>(new Map());

  private copies: ReturnType<typeof householdCopyEntries> = [];

  protected readonly workspace = inject(VaultWorkspace);

  protected readonly phase = signal<'personal' | 'household' | 'link'>('personal');
  protected readonly busy = signal(true);
  protected readonly error = signal(false);

  readonly household = input.required<VaultWorkspace>();
  protected readonly active = computed(() => (this.phase() === 'household' ? this.household() : this.workspace));
  protected readonly ready = computed(() => {
    const workspace = this.active();

    return workspace.vaultReady() && workspace.privateResource.synchronized() && !workspace.privateResource.pending();
  });

  readonly target = input.required<VaultTarget>();
  readonly movementId = input<string>();

  protected readonly rows = computed(() => {
    const ledger = this.personal.ledger();
    const only = this.movementId();

    if (!ledger) {
      return [];
    }

    const accounts = new Map(ledger.accounts.map((account) => [account.id, account.currency]));

    return ledger.movements.flatMap((entry) => {
      const { id, movement, pendingHouseholdCopy } = entry;

      if (entry.voided || movement.kind !== 'expense' || (only && id !== only)) {
        return [];
      }

      const currency = accounts.get(movement.accountId);
      const reservedElsewhere = pendingHouseholdCopy && !sameHousehold(pendingHouseholdCopy, this.target());

      return [{ entry, currency, reservedElsewhere }];
    });
  });

  readonly currency = input.required<Currency>();
  protected readonly selected = computed(() => {
    const id = this.movementId();
    const row = this.rows()[0];
    const selection = this.selection();

    if (
      id &&
      row &&
      !row.entry.householdLink &&
      row.currency === this.currency() &&
      !row.reservedElsewhere &&
      !selection.size
    ) {
      return new Map([[id, row.entry.pendingHouseholdCopy?.kind ?? 'expense']]);
    }

    return selection;
  });

  readonly completed = output<void>();

  protected toggle(id: string, checked: boolean, kind: HouseholdCopyKind): void {
    const next = new Map(this.selected());

    if (checked) {
      next.set(id, kind);
    } else {
      next.delete(id);
    }

    this.selection.set(next);
  }

  protected choose(id: string, kind: string): void {
    if (isCopyKind(kind)) {
      this.toggle(id, true, kind);
    }
  }

  protected async save(): Promise<void> {
    if (
      this.busy() ||
      this.active().interactiveBusy() ||
      !this.ready() ||
      (this.phase() === 'personal' && !this.selected().size)
    ) {
      return;
    }

    this.busy.set(true);
    this.error.set(false);
    this.requested.set(true);

    try {
      if (this.phase() === 'personal') {
        const selected = this.selected();

        // Reserve the entry IDs in the personal vault so a retry can find the same household rows.
        await this.personal.update((ledger) =>
          prepareHouseholdCopies(ledger, this.target(), this.currency(), selected),
        );

        this.requireSynced();
        this.copies = householdCopyEntries(this.personal.ledger()!, selected);

        if (this.copies.length !== selected.size) {
          throw new Error('household_copy_pending');
        }

        this.workspace.releaseView();
        this.phase.set('household');

        await this.household().detectHousehold();
      }

      if (this.phase() === 'household') {
        if (!this.ready()) {
          return;
        }

        await this.saveHousehold();

        // Commit the personal link only after the household vault has acknowledged the copy.
        this.requireSynced();
        this.household().releaseView();
        this.phase.set('link');

        await this.workspace.detectPersonal();
      }

      if (this.ready()) {
        await this.personal.update((ledger) => linkHouseholdCopies(ledger, this.copies));

        this.requireSynced();
        this.requested.set(false);
        this.completed.emit();
      }
    } catch {
      this.error.set(true);
    } finally {
      this.busy.set(false);
    }
  }

  protected skip(): void {
    this.completed.emit();
  }

  protected async reopen(): Promise<void> {
    this.busy.set(true);
    this.error.set(false);

    try {
      if (this.phase() === 'household') {
        await this.household().detectHousehold();
      } else {
        await this.workspace.detectPersonal();
      }
    } catch {
      this.error.set(true);
    } finally {
      this.busy.set(false);
    }
  }

  private requireSynced(): void {
    if (!this.ready() || this.active().privateResource.object()?.draft) {
      throw new Error('household_copy_unsynced');
    }
  }

  private async saveHousehold(): Promise<void> {
    if (!this.directory.directory()) {
      await this.directory.refresh();
    }

    const target = this.household().target();
    const ledger = this.householdStore.ledger();
    const member = this.directory.directory() ? this.householdStore.currentMemberId() : undefined;

    if (!target || !sameHousehold(target, this.target()) || !member || ledger?.currency !== this.currency()) {
      throw new Error('household_copy_unavailable');
    }

    const description = $localize`:@@householdSharedExpense:Shared expense`;
    const next = copyHouseholdEntries(ledger, member, this.copies, description);

    if (next === ledger) {
      return;
    }

    if (!this.householdStore.canSave()) {
      throw new Error('household_copy_unavailable');
    }

    await this.householdStore.save((current) => {
      if (current !== ledger) {
        throw new Error('household_copy_stale');
      }

      return next;
    });
  }

  private readonly continueAfterOpen = effect(() => {
    const interrupted = this.error() || this.busy() || this.active().busy();

    if (this.requested() && !interrupted && this.phase() !== 'personal' && this.ready()) {
      untracked(() => void this.save());
    }
  });

  private readonly start = afterNextRender(() => {
    this.household().releaseView();
    void this.reopen();
  });
}
