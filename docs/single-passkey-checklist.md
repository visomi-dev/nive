# Combined passkey device checklist

Use a synthetic account and synthetic ledger on a deployment with
`SINGLE_PASSKEY_SIGNUP=preview`. Open
`https://vault.gonive.com/es/passkey/sign-up?preview=1` or use the corresponding
English page and configured vault host. The preview URL enables new signup only
when the server runs in preview or on. In preview, the ordinary auth signup
continues to offer the original flow. Preview is public by link. Anyone with the link can enroll.

| Device         | Use and record                                                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| iPhone Safari  | Use the device's passkey provider. Record whether creation alone evaluates PRF. Try a second device using the synced passkey.                   |
| Android Chrome | Try Google Password Manager or the installed provider. Record the provider, Android and Chrome versions, and whether a second prompt is needed. |
| Mac            | Test Safari and Chrome with the usual provider. Try a same-device passkey and a phone via the browser's cross-device option.                    |
| Windows Hello  | Use Hello through the browser and OS build in use. Record whether it supports vault unlock or falls back to a PIN.                              |
| Security key   | Try USB or NFC if supported. Record whether it returns PRF on creation, assertion, or neither.                                                  |

For each device:

1. Open the preview page in Spanish and English. Check the short line above
   the signup button and the origin named by the system prompt. Cancel once,
   retry, verify the email and save a small synthetic plan. Save the 12 words
   and confirm the backup during vault setup. Confirm that Home opens and count prompts.
   Expect one when creation returns PRF or two when the same passkey evaluates
   PRF in a follow-up. With no result, the account still works and the vault
   offers a local PIN.
2. Repeat with a reload during email verification. Confirm the original
   passkey can finish setup and the provider shows one new credential. If the
   browser dropped the first evaluation, expect another prompt.
3. Sign out and return on the linked browser. Use the combined sign-in link.
   A compatible provider should open the vault with one system prompt. Confirm
   account-only sign-in takes one prompt and returns to account settings.
4. Use the synced passkey in a fresh browser profile. Sign in, then confirm
   that the encrypted ledger needs pairing or the 12 words. Verify each
   available recovery route using synthetic data.
5. Try removing the sole sign-in method. Add a separate sign-in method, remove
   the passkey, and verify the alternate sign-in and vault recovery paths. Use
   a synthetic existing vault without a backup to check that removal requires
   saving the 12 words first.
6. Repeat sign-in and unlock after switching new signup off. Try a
   two-passkey account and a password plus PIN account on the same deployment.

## Switch and rollback

- `off` is the default. New signup uses the original flow.
- `preview` enables combined signup through the explicit vault link above.
- `on` uses combined signup for new passkey accounts from the normal auth page.

1. Apply the additive migration and deploy this version everywhere with the switch
   set to `off`. Deploy the compatible browser assets and drain all old replicas.
2. Set `preview` after every replica can read and verify combined credentials.
   Run the device checklist.
3. Set `on` when ready to offer combined signup from the ordinary auth page.

Roll back by setting `off` while serving a compatible version of the server and
browser assets. Keep the migration and combined readers and verifiers available
for credentials already issued.

## Vault authority and removal

For 60 seconds after a combined ceremony, the vault origin can use that session
to issue a handoff to the auth or app origin for the same identity. The receiver
requires a one-time code for its exact origin and proof held in the browser tab.
Combined step-up also carries the initiating account and destination for three
minutes. A successful step-up returns to the settings screen for a new action.

The removal transaction checks every initialized Personal vault owned by the
account under the account, session and vault tenant locks. Each vault must have
an active recovery identity with an encrypted copy. Household protection remains
in the local removal UI. Household membership and recovery can change under
another account's authority, and that check needs a separate custody rule that
accounts for multiple members and recovery from their linked devices.
