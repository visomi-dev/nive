import { Service, computed, inject } from '@angular/core';
import { VaultError } from '@visomi-stack/shared-db';
import {
  householdLedgerObjectId,
  householdLedgerText,
  parseHouseholdLedger,
  mergeHouseholdParticipants,
  requireWritableHousehold,
  type HouseholdLedger,
} from '@nive/household';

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

  readonly blocksEnabled = this.resource.householdBlocksEnabled;
  readonly readOnly = computed(() => this.object()?.household?.version === 3 && !this.blocksEnabled());
  readonly unreadable = computed(
    () => this.workspace.target()?.objectId === householdLedgerObjectId && this.resource.householdUnreadable(),
  );

  private readonly writable = computed(() =>
    Boolean(this.object() && !this.unreadable() && !this.readOnly() && this.workspace.canWriteObject()),
  );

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
  readonly accountsAvailable = computed(
    () => Boolean(this.ledger()?.accounts?.length) || this.resource.householdAccountsEnabled?.() === true,
  );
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
  readonly canCheckItems = computed(() => {
    const ledger = this.resource.object()?.household;
    const ready = this.workspace.vaultReady() || this.workspace.retainedHouseholdChecklist();

    return Boolean(
      ledger &&
      ready &&
      (ledger.version !== 3 || this.blocksEnabled()) &&
      this.resource.membership()?.registry.phase === 'ready',
    );
  });
  readonly canWrite = computed(() => this.writable() && !this.workspace.busy());

  readonly volatileWrite = () => this.resource.volatileWrite?.() ?? false;
  // VaultWorkspace can queue a save behind background reconciliation and rechecks the revision before writing.
  readonly canSave = computed(() => this.writable() && !this.workspace.interactiveBusy() && !this.volatileWrite());

  retainedChecklist(purchaseId: string | null): HouseholdLedger | null {
    if (!this.workspace.retainedHouseholdChecklist()) {
      return null;
    }

    const ledger = this.resource.object()?.household;
    const purchase = ledger?.plannedPurchases?.find(({ id }) => id === purchaseId);

    if (!ledger || !purchase || purchase.archived || purchase.expenseId) {
      return null;
    }

    return {
      currency: ledger.currency,
      version: ledger.version,
      members: [],
      expenses: [],
      contributions: [],
      plannedPurchases: [purchase],
    };
  }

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

  async save(
    transform: (current: HouseholdLedger | null) => HouseholdLedger,
    checklistQueued?: (id: string) => void,
    beforeWrite?: () => void,
  ): Promise<void> {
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

    const createsFirstAccount = !current?.accounts?.length && Boolean(next.accounts?.length);
    const authorizeAccounts = () => {
      if (createsFirstAccount && !this.resource.householdAccountsEnabled()) {
        throw new Error('household_accounts_disabled');
      }
    };

    authorizeAccounts();

    if (next === current && (checklistQueued || current?.version === 3)) {
      return;
    }

    const authorize = () => {
      const latest = this.object();

      requireWritableHousehold(latest?.household, this.blocksEnabled());
      authorizeAccounts();

      if (!isCurrent() || this.workspace.target() !== target || this.unreadable()) {
        throw new VaultError('stale-operation');
      }

      if (latest?.revision !== object.revision || latest.text !== object.text) {
        throw new VaultError('revision-conflict');
      }
    };

    if (checklistQueued) {
      await this.workspace.saveHouseholdChecklist(
        householdLedgerText(next),
        object.revision,
        authorize,
        checklistQueued,
      );

      return;
    }

    let waitingForWrite = Boolean(beforeWrite);
    const observeWrite =
      beforeWrite &&
      (() => {
        waitingForWrite = false;
        beforeWrite();
      });

    await this.workspace.saveObject(householdLedgerText(next), object.revision, authorize, observeWrite);

    // A connection failure may be absorbed by the workspace so an enqueued save can sync later.
    if (waitingForWrite) {
      throw new VaultError('unavailable');
    }
  }
}
