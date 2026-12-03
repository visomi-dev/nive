import type { VaultError, CryptoContractError, VaultState } from '@visomi-stack/shared-db';

export function vaultFailureState(code: VaultError['code'] | CryptoContractError['code']): VaultState {
  switch (code) {
    case 'quota':
    case 'quota-exceeded':
      return 'quota';
    case 'recovery-required':
    case 'unsupported-prf':
    case 'cancelled':
    case 'origin-mismatch':
      return code;
    default:
      return ['integrity-failure', 'context-mismatch', 'key-invalid', 'malformed', 'corrupt'].includes(code)
        ? 'corrupt'
        : 'unavailable';
  }
}
