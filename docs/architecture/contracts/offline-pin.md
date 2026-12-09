# Explicit offline PIN unlock — upstream review

Michael selected a PIN of exactly six ASCII digits with offline use as an alternative
for clients without passkeys/PRF. This is an explicit product choice after explaining
that copied encrypted storage permits offline enumeration. It is not equivalent to
PRF, an independent audit, or production security approval.

## Cryptographic and storage profile

`pin-argon2id` identifies one fixed profile: Argon2id v19, 64 MiB, three iterations,
parallelism one, 32-byte output and a random 32-byte salt encoded as `methodId`.
Parameters are fixed by the method rather than accepted from untrusted storage.
`hash-wasm` 4.12.0 is already installed. Only one derivation runs at a time in a JS
module instance, bounding application memory use; this is not an attacker limit.

The derived secret feeds the existing contextual HKDF-SHA-256/AES-256-GCM wrapper.
Data keys remain random 256-bit keys; the PIN never directly encrypts data. The
existing wrapping AAD binds product/domain/key scope/generation, owner, device,
origin and unlock method. Existing PRF/recovery bytes are unchanged. Old clients
reject an unknown method; PIN interoperability requires this new adapter.

PIN bytes are disposable and cleared after use. A derived secret may remain in
memory while unlocked so historical wrappers can be opened; lock/cancel/teardown
clear its byte array. Managed strings, WebAssembly/runtime memory and browser
copies cannot be guaranteed physically erased. No raw PIN, derived secret or
plaintext is persisted or uploaded. Device signing identity stays in an independent
local custody vault, protected by the selected unlock method, never a shared DEK.

The six-digit PIN has 1,000,000 possible values, including leading zeroes.
Argon2 increases the cost of each offline guess. An attacker with a copy of the
wrapper can try PINs independently of UI attempt limits and server rate limits.

Development wrappers created with four or five digits cannot be unlocked with
their original PIN in this version. Their ciphertext remains intact. Six-digit
wrappers continue to use the same key derivation and envelope format.

## Lifecycle and frontend

The authenticated application shell discovers existing local wrapping metadata after
browser rendering and offers unlock for closed vaults, including when entering Home
rather than the persistence example. It does not initialize or convert vaults. A
resource screen owns its contextual prompt, avoiding duplicate forms in the shell.
The global lock action remains available in the authenticated shell.

The synthetic example offers PIN setup with confirmation and an English/Spanish
explanation only when no local binding exists and PRF is unavailable. WebAuthn client
capabilities are advisory: `extension:prf` permits trying PRF, not assuming the chosen
authenticator supports it. Older clients with no capability API try PRF first; an
explicit unsupported-PRF result enables PIN setup. User cancellation does not.
An existing PIN binding still uses PIN if the browser later gains PRF support; an
existing PRF binding never offers PIN reinitialization when PRF is unavailable.
PIN initialization never overwrites a key or silently substitutes another identity.
Conversion requires a future explicit migration/enrollment flow.

Application key and independent signing custody are owned by the account-bound
`VaultSession`, not the routed example component. Ordinary navigation synchronously
aborts old work, clears plaintext/drafts and closes replica connections, retaining
only already authenticated in-memory custody. Reentering the same scope restores
its local replica and requested object without another PIN/PRF ceremony, after
checking the latest local binding and independent generation pin. Other scopes
remain independently locked. Failed local unlock cleans up its own binding rather
than locking unrelated opened scopes. Late local opens close their own connection without
locking retained custody now used by a newer view. An incomplete device-custody
unlock does not count as a fully opened application vault. Account/version changes,
logout, explicit lock and full document reload require unlock again; a canceled or
query-only navigation does not by itself discard an already opened vault.

