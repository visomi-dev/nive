import { canonicalFinanceInput, reviewLine, safeTerminalText, sha256 } from '@nive/finance';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  requireWritableHousehold,
  type HouseholdLedger,
} from '@nive/household';
import { VaultError } from '@visomi-stack/shared-db';

import { readHouseholdIdentity } from './household-ledger';
import type { HouseholdProfile } from './household-profile-protocol';
import { workspaceTarget } from './vault-http';
import type { VaultLedgerSession } from './vault-ledger-session';
import type { Approve } from './vault-protocol';

async function loadProfile({ api, signal, load }: VaultLedgerSession) {
  const {
    membership: { head, roster },
    replica,
  } = await load();
  const saved = await replica.readHousehold();
  const identity = await readHouseholdIdentity(api, head, signal);
  const version = {
    ...workspaceTarget(head.key),
    generation: head.key.generation,
    epoch: head.pin.epoch,
    revision: saved?.revision ?? 0,
    blocksEnabled: roster.householdBlocks === true,
    identity,
  };

  return {
    version,
    ledger: saved?.value,
    save: (ledger: HouseholdLedger) => replica.writeObject(head, ledger, version.revision),
  };
}

function prepareCreate(input: Extract<HouseholdProfile, { kind: 'create' }>, current?: HouseholdLedger) {
  if (current) {
    throw new Error('household_profile_exists');
  }

  const { name, currency, householdName } = input;

  return {
    next: createHouseholdLedger(currency, { id: crypto.randomUUID(), name }, householdName),
    lines: [
      'Create your Household profile. Household members will see these details.',
      `Your name: ${safeTerminalText(name)}`,
      `Currency: ${currency}`,
      householdName === undefined
        ? 'This Household will have no name.'
        : `Household name: ${reviewLine(householdName)}`,
    ],
  };
}

function prepareRename(name: string, blocksEnabled: boolean, current?: HouseholdLedger) {
  if (!current) {
    throw new Error('household_ledger_missing');
  }

  requireWritableHousehold(current, blocksEnabled);

  // The owner is the first ledger member. Their directory identity uses a separate ID.
  const owner = current.members[0];

  return {
    next: name === owner.name ? current : changeHouseholdLedger(current, { kind: 'rename-member', id: owner.id, name }),
    lines: [
      'Household members will see your name.',
      `Current name: ${safeTerminalText(owner.name)}`,
      `New name: ${safeTerminalText(name)}`,
    ],
  };
}

async function profileWriteConflict(error: unknown, session: VaultLedgerSession, reviewedVersion: string) {
  if (error instanceof VaultError && error.code === 'revision-conflict') {
    return true;
  }

  if (error instanceof Error && error.message === 'sync_conflict') {
    return true;
  }

  // A rejected legacy push uses the outbox code after pulling the winning revision.
  if (error instanceof Error && error.message === 'sync_batch_discarded') {
    const latest = await loadProfile(session);

    return canonicalFinanceInput(latest.version) !== reviewedVersion;
  }

  return false;
}

export async function runHouseholdProfile(input: HouseholdProfile, session: VaultLedgerSession, approve?: Approve) {
  const { signal } = session;
  const current = await loadProfile(session);
  const { version, ledger } = current;

  if (version.identity.role !== 'owner') {
    throw new Error('household_owner_required');
  }

  const { next, lines } =
    input.kind === 'create' ? prepareCreate(input, ledger) : prepareRename(input.name, version.blocksEnabled, ledger);
  const expected = await sha256(canonicalFinanceInput({ kind: input.kind, version, next, lines }));
  const { scopeId, revision } = version;
  const approved = await approve?.(expected, signal, { scopeId, revision, lines });

  signal.throwIfAborted();

  if (!approved) {
    return { status: 'declined' };
  }

  if (approved !== expected) {
    throw new Error('plan_changed');
  }

  const reviewedVersion = canonicalFinanceInput(version);
  const fresh = await loadProfile(session);

  if (canonicalFinanceInput(fresh.version) !== reviewedVersion) {
    throw new Error('plan_changed');
  }

  signal.throwIfAborted();

  if (next !== ledger) {
    try {
      await fresh.save(next);
    } catch (error) {
      const changed = await profileWriteConflict(error, session, reviewedVersion);

      if (changed) {
        throw new Error('plan_changed', { cause: error });
      }

      throw error;
    }
  }

  return { status: 'applied' };
}
