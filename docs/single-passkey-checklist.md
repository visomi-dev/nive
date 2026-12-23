# Combined passkey device checklist

Use a synthetic account and synthetic ledger on a deployment with
`SINGLE_PASSKEY_SIGNUP=preview`. Open
`https://vault.gonive.com/es/passkey/sign-up?preview=1` or use the corresponding
English page and configured vault host. The preview URL enables new signup only
when the server runs in preview or on. In preview, the ordinary auth signup
continues to offer the original flow.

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
   retry, verify the email and save a small synthetic plan. Count prompts.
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
5. Try removing the sole sign-in method. Add a separate sign-in method, then
   try removal before saving a vault backup. Save the 12 words, remove the
   passkey, and verify the alternate sign-in and vault recovery paths.
6. Repeat sign-in and unlock after switching new signup off. Try a
   two-passkey account and a password plus PIN account on the same deployment.

## Switch and rollback

- `off` is the default. New signup uses the original flow.
- `preview` enables combined signup through the explicit vault link above.
- `on` uses combined signup for new passkey accounts from the normal auth page.

To roll back once combined accounts exist, set the switch to `off`. Keep the
additive migration and deploy a server that includes the combined verifier.
Never redeploy a server without that verifier, because a combined-only account
would lose its passkey sign-in.
