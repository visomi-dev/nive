# Web and Vault

Open the app at `/app/en/` or `/app/es/` on your Nive origin. Sign up or sign in,
then complete email verification when prompted. In the onboarding screen, choose
**Set up on the web** to create the vault in this browser, or **Connect my agent**
to start with the [local runtime](runtime.md#onboarding).

Open **Vault** in Nive at `/app/{en,es}/vault` to manage devices, recovery and unlock methods. **Personal finances** uses that same vault. The browser encrypts the ledger, keeps a ciphertext replica in IndexedDB and backs it up to private object storage. PostgreSQL holds backup references and the metadata needed to verify and authorize access.

The gateway serves the Vault API at `/api/vault`. The standalone API serves it at `/vault`. Both require a verified session. See [backup and restore](persistence.md#backup-and-restore) for the database and bucket recovery procedure.

## Browser origins

Use `https://vault.nive.visomi.dev` for sign-in, unlock, and all finance screens.
The public site at `https://nive.visomi.dev` redirects old `/app/` links to the
same path on the vault origin. The gateway serves both hosts from the same build. Each host has its own cookies
and browser storage. The public host retires its old app service workers when
clients reconnect. An already open offline app tab needs to reconnect and reload
to move to the vault origin.

Email and passkey authentication use the vault origin. The WebAuthn RP ID stays
`nive.visomi.dev`, so existing passkeys and their PRF output are usable on the
vault host. If Google sign-in is enabled, the vault opens a dedicated public-host
page. That page returns a one-time code in a URL fragment. The vault removes the
fragment and exchanges the code for its host-only session with a same-origin
POST. The code expires after 60 seconds, is stored as a digest, and requires the
browser-held verifier and the vault session's CSRF token. The handoff supports
sign-in. To confirm a security change, use a method available on the vault host.

The vault host disables browser analytics and telemetry. Its CSP permits local
scripts, nonce-authorized Angular bootstrap and styles, and WebAssembly for
Argon2id. Connections stay on the vault origin. The only permitted frame source
is the public origin for custody migration.

### Move an existing browser's custody

When the vault looks for local custody and none exists, it opens a hidden
migration document on the public origin. The document has its own CSP and can
only be framed by the configured vault origin. Both documents check the exact
origin, sending window, message schema, and fresh exchange nonce. The migration
copies encrypted custody, alternate unlock records, and available encrypted
replica data, including pending writes when the destination replica is empty.
Existing ciphertext keeps its authenticated origin binding. WebAuthn assertions
still have to come from the vault origin.

After normal unlock verifies the copied workspace key and signing identity, the
migration frame removes the corresponding unchanged custody and enrollment
records from the public host. The old encrypted replicas are retained. If the
browser blocks access or the records are unavailable, link another device or
use a recovery key. Recovery files bound to the previous public origin are
still accepted. Version 4 files still require their passphrase. Server data
stays available.

The HTTPS production hosts share the same scheme and registrable domain, so the
frame and the previous top-level page have the same storage partition in
Chromium. Browser policies can still deny storage. The development pair
`localhost` and `vault.localhost` is cross-site in Chromium. Use
`nive.localhost` and `vault.nive.localhost` with RP ID `nive.localhost` to test the
same-site migration behavior. The local fixture migrates custody in Chromium
and Firefox. In WebKit it offers device linking and recovery while retaining the
original custody. [Chrome storage partitioning](https://developer.chrome.com/docs/privacy-security/storage-partitioning)

## Storage availability

New backups require a private S3-compatible bucket with these server-only settings.

- `PRIVATE_S3_ENDPOINT` is the base HTTPS origin. Use `https://t3.storageapi.dev` for Railway's virtual-host buckets. The server signs requests to the exact `<bucket>.t3.storageapi.dev` origin with region `auto`. Other endpoints use path-style requests signed for `us-east-1`. Development and tests also accept HTTP on `127.0.0.1`.
- `PRIVATE_S3_BUCKET` identifies the private bucket.
- `PRIVATE_S3_ACCESS_KEY` and `PRIVATE_S3_SECRET_KEY` authorize the server to read and create backup objects and delete abandoned uploads under `vault-backups/`.

Missing or unsafe storage configuration prevents setting up a new backup workspace. An already enrolled device can still unlock its existing encrypted copy when the session and local custody allow it. Previous workspaces keep their PostgreSQL ciphertext history and access rules. The tests start a pinned disposable SeaweedFS container with synthetic credentials. The API integration uses path-style URLs. The authenticated browser fixture forwards Railway-style signed requests to that local server while preserving the signed host and object path.

The [Railway IaC definition](../.railway/railway.ts) declares the `private-files` bucket and references its credentials from the gateway. Vault uses the `vault-backups/` prefix within that bucket. PostgreSQL persists backup references and authorization metadata on its own volume.

Private user files must be encrypted before upload with keys bound to the user's authorized private scope. The bucket stores ciphertext, and each use of the bucket must authorize access to its own scope. Vault already follows this rule for its backups.

## Reopen an existing workspace

Open **Vault** from the menu and choose the existing vault. The list uses the signed-in account to find accessible backup workspaces. The vault still needs a linked device and explicit unlock to open its encrypted data. Reloading keeps the workspace address and locks the vault. If you need to sign in again, the app returns to that address so you can unlock the same vault.

The list includes a Vault workspace once the server has committed the initial device registry. A vault with no saved objects is ready to open. Canceling setup or interrupting its first device registration leaves a reservation accessible through **Continue vault setup**. The owner can retry the same workspace with the original local unlock method. Setup can resume after device custody was partially stored. A new browser without local custody can link through device approval or recover with the file saved for that vault. **Create another vault** reserves a separate resource and reuses any unfinished reservation.

## Back up and restore the personal ledger

Personal finances selects the oldest accessible owned vault workspace, using scope ID to break a tie. Within that workspace, object UUID `8d1d93a7-0c32-4cea-9e21-729ba9e87cc1` identifies the single `ledgerSchema` record in `private-resources`. The identity stays the same across devices, recovery and key rotation. The first ledger change creates revision 1. Additional vault workspaces remain available for management. A browser that has opened Personal finances remembers the workspace address for offline PIN unlock with a valid account session and verified local custody. Old browser-local `personal-ledger` bindings and units are ignored.

1. From **Personal finances**, open **Set up or link your vault**. Select **Set up my vault**, use a registered passkey or choose a local PIN, then save and confirm the recovery file. Select **Open personal finances** to return with the vault unlocked.
2. Saving an account, reviewed movement, import or budget encrypts the next ledger revision and adds it to the existing IndexedDB outbox. A signed `/sync/push` checks the expected revision, checkpoint and current device membership. The replica clears the outbox only after it verifies the committed write. A conflicting online save reloads the synchronized ledger and reports a revision conflict. A conflict discovered when retrying a pending offline change requires the user to discard the pending copy before retrying the edit.
3. On a new profile signed in to the same account, open the vault workspace and choose **Link a device**. On the unlocked device, open **Review request**, enter the new profile’s 8-digit code and approve. Finish linking on the new profile using its chosen unlock method.
4. Select **Open vault**, then **Open personal finances**. The recipient verifies the encrypted history and renders the ledger. The recovery file restores the same ledger after enrollment. During rotation, the remaining members receive the keys needed to read the retained ledger history.

Vault uses an authenticated socket hint to refresh pending requests, pairing messages and approval status. Visible tabs recheck over HTTP when they resume and when a socket is disconnected. The review link identifies a scoped, five-minute request. The server verifies the recipient’s signed proof before listing the request and relays three public OPAQUE messages. The code stays on the approving browser and the requesting browser or runtime terminal for one attempt. The approver verifies the recipient’s signed enrollment before wrapping the data key. The recipient verifies the approval and delivery against the signing key authenticated during the exchange.

Review shows the request time and coarse device, browser and operating system families. These families come from the requesting device’s self-reported user agent, which the requester can change. The country is approximate and depends on `CF-IPCountry` from Cloudflare. A client that can reach the Railway origin directly, for example through its `*.up.railway.app` hostname, can forge that header. For the country to be meaningful, operators must restrict origin access to traffic through their Cloudflare zone or strip `CF-*` headers at the gateway unless it can verify that the request passed through their Cloudflare zone. Location is unavailable when the country header is absent. The request stores these fields only for review and removes them when consumed, cancelled or expired. [Cloudflare origin protection](https://developers.cloudflare.com/fundamentals/security/protect-your-origin-server/).

Initial Vault setup obtains the active WebAuthn credential IDs for the verified account from `GET /api/auth/passkeys/vault-credentials`. This endpoint returns only those IDs and is served with `Cache-Control: no-store`. The browser performs a user-verified WebAuthn assertion scoped to those IDs and the configured RP, and checks the returned ID against the account’s list before writing local wrappers. New account passkey registrations request PRF support without evaluating it. Passkey sign-in accepts credentials with or without PRF. A credential registered before this change can still be used when its assertion returns PRF. An assertion without PRF offers the explicit PIN option. If the account has no registered passkey, the setup action points to passkey management in Security. Canceling the picker leaves setup retryable.

The browser asks for the resource and device PRF outputs in one assertion. If the authenticator returns only the first output, setup obtains the second in a separate assertion before saving either wrapper. Both outputs stay in the browser and are consumed only by their original wrappers. Previously configured vaults use their stored credential or PIN, including dedicated vault credentials created by older versions. A synced passkey alone cannot restore the encrypted device identity or data-key wrapper held in the original profile. A new profile needs an authorized delivery. Pairing prefers a registered account credential and remembers the scoped request across reloads. A separate action creates a new credential. A local PIN is available even when the browser advertises PRF. The vault locks after five minutes without interaction, on page exit, and when the account session ends. The account menu also offers immediate locking. [WebAuthn PRF extension](https://www.w3.org/TR/webauthn-3/#prf-extension).

Object-backed requests check the current account and private scope. The existing signed `sync` action authorizes each pull against the current device roster and the verified session. The recipient still needs the approved device delivery to decrypt the ledger. The bucket stays private. The API reads the object server-side and checks its size, SHA-256 digest and envelope version before returning it. A prefix provides organization. Scope and device checks provide authorization. The browser or enrolled local runtime holds ledger plaintext and raw decryption keys. The web PIN and PRF output stay in the browser. The server uses the MIT-licensed S3 Lite Client’s public signing API and sends the short-lived signed request through native fetch. Credentials and signed URLs stay on the server. Fetch rejects redirects and aborts on a four-second deadline that also covers streamed reads.

The browser verifies every page through one pinned head before committing it to IndexedDB. It waits and retries the current request on a rate limit, keeping verified pages in memory until the final transaction. A missing, truncated or corrupt object aborts the restore and keeps existing local data and the pending encrypted outbox. Existing PostgreSQL retention and replay fences still apply. Losing all usable keys can permanently lose access to the backup workspace.

After the first verified restore, an unlocked object-backed workspace can receive live updates through the existing realtime gateway. The socket subscription uses a device proof tied to the current account session and the exact private resource. Each delivery rechecks access, pairing, generation and revocation. A committed upload sends only a cursor to that resource’s approved subscribers. Each browser independently checks and restores the opaque history through its authorized HTTP pull. A pending upload defers incoming changes until the signed outbox is reconciled. After unlock or network reconnection the browser retries the existing signed outbox before pulling. Writes wait for the initial verified read and compare the revision again before enqueueing. Offline changes that have reached IndexedDB survive a reload. Unlocking or reconnecting checks for missed updates from the local pin. The header reflects the actual pull or upload, and offers a retry if it fails. Notifications are best effort. Progress and retry feedback use a compact header indicator and a polite status announcement that keeps focus on the current control. [W3C guidance on status messages](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html).

The API commits one staging reservation per workspace, then uploads and verifies
the object outside the tenant transaction. A retry of the same signed operation
uses the same object key while the reservation is live. Publication rechecks
scope and device authority, the stream head and the reservation before atomically
publishing the reference and clearing the reservation. After expiration, the next
upload or the owner’s Vault maintenance endpoint can delete the abandoned object
outside the tenant transaction. Failed deletion leaves the reservation in place
and blocks allocation of another staged object for that workspace. The
[sync contract](architecture/contracts/persistence-keys-sync.md#transport-and-conflict-behavior)
defines when revocation denies an in-flight pull. Use an unversioned demo bucket
so object deletion releases the stored bytes. Bucket versioning and provider
retention can retain copies independently of application cleanup. Maintenance
only sees tracked reservations. Older untracked objects require an independently
verified inventory before any cleanup. The disposable fixture clears its bucket
at teardown.

The [MVP checklist](mvp-verification.md) maps synthetic Vault coverage and tracks
the pending physical iPhone checks.

New data envelopes use `visomi.data` version 2. They encrypt a four-byte plaintext length, the payload, and zero padding together. Power-of-two buckets from 4 KiB through 1 MiB hide size changes within each bucket and cap overhead below one additional bucket. A v2 payload can contain up to 1,048,572 bytes plus the length prefix. The largest ciphertext remains 1 MiB plus the 16-byte GCM tag. The authenticated envelope version selects the decoder. Version 1 envelopes remain readable. Each write still uses one nonce and one revision.

### Recovery, revocation, and deletion

Each new vault generates a separate ECDSA P-256 and RSA-OAEP-3072 recovery identity. Its UTF-8 TXT file (`visomi.vault-recovery.v4`) encrypts the private keys with AES-256-GCM and authenticates the format and public recovery metadata. Nive independently draws six words from the EFF large wordlist, for about 77 bits of entropy. The phrase derives a key with Argon2id (64 MiB, three iterations, one lane, a random 16-byte salt). The file stores the salt and AES-GCM nonce. Nive shows the phrase during setup. Losing it makes that file unusable. Keep the file and phrase somewhere safe outside the device. Avoid saving the file to a cloud drive tied to the email used for Nive.

The original device’s signed bootstrap and the signed recovery approval commit together after confirmation. The server stores public identities and a ciphertext delivery of the vault data key. The file, phrase, PIN, PRF output and clear data key stay client-side. After terminal export, move the file off that computer and delete the local copy.

In a signed-in profile, open the same vault and choose **Link a device**, then **Use recovery key**. Select the TXT file, enter its phrase and choose a local unlock method. Nive requires a recent passkey or verified second factor before a recovery identity can approve a device. Capitalization and extra whitespace in the phrase are ignored. TXT v3 recovery files still import without a phrase. After using one, create an encrypted file from **Recovery key** → **Set up a recovery key**. TXT v2 and older JSON files are rejected.

Pairing and recovery verify the current signed delivery and the earlier-generation grants required to replay retained history. Recovery also requires the file’s recovery identity to remain active in the verified membership log. A vault with every working unlock method lost and no enrolled recovery file cannot be recovered through this flow.

In **Vault access**, **Revoke device** removes the selected device and current recovery identities, then rotates the data key for the remaining devices. If rotation is interrupted, an eligible device can select **Finish securing this vault**. Save a new recovery file after rotation. See the [membership security review](architecture/contracts/persistence-keys-sync.md#security-review) for the remaining exposure on stale devices.

The owner can delete the selected vault from **Your vaults**, even without an unlock method. Confirmation identifies the exact scope. Once deletion starts, the server blocks new operations for that scope and retries removal of its encrypted backup revisions before dropping the registry. Copies already exported or kept on other devices can survive deletion.

The server marks the scope for deletion under the tenant lock, deletes its backup
objects outside the transaction, and rechecks owner authority before dropping the
scope. A live staging reservation returns a retryable conflict. A concurrent retry of a just-published upload can still
have a pending object PUT after publication clears the reservation. If that PUT
arrives after deletion, it can leave an unreferenced encrypted object. The retry
cannot restore the deleted scope or publish a new reference.

Explicit owner maintenance can compact aged events covered by a verified signed
checkpoint. The server keeps the current ledger and any objects needed by a
retained checkpoint. An enrolled device can verify and import that checkpoint
when it falls behind the compacted history. The Personal device-local draft and
the signed outbox stay in client storage during maintenance and checkpoint import.
[Retention and object reclamation](architecture/contracts/persistence-retention.md#object-backed-history).

### Configured vault reload and unlock

The gateway resolves the session before SSR. After hydration, a configured vault
that needs unlocking opens the localized unlock page inside the authenticated
shell. Cancel stays there, and unlock returns to the same workspace. An expired
or absent session redirects to sign-in with the original safe return path.
[Gateway](../apps/web/gateway/src/app.ts), [Vault routes](../apps/web/app/src/app/vault/vault-routes.ts).

## Household

Household uses its own vault, keys and ledger. In **Household members**, the owner or co-admin can create a seven-day invitation with an email address and display name. Copy the link once and share it directly. Nive stores a digest of the random secret and sends no email. Pending invitations can be revoked. The invitee signs in with the matching verified email address. The invitation explains that approval shares all retained household history. New invitee names are saved in the encrypted household ledger before the link is shared. The invitee can see their name after receiving the household key.

The invitee sets up a local PIN or a registered passkey with PRF and gives the displayed one-time pairing code to the approving owner or co-admin. The code stays in the two browsers. The existing OPAQUE exchange binds the invite’s scoped possession proof to the approver’s device signing key and verified checkpoint. The recipient verifies that checkpoint and the signed delivery before installing the key. The approval transaction consumes the invite and challenge, activates the resource grant, and appends the signed approval. Pending invites grant access only to their enrollment exchange.

Any active Household member can link a local runtime with `nive household link`. The member
approves the terminal code through the Security review link using their own browser already
enrolled in that Household. Approval grants the current key and every retained historical key.
Removing the member also revokes their linked runtimes. See the [runtime guide](runtime.md#link-a-household-vault).

The runtime uses the same encrypted ledger as the web app. A signed participant read returns
active invitees’ Household IDs and any legacy labels that are pending migration. The runtime reads current names from the encrypted ledger.
The ledger keeps former participants who are referenced by existing entries or recurring templates.
Reviewed runtime changes require approval against the current Household revision. See the
[Household ledger commands](runtime.md#work-with-the-household-ledger).

All members can add, edit or void expenses and contributions. Joined display names appear in the ledger pickers. When an owner unlocks, the client copies legacy member and pending invite names into the encrypted ledger, syncs the revision, and asks the server to clear those rows. The server checks the owner role and the committed ledger revision. The nullable `persistence_memberships.household_label` and `vault_household_invites.label` columns preserve names for households awaiting migration. Drop both columns in a follow-up after those households have migrated. Former members referenced by an entry keep their display name in that history. The ledger stores random participant IDs and display names. The owner appoints or demotes the co-admin and can delete the vault. The co-admin can remove ordinary members. Household uses the existing limit of 64 historical key deliveries per approval. When more are needed, new invitations and device enrollment are paused. A legacy scope containing other objects is also ineligible for invitations because its historical keys cover every object in that scope.

Removing a member denies their Household access, cancels their pending enrollments and signs removal of their devices and active recovery identities under the tenant lock. Writes pause while rotation installs a fresh key for surviving devices. An owner or co-admin can select **Finish securing this household** after an interruption. Each saves a fresh recovery file after rotation. Removed accounts lose access to new writes. Data and keys already copied remain usable for the history they cover. The browser test checks access denial after removal. The API integration test also checks that the retained old key fails to open a new ciphertext.

In **Recurring expenses**, choose a monthly day from 1 to 28. For the selected month, use **Review and record** to check the payer, date and amount before recording a due expense. You can edit or pause a recurring expense and resume it later. Previously recorded expenses remain in the ledger.

From **Personal finances**, use **Share with household** on an expense to review a new household entry with the same date, amount and note. The two currencies must match. The entry is saved to the household vault only when you select **Save entry**.
