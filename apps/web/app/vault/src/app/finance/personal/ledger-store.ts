import { Injector, Service, computed, effect, inject } from '@angular/core';
import { emptyLedger, LedgerUpgradeRequired, parseLedger, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import type { KeptBalanceImport } from '../../db/kept-balance-import';
import { VaultWorkspace } from '../../db/vault-workspace';
import { PaymentReminders } from '../../notifications/payment-reminders';

import { PersonalCurrency } from './personal-currency';

@Service({ autoProvided: false })
export class LedgerStore {
  private readonly workspace = inject(VaultWorkspace);
  private readonly injector = inject(Injector);
  private readonly personalCurrency = inject(PersonalCurrency);

  private readonly resource = this.workspace.privateResource;

  private readonly versionedObject = computed(this.resource.object, {
    // Claiming an upload changes draft metadata without changing the reviewed data.
    equal: (before, after) => before?.text === after?.text && before?.revision === after?.revision,
  });
  private readonly parsedLedger = computed(() => {
    const object = this.versionedObject();

    if (!object) {
      return null;
    }

    try {
      return object.text === null ? emptyLedger() : parseLedger(JSON.parse(object.text) as unknown);
    } catch (error) {
      return error instanceof LedgerUpgradeRequired ? error : null;
    }
  });

  private seenDebts?: { scopeId: string; active: Set<string>; archived: Set<string> };

  readonly unlockMethod = computed(() => (this.workspace.bindingLoaded() ? this.workspace.unlockMethod() : undefined));
  readonly configured = computed(() => {
    const method = this.unlockMethod();

    return method === undefined ? null : method !== null;
  });
  readonly ready = computed(() => this.workspace.vaultReady() && this.resource.object() !== null);
  readonly upgradeRequired = computed(() => this.ready() && this.parsedLedger() instanceof LedgerUpgradeRequired);
  readonly ledger = computed(() => {
    const ledger = this.parsedLedger();

    return this.ready() && !(ledger instanceof LedgerUpgradeRequired) ? ledger : null;
  });
  readonly revision = computed(() => (this.ledger() ? this.versionedObject()?.revision : undefined));

  detect(): Promise<void> {
    return this.workspace.detectPersonal();
  }

  async open(pin?: Uint8Array): Promise<void> {
    await this.workspace.openPersonal(pin);

    this.requireReady();
  }

  lock(): void {
    this.workspace.lock();
  }

  isReady(): boolean {
    return this.ready();
  }

  requireReady(): void {
    this.target();
    this.readSnapshot();
  }

  guardReady(): () => boolean {
    const target = this.target();
    const current = this.resource.guard(target);

    return () => this.ready() && this.workspace.target() === target && current();
  }

  async refresh(): Promise<Ledger> {
    const { ledger } = await this.runtimeSnapshot();

    return ledger;
  }

  async runtimeSnapshot(): Promise<{ ledger: Ledger; revision: number }> {
    const { ledger, revision } = await this.refreshSnapshot();

    return { ledger, revision };
  }

  async update(
    transform: (ledger: Ledger) => Ledger,
    authorized = () => true,
    expectedRevision?: number,
    beforeWrite?: () => void,
    balanceImport?: KeptBalanceImport,
  ): Promise<void> {
    const current = this.guardReady();
    const target = this.target();
    const allowed = () => {
      if (!current() || !authorized()) {
        throw new VaultError('stale-operation');
      }
    };

    const { ledger, revision, object } = await this.refreshSnapshot();

    allowed();

    if (expectedRevision !== undefined && revision !== expectedRevision) {
      throw new VaultError('revision-conflict');
    }

    const updated = transform(ledger);

    if (updated === ledger) {
      return;
    }

    try {
      await this.workspace.savePersonalLedger(
        updated,
        revision,
        () => {
          allowed();

          if (this.versionedObject() !== object) {
            throw new VaultError('revision-conflict');
          }
        },
        beforeWrite,
        balanceImport,
      );
    } catch (error) {
      if (error instanceof VaultError && error.code === 'revision-conflict' && current()) {
        await this.resource.readObject(target);
      }

      throw error;
    }
  }

  private target() {
    const target = this.workspace.target();

    if (!target || !this.ready()) {
      throw new VaultError('locked');
    }

    return target;
  }

  private async refreshSnapshot() {
    const target = this.target();

    await this.resource.readObject(target);

    this.target();

    return this.readSnapshot();
  }

  private readSnapshot() {
    const object = this.versionedObject();
    const ledger = this.parsedLedger();

    if (ledger instanceof LedgerUpgradeRequired) {
      throw ledger;
    }

    if (!object || !ledger) {
      throw new VaultError('corrupt');
    }

    return { ledger, revision: object.revision, object };
  }

  private readonly rememberCurrency = effect(() => {
    const ledger = this.ledger();

    if (ledger) {
      this.personalCurrency.remember(ledger.accounts);
    }
  });

  private readonly removeRetiredDebtReminders = effect(() => {
    const ledger = this.ledger();
    const target = this.workspace.target();

    if (!ledger || !target) {
      this.seenDebts = undefined;

      return;
    }

    if (!this.workspace.syncAvailable() || !this.resource.synchronized() || this.resource.object()?.draft) {
      return;
    }

    const debts = ledger.accounts.filter(({ profile }) => profile?.kind === 'debt');
    const active = new Set(debts.filter(({ archived }) => !archived).map(({ id }) => id));
    const archived = new Set(debts.filter((debt) => debt.archived).map(({ id }) => id));
    const before = this.seenDebts?.scopeId === target.scopeId ? this.seenDebts : undefined;
    const retired = new Set([
      ...[...archived].filter((id) => !before?.archived.has(id)),
      ...[...(before?.active ?? [])].filter((id) => !active.has(id)),
    ]);

    this.seenDebts = { scopeId: target.scopeId, active, archived };

    if (retired.size) {
      // Only delete approved references already present on the server. Ledger writes never await this request.
      void Promise.resolve()
        .then(() => this.injector.get(PaymentReminders).removeScheduled(retired))
        .catch(() => undefined);
    }
  });
}
