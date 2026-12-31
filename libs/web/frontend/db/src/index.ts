export * from './lib/crypto/cipher';
export { webCryptoDigest } from './lib/crypto/digest';
export { validateVaultEnvelope } from './lib/vault/validate-envelope';
export { BrowserVault } from './lib/vault/browser-vault';
export { PrfUnlock } from './lib/vault/prf';
export { takeVaultPrfResults, vaultPrfInputs, type VaultPrfUses } from './lib/vault/prf-results';
export { membershipCrypto, WebCryptoDevices, type DeviceIdentity } from './lib/crypto/devices';
export { provisionDeviceIdentity, restoreDeviceIdentity } from './lib/vault/identity-custody';
export {
  SyncReplica,
  replicaId,
  type ReplicaPin,
  type PendingWrite,
  type ReplicaStorage,
  type ReplicaStateCheck,
  type ReplicaTransport,
} from './lib/sync/replica';
export { exportEncryptedBackup, restoreEncryptedBackup } from './lib/vault/backup';
export { UserHeldRecovery } from './lib/vault/recovery';
export { createPrfCredential } from './lib/vault/prf-credential';
export { DeviceCustody, deviceCustodyContext } from './lib/vault/device-custody';
export { PinUnlock, createPinMethodId, isVaultPin, pinMethod } from './lib/vault/pin';
export { vaultFailureState } from './lib/vault/vault-failure';
export { effLargeWordlist } from './lib/vault/eff-large-wordlist';
export * from './lib/vault/recovery-text';
export { prepareSyncWrites, signSyncRequest, signSyncWrite, type SyncObjectWrite } from './lib/sync/sign';
export {
  batchProvenUnpublished,
  observePendingWrite,
  outboxVersion,
  recoverPendingWrite,
  requirePendingWriteHead,
  requireSameWriteTargets,
} from './lib/sync/pending-write';
export * from './lib/vault/recovery-copy';
export { checkRecoveryWords } from './lib/vault/recovery-phrase';
export type { PullCommittedJobKey } from './lib/vault/assistant-job-key';
