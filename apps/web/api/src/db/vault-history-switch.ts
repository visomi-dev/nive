export function vaultHistoryCleanupEnabled(value = process.env['VAULT_HISTORY_CLEANUP'] ?? 'off'): boolean {
  switch (value) {
    case 'off':
      return false;
    case 'on':
      return true;
    default:
      throw new Error('VAULT_HISTORY_CLEANUP must be off or on');
  }
}
