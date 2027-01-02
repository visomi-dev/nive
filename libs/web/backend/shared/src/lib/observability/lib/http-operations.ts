import type { TelemetryFeature } from '@visomi-stack/web-shared-observability';

type FeatureOperation = `${TelemetryFeature}.${string}` | 'telemetry.runtime';

/** Reviewed operation names keyed by static OpenAPI operation ID. */
export const httpOperations = {
  api_home: 'api.home',
  api_openapi: 'api.openapi',
  notifications_readPush: 'api.notifications.push.read',
  notifications_registerPush: 'api.notifications.push.register',
  notifications_removePush: 'api.notifications.push.remove',
  notifications_testPush: 'api.notifications.push.test',
  notifications_listPaymentReminders: 'api.notifications.payment_reminders.list',
  notifications_savePaymentReminder: 'api.notifications.payment_reminders.save',
  notifications_removePaymentReminder: 'api.notifications.payment_reminders.remove',
  notifications_skipPaymentReminder: 'api.notifications.payment_reminders.skip',
  notifications_postponePaymentReminder: 'api.notifications.payment_reminders.postpone',
  notifications_runtimePaymentReminders: 'api.notifications.payment_reminders.runtime',
  observability_snapshot: 'observability.snapshot',
  observability_example: 'observability.example',
  telemetry_runtime: 'telemetry.runtime',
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
  google_pendingGoogle: 'auth.google.pending',
  google_verifyGoogleEmail: 'auth.google.verify',
  google_account_cancel: 'auth.google.account.cancel',
  google_account_password_start: 'auth.google.account.password.start',
  google_account_password_verify: 'auth.google.account.password.verify',
  google_account_passkey_start: 'auth.google.account.passkey.start',
  google_account_passkey_complete: 'auth.google.account.passkey.complete',
  google_account_vault_options: 'auth.google.account.vault.options',
  google_account_vault_verify: 'auth.google.account.vault.verify',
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
  changeProof_methods: 'auth.change-proof.methods',
  changeProof_start: 'auth.change-proof.start',
  changeProof_verify: 'auth.change-proof.verify',
  changeProof_cancel: 'auth.change-proof.cancel',
  changeProof_vault_launch: 'auth.change-proof.vault.launch',
  changeProof_vault_options: 'auth.change-proof.vault.options',
  changeProof_vault_verify: 'auth.change-proof.vault.verify',
  passkeys_combinedRegistrationOptions: 'auth.passkey.combined.registration.options',
  passkeys_registerCombined: 'auth.passkey.combined.registration.verify',
  passkeys_combinedAuthenticationOptions: 'auth.passkey.combined.options',
  passkeys_authenticateCombined: 'auth.passkey.combined.verify',
  passkeys_stepUpOptions: 'auth.passkey.step-up.options',
  passkeys_stepUpVerify: 'auth.passkey.step-up.verify',
  passkeys_firstStart: 'auth.passkey.first.start',
  passkeys_firstOptions: 'auth.passkey.first.options',
  passkeys_firstVerify: 'auth.passkey.first.verify',
  vaultPasskeys_registrationOptions: 'vault.passkey.registration.options',
  vaultPasskeys_register: 'vault.passkey.registration.verify',
  vaultPasskeys_authenticationOptions: 'vault.passkey.options',
  vaultPasskeys_verify: 'vault.passkey.verify',
  vaultPasskeys_list: 'vault.passkeys.list',
  vaultPasskeys_rename: 'vault.passkeys.rename',
  vaultPasskeys_revoke: 'vault.passkeys.revoke',
  passkeys_vaultCredentialIds: 'auth.passkeys.vault',
  vault_pairing_requests: 'vault.pairing.list',
  vault_pairing_publish: 'vault.pairing.publish',
  vault_pairing_read: 'vault.pairing.read',
  vault_pairing_origin: 'vault.pairing.origin',
  vault_recovery_copies: 'vault.recovery.copies',
  vault_recovery_authentication: 'vault.recovery.authenticate',
  vault_pairing_cancel: 'vault.pairing.cancel',
  vault_pairing_code_read: 'vault.pairing.relay.read',
  vault_pairing_code_write: 'vault.pairing.relay.write',
  vault_device_request: 'vault.devices.request',
  vault_device_bootstrap: 'vault.devices.bootstrap',
  vault_deferred_bootstrap: 'vault.devices.deferred',
  vault_recovery_deferral: 'vault.recovery.deferral',
  vault_device_approve: 'vault.devices.approve',
  vault_devices: 'vault.devices.list',
  vault_device_delivery: 'vault.devices.delivery',
  vault_device_revoke: 'vault.devices.revoke',
  vault_device_rotate: 'vault.devices.rotate',
  vault_device_replace_recovery: 'vault.devices.replace_recovery',
  vault_sync_pull: 'vault.sync.pull',
  vault_sync_activity: 'vault.sync.activity',
  vault_sync_checkpoint: 'vault.sync.checkpoint',
  vault_sync_push: 'vault.sync.push',
  vault_workspaces: 'vault.workspaces.list',
  vault_workspace_product: 'vault.workspaces.product',
  vault_start_setup: 'vault.workspaces.setup',
  vault_delete: 'vault.workspaces.delete',
  vault_spaceUsage: 'vault.space_usage.read',
  household_participants: 'household.participants.list',
  household_directory: 'household.directory.read',
  household_self: 'household.self.read',
  household_runtime_invites: 'household.invite.runtime',
  household_invite_create: 'household.invite.create',
  household_invite_revoke: 'household.invite.revoke',
  household_enrollment: 'household.enrollment',
  household_enrollment_review: 'household.enrollment.review',
  household_enrollment_origin: 'household.enrollment.origin',
  household_enrollment_code: 'household.enrollment.relay',
  household_enrollment_approve: 'household.enrollment.approve',
  household_member_role: 'household.member.role.update',
  household_member_removal_review: 'household.member.removal.review',
  household_member_remove: 'household.member.remove',
  persistence_maintenance: 'vault.maintenance',
  persistence_policy: 'vault.policy.read',
} as const satisfies Record<string, FeatureOperation>;

