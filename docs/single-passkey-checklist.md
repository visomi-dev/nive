# Single-passkey device checklist

Use a synthetic account and ledger. Open the configured Vault origin at
`/es/passkey/sign-up` or `/en/passkey/sign-up`.

| Device         | Use and record                                                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| iPhone Safari  | Use the device's passkey provider. Record whether creation alone evaluates PRF. Try a second device using the synced passkey.                   |
| Android Chrome | Try Google Password Manager or the installed provider. Record the provider, Android and Chrome versions, and whether a second prompt is needed. |
| Mac            | Test Safari and Chrome with the usual provider. Try a same-device passkey and a phone via the browser's cross-device option.                    |
| Windows Hello  | Use Hello through the browser and OS build in use. Record whether it supports vault unlock or falls back to a PIN.                              |
| Security key   | Try USB or NFC if supported. Record whether it returns PRF on creation, assertion, or neither.                                                  |

For each device:

1. Open the Vault signup page in Spanish and English. Check the short line above
   the signup button and the origin named by the system prompt. Cancel once,
   retry, verify the email and save a small synthetic plan. Save the 12 words
   and confirm the backup during vault setup. Confirm that Home opens and count prompts.
   Expect one when creation returns PRF or two when the same passkey evaluates
   PRF in a follow-up. With no result, the account still works and the vault
   offers a local PIN.
2. Repeat with a reload during email verification. Confirm the original
   passkey can finish setup and the provider shows one new credential. If the
   browser dropped the first evaluation, expect another prompt.
3. Sign out and return on the linked browser. Use the Vault sign-in link.
   A compatible provider should open the vault with one system prompt. Confirm
   account-only sign-in takes one prompt and returns to account settings.
4. Use the synced passkey in a fresh browser profile. Sign in, then confirm
   that the encrypted ledger needs pairing or the 12 words. Verify each
   available recovery route using synthetic data.
5. Try removing the sole sign-in method. Add a separate sign-in method, remove
   the passkey, and verify the alternate sign-in and vault recovery paths. Use
   a synthetic existing vault without a backup to check that removal requires
   saving the 12 words first.
6. Verify password sign-in with a PIN vault. Add its first passkey with independent proof
   and confirm that the same credential can sign in and unlock.
7. Link Personal and Household to the same passkey. After locking, open
   Personal and then Household. Repeat in the opposite order and after
   reloading. Count one prompt in each order when the provider returns both
   outputs. With no local Household wrapper, inspect the Personal unlock and
   confirm that it requests one output. On a provider with a single output,
   confirm that the other space asks for its passkey.
8. On a browser with both local PIN wrappers, try a shared PIN, then different
   PINs. With a shared PIN, switch as soon as the first space opens and check
   that the second opens without a second PIN. Repeat in the opposite order.
   With different PINs, check for an ordinary PIN prompt with no error. Lock
   from each space and from Security, and verify in a second tab that both
   spaces need unlocking again. Repeat after sign-out, cancellation and page exit.
9. With a key waiting, interact with the open vault for more than five minutes
   before opening the other space. Repeat with five minutes of inactivity and
   confirm that both spaces need unlocking. When the last vault closes by itself,
   verify a retained sign-in key follows the original five-minute deadline.

Follow the [release order](deployment.md#single-passkey-release-order) for the production cutover.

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
