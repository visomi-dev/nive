# Web and Vault

Sign up at `https://www.gonive.com/app/es/passkey/sign-up` and verify your email. On **Your plan**,
choose how often you get paid and enter what you want to spend. **See my plan**
opens Home once your plan is saved. **Add expense** uses the plan’s account,
budget category and today’s date. **More expense details** opens Personal finances.
You can also start with your [AI assistant](runtime.md#onboarding) or upload a
statement for review in your browser. Connecting your assistant requires a computer.

Open **Vault** in Nive at `/app/{en,es}/vault` to manage devices, recovery and unlock methods. **Personal finances** uses that same vault. The browser encrypts the ledger, keeps a ciphertext replica in IndexedDB and backs it up to private object storage. PostgreSQL holds backup references and the metadata needed to verify and authorize access.

The gateway serves the Vault API at `/api/vault`. The standalone API serves it at `/vault`. Both require a verified session. See [backup and restore](persistence.md#backup-and-restore) for the database and bucket recovery procedure.

## Browser origins

The Astro site and Angular app share `https://www.gonive.com`. Sign-in,
account settings and finances are under `/app/en/` and `/app/es/`. The app
uses one host-only session cookie. Each account can have one active passkey.
The exact hostname `www.gonive.com` is its RP ID.
[WebAuthn relying party IDs](https://www.w3.org/TR/webauthn-3/#relying-party-identifier)

The site and app share browser storage trust. The site can reach the origin's
IndexedDB, so its script policy protects vault storage too. Both pages restrict
scripts to local sources and authorized nonces, disallow inline handlers and
deny framing. The app allows WebAssembly for Argon2id. Browser telemetry runs
only on Astro, and a full document load separates the site from the app. The
locale-scoped service worker caches only application assets.

### One passkey for sign-in and unlock

The browser uses the same credential for account sign-in and vault unlock.
Account-only requests do not ask for vault keys. The API independently checks
the session, origin, and authorization for each operation.

A new signup uses one system prompt if creation returns a 32-byte PRF result.
Otherwise **Use the same passkey** starts one more prompt after email
verification. If that evaluation returns no result, choose a PIN for the vault.
Canceling a prompt leaves the step available to retry. Reloading during email
verification keeps the pending account and can require a prompt again.

On a linked browser, a vault sign-in asks for separate Personal and Household
outputs in the same prompt. When unlocking after a lock or reload, the browser
asks for both outputs if it has a local passkey wrapper for the other space
that uses the same credential. You can start in either space. If the device
only supplies the requested output, the other space asks for its passkey when
you open it. If the requested output is unusable or the two outputs are equal,
retry the unlock to request just the output for that space.

The browser can also open both spaces with one PIN if they share the same PIN
on this device. Once the first space opens, the browser prepares a key for
the other space. You can switch spaces while the key is being prepared. If the
other space already shows its PIN prompt, it can open on its own until you
submit a PIN there. With several Households, the browser prepares only the one
that Household opens by default. If the PINs differ, enter the PIN for the other
space as usual.

The waiting key is kept in this tab and can unlock the other space once. A
waiting sign-in key expires five minutes after sign-in while both vaults are
closed. While a vault is open, the same five-minute inactivity lock covers both
spaces and any waiting key.
Locking from either space, signing out, changing accounts, canceling the
device prompt, or leaving the page clears both. Moving between the spaces
keeps them open. Someone using your unlocked browser can open both spaces
while a key is waiting.

A new browser still needs device approval or the 12 words. Syncing a
passkey between browsers does not transfer encrypted local wrappers or linked
device custody. A combined passkey can be removed from **Vault → Passkeys**.
Save a backup if the passkey is the only local vault unlock method. Keep another
account sign-in method before removing the last sign-in passkey. Removal revokes
sessions authenticated with that credential. A device that is offline can still
use previously authorized local custody until its existing offline eligibility
ends or reconnects.

The shared-origin rollout uses the existing credential and Vault data formats.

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

The list includes a Vault workspace once the server has committed the initial device registry. A vault with no saved objects is ready to open. Canceling setup or interrupting its first device registration leaves a reservation accessible through **Continue vault setup**. The owner can retry the same workspace with the original local unlock method. Setup can resume after device custody was partially stored. A new browser without local custody can link through device approval or recover with the 12 words saved for that vault. **Create another vault** reserves a separate resource and reuses any unfinished reservation.

## Back up and restore the personal ledger

Personal finances selects the oldest accessible owned vault workspace, using scope ID to break a tie. Within that workspace, object UUID `8d1d93a7-0c32-4cea-9e21-729ba9e87cc1` identifies the single `ledgerSchema` record in `private-resources`. The identity stays the same across devices, recovery and key rotation. The first ledger change creates revision 1. Additional vault workspaces remain available for management. A browser that has opened Personal finances remembers the workspace address for offline PIN unlock with a valid account session and verified local custody. Old browser-local `personal-ledger` bindings and units are ignored.

1. From **Personal finances**, open **Set up or link your vault**. Select **Set up my vault**, then **Use fingerprint or face** or **Use a PIN**. Save your 12 words in order before confirming the backup. Select **Open personal finances** to return with the vault unlocked.
2. Saving an account, reviewed movement, import or budget encrypts the next ledger revision and adds it to the existing IndexedDB outbox. A signed `/sync/push` checks the expected revision, checkpoint and current device membership. The replica clears the outbox only after it verifies the committed write. A conflicting online save reloads the synchronized ledger and reports a revision conflict. A conflict discovered when retrying a pending offline change requires the user to discard the pending copy before retrying the edit.
3. On a new profile signed in to the same account, open the vault workspace and choose **Link a device**. On the unlocked device, open **Review request**, enter the new profile’s 8-digit code and approve. Finish linking on the new profile using its chosen unlock method.
4. Select **Open vault**, then **Open personal finances**. The recipient verifies the encrypted history and renders the ledger. The 12 recovery words and recent account verification can restore the same ledger. During rotation, the remaining members receive the keys needed to read the retained ledger history.

Vault uses an authenticated socket hint to refresh pending requests, pairing messages and approval status. Visible tabs recheck over HTTP when they resume and when a socket is disconnected. The review link identifies a scoped, five-minute request. The server verifies the recipient’s signed proof before listing the request and relays three public OPAQUE messages. The code stays on the approving browser and the requesting browser or runtime terminal for one attempt. The approver verifies the recipient’s signed enrollment before wrapping the data key. The recipient verifies the approval and delivery against the signing key authenticated during the exchange.

Review shows the request time and available device, browser, system and location details. If the origin is entirely unknown, the device is shown as **Unknown**. Nive will never ask you for this code. Approve only if you just started this request.

Device, browser and operating system families come from the requesting device’s self-reported user agent, which the requester can change. The country is approximate and depends on `CF-IPCountry` from Cloudflare. A client that can reach the Railway origin directly, for example through its `*.up.railway.app` hostname, can forge that header. For the country to be meaningful, operators must restrict origin access to traffic through their Cloudflare zone or strip `CF-*` headers at the gateway unless it can verify that the request passed through their Cloudflare zone. Location is unavailable when the country header is absent. The request stores these fields only for review and removes them when consumed, cancelled or expired. [Cloudflare origin protection](https://developers.cloudflare.com/fundamentals/security/protect-your-origin-server/).

Initial setup offers the account passkey or a local PIN. Setup
obtains the active vault credential IDs for the verified account from
`GET /api/auth/passkeys/vault-credentials` with `Cache-Control: no-store`.
The browser requests user verification for the vault RP ID, checks the
credential against the account’s list, and verifies the assertion on the
server before creating local wrappers when online.

The browser asks for the resource and device PRF outputs in one assertion. If
the authenticator returns one output, setup requests the second before saving
either wrapper. PRF outputs stay in the browser. A previously enrolled device
can unlock its copy while offline. A new browser profile needs an authorized
delivery even when its passkey has synced. Pairing can reuse an active vault
credential or create another one. A local PIN remains available. The vault
locks after five minutes without interaction, on page exit, or when the session
ends. To lock it immediately, use the account menu. [WebAuthn PRF extension](https://www.w3.org/TR/webauthn-3/#prf-extension).

Object-backed requests check the current account and private scope. The existing signed `sync` action authorizes each pull against the current device roster and the verified session. The recipient still needs the approved device delivery to decrypt the ledger. The bucket stays private. The API reads the object server-side and checks its size, SHA-256 digest and envelope version before returning it. A prefix provides organization. Scope and device checks provide authorization. The browser or enrolled local runtime holds ledger plaintext and raw decryption keys. The web PIN and PRF output stay in the browser. The server uses the MIT-licensed S3 Lite Client’s public signing API and sends the short-lived signed request through native fetch. Credentials and signed URLs stay on the server. Fetch rejects redirects and aborts on a four-second deadline that also covers streamed reads.

Personal sync stores the last signed job-key reader capability for each browser
device and local runtime. The value is part of the device's authorization metadata
and is excluded from operational telemetry. [Persistence privacy limits](persistence.md#privacy-limits).

The browser verifies every page through one pinned head before committing it to IndexedDB. It waits and retries the current request on a rate limit, keeping verified pages in memory until the final transaction. A missing, truncated or corrupt object aborts the restore and keeps existing local data and the pending encrypted outbox. Existing PostgreSQL retention and replay fences still apply. Losing all usable keys can permanently lose access to the backup workspace.

When the server offers space usage, the Personal and Household home screens show a notice at 80%.
You can hide it for the current app session. You can still read your data when the vault is full.
A save that would exceed the limit is rejected, even if the vault still has some room.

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

### Recent assistant activity

**Personal → Movements** shows recent saves below the movement list. Opening the activity
list or a movement's revision history triggers a separate read authorized by
the current session and an enrolled device. When all assistants are unlinked,
Movements checks for retained saves in the background before showing the
section. Closing the last view cancels its read. The
browser keeps verified progress in memory while the vault is unlocked and
reads new events from that position. A change to the retention floor, key
generation or membership epoch requires a fresh read. Locking, ending the
session, changing vaults or starting key rotation discards the in-memory
history. The runtime 0.3.0 push and pull formats and
the encrypted ledger format are unchanged. Household is outside this feature.

Starting at rollout, each accepted Personal push retains the submitting
device, signed epoch, operation ID, signature, protocol, member count and
server-observed local-agent session flag. This metadata uses the same
PostgreSQL storage convention as the device roster. The proof commits with
the push's last event and reuses the existing ciphertext and stream position.
An identical retry returns the original receipt.

The browser checks the signature using the enrolled key at the signed epoch
and matches all batch members to its verified stream head. The signature
binds the device key to the exact write body. The runtime classification
and recorded commit time come from the server. The proof cannot establish
that an AI initiated the write or that a person approved it.

After unlock, the browser compares consecutive published ledgers in memory.
An individual added, edited or voided movement can show its name and amount.
Staged import blocks, cleanup and receipt-only retries do not create saves. If the previous ledger
cannot be reconstructed, the browser can show the verified save without
movement details. Missing proofs or missing batch members leave the author
unknown. Financial details from activity are never written to disk or sent
to telemetry. The activity read runs outside HTTP instrumentation and has its
own budget of 60 requests per account per minute.

The feed covers retained events beginning at rollout. Compaction and vault
deletion remove associated proofs, as does the full data reset. Deleting the
account or its vault membership deletes its proof rows through the device
roster. The encrypted stream keeps its existing lifecycle. Revoked devices
retain their roster rows, so complete retained writes can still be attributed
to them. A signed snapshot describes state and cannot restore authorship.

### Recovery, revocation, and deletion

Each backup has its own ECDSA P-256 and RSA-OAEP-3072 recovery identity. The client draws 12 words independently and uniformly from the EFF large wordlist. Personal and Household can use the same words. Each scope has its own key, recovery identity, encrypted copy, salt, nonce and associated data. The browser keeps the words in memory during the operation. No stored or transmitted field states that the words match. The authenticated API can infer reuse from the order of copy downloads and successful enrollments, including when a Personal copy check precedes Household setup. Argon2id uses 64 MiB, three iterations, one lane and a fresh random 16-byte salt. AES-256-GCM encrypts the recovery identity. Its associated data binds the origin, owner, scope, key domain and generation, recipient challenge, approver, and signed membership epoch and checkpoint.

Save the words in order and confirm the backup. Nive stores version 1 of the encrypted recovery copy in the same transaction as the signed approval of the recovery identity. Nive never receives the words, the derived key or the plaintext private identity. The client confirms that the backup is ready when the signed membership roster includes the recovery identity and the server reports its encrypted copy is present. If several attempts are unresolved or had different outcomes, keep all the words saved so far and set up a new backup.

New Personal vaults created in the browser include the 12-word backup step.
The same unlock method sets up the device and prepares the backup. Confirming
the words commits both on the server. If setup is interrupted, continue the
same reservation with its original unlock method.

Personal accounts that already deferred recovery can save the plan and a first
expense before setting up recovery. If you lose your last linked device before saving
the words, you can lose your plan and transactions. The browser prompts you to
save the words after the first expense. After seven days or ten distinct saved
expenses, save the words before making another change in the browser. You can
still sign in, unlock, read, export, link a device, recover and sync. Household
backups keep their existing recovery setup. You can opt into the same words from Household backup settings. A pending Personal backup leaves Household setup and joining available. The Home reminder offers to finish linked Household backups after saving Personal. Unlock each Household when prompted and finish any remaining backup from its Household page. A browser
with an open vault and unknown enrollment status can keep writing offline and
checks the rule as soon as it can reach the server. If a confirmed backup is retired or revoked and no other copy remains, the browser asks for new words. The completed
signup deadline does not reopen.

The words shown during setup or from the Home reminder clear when the page is left or after five minutes without activity. The reminder also clears and closes its PIN prompt. An unconfirmed setup can continue on the same vault. Keep any words already saved until the outcome is known. Switching tabs before the deadline leaves the words available for copying. The clipboard can retain its own copy.

On a new device, sign in, choose **Link a device** and select **Recover your vault**. Confirm your account with a recent passkey or verified second factor, then enter the 12 words and choose a local unlock method. The client ignores capitals and extra whitespace and checks the word count and word list before requesting a copy. The client tries the selected vault, the primary Personal vault and the account’s eligible Household vaults. It downloads only the account’s own active copies in each scope and opens them locally. The results show which vaults recovered, which words did not match, which vaults need a file or lack a backup, and which need another attempt or account verification. Open any recovered vault from the results. Retrying skips vaults already recovered on this browser. Each scope uses its own signed roster and deliveries. Older files still recover their selected vault. The copy pins the original approver and recipient independently of the roster. The signed roster must still contain the active recovery identity and the verified grants for the current key and retained history.

The server allows five download attempts per account every ten minutes. It checks access before counting an attempt and again when reading the copies. Responses use `Cache-Control: private, no-store`.

Unsubmitted recovery words, the selected file, pasted file contents and typed PINs clear after five minutes without activity or when the page is left, including when it is saved in the browser’s back/forward cache. Switching tabs before the deadline leaves the draft available. A submitted recovery attempt uses the values it already received.

The words and recovery controls use `translate="no"` so translators that honor the attribute leave them alone. Surrounding text can still be translated. Text typed in a textarea lives in the control’s current value, which scripts and extensions with page access can read and transmit. The attribute cannot prevent that access or guarantee what a translation service receives.

**I have a recovery file** still accepts TXT v4 with its six words. Earlier TXT formats, old JSON and files headed `# Visomi Vault recovery key` are unsupported. With TXT v4, a person with the words also needed the file. With words-only recovery, someone with the words needs recently verified account access or a copy of the encrypted record from a stolen database. Database backups can retain a deleted record until the backups expire.

From **Vault access**, select **Replace this backup** for the backup you want to retire. The client verifies the new backup, then sends a signed revocation for the selected identity and a signed rotation for the remaining identities. The server commits both records together. The client reads the signed log to confirm the outcome, including when the write response is lost.

Replacing a backup applies to the selected vault. If you change the words you use for both spaces, keep both lists until you have verified the replacement and retirement in each space.

When removing one of your devices in Personal or Household, choose **I no longer use it** to keep your backups, or **It was lost or stolen** to stop using backups approved through that device. The browser follows same-account approvals in the signed log, including through devices that have already been retired. It includes the affected active recovery identities in the same signed revocation and then rotates the vault key. Save new words after the affected backup is removed. In Household, change shared words in Personal first and use the new words to set up the Household backup. The rotation excludes revoked identities from future deliveries. See the [membership security review](architecture/contracts/persistence-keys-sync.md#security-review) for the exposure on stale devices.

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
[Gateway](../apps/web/gateway/src/app.ts), [Vault routes](../apps/web/app/vault/src/app/vault/vault-routes.ts).

**I forgot my PIN** lets you set a new PIN in the same browser, for the vault you selected.
Go online. If Nive needs to confirm your identity, it asks before you enter the 12 words
for that vault. Then choose and confirm a new PIN. If you have an unsynced change that only
the previous PIN can open, Nive asks before continuing. Without a backup, link from a device
that can open the vault. If the new PIN is ready and the vault is still locked, use the new PIN
to unlock it.
If you have a working passkey, you can use it to unlock the vault instead. To change the PIN,
you still need the 12 words. After a PIN change, add the passkey again if Nive asks.
An eligible offline Personal vault still accepts its local PIN.

## Household

Add a shared account from **Household → Accounts**. Enter the balance on the opening
date. Everyone in the Household can see that balance and the account's transactions.
Use an account when recording an expense, paying for a planned purchase or adding money.
To move money between Household accounts, open the sending account and select **Move to
another account**. Both accounts show the transfer, and you can edit or void it from either.

If the shared account is in Personal today, create it in Household with its real balance
on the opening date. Then archive the Personal account to keep its history. Existing
expenses and account labels stay where you recorded them.

From a Personal movement, choose **Share with household**, change **Share as** to
**Contribution to the household**, and choose the receiving account. Use **Share contribution**
to save it. This counts as a transfer in Personal and adds money to the Household account.
See [the deployment order](deployment.md#activate-household-accounts) for client compatibility.

A Household expense may carry an optional account label of up to 48 characters, with the same
text rules as a group. When sharing from Personal, review the proposed label and change or
clear it before saving. Other members see the saved label. The Personal account ID, balance,
account details and unrelated movements stay inside Personal.

The label lives inside the expense in both v2 and v3. An expense without a label serializes
as before. With UTF-8 JSON, the maximum label adds 157 bytes per expense (144 for the value
and 13 for the JSON field), or 62,800 bytes at the v2 cap of 400 expenses. The existing v2
byte guard and v3 block packing measure the full serialized entry, including the label.

When Nive asks you to confirm your identity during Household backup, the return
path keeps the selected Household. Unlock that vault if prompted. The backup
card resumes the same setup or replacement once and checks the account again
before saving. Cancelling or reloading leaves the card closed until you start
again.

Household uses its own vault, keys and ledger. In **Household members**, the owner or co-admin can create a seven-day invitation with an email address and display name. Copy the link once and share it directly. Nive stores a digest of the random secret and sends no email. Pending invitations can be revoked. The invitee signs in with the matching verified email address. The invitation explains that approval shares all retained household history. New invitee names are saved in the encrypted household ledger before the link is shared. The invitee can see their name after receiving the household key.

The invitee sets up a local PIN or a registered passkey with PRF and gives the displayed one-time pairing code to the approving owner or co-admin. The code stays in the two browsers. The existing OPAQUE exchange binds the invite’s scoped possession proof to the approver’s device signing key and verified checkpoint. The recipient verifies that checkpoint and the signed delivery before installing the key. The approval transaction consumes the invite and challenge, activates the resource grant, and appends the signed approval. Pending invites grant access only to their enrollment exchange.

Any active Household member can link a local runtime with `nive household link`. The member
approves the terminal code through the Security review link using their own browser already
enrolled in that Household. Approval grants the current key and every retained historical key.
Removing the member also revokes their linked runtimes. See the [runtime guide](runtime.md#link-a-household-vault).

The runtime uses the same encrypted ledger as the web app. A signed participant read returns
active invitees’ Household IDs. The runtime reads names from the encrypted ledger.
The ledger keeps former participants who are referenced by existing entries or recurring templates.
Reviewed runtime changes require approval against the current Household revision. See the
[Household ledger commands](runtime.md#work-with-the-household-ledger).

All members can add, edit or void expenses and contributions. Joined display names appear in the ledger pickers. Former members referenced by an entry keep their display name in that history. The ledger stores random participant IDs and display names. The owner appoints or demotes the co-admin and can delete the vault. The co-admin can remove ordinary members. Household uses the existing limit of 64 historical key deliveries per approval. When more are needed, new invitations and device enrollment are paused. A legacy scope containing other objects is also ineligible for invitations because its historical keys cover every object in that scope.

In **Household → Shopping**, plan several purchases for the 1st–15th or the 16th through the
end of the month. Open a purchase to check items or record the total paid as a Household expense.
The plan shows the estimated total and the amount left after recorded purchases. Each purchase uses
its priced items when available and otherwise uses its manual estimate. Unpriced items stay visible.
When you type an item’s name, you can use or edit its last price from Household. The price stays
blank until you enter it or select **Use last price**. Recording a purchase copies checked and
priced items when their sum fits the total paid. Voiding a linked expense reopens the purchase.

Checks appear immediately on an open purchase, even if the connection drops. Nive sends them
together after a short pause or before another purchase change. Until they sync, keep the tab open.
Reloading while offline can lose checks that are still waiting to be sent.

A Household keeps up to 100 purchases including archived ones, 100 items per purchase, and 600
shopping items in total. Delete an old purchase to free its slots. Its recorded expense stays
in Household.

Open **Months** from Household home, Household expenses, or Personal movements to jump to a month
with activity. Each view calculates totals on the device. Personal displays spending separately
for each currency.

Removing a member denies their Household access, cancels their pending enrollments and signs removal of their devices and active recovery identities under the tenant lock. Writes pause while rotation installs a fresh key for surviving devices. An owner or co-admin can select **Finish securing this household** after an interruption. Surviving accounts keep their Household recovery identities and receive the fresh key in the same rotation. A member can set up and recover their own Household backup after recent account verification. Household permits two active recovery identities per account, including a replacement. Older identities above that limit keep working. After setting up a replacement, ask an owner or co-admin to select the older backup by date and time. Admin retirement requires recent account verification and a newer stored copy from the same account. The presence of that copy does not attest that the person has opened it. Keep both backups until the old one is removed. Ask an owner or co-admin to remove you if you want to leave. Rejoining needs a new invitation and recovery identity. A returning browser verifies the signed revocation before replacing the old device’s local key wrappers. It retains its signed replica pins and encrypted outbox. Removed accounts lose access to new writes. Data and keys already copied remain usable for the history they cover. The browser test checks access denial after removal. The API integration test also checks that the retained old key fails to open a new ciphertext.

The limit of 64 active identities includes browser devices, runtimes and recovery backups. An approval also carries up to 64 older key deliveries. The browser and API check capacity before enrolling. Recovery uses the existing account-wide limit of five download attempts per ten minutes, including attempts for different vaults.

Deploy the updated API to every gateway before rolling out the browser flow. **Do not redeploy the base API after members have Household backups.** The base API includes all active Household recovery identities when an old tab removes a member. That signed revoke marks surviving members’ identities revoked, and the database trigger deletes their encrypted copies. Completing rotation cannot restore those identities or copies. The base API also denies ordinary-member direct approval. With the updated API, an old tab’s overinclusive signed removal conflicts before any revoke, membership change or copy deletion. If a new tab receives an old API removal review spanning accounts, it stops before signing and shows “Reload the page and try again.” A new Household backup request against the base API is rejected before issuing a challenge and shows the same message. Tabs already loaded with the base UI keep that version’s conflict text until reloaded. A rotation after a committed revoke uses the existing signed record format, and uses the roster remaining after that revoke.

In **Recurring expenses**, choose a monthly day from 1 to 28. For the selected month, use **Review and record** to check the payer, date and amount before recording a due expense. You can edit or pause a recurring expense and resume it later. Previously recorded expenses remain in the ledger.

From **Personal finances**, use **Share with household** on an expense to review a new household entry with the same date, amount, note and items. Item categories stay in Personal. The two currencies must match. Select **Share this expense** to save it to the Household vault.

In an expense, select **Break down expense** to add items. The detail shows any amount you
left unitemized. Personal budgets use the category on each item when one is set. Update
connected assistants before you save an itemized expense or approve an import with items.
