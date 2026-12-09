import { Service, computed, effect, inject, signal, untracked } from '@angular/core';
import { householdDirectorySchema, type HouseholdDirectory } from '@nive/household';

import { VaultWorkspace } from '../db/vault-workspace';

import { HouseholdApi } from './household-api';

@Service({ autoProvided: false })
export class HouseholdDirectoryState {
  private readonly workspace = inject(VaultWorkspace);
  private readonly api = inject(HouseholdApi);

  private readonly loaded = signal<HouseholdDirectory | null>(null);
  private readonly failed = signal(false);

  private readonly membershipEpoch = computed(() => this.workspace.privateResource.membership()?.registry.epoch);

  private request?: AbortController;

  readonly directory = this.loaded.asReadonly();
  readonly canManage = computed(() => {
    const role = this.directory()?.role;

    return role === 'owner' || role === 'co-admin';
  });

  readonly failure = this.failed.asReadonly();

  async refresh(): Promise<void> {
    const target = this.workspace.target();

    if (!target || !this.workspace.vaultReady()) {
      return;
    }

    this.request?.abort();
    const request = new AbortController();

    this.request = request;
    this.failed.set(false);

    try {
      const data = await this.api.request(target, '', { abortSignal: request.signal });

      request.signal.throwIfAborted();
      this.loaded.set(householdDirectorySchema.parse(data));
    } catch {
      if (!request.signal.aborted) {
        this.failed.set(true);
      }
    }
  }

  private readonly load = effect((onCleanup) => {
    const ready = this.workspace.vaultReady();
    const target = this.workspace.target();

    this.membershipEpoch();
    onCleanup(() => this.request?.abort());

    untracked(() => {
      if (ready && target) {
        void this.refresh();
      } else {
        this.loaded.set(null);
      }
    });
  });
}
