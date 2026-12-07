import { Service, computed, inject } from '@angular/core';
import { emptyLedger, ledgerSchema, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { VaultWorkspace } from '../../db/vault-workspace';

@Service({ autoProvided: false })
export class LedgerStore {
  private readonly workspace = inject(VaultWorkspace);

  private readonly resource = this.workspace.privateResource;

  private readonly snapshot = computed(() => {
    const object = this.resource.object();

    if (!object) {
      return null;
    }

    try {
      const ledger = object.text === null ? emptyLedger() : ledgerSchema.parse(JSON.parse(object.text) as unknown);

      return { ledger, revision: object.revision, object };
    } catch {
      return null;
    }
  });

  readonly unlockMethod = computed(() => (this.workspace.bindingLoaded() ? this.workspace.unlockMethod() : undefined));
  readonly configured = computed(() => {
    const method = this.unlockMethod();

    return method === undefined ? null : method !== null;
  });
  readonly ready = computed(() => this.workspace.vaultReady() && this.resource.object() !== null);
  readonly ledger = computed(() => (this.ready() ? (this.snapshot()?.ledger ?? null) : null));
  readonly revision = computed(() => (this.ready() ? this.snapshot()?.revision : undefined));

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

  async update(transform: (ledger: Ledger) => Ledger, authorized = () => true): Promise<void> {
    const current = this.guardReady();
    const target = this.target();
    const allowed = () => {
      if (!current() || !authorized()) {
        throw new VaultError('stale-operation');
      }
    };

    const { ledger, revision, object } = await this.refreshSnapshot();

    allowed();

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
    const snapshot = this.snapshot();

    if (!snapshot) {
      throw new VaultError('corrupt');
    }

    return snapshot;
  }
}
