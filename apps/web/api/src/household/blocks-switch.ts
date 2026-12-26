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

export function householdRosterFlags(household: boolean, blocksEnabled: boolean) {
  return {
    ...(household && { household: true as const }),
    ...(household && blocksEnabled && { householdBlocks: true as const }),
  };
}
