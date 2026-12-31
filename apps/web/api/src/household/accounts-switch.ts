export function householdAccountsEnabled(value = process.env['HOUSEHOLD_ACCOUNTS'] ?? 'off'): boolean {
  switch (value) {
    case 'off':
      return false;
    case 'on':
      return true;
    default:
      throw new Error('HOUSEHOLD_ACCOUNTS must be off or on');
  }
}
