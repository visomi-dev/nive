import {
  canonicalFinanceInput,
  ledgerAccount,
  requireMerchantWrites,
  safeTerminalText,
  sha256,
  type Ledger,
} from '@nive/finance';
import {
  checkHouseholdCopyCapacity,
  copyHouseholdEntries,
  householdCopyDestination,
  householdCopyEntries,
  HouseholdCapacityError,
  HouseholdReadOnly,
  HouseholdStorageLimit,
  linkHouseholdCopies,
  prepareHouseholdCopies,
  releaseHouseholdCopyReservations,
  sameHousehold,
  type HouseholdLedger,
} from '@nive/household';
import { ZodError } from 'zod';

import { InvalidFinanceInput } from './finance-errors';
import { loadHousehold as loadHouseholdLedger, readHouseholdIdentity } from './household-ledger';
import type { HouseholdShareInput } from './household-protocol';
import type { VaultAgent } from './vault-agent';
import { workspaceTarget } from './vault-http';
import type { VaultLedgerSession } from './vault-ledger-session';
import { PendingWriteQuotaError } from './vault-outbox';
import type { Approve } from './vault-protocol';

export async function runHouseholdShare(
  input: HouseholdShareInput,
  personal: VaultLedgerSession,
  householdAgent?: (scopeId: string) => Promise<VaultAgent>,
  approve?: Approve,
) {
  if (!householdAgent) {
    throw new Error('invalid');
  }

  const { api, signal } = personal;
  const target = await api.household(signal, input.scopeId?.toLowerCase());
  const agent = await householdAgent(target.scopeId);

  return agent.withHouseholdShare(api, signal, (household) =>
    shareHouseholdExpenses(
      input,
      {
        loadPersonal: async () => {
          const {
            membership: { head },
            replica,
          } = await personal.load(household.signal);
          const { ledger, revision } = await replica.readPersonalSnapshot();

          await replica.requireNoPendingWrite();

          await replica.changes.requireRoom();

          return {
            ...workspaceTarget(head.key),
            generation: head.key.generation,
            epoch: head.pin.epoch,
            ledger,
            revision,
            save: (updated) => replica.writeObject(head, updated, revision),
          };
        },
        loadHousehold: async () => {
          const { membership, replica } = await household.load();
          const key = membership.head.key;

          if (key.product !== target.product || !sameHousehold(workspaceTarget(key), target)) {
            throw new Error('plan_changed');
          }

          const snapshot = await loadHouseholdLedger(replica, membership, api, household.custody, household.signal);

          await replica.requireNoPendingWrite();

          await replica.changes.requireRoom();

          const { role, self } = await readHouseholdIdentity(api, membership.head, household.signal);
          const memberId = role === 'owner' ? snapshot.ledger.members[0].id : self;

          if (!snapshot.active.has(memberId)) {
            throw new Error('household_participant_unavailable');
          }

          return { ...snapshot, memberId };
        },
      },
      household.signal,
      approve,
    ),
  );
}

type LedgerVersion = {
  tenantId: string;
  scopeId: string;
  generation: number;
  epoch: number;
  revision: number;
};

export type PersonalShareSnapshot = LedgerVersion & { ledger: Ledger; save: (ledger: Ledger) => Promise<void> };
export type HouseholdShareSnapshot = LedgerVersion & {
  ledger: HouseholdLedger;
  memberId: string;
  blocksEnabled?: boolean;
  save: (ledger: HouseholdLedger) => Promise<void>;
};

const version = ({ tenantId, scopeId, generation, epoch, revision }: LedgerVersion) => ({
  tenantId,
  scopeId,
  generation,
  epoch,
  revision,
});
const householdVersion = (snapshot: HouseholdShareSnapshot) => ({
  ...version(snapshot),
  memberId: snapshot.memberId,
  blocksEnabled: snapshot.blocksEnabled,
});

function requireVersion(reviewed: LedgerVersion, current: LedgerVersion) {
  if (canonicalFinanceInput(reviewed) !== canonicalFinanceInput(current)) {
    throw new Error('plan_changed');
  }
}

function prepareShare(
  { ledger }: PersonalShareSnapshot,
  destination: HouseholdShareSnapshot,
  input: HouseholdShareInput,
) {
  const selected = new Map(input.movementIds.map((id) => [id, input.kind]));

  if (ledger.movements.some(({ id, householdLink }) => selected.has(id) && householdLink)) {
    throw new Error('household_copy_already_shared');
  }

  const { account, accountId, merchant } = input;

  if (merchant) {
    requireMerchantWrites();
  }

  const merchantChoices = merchant ? new Map(input.movementIds.map((id) => [id, merchant])) : undefined;
  const labels = account ? new Map(input.movementIds.map((id) => [id, account])) : undefined;
  const accounts = accountId ? new Map(input.movementIds.map((id) => [id, accountId])) : undefined;
  const { ledger: household, memberId, blocksEnabled } = destination;
  const reserved = prepareHouseholdCopies(ledger, destination, household.currency, selected);
  const copies = householdCopyEntries(reserved, selected, labels, accounts);
  const existing = new Map([...household.expenses, ...household.contributions].map((entry) => [entry.id, entry]));

  checkHouseholdCopyCapacity(householdCopyDestination(household, blocksEnabled), copies);

  const updated = copyHouseholdEntries(household, memberId, copies, 'Shared expense', {
    blocksEnabled,
    merchantChoices,
  });
  const entries = new Map([...updated.expenses, ...updated.contributions].map((entry) => [entry.id, entry]));
  const movements = new Map(ledger.movements.map((entry) => [entry.id, entry]));
  const newReservations = new Map<string, string>();
  const review = copies.map(({ id, copy, movement }) => {
    const original = movements.get(id)!;
    const { name, currency } = ledgerAccount(ledger, movement.accountId);
    const entry = entries.get(copy.entryId)!;

    if (!original.pendingHouseholdCopy) {
      newReservations.set(id, copy.entryId);
    }

    return {
      personal: {
        id,
        movement,
        category: original.category,
        accountName: name,
        currency,
        revision: original.revision ?? 0,
      },
      household: {
        kind: copy.kind,
        currency,
        entry,
        accountName: updated.accounts?.find(({ id: sharedAccountId }) => sharedAccountId === entry.accountId)?.name,
        alreadySaved: existing.has(copy.entryId),
        ...('merchantId' in entry &&
          entry.merchantId && {
            merchantName: updated.merchants?.find((candidate) => candidate.id === entry.merchantId)?.name,
          }),
      },
    };
  });

  return { reserved, updated, linked: linkHouseholdCopies(reserved, copies), newReservations, review };
}

