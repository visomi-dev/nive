import { financeInput } from './finance-errors';
import { createHouseholdProfileInput, renameHouseholdOwnerInput } from './household-profile-protocol';

export const householdProfileUsage =
  'Use nive household profile create --name <owner-name> --currency <code> [--household-name <name>] or nive household profile rename --name <owner-name>. If a newer save prevents a profile change from syncing, review the current profile and enter the change again.';

export function householdProfileCliCommand(action: 'create' | 'rename', option: (key: string) => string | undefined) {
  const name = option('name');
  const profile =
    action === 'create'
      ? {
          kind: action,
          ...financeInput(createHouseholdProfileInput, {
            name,
            currency: option('currency'),
            householdName: option('household-name'),
          }),
        }
      : { kind: action, ...financeInput(renameHouseholdOwnerInput, { name }) };

  return { kind: 'household-profile' as const, profile };
}
