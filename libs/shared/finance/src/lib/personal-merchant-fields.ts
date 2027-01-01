import { movementKind } from './household-movements';
import type { Ledger, MovementInput } from './ledger';
import { requireMerchant } from './merchants';

export function hasPersonalMerchantData({ merchants }: Pick<Ledger, 'merchants'>): boolean {
  return Boolean(merchants?.length);
}

export function merchantReferencesValid({
  merchants,
  merchantRequests,
  movements,
  pendingCfdi,
}: Pick<Ledger, 'merchants' | 'merchantRequests' | 'movements' | 'pendingCfdi'>) {
  const storesReceipts = Boolean(merchantRequests ?? pendingCfdi?.find((invoice) => invoice.merchantIssuer));

  if (!merchants && storesReceipts) {
    return false;
  }

  const ids = new Set(merchants?.map(({ id }) => id));
  const referenceValid = (movement: MovementInput) => {
    const id = merchantId(movement);

    return !id || ids.has(id);
  };

  return movements.every((entry) => {
    const { movement, revisions, merchantIssuer } = entry;
    const linked = merchantId(movement);

    const needsMerchant = Boolean(linked ?? merchantIssuer);

    if (needsMerchant && (!merchants || movementKind(entry) !== 'expense')) {
      return false;
    }

    return (
      (!linked || ids.has(linked)) && (revisions?.every(({ movement: revision }) => referenceValid(revision)) ?? true)
    );
  });
}

export function merchantId(movement: MovementInput | undefined) {
  return movement?.kind === 'expense' ? movement.merchantId : undefined;
}

export function requireActiveMovementMerchant(ledger: Ledger, movement: MovementInput, previous?: MovementInput) {
  const id = merchantId(movement);

  if (id && id !== merchantId(previous)) {
    requireMerchant(ledger.merchants, id, true);
  }
}

export function correctedMovementMerchant(
  movement: MovementInput,
  entry: Ledger['movements'][number],
  id?: string | null,
): MovementInput {
  if (id === undefined) {
    return movement;
  }

  if (
    movement.kind !== 'expense' ||
    movementKind(entry) !== 'expense' ||
    entry.pendingHouseholdCopy?.kind === 'contribution'
  ) {
    throw new Error('merchant_expense_required');
  }

  return { ...movement, merchantId: id ?? undefined };
}