type ShareLoaders = {
  loadPersonal: () => Promise<PersonalShareSnapshot>;
  loadHousehold: () => Promise<HouseholdShareSnapshot>;
};

export async function shareHouseholdExpenses(
  input: HouseholdShareInput,
  loaders: ShareLoaders,
  signal: AbortSignal,
  approve?: Approve,
) {
  const { loadPersonal, loadHousehold } = loaders;
  const personal = await loadPersonal();
  const household = await loadHousehold();
  let plan;

  try {
    plan = prepareShare(personal, household, input);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new InvalidFinanceInput('movementIds');
    }

    throw error;
  }

  const digest = await sha256(
    canonicalFinanceInput({
      personal: version(personal),
      household: householdVersion(household),
      changes: plan.review,
    }),
  );
  const lines = plan.review.flatMap(({ personal: source, household: destination }) => [
    `Personal transaction ${safeTerminalText(canonicalFinanceInput(source))}`,
    `${destination.alreadySaved ? 'Already in the Household' : 'Share with Household members'} ${safeTerminalText(canonicalFinanceInput(destination))}`,
  ]);
  const approved = await approve?.(digest, signal, {
    scopeId: household.scopeId,
    revision: household.revision,
    personal: { scopeId: personal.scopeId, revision: personal.revision },
    lines: ['Household members can see the Household entries below.', ...lines],
  });

  signal.throwIfAborted();

  if (!approved) {
    return { status: 'declined' as const };
  }

  if (approved !== digest) {
    throw new Error('plan_changed');
  }

  let currentPersonal = await loadPersonal();

  requireVersion(version(personal), version(currentPersonal));

  let currentHousehold = await loadHousehold();

  requireVersion(householdVersion(household), householdVersion(currentHousehold));

  const reservedVersion = version(currentPersonal);

  if (plan.newReservations.size) {
    await saveReviewed(() => currentPersonal.save(plan.reserved));

    reservedVersion.revision++;
  }

  let writingHousehold = false;

  try {
    if (plan.newReservations.size) {
      const reservedPersonal = await loadPersonal();

      requireVersion(reservedVersion, version(reservedPersonal));

      const checkedHousehold = await loadHousehold();

      requireVersion(householdVersion(household), householdVersion(checkedHousehold));

      currentPersonal = reservedPersonal;
      currentHousehold = checkedHousehold;
    }

    signal.throwIfAborted();

    if (plan.updated !== household.ledger) {
      writingHousehold = true;

      await saveReviewed(() => currentHousehold.save(plan.updated));
    }
  } catch (error) {
    if (!writingHousehold || rejectedHouseholdWrite(error)) {
      await releaseReservations(loaders, reservedVersion, plan.newReservations, signal);
    }

    throw error;
  }

  signal.throwIfAborted();

  await saveReviewed(() => currentPersonal.save(plan.linked));

  return { status: 'applied' as const, data: { results: input.movementIds.map((movementId) => ({ movementId })) } };
}

async function saveReviewed(save: () => Promise<void>) {
  try {
    await save();
  } catch (error) {
    if (error instanceof Error && error.message === 'sync_conflict') {
      throw new Error('plan_changed', { cause: error });
    }

    throw error;
  }
}

function rejectedHouseholdWrite(error: unknown) {
  return (
    error instanceof HouseholdCapacityError ||
    error instanceof HouseholdStorageLimit ||
    error instanceof PendingWriteQuotaError ||
    error instanceof HouseholdReadOnly ||
    error instanceof ZodError ||
    (error instanceof Error && error.message === 'plan_changed')
  );
}

async function releaseReservations(
  { loadPersonal, loadHousehold }: ShareLoaders,
  reservedVersion: LedgerVersion,
  reserved: ReadonlyMap<string, string>,
  signal: AbortSignal,
) {
  if (!reserved.size || signal.aborted) {
    return;
  }

  try {
    const household = await loadHousehold();

    const present = new Set([...household.ledger.expenses, ...household.ledger.contributions].map(({ id }) => id));
    const rejected = new Map([...reserved].filter(([, id]) => !present.has(id)));

    if (rejected.size) {
      const personal = await loadPersonal();

      requireVersion(reservedVersion, version(personal));
      signal.throwIfAborted();

      await personal.save(releaseHouseholdCopyReservations(personal.ledger, rejected));
    }
  } catch {
    // Keep the IDs when the write outcome or the current vault state cannot be verified.
  }
}
