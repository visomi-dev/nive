export function householdBlocksEnabled(value = process.env['HOUSEHOLD_BLOCKS'] ?? 'off'): boolean {
  switch (value) {
    case 'off':
      return false;
    case 'on':
      return true;
    default:
      throw new Error('HOUSEHOLD_BLOCKS must be off or on');
  }
}

export function householdRosterFlags(
  household: boolean,
  { householdBlocks, householdAccounts }: { householdBlocks: boolean; householdAccounts?: boolean },
) {
  return {
    ...(household && { household: true as const }),
    ...(household && householdBlocks && { householdBlocks: true as const }),
    ...(household && householdAccounts && { householdAccounts: true as const }),
  };
}
