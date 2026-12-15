/** Reviewed operation names keyed by static OpenAPI operation ID. */
export const httpOperations = {
  observability_example: 'observability.example',
  password_signUp: 'auth.password.signup',
  password_signIn: 'auth.password.signin',
  password_verifySignIn: 'auth.password.verify',
  password_startReauthentication: 'auth.password.reauth.start',
  password_completeReauthentication: 'auth.password.reauth.complete',
  password_addPassword: 'auth.password.add',
  password_changePassword: 'auth.password.change',
  password_removePassword: 'auth.password.remove',
  email_requestVerification: 'auth.email.request',
  email_verifyEmail: 'auth.email.verify',
  email_requestEmailChange: 'auth.email.change.request',
  email_verifyEmailChange: 'auth.email.change.verify',
  email_resendChallenge: 'auth.challenge.resend',
  google_startGoogle: 'auth.google.start',
  google_completeGoogle: 'auth.google.complete',
  google_verifyGoogleEmail: 'auth.google.verify',
  google_unlinkGoogle: 'auth.google.unlink',
  totp_setupTotp: 'auth.totp.setup',
  totp_confirmTotp: 'auth.totp.confirm',
  totp_removeTotp: 'auth.totp.remove',
  totp_regenerateRecoveryCodes: 'auth.totp.regenerate',
  recovery_requestRecovery: 'auth.recovery.request',
  recovery_verifyRecovery: 'auth.recovery.verify',
  recovery_requestReset: 'auth.password.reset.request',
  recovery_completeReset: 'auth.password.reset.complete',
  recovery_stagePassword: 'auth.recovery.password',
  recovery_completePassword: 'auth.recovery.complete',
  devices_requestApproval: 'auth.devices.request',
  devices_getApprovalStatus: 'auth.devices.status',
  devices_reviewApproval: 'auth.devices.review',
  devices_approve: 'auth.devices.approve',
  devices_deny: 'auth.devices.deny',
  devices_cancelApproval: 'auth.devices.cancel',
  devices_consumeApproval: 'auth.devices.consume',
  methods_getProviders: 'auth.providers.read',
  methods_getMethods: 'auth.methods.read',
  sessions_getSession: 'auth.session.read',
  sessions_logout: 'auth.session.logout',
  sessions_listSessions: 'auth.sessions.list',
  sessions_closeSession: 'auth.sessions.close',
  sessions_revokeOtherSessions: 'auth.sessions.revoke',
  passkeys_registrationOptions: 'auth.passkey.registration.options',
  passkeys_registerPasskey: 'auth.passkey.registration.verify',
  passkeys_authenticationOptions: 'auth.passkey.options',
  passkeys_authenticatePasskey: 'auth.passkey.verify',
  passkeys_listPasskeys: 'auth.passkeys.list',
  passkeys_vaultCredentialIds: 'auth.passkeys.vault',
  passkeys_renamePasskey: 'auth.passkeys.rename',
  passkeys_revokePasskey: 'auth.passkeys.revoke',
  vault_pairing_requests: 'vault.pairing.list',
  vault_pairing_publish: 'vault.pairing.publish',
  vault_pairing_read: 'vault.pairing.read',
  vault_pairing_cancel: 'vault.pairing.cancel',
  vault_pairing_code_read: 'vault.pairing.relay.read',
  vault_pairing_code_write: 'vault.pairing.relay.write',
  vault_device_request: 'vault.devices.request',
  vault_device_bootstrap: 'vault.devices.bootstrap',
  vault_device_approve: 'vault.devices.approve',
  vault_devices: 'vault.devices.list',
  vault_device_delivery: 'vault.devices.delivery',
  vault_device_revoke: 'vault.devices.revoke',
  vault_device_rotate: 'vault.devices.rotate',
  vault_sync_pull: 'vault.sync.pull',
  vault_sync_push: 'vault.sync.push',
  vault_workspaces: 'vault.workspaces.list',
  vault_start_setup: 'vault.workspaces.setup',
  vault_delete: 'vault.workspaces.delete',
  persistence_maintenance: 'vault.maintenance',
  persistence_policy: 'vault.policy.read',
} as const;

type HttpOperation = (typeof httpOperations)[keyof typeof httpOperations];
const approved = new Set<string>(Object.values(httpOperations));

export function isHttpOperation(value: unknown): value is HttpOperation {
  return typeof value === 'string' && approved.has(value);
}

export function httpOperationFor(contract: string): HttpOperation | undefined {
  if (Object.hasOwn(httpOperations, contract)) {
    return httpOperations[contract as keyof typeof httpOperations];
  }

  return undefined;
}
