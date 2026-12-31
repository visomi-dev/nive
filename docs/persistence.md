# Product persistence integration

This is an implementation guide for the provisional upstream review–74 branch. It is not
a production enablement checklist that has already been completed. Start with the
[ADR](architecture/adr/persistence-saas-zk-hybrid.md),
[server contract](architecture/contracts/persistence-server.md),
[crypto bytes](architecture/contracts/persistence-v1.md),
[device/sync contract](architecture/contracts/persistence-keys-sync.md), and
[current test evidence](reviews/persistence-milestone.md).

See the [Vault guide](vault.md) for browser flows, storage requirements, and restore boundaries.
The [independent Vault cryptographic review package](reviews/crypto-review-package.md) covers the protocol, Nive client flows and open release questions.

## Choose domains before composing a product

Use the strict `ProductPolicy` contract in `@visomi-stack/shared-db`.
Name business domains and classify their content. For each domain declare storage,
readers, authorization, retention, quotas, exposed metadata, recovery and server capabilities.
Identity remains a separate cloud-readable domain even in a ZK product.

| Content location | Server-authorized readers | Client keys only                                                          |
| ---------------- | ------------------------- | ------------------------------------------------------------------------- |
| Local            | Rejected by v1 policy     | Browser vault; no cloud adapter or cloud backup                           |
| Cloud            | Authorized SaaS records   | Policy can describe this; current server composition rejects this adapter |
| Synchronized     | Rejected by v1 policy     | Opaque v1 ciphertext stream plus independently unlocked client vault      |

SaaS means authorized application code can process stored content. Database disk
encryption or TLS alone does not make that content zero-knowledge. Hybrid means
different domains have different readers; it is not a global promise that every
field is hidden from the server. The synthetic example keeps operations readable
by the server and private resources decryptable only by client key holders.

The current SaaS adapter supports the `internal` classification and requires
`object-id` and `revision` in the visible metadata declaration. Title search is
optional. Analytics, AI and jobs are unavailable. Policy and adapter
configuration errors identify the affected domain and rejected setting.

For a synchronized client-key-only domain, a manifest can
declare `objectBackedRecovery: user-held-recovery-key` to allow a user-held
recovery signing identity for object-backed scopes. Nive Vault declares this
override and keeps `recovery: none` for inline scopes.

Choose tenant, group or resource **key** scope according to sharing/lifecycle
requirements. A record is a transport/domain unit, not an independently created key
scope in this profile. Authorization can additionally restrict tenant, group,
resource and individual records; possessing a shared DEK never replaces current
cloud access checks. SaaS owner-only records stay owner-only even for tenant owners.
The current opaque adapter accepts explicit scope inheritance, and rejects
`domain-required` record rules until a product supplies an appropriate adapter.
Do not encode sensitive record conditions in readable metadata merely to bypass that
restriction.

## Compose supported adapters explicitly

`createApp({ auth })` registers the Vault API when authentication is configured. Authentication owns
database/realtime resources, initialized and closed by its executable. Import the
compiled application module when embedding it; never import its startup entrypoint.
The default application without authentication leaves the Vault API unmounted.

`validatePersistenceComposition` rejects unsupported adapters and capabilities.
The current SaaS adapter implements bounded record CRUD, title search and paged
export. Server analytics, AI and jobs are not implemented and fail composition.
The opaque adapter rejects server search/AI/analytics/jobs and never decrypts for
compatibility. A missing client capability produces a functional block; it must
not switch the domain to server-readable storage.

The standalone API serves `/vault`, and the gateway serves `/api/vault`. Only current
verified users may obtain the Vault policy. Do not put customer
records, wrapped keys, plaintext, or persistence responses into SSR transfer caches.
The Angular application excludes persistence requests from transfer caching, and
`VaultSession` never decrypts before explicit unlock. The shell may open a metadata-only
storage connection to discover closed local vaults after rendering. `VaultPanel` is a
consumer component with a supplied stable object context and separately provisioned
PRF credential; it does not select a reader mode for the user. Each panel owns its
own `VaultSession`, so simultaneous editors do not share a plaintext display or
implicitly inherit another editor's unlock. Changes to its binding, complete data
context or RP ID invalidate pending operations, clear drafts/revisions and require
explicit unlock again. An explicit lock retains the same object's local revision;
it never deletes stored ciphertext. Late saves cannot emit into a new context.

## Optional offline PIN unlock

Devices without passkey PRF can explicitly select the short-PIN adapter. This
method has weaker offline-guessing resistance than PRF. Initial online setup,
local-only unlock, fixed Argon2id parameters, compatibility, CSP and remaining
limits are described in the [PIN contract](architecture/contracts/offline-pin.md).
It does not convert existing vaults, reset account passwords or choose recovery.

