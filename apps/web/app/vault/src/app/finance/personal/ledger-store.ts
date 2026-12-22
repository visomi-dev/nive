import { Service, computed, inject } from '@angular/core';
import { emptyLedger, ledgerSchema, LedgerUpgradeRequired, parseLedger, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { VaultWorkspace } from '../../db/vault-workspace';

@Service({ autoProvided: false })
export class LedgerStore {
  private readonly workspace = inject(VaultWorkspace);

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
      await this.workspace.saveObject(JSON.stringify(ledgerSchema.parse(updated)), revision, () => {
        allowed();

        if (this.resource.object() !== object) {
          throw new VaultError('revision-conflict');
        }
      });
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
    const object = this.resource.object();
    const ledger = this.parsedLedger();

    if (ledger instanceof LedgerUpgradeRequired) {
      throw ledger;
    }

    if (!object || !ledger) {
      throw new VaultError('corrupt');
    }

    return { ledger, revision: object.revision, object };
  }
}
