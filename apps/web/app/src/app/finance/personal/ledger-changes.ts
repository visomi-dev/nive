import { DOCUMENT } from '@angular/common';
import { Service, computed, inject, signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import {
  applyFinanceOperation,
  classifyFinanceChange,
  LedgerUpgradeRequired,
  maxShoppingItems,
  maxShoppingLists,
  type FinanceOperation,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';
import { filter, firstValueFrom } from 'rxjs';

import { PendingUploadError } from '../../db/vault-resource';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultErrorCode } from '../../shared/vault/vault-messages';

import { LedgerStore } from './ledger-store';
import { localDate } from './ledger-view';

export function ledgerChangeError(error: unknown): string {
  if (error instanceof LedgerUpgradeRequired) {
    return ledgerUpgradeMessage();
  }

  if (vaultErrorCode(error) === 'revision-conflict') {
    return $localize`:@@personalRetryChange:The ledger changed on another device. Review the ledger and try again. Your form entries are still here.`;
  }

  if (error instanceof PendingUploadError) {
    return $localize`:@@personalPendingUpload:A previous change is still syncing. Reconnect to finish it, then try again. Your form entries are still here.`;
  }

  if (error instanceof Error && error.message === 'ledger_busy') {
    return $localize`:@@personalLedgerBusy:Another change is still saving. Try again in a moment.`;
  }

  if (error instanceof Error && error.message === 'carryover_stale') {
    return $localize`:@@budgetCarryoverStale:Budget or spending data changed. Review the latest carryover proposal.`;
  }

  if (error instanceof Error && error.message === 'shopping_list_limit') {
    return $localize`:@@shoppingListLimit:The vault can hold up to ${maxShoppingLists}:limit: shopping lists, including archived lists.`;
  }

  if (error instanceof Error && error.message === 'shopping_item_limit') {
    return $localize`:@@shoppingItemLimit:A shopping list can hold up to ${maxShoppingItems}:limit: items, including purchased items.`;
  }

  return $localize`:@@personalSaveError:Couldn’t save the change. Check the ledger and try again.`;
}

export function ledgerUpgradeMessage(): string {
  return $localize`:@@personalLedgerUpgradeRequired:This Personal ledger version requires an update. Update the Nive web app and runtime together.`;
}

type WriteReference = Awaited<ReturnType<typeof applyFinanceOperation>>['reference'];

@Service({ autoProvided: false })
export class LedgerChanges {
  private readonly store = inject(LedgerStore);
  private readonly resource = inject(VaultWorkspace).privateResource;
  private readonly document = inject(DOCUMENT);

  private readonly writing = signal(false);

  private readonly awaitingBackup = computed(
    () => Boolean(this.store.ledger()) && this.resource.pending() && !this.resource.conflict(),
  );

  private readonly backupState = toObservable(this.awaitingBackup);

  readonly busy = this.writing.asReadonly();

  async save(
    operation: FinanceOperation,
    confirm?: (before: Ledger, after: Ledger) => Promise<boolean>,
  ): Promise<WriteReference | null> {
    if (this.busy()) {
      return null;
    }

    const current = this.store.guardReady();
    const ledger = this.store.ledger()!;
    const today = localDate();
    const updated = await applyFinanceOperation(
      ledger,
      operation,
      () => this.document.defaultView!.crypto.randomUUID(),
      today,
    );

    if (classifyFinanceChange(ledger, [operation], today) === 'sensitive') {
      const approved = await confirm?.(ledger, updated.ledger);

      if (!approved) {
        return null;
      }
    }

    if (this.busy()) {
      throw new Error('ledger_busy');
    }

    this.writing.set(true);

    try {
      await this.store.update((latest) => {
        if (latest !== ledger) {
          throw new VaultError('revision-conflict');
        }

        return updated.ledger === ledger ? latest : updated.ledger;
      }, current);

      const adding =
        operation.kind === 'add_account' ||
        operation.kind === 'add_transaction' ||
        operation.kind === 'record_purchase';

      if (adding && this.resource.pending() && this.document.defaultView?.navigator.onLine) {
        await this.waitForBackup(updated.reference, current);
      }

      return updated.reference;
    } finally {
      this.writing.set(false);
    }
  }

  private async waitForBackup(reference: WriteReference, current: () => boolean): Promise<void> {
    // Read the live signal because the observable may replay the state before the write was queued.
    await firstValueFrom(this.backupState.pipe(filter(() => !this.awaitingBackup())));

    const ledger = this.store.ledger();

    if (!ledger || !current()) {
      throw new VaultError('locked');
    }

    let saved = false;

    if ('accountId' in reference) {
      saved = ledger.accounts.some(({ id }) => id === reference.accountId);
    } else if ('movementId' in reference) {
      saved = ledger.movements.some(({ id }) => id === reference.movementId);
    }

    if (this.resource.conflict() || !saved) {
      throw new VaultError('revision-conflict');
    }
  }
}