## Browser integration responsibilities

1. Establish the configured origin/RP and validate product/platform capabilities.
   Keep cloud authentication and local PRF unlock separate. Never upload PRF output
   in WebAuthn registration/authentication DTOs.
2. Supply an explicit wrapping context and owner matching the current session.
   Provision an empty vault only intentionally; a missing key in an existing scope
   requires device approval or configured recovery, not automatic reinitialization.
3. Use one independently lockable `BrowserVault` per key scope/generation, and
   decrypt only the requested unit. Clear temporary byte arrays and UI state on
   lock/account change/logout. Angular effects alone are insufficient for synchronous
   cancellation; operations must also check account/version/abort state after awaits.
4. Persist device private identity only through a separate device-local encrypted
   custody vault. Do not protect a signing private key with a shared resource DEK.
   Pin and verify the recipient identity before approving a delivery.
   After rotation, explicitly prepare and sign the retained historical-generation
   grants needed for a new recipient's replay. Verify the whole witness before
   `installHistory`; these local wrappers cannot allocate an old-generation write
   budget. See [enrollment after rotation](architecture/contracts/persistence-keys-sync.md#enrollment-after-rotation)
   for authority, binding, disclosure and expired-history limits.
5. Use `SyncReplica` with an `IndexedDbReplicaStorage` per account and target stream.
   Its authentication callback must verify contextual AEAD with the correct historical
   generation and clear transient plaintext before returning. Abort/stop replicas
   on lock/logout. Domain conflicts require explicit client rebase.
   Supply the independently known current `KeyDomain` and minimum roster epoch
   when constructing a new replica, rather than treating a fresh cursor-zero store
   as permission to accept pre-approval server control state.
6. Keep the encrypted outbox on failed writes. Never delete it just because an HTTP
   request returned success. Use the explicit conflict-resolution port only after
   the user/domain has chosen a rebase or discard; do not rewrite an old operation
   ID or silently retry with different plaintext. The storage adapter requires exact authenticated history
   before acknowledging its removal.

The sample adapters expose platform-neutral ports, strict envelopes and public
vectors. Swift, Kotlin and desktop clients must implement their own secure custody,
crypto, network and storage adapters, run those vectors, and test lifecycle/rollback
behavior on actual supported runtimes. No native application currently exists in
this repository; none is claimed compatible because TypeScript tests pass.

## Library boundaries

- `shared-db`: platform-neutral policies, schemas, canonical framing and ports.
- `backend-db`: PostgreSQL/Drizzle resources, schemas and migration history, consuming shared contracts.
- `web-frontend-db`: browser crypto, PRF custody and Dexie adapters, consuming shared contracts.

Backend injection, mail and realtime utilities remain in `backend-shared`. Database
services live in each application's `db/` capability. `DatabaseExample` only binds
its template to `ExampleWorkspace`; HTTP, DTO validation and orchestration stay in
services. Existing HTTP/UI routes and protocol errors retain their public names.

## Angular routes and browser databases

In the Angular application, `shared/db` opens account-bound IndexedDB connections
through `ClientDatabase` and provides the persistence transport, `DatabaseHttp`.
`shared/vault` owns unlock ceremonies, device and key custody, session lifetime,
capability detection, messages and unlock panels. The example in `app/db` selects
its product key domain and passes it to the vault when opening a local replica.

`ui/forms/PinInput` is a masked numeric form control exported by the Angular UI
catalog. The caller supplies the current value, handles edits and can configure
the digit count and minimum length. Vault forms require exactly six ASCII digits and submit explicitly. The control
and its containing `Field` can also be used outside persistence.

`VaultUnlock` receives method, busy/notice state, a PIN model and a caller-supplied
stable `control-id`, and emits an explicit unlock action. It does not inject a
session, Router, HTTP client or vault. The authenticated layout supplies `Vaults`
and owns the exclusions for the Vault resource view so that screen and the shell never show
duplicate prompts. `Vaults` has no product-route knowledge. Its scoped provider and
the root account-bound `VaultSession` retain their existing lifetimes.

Nx keeps `shared-db` platform-neutral and `web-frontend-db` as the framework-independent
browser SDK; `web-frontend-ui` contains framework-independent visual recipes.
Angular adapters stay in the Angular application, just as existing UI and navigation
adapters do. No Angular/browser dependencies are introduced into backend/common
libraries, and no new library, boundary exception or runtime is needed. `Vaults`
and `VaultUnlock` omit the redundant `App` class/file prefix; the component selector
remains `app-vault-unlock` under the existing Angular ESLint prefix convention.

The route-scoped `ExampleWorkspace` service binds to the live `ActivatedRoute.paramMap`, including Router
reuse and browser history. The shared `Navigation` service exposes navigation state and cancellation as signals,
and drives the page loader. Each `NavigationStart` synchronously aborts HTTP work,
stops/closes the view's replica connection, releases its selected display and clears
cloud revisions, plaintext and unfinished drafts. The account-bound `VaultSession`
retains already opened key and independent signing custody across ordinary,
query-only and canceled navigation. Reentering a scope restores only its requested
object and retained replica pins without repeating a ceremony; a different closed
scope still needs explicit unlock. Late operations cannot lock retained custody
used by the new view. Explicit lock, logout, account/version invalidation and full
reload close custody. Encrypted pending changes and checkpoints remain in IndexedDB.

After browser rendering, the authenticated shell discovers existing local vault
metadata and offers unlock for closed vaults at Home/Account/Security. The resource
screen owns its contextual controls, so the shell does not duplicate those prompts.
No app-wide PIN, automatic enrollment or PRF conversion is introduced. For a new
resource, PIN setup appears only after client/ceremony PRF unavailability; existing
bindings always retain their method. See the [PIN contract](architecture/contracts/offline-pin.md).

Every asynchronous continuation captures its context and checks it after awaits.
Late reads, writes, errors and `finally` handlers cannot update another route's
models, notices or busy state. The private service additionally requires the exact
unlocked tenant/scope/object and checks context before encryption/signing/enqueue.
Cancellation cannot undo a server mutation or local transaction already committed
for A; it prevents a follow-up action or publication of A state into B. It never
retargets a dispatched request or deletes a pending encrypted change.

`ClientDatabase` is an Angular `@Service()` facade with a browser-only lazy
module, current account/version checks and cancellation checks before returning a
connection. Creating the service does not open IndexedDB or unlock keys. Consumers
own and close their connections; late opens are closed if their context, account or
injector was invalidated. `VaultSession` owns key-custody connections, and the scoped
private-resource service owns replica connections. The reference pattern is the
legacy Nive database facade,
read only. Its product entities, plaintext tables and raw exception logging are not
ported into this stack.

The web SDK uses typed Dexie tables and committed transactions. Optimistic caching
and automatic reopening are disabled. It preserves the existing account-specific
`visomi-vault:` and `visomi-sync:` names, native version **1**, key paths and stored
formats. A minimal native initializer creates only an absent database; Dexie opens
it in dynamic mode after format validation, avoiding automatic schema patching or
newer-version fallback. Unknown versions/schemas fail closed without patching,
resetting or deleting contents. Version-change handlers close connections and
suppress default logging of account-bearing database names. No browser migration
or database deletion is performed by this change.

Only envelopes, wrapped keys, pins, encrypted outboxes and allowlisted protocol
metadata enter those tables. Key reservation, CAS writes, backup restore and
pin/unit/outbox updates remain atomic. Crypto, network operations, plaintext and UI
drafts stay outside database transactions and tables. Dexie does not supply
cryptography or change the origin/compromised-client threat model. Future schema
changes require explicit reviewed migrations; do not increase a version or clear
an outbox to work around a storage error.

## Explicit migration and disclosure

Tenant policy hashes reject silent changes. A changed reader, recovery actor,
retention regime, authorization rule, key scope or capability requires an explicit
migration design: source/target manifests and versions, user-visible consequences,
required client capability, bounded batches, interrupted-run recovery, integrity
checks, authority/revocation barriers and a rollback plan. Test against an isolated
copy. Do not rewrite a live manifest/hash or convert existing ciphertext to server
plaintext automatically.

Envelope/schema changes must negotiate versions, preserve old decode support only
where explicitly reviewed, and publish new cross-runtime vectors. Unknown versions
are rejected; the server cannot bridge them by decrypting.

## Privacy limits

- **Vault.** The browser and enrolled local runtime decrypt Personal and Household
  ledger content. They encrypt records before syncing them. The server sees
  account and membership data, household invitation emails, public device keys,
  encrypted key deliveries, scope and revision metadata, padded ledger object
  sizes, and sync timing. On Personal sync, the server stores a small signed
  reader capability per enrolled device or local runtime. It indicates whether
  the client can read the assistant job-key record format. It is excluded from
  operational telemetry. Older household display labels can remain on the server
  until they sync to the encrypted ledger. The server receives signed ciphertext
  without the vault data key, PIN, PRF output or recovery private key. The client
  authenticates the context and ciphertext before accepting a replica.
  [Client encryption][cipher-policy], [server authority][server-policy],
  [opaque sync][opaque-policy].
- **Server-readable data.** The authentication service handles account identity,
  verified email, password input during password authentication, and TOTP while
  verifying it. Sessions, SaaS records, grants and operational database rows have
  server-side access controls. Hosting and ingress can observe connection metadata.
  SMTP receives the intended email recipient and message, Google handles its own
  sign-in flow, and the bucket provider sees ciphertext, object names, sizes and
  request metadata. [API authentication](../apps/web/api/README.md),
  [object storage adapter][s3-policy].
- **Telemetry.** Backend logs and traces use allowlisted operations, statuses and
  random operation correlation. Request and response bodies, credentials, cookies,
  customer identifiers, IPs, raw URLs and raw exceptions are excluded from captured
  records. The public site asks for local consent before automatically reporting
  browser data. Browser visits
  contain allowlisted page category and language. A configured private OTLP receiver
  receives allowlisted traces. [Server capture policy][telemetry-policy],
  [browser consent][consent-policy], [visit analytics](visit-analytics.md).
- **Agent and device boundary.** An unlocked browser or runtime has plaintext
  access. MCP clients may receive plaintext tool arguments and results, and an
  agent or model provider can retain what the client sends. Plan export is plaintext.
  The local OS account can reach the agent socket. Keep trusted code, devices and
  clients in this boundary. Account reset alone cannot recover the ledger. [Runtime
  approvals](runtime.md#approve-the-initial-ledger),
  [client trust and revocation](architecture/contracts/persistence-keys-sync.md#security-review).

[cipher-policy]: ../libs/web/frontend/db/src/lib/crypto/cipher.ts
[server-policy]: architecture/contracts/persistence-server.md#composition-and-authority
[opaque-policy]: ../apps/web/api/src/db/opaque.ts
[s3-policy]: ../apps/web/api/src/db/s3-backup.ts
[telemetry-policy]: ../libs/web/backend/shared/src/lib/observability/lib/policy.ts
[consent-policy]: ../libs/web/shared/observability/src/lib/consent.ts

## Backup and restore

A usable server recovery set includes a consistent PostgreSQL dump and copies of
the private bucket objects referenced by that dump. PostgreSQL holds auth and
session state, grants, device membership, signed history and checkpoints, inline
ciphertext, and object references and digests. Copy the private bucket inventory
with original object keys and bytes, including every referenced `vault-backups/`
revision needed by retained checkpoints. The code configures one private Vault
bucket per gateway. Inventory any other buckets separately according to their
owners and retention. Redis carries realtime hints. Asynchronous local drafts and
outbox changes that have yet to sync remain on their originating devices.

1. Quiesce writes, staging, deletion and compaction while capturing the coordinated
   database and bucket set. Use matching PostgreSQL clients for `pg_dump` and restore.
   Record the app revision, migration state, bucket inventory, versions if used and
   object checksums alongside the backup. Store the set privately with a retention
   policy. Database backups contain readable account and operational data.
2. Restore exact object keys and ciphertext into a new private bucket, and restore
   the dump into an empty, isolated PostgreSQL database. Restore or re-provision the
   matching runtime configuration separately, including the TOTP encryption key if
   existing enrollments need it. Keep the gateway stopped until both stores are
   available. Check migrations against the restored migration history before starting
   the compatible app. Reconcile session and device revocations before any reuse of
   a restored environment.
3. Verify referenced objects against the stored size and digest. Check with an
   enrolled synthetic device or a synthetic 12-word backup. Confirm a signed
   pull and decoded ledger, denial for an unrelated account, and failure for a
   missing or corrupt object. A surviving newer device checkpoint rejects rollback.
   Account recovery and server snapshots cannot replace a surviving device key or
   an enrolled recovery identity.

The [Vault guide](vault.md#back-up-and-restore-the-personal-ledger) covers user recovery of the
encrypted ledger in a fresh browser. The [MVP checklist](mvp-verification.md#local-restore-drill)
records a synthetic database and object-storage round trip and the app-level tests
that exercise enrollment, decryption and rollback. Provider backup schedules,
bucket version retention and live recovery require separate operational evidence.

## Operations and release limits

Schema migrations are generated and applied through the explicit migration command.
The MVP verification ran them against isolated synthetic databases. The explicit owner-only [retention adapter](architecture/contracts/persistence-retention.md)
implements bounded SaaS purge, receipt/challenge expiry and opaque prefix
compaction with checkpoint floors and revision gravestones. Maintenance runs on explicit owner request. Provider backup expiry and independent
crypto review still require separate evidence. The [protocol contract](architecture/contracts/persistence-v1.md#key-lifecycle-and-nonce-accounting)
describes the server admission limit and the offline encryption limit.

Recovery of a data key does not itself grant cloud device-administration authority.
If every authorized signing identity is lost, a surviving independently encrypted
custody backup or a product-defined, reviewed recovery authority is required. The
current synthetic profile chooses neither implicitly. Do not promise full cloud
write/enrollment recovery from a resource recovery wrapper alone.
