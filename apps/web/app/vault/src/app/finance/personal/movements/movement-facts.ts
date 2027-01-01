import { distinctLedgerLabel, movementKind, type Ledger } from '@nive/finance';

import { formatLedgerDate, formatLedgerMoney, movementName, type LedgerCurrencyDisplay } from '../ledger-view';

type Snapshot = Pick<Ledger['movements'][number], 'movement' | 'category' | 'householdLink'>;

export function movementFacts(
  { accounts, goals = [] }: Pick<Ledger, 'accounts' | 'goals'>,
  entry: Snapshot,
  locale: string,
  { omitEmpty = false, display = 'own' }: { omitEmpty?: boolean; display?: LedgerCurrencyDisplay | 'code' } = {},
): { label: string; value: string; referenceId?: string }[] {
  const { movement, category } = entry;
  const source = accounts.find(({ id }) => id === movement.accountId)!;
  const destinationId = movement.kind === 'transfer' ? movement.destinationId : undefined;
  const destination = accounts.find(({ id }) => id === destinationId);
  const empty = omitEmpty ? '' : $localize`:@@personalEmptyValue:None`;
  const goalId = movement.kind === 'transfer' ? movement.goalId : undefined;
  const goal = goals.find(({ id }) => id === goalId);

  return [
    { label: $localize`:@@personalConfirmKind:Type`, value: movementName(movementKind(entry)) },
    { label: $localize`:@@personalConfirmAccount:Account`, value: source.name },
    { label: $localize`:@@personalConfirmDestination:Destination`, value: destination?.name ?? empty },
    {
      label: $localize`:@@personalMovementAmount:Amount`,
      value: formatLedgerMoney(movement.amountMinor, source.currency, locale, display, true),
    },
    { label: $localize`:@@personalMovementDate:Date`, value: formatLedgerDate(movement.date, locale) },
    { label: $localize`:@@personalCategory:Category`, value: category ?? empty },
    { label: $localize`:@@personalMovementNote:Note`, value: movement.note || empty },
    ...(movement.kind === 'transfer'
      ? [
          {
            label: $localize`:@@personalTransferGoal:Savings goal`,
            value: goal ? distinctLedgerLabel(goals, goal) : empty,
            referenceId: goalId ?? '',
          },
        ]
      : []),
  ].filter(({ value }) => value);
}