Angular vault adapters live in `app/shared/vault` and use connections from
`app/shared/db`. The PIN field is shared through `app/ui/forms`. `Vaults`
owns shared unlock orchestration; `VaultUnlock` presents a form through signal
inputs/model and an explicit action output. The authenticated layout owns route
exclusions. The platform-neutral `shared-db` contracts and framework-independent
`web-frontend-db` browser SDK retain their Nx boundaries; Angular stays in the
frontend application. See [the integration guide](../../persistence.md#angular-routes-and-browser-databases).

The standalone reusable panel intentionally keeps its own scoped custody/display
for independent mounted consumers. It is not the application's entry prompt and
does not share its editor state or infer enrollment policy.

Initial workspace creation and device enrollment require an authorized online
session. Later PIN unlock restores existing local keys/custody/pins without a
network call, inside an already signed-in browser session. It supports local reads
and encrypted pending writes offline. The shell's PIN unlock also performs no API
call. Existing PRF vaults obtain the configured RP ID from the authorized policy
endpoint. A fresh offline browser login/PWA boot/SSR session is not implemented
by this feature. Synchronization subsequently enforces
server authorization, revocation and generation/epoch checks; an offline client
cannot know about revocations it has not received. Pending changes survive errors.

Local key discovery selects the highest retained wrapper. A wrapper older than
the independent replica generation pin is rejected. AEAD and checkpoint checks
remain in force. Authorized online roster epoch and key generation are persisted
monotonically in the existing replica pin before starting synchronization;
interrupted navigation cannot forget either floor. A removed latest local wrapper
cannot restore an older active writing binding while the independent pin remains. This
advances no cursor/checkpoint and does not modify encrypted units or outboxes. Removing all client state still removes local trust anchors;
this method introduces no server-trusted reset or expired-history bootstrap.

The reusable vault panel accepts PIN contexts supplied by its consumer. Inputs
clear on submit, lock and target changes; late completions cannot publish into a
new target. PIN changes, account-password reset, recovery and remote device
administration are separate flows and are not supplied implicitly.

Argon2 requires WebAssembly. The Angular document CSP opts into
`'wasm-unsafe-eval'`, retaining nonces, blocked script attributes and the prohibition
on JavaScript `'unsafe-eval'`/`'unsafe-inline'`. Website/API policies remain opted
out. Browsers lacking required Web Crypto, IndexedDB, WebAssembly or this CSP
capability fail explicitly; no weaker KDF is selected automatically.

## Evidence and release gates

Tests cover real browser encryption/local custody, offline reopen without
WebAuthn, wrong PIN with data preservation, context substitution and cancellation;
a public synthetic vector compares the browser KDF with Node's independent Argon2
implementation. Service/component checks cover client capability selection,
generation pins, startup discovery races, retained custody, connection cleanup,
account isolation and target changes. Browser coverage enters Home with closed
custody, unlocks offline, navigates away/back with an opened vault, and explicitly
locks/reopens it. Authenticated end-to-end coverage audits ciphertext-only IndexedDB and
transport and exercises the deployed CSP. Final commands/results are recorded in
the PR and upstream review after execution.

Independent review of the PIN profile and implementation remains a release gate,
as do existing global nonce accounting, Nive recovery, retention/backup erasure,
privacy and production-acceptance decisions. No merge, deployment, provider change
or live migration is authorized or performed by this implementation.

References: [Argon2 RFC 9106](https://www.rfc-editor.org/rfc/rfc9106.html),
[OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html),
[CSP3 WebAssembly compilation](https://www.w3.org/TR/CSP3/#can-compile-wasm-bytes),
[WebAuthn client capabilities](https://www.w3.org/TR/webauthn-3/#sctn-getClientCapabilities).

### Personal ledger drafts after an offline reload

A reopened personal ledger remains editable after a local PIN unlock. While its
Vault writer is unreconciled, the browser encrypts edits with the device custody
key and keeps the ciphertext in IndexedDB. The draft shares the same pending
backup status as the encrypted outbox. Saving or editing a draft uses the device
custody key's local counter, independently of the Vault key's nonce budget.

After session revalidation, the device must authenticate the pull and reconcile
the writer before it can seal a draft with the Vault key. The draft retains the
ledger revision it was based on. If that revision is still current, the browser
atomically replaces the draft with the normal encrypted outbox entry. If the
ledger has changed, the pending edit stays visible until the user explicitly
discards it and loads the verified ledger. A revoked device loses access to the
draft through the app. Household vaults and the local runtime require a
connection for edits.
