import { Service, computed, inject } from '@angular/core';
import { VaultError } from '@visomi-stack/shared-db';
import { householdLedgerObjectId, householdLedgerSchema, type HouseholdLedger } from '@nive/household';

import { VaultWorkspace } from '../db/vault-workspace';

@Service({ autoProvided: false })
export class HouseholdStore {
  private readonly workspace = inject(VaultWorkspace);

  private readonly resource = this.workspace.privateResource;

  private readonly object = computed(() => {
    if (this.workspace.vaultReady() && this.workspace.target()?.objectId === householdLedgerObjectId) {
      return this.resource.object();
    }

    return null;
  });

  readonly ledger = computed(() => {
    const text = this.object()?.text;

    if (!text) {
      return null;
    }

    try {
      return householdLedgerSchema.parse(JSON.parse(text) as unknown);
    } catch {
      return null;
    }
  });
  readonly needsProfile = computed(() => this.object()?.text === null);
  readonly unreadable = computed(() => Boolean(this.object() && !this.ledger() && !this.needsProfile()));
  readonly canWrite = computed(() =>
    Boolean(this.object() && this.workspace.canWriteObject() && !this.workspace.busy()),
  );

  async save(transform: (current: HouseholdLedger | null) => HouseholdLedger): Promise<void> {
    const object = this.object();
    const target = this.workspace.target();

    if (!object || !target || !this.canWrite()) {
      throw new VaultError('unavailable');
    }

    const isCurrent = this.resource.guard(target);
    const next = transform(this.ledger());

    await this.workspace.saveObject(JSON.stringify(next), object.revision, () => {
      const latest = this.object();

      if (!isCurrent() || this.workspace.target() !== target) {
        throw new VaultError('stale-operation');
      }

      if (latest?.revision !== object.revision || latest.text !== object.text) {
        throw new VaultError('revision-conflict');
      }
    });
  }
}
