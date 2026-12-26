import { DestroyRef, Service, computed, effect, inject, untracked } from '@angular/core';
import { VaultError } from '@visomi-stack/shared-db';
import {
  householdLedgerObjectId,
  parseHouseholdLedger,
  mergeHouseholdParticipants,
  requireWritableHousehold,
  type HouseholdLedger,
  type HouseholdDirectory,
} from '@nive/household';

import { VaultWorkspace } from '../db/vault-workspace';

import { HouseholdApi } from './household-api';
import { HouseholdDirectoryState } from './household-directory';

@Service({ autoProvided: false })
export class HouseholdStore {
  private readonly workspace = inject(VaultWorkspace);
  private readonly directory = inject(HouseholdDirectoryState, { optional: true });
  private readonly api = inject(HouseholdApi, { optional: true });

  private readonly lifetime = new AbortController();
  private readonly cleanup = inject(DestroyRef).onDestroy(() => this.lifetime.abort());

  private readonly resource = this.workspace.privateResource;
  private readonly object = computed(() => {
    if (this.workspace.vaultReady() && this.workspace.target()?.objectId === householdLedgerObjectId) {
      return this.resource.object();
    }

    return null;
  });

  readonly blocksEnabled = this.resource.householdBlocksEnabled;
  readonly readOnly = computed(() => this.object()?.household?.version === 3 && !this.blocksEnabled());
  readonly unreadable = computed(
    () => this.workspace.target()?.objectId === householdLedgerObjectId && this.resource.householdUnreadable(),
  );

  private readonly writable = computed(() =>
    Boolean(this.object() && !this.unreadable() && !this.readOnly() && this.workspace.canWriteObject()),
  );

  private migrating = false;
  private migration?: { directory: HouseholdDirectory; revision: number };

  readonly ledger = computed(() => {
    const stored = this.object()?.household;

    if (!stored) {
      return null;
    }

    const directory = this.directory?.directory();

    return directory
      ? mergeHouseholdParticipants(
          stored,
          directory.members.filter(({ role }) => role !== 'owner'),
        )
      : stored;
  });
  readonly needsProfile = computed(() => !this.unreadable() && this.object()?.text === null);
  readonly canRenameOwner = computed(() => !this.directory || this.directory.directory()?.role === 'owner');
  readonly activeMembers = computed(() => {
    const ledger = this.ledger();
    const directory = this.directory?.directory();

    if (!ledger || !directory) {
      return ledger?.members ?? [];
    }

    const active = new Set([ledger.members[0].id, ...directory.members.map(({ id }) => id)]);

    return ledger.members.filter(({ id }) => active.has(id));
  });
  readonly currentMemberId = computed(() => {
    const directory = this.directory?.directory();

    if (!directory || directory.role === 'owner') {
      return this.ledger()?.members[0].id;
    }

    return directory.self;
  });
  readonly canWrite = computed(() => this.writable() && !this.workspace.busy());
  // VaultWorkspace can queue a save behind background reconciliation and rechecks the revision before writing.
  readonly canSave = computed(() => this.writable() && !this.workspace.interactiveBusy());

  async saveInviteLabel(id: string, name: string, memberId?: string): Promise<void> {
    await this.save((ledger) => {
      if (!ledger) {
        throw new VaultError('unavailable');
      }

      return {
        ...ledger,
        version: ledger.version === 3 ? 3 : 2,
        members: ledger.members.map((member) => (member.id === memberId ? { ...member, name } : member)),
        inviteLabels: { ...ledger.inviteLabels, [id]: { name, memberId } },
      };
    });

    if (this.resource.pending() || this.object()?.draft) {
      throw new VaultError('unavailable');
    }
  }

  async save(transform: (current: HouseholdLedger | null) => HouseholdLedger): Promise<void> {
    const object = this.object();
    const target = this.workspace.target();

    if (!object || !target || this.unreadable()) {
      throw new VaultError('unavailable');
    }

    requireWritableHousehold(object.household, this.blocksEnabled());

    const isCurrent = this.resource.guard(target);
    const current = this.ledger();
    const next = transform(current);

    requireWritableHousehold(next, this.blocksEnabled());
    parseHouseholdLedger(next);

    if (current?.version === 3 && next === current) {
      return;
    }

    await this.workspace.saveObject(JSON.stringify(next), object.revision, () => {
      const latest = this.object();

      requireWritableHousehold(latest?.household, this.blocksEnabled());

      if (!isCurrent() || this.workspace.target() !== target || this.unreadable()) {
        throw new VaultError('stale-operation');
      }

      if (latest?.revision !== object.revision || latest.text !== object.text) {
        throw new VaultError('revision-conflict');
      }
    });
  }

  private async migrateLabels(directory: HouseholdDirectory, revision: number): Promise<void> {
    const target = this.workspace.target();
    const object = this.object();
    const api = this.api;
    const current = this.ledger();
    const before = object?.household;

    if (!target || !object || !current || !api) {
      return;
    }

    const retired = directory.retiredLabels ?? [];
    const members = [...directory.members, ...retired].filter(({ label }) => label !== null);
    const invites = directory.invites.filter(({ label }) => label !== null);

    if (!members.length && !invites.length) {
      return;
    }

    this.migration = { directory, revision };
    const retiredLabels = {
      ...Object.fromEntries(retired.map(({ id, label }) => [id, label!])),
      ...current.retiredLabels,
    };
    const inviteLabels = {
      ...Object.fromEntries(invites.map(({ id, label }) => [id, { name: label! }])),
      ...current.inviteLabels,
    };

    this.migrating = true;

    try {
      requireWritableHousehold(current, this.blocksEnabled());

      const next = parseHouseholdLedger({
        ...current,
        version: current.version === 3 ? 3 : 2,
        retiredLabels,
        inviteLabels,
      });

      if (JSON.stringify(next) !== JSON.stringify(before)) {
        await this.save(() => next);
      }

      const confirmedRevision = this.confirmLabelRevision(target, next);

      if (confirmedRevision === undefined) {
        return;
      }

      await api.request(target, '/labels/clear', {
        body: {
          revision: confirmedRevision,
          members: members.map(({ id }) => id),
          invites: invites.map(({ id }) => id),
        },
        abortSignal: this.lifetime.signal,
      });

      await this.directory!.refresh();
    } catch {
      // Leave the legacy values intact for the next unlock or revision.
    } finally {
      this.migrating = false;
    }
  }

  private confirmLabelRevision(target: ReturnType<VaultWorkspace['target']>, next: HouseholdLedger) {
    const confirmed = this.object();

    if (target === this.workspace.target() && confirmed?.household && !confirmed.draft && !this.resource.pending()) {
      const ledger = parseHouseholdLedger(confirmed.household);

      if (JSON.stringify(ledger) === JSON.stringify(next)) {
        return confirmed.revision;
      }
    }

    return undefined;
  }

  private readonly migrateOnUnlock = effect(() => {
    const directory = this.directory?.directory();
    const object = this.object();

    if (
      this.api &&
      !this.migrating &&
      directory?.role === 'owner' &&
      object?.text &&
      !object.draft &&
      this.canWrite() &&
      (this.migration?.directory !== directory || this.migration.revision !== object.revision)
    ) {
      untracked(() => void this.migrateLabels(directory, object.revision));
    }
  });
}
