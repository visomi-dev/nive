import { Service, computed, inject } from '@angular/core';
import { VaultError } from '@visomi-stack/shared-db';
import { householdLedgerObjectId, householdLedgerSchema, type HouseholdLedger } from '@nive/household';

import { VaultWorkspace } from '../db/vault-workspace';

import { HouseholdDirectoryState } from './household-directory';

@Service({ autoProvided: false })
export class HouseholdStore {
  private readonly workspace = inject(VaultWorkspace);
  private readonly directory = inject(HouseholdDirectoryState, { optional: true });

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
      const stored = householdLedgerSchema.parse(JSON.parse(text) as unknown);
      const directory = this.directory?.directory();

      if (!directory) {
        return stored;
      }

      const active = directory.members.flatMap(({ role, id, label }) =>
        role !== 'owner' && label ? [{ id, name: label }] : [],
      );
      const known = new Set([stored.members[0].id, ...active.map(({ id }) => id)]);
      const used = new Set([
        ...stored.expenses.map(({ payerId }) => payerId),
        ...stored.contributions.map(({ memberId }) => memberId),
        ...(stored.recurring ?? []).map(({ payerId }) => payerId),
      ]);
      const former = stored.members.filter(({ id }) => !known.has(id) && used.has(id));

      return { ...stored, members: [stored.members[0], ...active, ...former] };
    } catch {
      return null;
    }
  });
  readonly needsProfile = computed(() => this.object()?.text === null);
  readonly unreadable = computed(() => Boolean(this.object() && !this.ledger() && !this.needsProfile()));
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

    const matching = this.activeMembers().filter((member) =>
      directory.members.some(({ id, role }) => id === member.id && role === directory.role),
    );

    return matching.length === 1 ? matching[0].id : undefined;
  });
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
