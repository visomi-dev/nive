import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Service, computed, inject, signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import {
  applyFinanceOperation,
  changePersonalMerchants,
  classifyFinanceChange,
  ImportAccountAlreadyCreated,
  LedgerMovementLimit,
  LedgerStorageLimit,
  LedgerUpgradeRequired,
  maxShoppingItems,
  maxShoppingLists,
  remainingLedgerMovements,
  setAccountBalance,
  type FinanceOperation,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';
import { filter, firstValueFrom } from 'rxjs';
import { ZodError } from 'zod';

import { PendingUploadError } from '../../db/vault-resource';
import { DeferredRecoveryRequired } from '../../db/deferred-recovery';
import { VaultWorkspace } from '../../db/vault-workspace';
import { isBrowserStorageQuota, storageFullSave, vaultErrorCode } from '../../shared/vault/vault-messages';
import type { NewExpenseMerchant } from '../merchants/merchant-view';

import { LedgerStore } from './ledger-store';
import { localDate } from './ledger-view';

export function importAccountRetryMessage(error: unknown): string {
  if (!(error instanceof ImportAccountAlreadyCreated)) {
    return '';
  }

  const accounts = error.accounts.join('”, “');

  return error.accounts.length === 1
    ? $localize`:@@importAccountAlreadyCreated:You already created an account with this import. Choose “${accounts}:accountName:” and review the plan again.`
    : $localize`:@@importAccountsAlreadyCreated:You already created accounts with this import. Choose the matching account from “${accounts}:accountNames:” and review the plan again.`;
}

export function personalConnectionError(error: unknown): string {
  if (vaultErrorCode(error) === 'unsupported-version') {
    return ledgerUpgradeMessage();
  }

  if (error instanceof HttpErrorResponse && error.status === 0) {
    return $localize`:@@personalActionOffline:Couldn't connect. Try again when the connection is back.`;
  }

  return '';
}

export function ledgerChangeError(error: unknown): string {
  if (error instanceof LedgerMovementLimit) {
    return $localize`:@@personalMovementLimitSave:We couldn’t add the transaction because you’ve reached your limit. You can still edit existing transactions.`;
  }

  if (error instanceof LedgerUpgradeRequired) {
    return ledgerUpgradeMessage();
  }

  const code = vaultErrorCode(error);

  if (code === 'revision-conflict') {
    return $localize`:@@personalRetryChange:Your data changed on another device. Review the changes and try again with the same form.`;
  }

  if (code === 'locked' || code === 'stale-operation') {
    return $localize`:@@personalActionVaultLocked:Unlock your vault to save this.`;
  }

  if (error instanceof PendingUploadError) {
    return $localize`:@@personalPendingUpload:An earlier change is still syncing. Reconnect and try again once it finishes, using the details already in the form.`;
  }

  switch (error instanceof Error && error.message) {
    case 'ledger_busy':
      return $localize`:@@personalLedgerBusy:Another change is still saving. Try again in a moment.`;
    case 'carryover_stale':
      return $localize`:@@budgetCarryoverStale:Budget or spending data changed. Review the latest carryover proposal.`;
    case 'savings_profile_in_use':
      return $localize`:@@personalSavingsProfileInUse:Keep a savings or investment account type for accounts with saved values or goals.`;
    case 'debt_profile_in_use':
      return $localize`:@@personalDebtProfileInUse:Cancel the approved debt plan or replace it with one that leaves out this account. Try again when the change takes effect.`;
    case 'goal_transfer_invalid':
      return $localize`:@@personalGoalTransferInvalid:Choose a goal for one of the transfer accounts in the transfer currency.`;
    case 'shopping_list_limit':
      return $localize`:@@shoppingListLimit:Your space can hold up to ${maxShoppingLists}:limit: shopping lists, including archived lists.`;
    case 'shopping_item_limit':
      return $localize`:@@shoppingItemLimit:A shopping list can hold up to ${maxShoppingItems}:limit: items, including purchased items.`;
    default:
      return personalSaveFailure(error);
  }
}

function personalSaveFailure(error: unknown): string {
  if (isBrowserStorageQuota(error)) {
    return storageFullSave();
  }

  if (error instanceof DeferredRecoveryRequired) {
    return error.message;
  }

  if (error instanceof LedgerStorageLimit && error.unit === 'index') {
    return $localize`:@@personalLedgerStorageLimit:Your accounts and saved plans are out of space. Review your saved data and try again.`;
  }

  if (error instanceof LedgerStorageLimit && error.unit === 'movement') {
    return $localize`:@@personalLedgerBlockLimit:This transaction and its saved history are out of space.`;
  }

  if (error instanceof ZodError) {
    return $localize`:@@personalActionInvalid:Check the details you entered and try again.`;
  }

  return personalConnectionError(error) || $localize`:@@personalActionError:We couldn't save this. Try again.`;
}

export function ledgerUpgradeMessage(): string {
  return $localize`:@@personalLedgerUpgradeRequired:Update Nive on the web and on your device to open your accounts.`;
}

export function importCapacityMessage(ledger: Ledger): string {
  return $localize`:@@importMovementLimit:You can add at most ${remainingLedgerMovements(ledger)}:remaining: of these rows. Choose Skip row for the extras, then review again.`;
}

type WriteReference = Awaited<ReturnType<typeof applyFinanceOperation>>['reference'];
export type CommitLedgerChange = () => Promise<WriteReference>;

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
    confirm?: (before: Ledger, after: Ledger, commit: CommitLedgerChange) => Promise<WriteReference | null>,
    beforeWrite?: () => void,
    newMerchant?: NewExpenseMerchant,
  ): Promise<WriteReference | null> {
    if (this.busy()) {
      return null;
    }

    const current = this.store.guardReady();
    const ledger = this.store.ledger()!;
    const today = localDate();
    const prepared = newMerchant
      ? changePersonalMerchants(ledger, { kind: 'add', value: { name: newMerchant.name } }, newMerchant.id)
      : ledger;
    const updated = await applyFinanceOperation(
      prepared,
      operation,
      () => this.document.defaultView!.crypto.randomUUID(),
      today,
    );

    const commit = () => this.commit(ledger, operation, updated, current, beforeWrite);

    if (classifyFinanceChange(ledger, [operation], today) === 'sensitive') {
      const result = await confirm?.(ledger, updated.ledger, commit);

      return result ?? null;
    }

    return commit();
  }

  async setBalance(id: string, minor: string, today: string, beforeWrite?: () => void): Promise<void> {
    if (this.busy()) {
      throw new Error('ledger_busy');
    }

    this.writing.set(true);

    try {
      await this.store.update(
        (ledger) => setAccountBalance(ledger, id, minor, today),
        undefined,
        undefined,
        beforeWrite,
      );
    } finally {
      this.writing.set(false);
    }
  }

  private async commit(
    ledger: Ledger,
    operation: FinanceOperation,
    updated: Awaited<ReturnType<typeof applyFinanceOperation>>,
    current: () => boolean,
    beforeWrite?: () => void,
  ): Promise<WriteReference> {
    if (this.busy()) {
      throw new Error('ledger_busy');
    }

    this.writing.set(true);

    try {
      await this.store.update(
        (latest) => {
          if (latest !== ledger) {
            throw new VaultError('revision-conflict');
          }

          return updated.ledger === ledger ? latest : updated.ledger;
        },
        current,
        undefined,
        beforeWrite,
      );

      const adding =
        operation.kind === 'add_account' ||
        operation.kind === 'add_goal' ||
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
    } else if ('goalId' in reference) {
      saved = Boolean(ledger.goals?.some(({ id }) => id === reference.goalId));
    }

    if (this.resource.conflict() || !saved) {
      throw new VaultError('revision-conflict');
    }
  }
}
