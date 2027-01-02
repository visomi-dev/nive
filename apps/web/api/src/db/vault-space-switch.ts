export function vaultSpaceWarningEnabled(value = process.env['VAULT_SPACE_WARNING'] ?? 'off'): boolean {
  switch (value) {
    case 'off':
      return false;
    case 'on':
      return true;
    default:
      throw new Error('VAULT_SPACE_WARNING must be off or on');
  }
}
