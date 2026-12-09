# Vault

Open **Vault** in Nive at `/app/{en,es}/vault` to manage devices, recovery and unlock methods. **Personal finances** uses that same vault. The browser encrypts the ledger, keeps a ciphertext replica in IndexedDB and backs it up to private object storage. PostgreSQL holds backup references and the metadata needed to verify and authorize access.

The gateway serves the Vault API at `/api/vault`. The standalone API serves it at `/vault`. Both require a verified session.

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

Initial Vault setup obtains the active WebAuthn credential IDs for the verified account from `GET /api/auth/passkeys/vault-credentials`. This endpoint returns only those IDs and is served with `Cache-Control: no-store`. The browser performs a user-verified WebAuthn assertion scoped to those IDs and the configured RP, and checks the returned ID against the account’s list before writing local wrappers. New account passkey registrations request PRF support without evaluating it. Passkey sign-in accepts credentials with or without PRF. A credential registered before this change can still be used when its assertion returns PRF. An assertion without PRF offers the explicit PIN option. If the account has no registered passkey, the setup action points to passkey management in Security. Canceling the picker leaves setup retryable.

The browser asks for the resource and device PRF outputs in one assertion. If the authenticator returns only the first output, setup obtains the second in a separate assertion before saving either wrapper. Both outputs stay in the browser and are consumed only by their original wrappers. Previously configured vaults use their stored credential or PIN, including dedicated vault credentials created by older versions. A synced passkey alone cannot restore the encrypted device identity or data-key wrapper held in the original profile. A new profile needs an authorized delivery. Pairing prefers a registered account credential and remembers the scoped request across reloads. A separate action creates a new credential. A local PIN is available even when the browser advertises PRF. The vault locks after five minutes without interaction, on page exit, and when the account session ends. The account menu also offers immediate locking. [WebAuthn PRF extension](https://www.w3.org/TR/webauthn-3/#prf-extension).

Object-backed requests check the current account and private scope. The existing signed `sync` action authorizes each pull against the current device roster and the verified session. The recipient still needs the approved device delivery to decrypt the ledger. The bucket stays private. The API reads the object server-side and checks its size, SHA-256 digest and envelope version before returning it. A prefix provides organization. Scope and device checks provide authorization. Plaintext, raw decryption keys, the PIN, and PRF output stay in the browser. The server uses the MIT-licensed S3 Lite Client’s public signing API and sends the short-lived signed request through native fetch. Credentials and signed URLs stay on the server. Fetch rejects redirects and aborts on a four-second deadline that also covers streamed reads.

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

The [authenticated browser test](../apps/web/app-e2e/auth/vault-object-backup.auth.spec.ts) compares the original outbox envelope with the upload, the stored object and restored IndexedDB bytes. It checks reference-only PostgreSQL rows, same-account and unrelated-account denial, retry after a truncated download, a live update in a second profile without navigation, unchanged data during a delayed pull, a missed update while locked, and the fixed-size sync indicator. It uses Chromium and a virtual authenticator for recipient PRF. The [Vault setup tests](../apps/web/app-e2e/auth/vault-demo.auth.spec.ts) cover explicit PIN setup and reopen in Chromium, Firefox and WebKit. Chromium also covers reuse of the signup credential without increasing the authenticator’s credential count, rejection of a different account’s credential at the same RP, and cancellation. The no-PRF tests cover a passkey registered using the older options on a PRF-capable authenticator and a new passkey on an authenticator without PRF.

The Chromium virtual-passkey test hard reloads Vault after verified signup, before setup and after canceling the picker. On the baseline merged from PR #44 (`463ab0b`), the synthetic browser retained its session cookie, SSR rendered the Vault route with full access, and the session endpoint confirmed a verified account. No login redirect was reproduced with a full session. The anonymous and expired session controls redirected to sign-in with a safe return address, and passkey sign-in returned to the same unconfigured workspace.

Physical iPhone Safari validation is pending. Start with the existing account and passkey before validating fresh signup. The account holder can perform the check without resetting credentials or browser data. To narrow a repeat login redirect report, record the iOS version, whether email verification had finished, the first document’s status and redirect path, and whether the session endpoint reports full access before and after reload. If checking the session cookie, record only whether it was present and sent, with no cookie values, account addresses, or workspace IDs.

### Recovery, revocation, and deletion

Each new vault generates a separate ECDSA P-256 and RSA-OAEP-3072 recovery identity in the browser. Its UTF-8 plain-text recovery file (`.txt`, format `visomi.vault-recovery.v3`) contains the private recovery keys, the expected recipient, the approving device’s public signing key, and the signed membership checkpoint and epoch. Keep this bearer file outside the browser. The original device’s signed bootstrap and the signed recovery approval commit in a single database transaction after confirmation. The server stores public identities and a ciphertext delivery of the vault data key. The file, PIN, PRF output and clear data key stay client-side.

In a fresh signed-in profile open the same vault, choose **Link a device**, then **Recover with a saved key**. Select the file and a local method. The browser verifies the signed delivery against the file, decrypts it and signs a new delivery to this profile’s independently protected device identity. Recovery requires a TXT v3 file. TXT v2 and earlier JSON recovery files are rejected, including JSON files renamed to `.txt`. On a device that can still unlock the vault, open **Recovery key** → **Set up a recovery key** to generate and save a new text file locally.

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

The tests start with a synthetic account and a saved ledger. They open the configured vault with its existing passkey or PIN before reloading the protected document. On the merged baseline `bedc97b`, the browser retained its session cookie and the first response with a valid session was HTTP 200. SSR rendered the authenticated shell with full access. Hydration revalidated the session with HTTP 200, and a separate browser request confirmed full and verified access. The Vault policy request followed the document response. That baseline displayed an unlock card inline. The reported sign-in redirect did not reproduce. [Configured Vault reload tests](../apps/web/app-e2e/auth/configured-vault-reload.auth.spec.ts).

The gateway resolves session context before Angular renders the document. The authenticated route runs the full-session guard before activating Vault. After browser rendering, a configured local binding that needs unlocking opens the localized page at `/vault/unlock` within the authenticated shell. The route carries three validated workspace identifiers. Canceling stays on that page. Explicit unlock returns to the workspace URL for those same identifiers. A session that expires or is absent first receives HTTP 302 to sign-in with that canonical return path. [Gateway](../apps/web/gateway/src/app.ts), [Vault routes](../apps/web/app/src/app/vault/vault-routes.ts), [Vault workspace](../apps/web/app/src/app/db/vault-workspace.ts).

The fixture uses loopback HTTP, virtual Chromium PRF, and real PIN wrapping in Playwright Chromium, Firefox and WebKit. The iPhone Safari session-loss report still needs physical evidence. A first document returning HTTP 302 would identify a server-side redirect, while HTTP 200 with full SSR access followed by sign-in would place the transition after that response. Share only status, route type, session classification and cookie-presence booleans from a physical check.

On the PR #47 baseline (`1e89b7f9`), the fixture also reloaded a configured vault while locked, immediately after explicit unlock, and on Home after navigating there from an open vault. In all three ordinary reloads the first document returned HTTP 200 without a redirect, SSR transferred full verified access, and the first session fetch during hydration confirmed full verified access with HTTP 200. The session cookie was present in the browser's cookie jar. Reloading the open workspace locked it and showed the dedicated unlock page. Reloading Home stayed on Home. Expired and anonymous Home controls received HTTP 302 with a safe Home return path and then hydrated with anonymous access. The physical post-unlock redirect remains unexplained.

Combining ordinary reloads, a hard reload and an offline check in one rapid PIN test also produced HTTP 429 on Home's hydration request after HTTP 200/full on the document. The browser remained on Home in that observation. The regression suite exercises these journeys with separate accounts so their requests do not accumulate across scenarios.

The sign-in screen has three distinct actions relevant to a one-click return. **Continue** can use a session already verified on focus. **Try again** retries an unavailable session read. **Sign in with a passkey** starts a WebAuthn assertion and submits it for verification. The [sign-in controls](../apps/web/app-e2e/auth/access.auth.spec.ts) exercise the first two separately with a valid session. The expired Vault control exercises the third with a virtual authenticator.

If the redirect recurs on an iPhone, the most useful observations are the iOS version, the screen immediately before reload (locked Vault, open workspace or Home), the exact button label on return, and whether a system passkey dialog appeared. If Web Inspector is available, record the first document status and destination category, whether the return path denotes Home or Vault, and the status and access classification of the first session response. Cookie presence can be recorded as a boolean. These observations require no account identifiers, full addresses or credential values.

## Household

Household uses its own vault, keys and ledger. In **Household members**, the owner or co-admin can create a seven-day invitation with an email address and display name. Copy the link once and share it directly. Nive stores a digest of the random secret and sends no email. Pending invitations can be revoked. The invitee signs in with the matching verified email address. The invitation shows the chosen display name and explains that approval shares all retained household history.

The invitee sets up a local PIN or a registered passkey with PRF and gives the displayed one-time pairing code to the approving owner or co-admin. The code stays in the two browsers. The existing OPAQUE exchange binds the invite’s scoped possession proof to the approver’s device signing key and verified checkpoint. The recipient verifies that checkpoint and the signed delivery before installing the key. The approval transaction consumes the invite and challenge, activates the resource grant, and appends the signed approval. Pending invites grant access only to their enrollment exchange.

Any active Household member can link a local runtime with `nive household link`. The member
approves the terminal code through the Security review link using their own browser already
enrolled in that Household. Approval grants the current key and every retained historical key.
Removing the member also revokes their linked runtimes. See the [runtime guide](personal-runtime.md#link-a-household-vault).

The runtime uses the same encrypted ledger as the web app. A signed participant read returns
active invitees’ Household IDs and display labels, so their first entry can be attributed to them.
The ledger keeps former participants who are referenced by existing entries or recurring templates.
Reviewed runtime changes require approval against the current Household revision. See the
[Household ledger commands](personal-runtime.md#work-with-the-household-ledger).

All members can add, edit or void expenses and contributions. Joined display names appear in the ledger pickers and are saved with the next ledger write. Former members referenced by an entry keep their display name in that history. The ledger stores random participant IDs and display names. The owner appoints or demotes the co-admin and can delete the vault. The co-admin can remove ordinary members. Household uses the existing limit of 64 historical key deliveries per approval. When more are needed, new invitations and device enrollment are paused. A legacy scope containing other objects is also ineligible for invitations because its historical keys cover every object in that scope.

Removing a member denies their Household access, cancels their pending enrollments and signs removal of their devices and active recovery identities under the tenant lock. Writes pause while rotation installs a fresh key for surviving devices. An owner or co-admin can select **Finish securing this household** after an interruption. Each saves a fresh recovery file after rotation. Removed accounts lose access to new writes. Data and keys already copied remain usable for the history they cover. The browser test checks access denial after removal. The API integration test also checks that the retained old key fails to open a new ciphertext.

In **Recurring expenses**, choose a monthly day from 1 to 28. For the selected month, use **Review and record** to check the payer, date and amount before recording a due expense. You can edit or pause a recurring expense and resume it later. Previously recorded expenses remain in the ledger.

From **Personal finances**, use **Share with household** on an expense to review a new household entry with the same date, amount and note. The two currencies must match. The entry is saved to the household vault only when you select **Save entry**.