const otherOperations = [
  'api.unmatched',
  'app.render',
  'site.page',
  'site.asset',
  'site.unmatched',
  'observability.browser.intake',
  'observability.visits',
  'realtime.health',
  'realtime.handshake',
  'realtime.devices.subscribe',
  'realtime.devices.notify',
  'realtime.session.subscribe',
  'realtime.session.check',
  'realtime.session.notify',
  'realtime.vault.pairing.notify',
  'realtime.vault.subscribe',
  'realtime.vault.notify',
] as const satisfies readonly FeatureOperation[];

export type HttpOperation = (typeof httpOperations)[keyof typeof httpOperations] | (typeof otherOperations)[number];
const approved = new Set<string>([...Object.values(httpOperations), ...otherOperations]);
const publicPageOperations: ReadonlySet<string> = new Set<HttpOperation>(['app.render', 'site.page', 'site.unmatched']);

export function isPublicPageOperation(operation: string): boolean {
  return publicPageOperations.has(operation);
}

export function featureForOperation(operation: unknown): TelemetryFeature | undefined {
  if (!isHttpOperation(operation)) {
    return undefined;
  }

  // Keep the existing runtime intake operation name for stored traces.
  return operation === 'telemetry.runtime' ? 'runtime' : (operation.split('.', 1)[0] as TelemetryFeature);
}

export function isHttpOperation(value: unknown): value is HttpOperation {
  return typeof value === 'string' && approved.has(value);
}

export function httpOperationFor(contract: string): HttpOperation | undefined {
  if (Object.hasOwn(httpOperations, contract)) {
    return httpOperations[contract as keyof typeof httpOperations];
  }

  return undefined;
}
