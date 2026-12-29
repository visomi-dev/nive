import { DOCUMENT } from '@angular/common';
import {
  DestroyRef,
  Service,
  afterNextRender,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { Session } from '@nive/web-angular/auth/session/session';
import { replayHouseholdTicks, type HouseholdTick, type PlannedPurchase } from '@nive/household';

import { vaultPrivatePath } from '../../db/vault-contracts';
import { isSyncConflict } from '../../db/vault-sync-conflict';
import { VaultWorkspace } from '../../db/vault-workspace';
import { VaultSyncStatus } from '../../shared/vault/vault-sync-status';
import { HouseholdStore } from '../household-store';

type Batch = { ticks: readonly HouseholdTick[]; due: number; operationId?: string };

const empty: Batch = { ticks: [], due: 0 };
const debounceMs = 2_000;
const retryMs = 5_000;

function sameItem(left: HouseholdTick, right: HouseholdTick) {
  return left.id === right.id && left.itemId === right.itemId;
}

/** Unsigned intents stay in this tab, scoped to the account session and Household. */
@Service()
export class HouseholdChecklistIntents {
  private readonly session = inject(Session);

  private readonly byScope = linkedSignal({
    source: () => this.session.operationVersion(),
    computation: (): ReadonlyMap<string, Batch> => new Map(),
  });

  read(scope: string): Batch {
    return this.byScope().get(scope) ?? empty;
  }

  update(scope: string, change: (batch: Batch) => Batch): void {
    this.byScope.update((current) => {
      const next = new Map(current);
      const batch = change(current.get(scope) ?? empty);

      if (batch.ticks.length) {
        next.set(scope, batch);
      } else {
        next.delete(scope);
      }

      return next;
    });
  }
}

@Service({ autoProvided: false })
export class HouseholdChecklist {
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly session = inject(Session);
  private readonly sync = inject(VaultSyncStatus);
  private readonly workspace = inject(VaultWorkspace);
  private readonly store = inject(HouseholdStore);
  private readonly intents = inject(HouseholdChecklistIntents);

  private readonly retryAt = signal(0);

  private readonly scope = computed(() => {
    const target = this.workspace.target();

    return target ? vaultPrivatePath(target) : '';
  });
  private readonly batch = computed(() => this.intents.read(this.scope()));

  private readonly inFlight = signal<Promise<boolean> | null>(null);

  readonly pending = computed(() => this.batch().ticks.length > 0);

  isPending(purchase: PlannedPurchase): boolean {
    return this.batch().ticks.some(({ id }) => purchase.id === id);
  }

  items(purchase: PlannedPurchase) {
    const pendingChecks = new Map(
      this.batch()
        .ticks.filter(({ id }) => id === purchase.id)
        .map(({ itemId, done }) => [itemId, done]),
    );

    return purchase.items.map((item) => ({ ...item, done: pendingChecks.get(item.id) ?? item.done }));
  }

  tick(intent: HouseholdTick): void {
    const scope = this.scope();

    if (!scope) {
      return;
    }

    this.workspace.keepChecklistForNavigation(true);
    this.intents.update(scope, (batch) => ({
      ...batch,
      ticks: [...batch.ticks.filter((previous) => !sameItem(previous, intent)), intent],
      due: Date.now() + debounceMs,
    }));
  }

  async flush(): Promise<boolean> {
    const ongoing = this.inFlight();

    if (ongoing) {
      return ongoing;
    }

    if (!this.pending() && !this.workspace.retainedHouseholdChecklist()) {
      return true;
    }

    if (!this.sync.networkOnline() || !this.scope()) {
      return false;
    }

    const scope = this.scope();
    const version = this.session.operationVersion();
    const current = () => this.scope() === scope && this.session.operationVersion() === version;
    const attempt = this.drain(scope, current, version);

    this.inFlight.set(attempt);

    try {
      const saved = await attempt;

      return saved;
    } finally {
      this.inFlight.set(null);
    }
  }

  async flushBeforeChange(): Promise<boolean> {
    while (this.pending()) {
      const saved = await this.flush();

      if (!saved) {
        return false;
      }
    }

    return true;
  }

  private async drain(scope: string, current: () => boolean, version: number): Promise<boolean> {
    let refresh = false;

    for (let attempt = 0; attempt < 3 && current() && this.sync.networkOnline(); attempt++) {
      const batch = this.intents.read(scope);
      const resource = this.workspace.privateResource;

      try {
        const reconciled = await this.reconcile(batch.operationId, refresh);

        if (!reconciled) {
          break;
        }

        if (!current() || !this.store.canSave()) {
          break;
        }

        await this.store.save(
          (ledger) => {
            if (!ledger) {
              throw new Error('household_checklist_unavailable');
            }

            return replayHouseholdTicks(ledger, batch.ticks);
          },
          (operationId) => {
            if (this.session.operationVersion() === version) {
              this.intents.update(scope, (pending) => ({ ...pending, operationId }));
            }
          },
        );

        if (!current() || resource.pending()) {
          break;
        }

        this.intents.update(scope, (pending) => ({
          due: pending.due,
          ticks: pending.ticks.filter((tick) => !batch.ticks.includes(tick)),
        }));

        this.retryAt.set(0);
        this.workspace.keepChecklistForNavigation(this.pending());

        return true;
      } catch (error) {
        if (!isSyncConflict(error)) {
          break;
        }

        refresh = true;
      }
    }

    this.retryAt.set(Date.now() + retryMs);

    return false;
  }

  private async reconcile(operationId: string | undefined, refresh: boolean): Promise<boolean> {
    const resource = this.workspace.privateResource;

    if (resource.conflict()) {
      if (!operationId || !resource.canRetryChecklistWrite(operationId)) {
        return false;
      }

      await this.workspace.reconcileHouseholdChecklist(operationId);
    } else if (refresh || resource.pending() || this.workspace.retainedHouseholdChecklist()) {
      await this.workspace.reconcileHouseholdChecklist();
    }

    return true;
  }

  private readonly syncAfterPause = effect((onCleanup) => {
    const batch = this.batch();
    const retained = this.workspace.retainedHouseholdChecklist();
    const online = this.sync.networkOnline();
    const inFlight = this.inFlight();
    const retry = this.retryAt();
    const resource = this.workspace.privateResource;
    const blocked = resource.conflict() && (!batch.operationId || !resource.canRetryChecklistWrite(batch.operationId));

    untracked(() => this.workspace.keepChecklistForNavigation(batch.ticks.length > 0));

    if (!online || inFlight || blocked || !(retained || (batch.ticks.length && this.workspace.vaultReady()))) {
      return;
    }

    const timer = setTimeout(() => void this.flush(), Math.max(0, Math.max(batch.due, retry) - Date.now()));

    onCleanup(() => clearTimeout(timer));
  });

  private readonly settleWhenHidden = afterNextRender(() => {
    const hidden = () => {
      if (this.document.visibilityState === 'hidden') {
        void this.flushBeforeChange();
      }
    };

    this.document.addEventListener('visibilitychange', hidden);
    this.destroyRef.onDestroy(() => this.document.removeEventListener('visibilitychange', hidden));
  });
}
