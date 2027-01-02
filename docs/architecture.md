# Architecture

Nive builds on Visomi Stack. The gateway is the common origin for the public
site, authenticated app, API and realtime notifications.

## What exists today

```text
apps/
  jobs/
    worker/       # jobs-worker: standalone assistant and reminder processing
  web/
    api/          # web-api: application factory and standalone startup
    gateway/      # web-gateway: ESM host for compiled API, Angular and Astro
    app/          # web-app: app host SSR
      src/        # app host sources
      auth/       # web-auth: auth host SSR
      vault/      # web-vault: vault host SSR
    app-e2e/      # web-app-e2e: browser tests
    site/         # web-site: localized Astro public site
    realtime/     # web-realtime: socket adapter and optional split executable
  cli/
    runtime/      # cli-runtime: CLI, stdio MCP and local vault agent
libs/
  backend/
    assistant/    # backend-assistant: assistant jobs, checkpoints and limits
    notifications/ # backend-notifications: Web Push delivery and reminder schedules
    shared/       # backend-shared: HTTP-independent database and email capabilities
  web/backend/
    shared/       # web-backend-shared: shared infrastructure and observability
```

`apps/web/api/src/app.ts` exports `createApp()`. Calling it configures and returns
an Express application without opening a listener or initializing telemetry.
`main.ts` owns standalone telemetry initialization, listening, SIGINT/SIGTERM
handling, HTTP draining, and bounded telemetry shutdown. The public `GET /` endpoint returns a static JSON greeting. The authentication
capability provides passkey and password signup/sign-in, email verification,
Google account unification, TOTP and backup codes, restricted recovery/device
enrollment, and method/session management under `/auth`, backed by PostgreSQL. Unknown routes and
application errors return fixed responses. See the [API guide](../apps/web/api/README.md)
for the schema, migration commands and managed/inherited ownership contract.
Sessions expire 30 days after creation. The `SameSite=Lax` cookie lets SSR
recognize an existing session on a cross-site top-level GET. API mutations
require the configured origin and a session-bound CSRF token.

After a production locale shell has been installed online, an offline reload can open Personal finances.
The browser retains the last confirmed full session’s account ID and confirmation time for up to 30 days
from that check. Loss of full access, sign-out, and cross-tab session changes clear this eligibility.
The marker allows local PIN or passkey unlock of an already configured personal vault. Account settings,
vault enrollment, and server requests still require online authorization. The encrypted ledger and draft
remain in IndexedDB. Reconnect checks the session before uploading the draft. If access was revoked,
the vault locks, the app returns to sign-in, and the encrypted draft stays on the device.

`backend-shared` exposes the pinned `injection-js` DI surface and database/SMTP
resource tokens. Auth composes a graph per runtime, with property-injected services
and explicit value providers. Observability uses the same DI surface only when its
owner initializes it. Backend projects disable decorators and metadata emission;
DI does not load a metadata polyfill. The HTTP factories retain explicit arguments,
and executable resource ownership and the existing observability registry are
preserved. No request-wide ambient injector is introduced.

Auth is organized by capability under `auth/password`, `email`, `passkeys`,
`google`, `totp`, `recovery`, `devices`, `sessions` and `methods`. Each owns its
`router.ts`, an injectable `controller.ts` class, `service.ts`, `contract.ts` and
capability tests.
Password hashing, email normalization, TOTP secrets and session storage stay with
their owning capability. Configuration, identity/authorization invariants, shared
proofs, HTTP helpers, request limits and notification orchestration live in
`auth/shared`. Runtime/router composition stays at the auth root. The scoped
injector shares dependencies across capabilities and keeps separate runtimes
isolated. `SessionResponses` handles HTTP authentication responses without a
controller depending on the whole auth runtime. Controllers capture dependencies
at construction and keep each request's state in method arguments/local variables.
Cross-capability behavior is verified through the API integration suite. Reusable
`anonymous`, `authenticated` and `authorized` middleware can guard a route or a
router. Permission arrays are evaluated individually against an injected policy
with the current principal/request context; predicates can check additional
requirements. The boundary is ready for ABAC without introducing policy storage
or adding static permission claims to sessions. Domain mutation checks remain
transactional.

`web-backend-shared` provides the route-contract adapter and OpenAPI generator.
Each contract's Zod request object supplies native `z.input`/`z.output` types,
runtime validation and documentation. The controller receives parsed output
without casts. Operation method/path metadata is shared with route registration;
response schemas describe the existing wire format. The API assembles its document
without resources at `/openapi.json`; its compiled gateway mount exposes
`/api/openapi.json` with an explicit `/api` server base. Raw validation errors are
translated to controlled public codes and never captured by telemetry.

`libs/backend/db/drizzle.config.ts` configures Drizzle at the library root.
`libs/backend/db/src/lib/` owns domain schemas and one migration history for all backend
modules. The API imports its
authentication schema through `@visomi-stack/backend-db`. Database initialization remains
explicit: each executable creates and closes its own pool and supplies it to the
modules it composes. Imports do not open connections or run migrations; separate
processes share PostgreSQL state, not JavaScript resources.

`libs/backend/shared/src/lib/mail/` owns SMTP delivery, typed authentication mail
content, MJML templates, escaped HTML/plain-text rendering and generated resources.
Its `emails-build` target runs before the API build. Auth decides when to send
messages and translates mail failures to HTTP; the executables create and close
the injected transport.

The API's Rolldown build preserves named `app` and `main` entries with stable
`app.js` and `main.js` filenames, CommonJS output, external runtime dependencies,
and public application exports. Generated `package.json` explicitly declares
`type: commonjs` and directs package imports to `app.js`. Shared chunks belong
to the deployment artifact and must be copied with both entries.

The gateway imports the compiled API's `app.js`, never API TypeScript source or
`main.js`. Its ESM build emits stable `app.js` and `main.js` entries with
`type: module` metadata. Native ESM imports the API's existing CommonJS public
exports without changing that API contract. Preserve both complete sibling output
directories and their declared runtime dependencies.

`createGatewayApp()` composes Express without starting resources. Gateway
`main.ts` owns the listener, telemetry, optional SMTP transport and database pool; it creates the
API's auth runtime and installs its middleware before mounting at `/api` with
`authMode: inherited`. Helmet policy and HTTP error classes/handling live in
`web-backend-shared/src/lib/http/`. The API also delegates headers and error
responses through explicit `helmetMode: inherited` and `errorMode: inherited`;
standalone defaults manage both. The host installs Helmet before authentication
and routes, then installs the shared error handler last. Domain-specific failure
translation stays with auth. The same observability instance crosses both bundles,
with one completion record per request. Shutdown drains HTTP work, closes the
owned pool, and flushes telemetry. Auth routes fail closed without a configured
database. The gateway serves Astro at `/en/` and `/es/`, and redirects `/` to
`/es/`. It mounts Angular SSR under `/app` and Socket.IO at `/socket.io`.
Realtime uses in-process delivery by default or Redis for shared delivery.
Clients use WebSocket notifications first and reconcile against authorized HTTP
reads and signed sync history after missed notifications. The optional split
realtime executable shares PostgreSQL auth and uses the Redis broker. Background
worker and queue processing remain outside this runtime.

The Web Push capability binds one subscription to each full browser session.
An endpoint belongs to one session at a time. Revoking a session or its linked
Personal vault device removes the subscription. Jobs can use the exported
`PushNotifications` service to send completion or waiting notices. Delivery
checks the current session and accepts only approved push service hosts. The
locale-scoped app worker presents a notice with its kind and optional job ID.
The test action sends only to the requesting browser session.

### Payment reminders

Personal debt reminders store the owner, the existing debt reference, the chosen
local date, time, IANA time zone and repeat setting, the original monthly day,
and the timestamps needed to schedule and claim delivery. Each owner can save
up to 100 reminders. The server never receives the debt name, amount, balance or
payment due date. Account closing and the approved data reset remove reminders.

The app and server accept only canonical lowercase version 4 UUIDs. Normal
account creation uses a random UUID. A connected assistant can supply the UUID
in an approved change plan. The app cannot tell whether a supplied version 4
UUID was generated randomly. Someone could deliberately encode private details
in one, and this design accepts that residual risk. Debts with other UUID
versions cannot use payment reminders.

Monthly reminders keep the chosen calendar day and use the last day in a shorter
month. Each occurrence is resolved in its stored time zone. If the clock moves
forward across the chosen time, delivery moves forward by the size of the gap.
If the time occurs twice, delivery uses the first occurrence. Postponing uses
tomorrow at the chosen local time and keeps the monthly day for future reminders.
Marking a reminder paid dismisses the occurrence without recording a movement.

With a VAPID key pair, the standalone `jobs-worker` checks its database
connection, starts the sender and drains it before closing its pool.
It can deliver reminders independently of the assistant handler and Redis.
The gateway and standalone API advertise and accept new reminders when configured
with a VAPID pair. Without keys, both can still list and remove saved reminders.
The worker skips payment delivery and exits cleanly if it has no other jobs. There
is one poll in flight per process, with a 30-second interval after each batch and
up to 12 claims per batch. The poll has an 11-second delivery budget and stops
claiming when fewer than seven seconds remain. This reserves time for database
work and pool closure under the worker's 15-second stop deadline. Each push POST
has its own five-second maximum. On SIGTERM, the worker stops claiming and
waits for the occurrence already claimed to finish under its delivery deadline.
The database uses `FOR UPDATE SKIP LOCKED` and consumes each due occurrence in
the transaction that advances a monthly schedule. Reminders more than 24 hours
late are skipped.
The claim commits before contacting any push provider. If no device accepted
the push and at least one attempt failed, the worker retries in the same process
up to twice after short waits within the same budget. An expired subscription
does not count as a failure. A provider can accept a push before the worker sees
a failure. A retry uses the same Web Push topic and system notification tag so
the provider or browser can replace a queued or displayed duplicate. There are
no persistent retries. A crash after the claim, an exhausted deadline or a
lasting outage can lose the push. The debt still shows the actions to mark it
paid or postpone it. No active subscription means no delivery attempt.

The push payload contains the protocol version, payment kind and reference. The
worker displays generic localized copy. It asks an open app to navigate through
the Router and opens a document for a cold launch, where the existing vault gate
preserves the destination through unlock. An unavailable debt is handled by the
existing detail route. After Personal sync confirms an archive or removal,
the app removes the matching saved reminder separately from the ledger write.
Server telemetry uses allowlisted operation names and outcomes only.

The container runtime defaults to the gateway. The `APP_NAME` build argument
also supports `web-api`, `web-realtime` and `jobs-worker`. Compose applies migrations through
a one-shot database initializer. The HTTP executables own startup and shutdown.

## Assistant jobs

`jobs-worker` owns PostgreSQL, Redis, leases, limits, balance writes and telemetry.
Each assistant lease gets a fresh Linux child process for the scripted model.
A bounded IPC channel carries only the job start, checkpoint, model accounting
and outcome messages. The worker reaps the child before releasing its lease.

PostgreSQL persists job state, attempt, usage and numbered checkpoints. The
partial unique index permits one running job per person. Among a person's
queued jobs, the oldest goes first, including when a retry is waiting for its
backoff. Other people can run concurrently. Each BullMQ entry uses the job's
random UUID as its ID and has an empty payload. The worker sweeps at startup
and every two seconds to recover due jobs after an interrupted enqueue or Redis
data loss, reclaim expired leases and expire old jobs.

A lease lasts 30 seconds and the worker renews it about every 10 seconds.
The first claim records attempt one. An expired lease consumes an attempt
and uses the same jittered backoff as an explicit temporary network or provider
failure. Retries wait 10, 40 and 160 seconds respectively, plus up to 50%
jitter. Scheduling a retry advances the attempt number. The fourth failed
attempt ends the round. Resuming from `waiting_app`
retains the round's retry allowance, checkpoints and usage.
The proposal handoff checkpoint and next step number commit together. Every
running write checks the lease token and expiry while holding the job row lock.

Each job has 600,000 milliseconds of active time, 30 model calls and 100,000
micro-USD of model cost across the initial run and all change rounds. The
store charges a crashed run through the last lease expiry, bounded by the job
expiry and remaining active time. Queueing, backoff and waiting for the app
do not count. The runner aborts at the deadline even if the handler is pending.

See [Assistant job replies](architecture/assistant-job-replies.md) for the review protocol and content boundary.

Before creating or enqueueing a job, the authenticated application caller can
call `grantAssistantBalance(db, userId)` and then `readAssistantBalance(db, userId, budget)`.
The read returns available micro-USD and whether one new job fits at that moment.
It is advisory, including for batches. Each part of a batch of 2 to 1,000 jobs
has its own budget. The owner can review the batch when every part is ready or
terminal. This change exposes the read and grant as server functions.

Claiming locks the job and the UTC calendar-month row, debits the full remaining
job maximum from the person's available balance and reserves remaining server
time. The lease and reservation commit together. The person has a lifetime
5,000,000 micro-USD grant. The service admits up to 50,000,000 micro-USD of
monthly model exposure, including active reservations and conservatively charged
calls. It tracks server milliseconds separately against a configured monthly
cap. The worker defers claims that cannot fit, without advancing attempts, and
checks capacity again after a short delay. Near midnight UTC, a run whose full
remaining time could cross the boundary waits for the new month. Model
authorization and server time are attributed to the UTC month of the lease.

The agent sends a fresh call UUID and hard limits on total input and output to
`authorizeModelCall(callId, maximum)`. Only `authorized` permits dispatch with
the job's abort signal. A refusal preserves the store's limit failure or lease
interruption. Each dispatch during a retry counts toward the same job caps.

Authorization charges the maximum and increments the job's call count. With a
live lease, `settleModelCall(callId, usage)` records known usage, including
usage from an error, before processing the response. Repeated settlement leaves
the charge unchanged. A timeout, loss of lease, worker crash or unknown usage
keeps the maximum if settlement did not commit. Every lease exit releases
unused balance and server time with the state change. Deletion during a lease
keeps the conservative server-time reservation in the anonymous monthly total.

Uncached input, cache reads and cache writes are disjoint. Authorization prices
the total input limit at the highest input rate in that tier, plus the output
limit at the tier's output rate. Settlement prices the actual split and rejects
usage above either token limit or the authorized cost. The high tier applies
to the whole call above 100,000 input tokens. Charges round up to whole micro-USD.

The ledger holds the account, timestamps, operation and lease references,
numeric event kinds and amounts, and token counts. The kinds are grant (0),
reserve (1), authorize (2), settle (3) and release (4). Available balance is
grant minus reserves plus releases. Authorization rows store the total input
bound, while settlement rows store actual bucket counts. The database rejects
negative available balance and direct edits or deletes of ledger rows. Account closure cascades
through jobs, checkpoints, balance and ledger. The only former-account record
retained for this feature is the HMAC of the grant-time email already
normalized and verified by auth, with no account link or timestamp. Global monthly totals and
the notice marker contain no account identifiers.

The worker records one `assistant.monthly_model_cap` event per UTC month when
charged exposure blocks admission or reaches the cap during authorization. The
database deduplicates across workers. A process exit after claiming the notice
and before writing the log can lose that event. The repository has no owner
delivery mechanism for this alert.

The owner must approve retention of the detached email fingerprint, including
its lifetime and treatment in backups, and approve provisioning and custody of
the dedicated `ASSISTANT_GRANT_HMAC_SECRET`. Keep that secret stable across
deployments and restores. Replacing or losing it without a migration permits
repeat grants for old emails. Set the separate monthly server-minute allowance
before enabling the worker. Real provider operation requires agreed hard token
bounds, a verified rate card, and owner alert routing.

## Screaming Architecture and Domain-Driven Design

This is the architectural direction for feature development. Top-level feature
folders should name business domains and capabilities, so the code's organization
communicates what the system does. Do not organize all features into global
`controllers/`, `services/`, and `repositories/` folders. Keep each domain's
behavior, contracts, and domain-specific infrastructure close to its owner.

Make domain boundaries explicit and use their public entry points. Put genuinely
cross-cutting runtime infrastructure in `libs/web/backend/shared`; observability
is the current concrete example. The library's `src/lib/observability/lib/` owns
the facade and privacy policy; `middleware/` contains its Express adapter.
There is no duplicate API-local telemetry implementation or empty feature hierarchy.

The Personal and Household ledgers use shared domain contracts. Introduce
aggregates, repositories and interfaces when their owners have a concrete need.

## Observability ownership and privacy

The shared library exposes `initializeObservability`, `currentObservability`,
`httpObservability`, and `operationalErrorHandler`. The returned facade provides
controlled runtime events, request correlation, job context capture/execution,
and shutdown. Pino writes structured logs; OpenTelemetry supplies explicit spans,
async context, request/job counters, and duration histograms in seconds.
The integration owns its context manager and providers without registering global
providers. Feature code uses the facade, so unaudited instrumentation cannot feed
its sinks through global SDK access.

`initializeObservability()` constructs an internal `ObservabilityRuntime` class;
the exported `Observability` type remains the consumer contract. Its public methods
are bound to preserve detached callback usage.

Initialize once from the process's owning startup path. A process registry reuses
the same facade across separately bundled copies of the shared library; the first
owner chooses service metadata and local sinks. Embedded `createApp()` reuses that
runtime or accepts it explicitly. It never initializes a second SDK. A bare factory
without an initialized or supplied facade remains uninstrumented. The owner drains
its application work before shutting down telemetry; consumers do not shut down
their host's runtime.

HTTP middleware generates a random request ID at the public boundary. The first
middleware instance owns one span and one completion record across finish/close;
later instances re-enter its context without duplicating output. All public HTTP
requests start fresh traces. External request IDs, trace headers, and baggage are
ignored. Fixed `client_error`, `server_error`, and `aborted` outcomes distinguish
failures without recording exceptions.

Telemetry uses explicit field and value allowlists:

- Resources contain only approved service name, release version, and environment.
- Logs contain fixed event/message names, outcomes or controlled codes, optional
  HTTP status and duration, and generated request/trace/span IDs. Pino host/PID
  bindings are disabled.
- HTTP/job span names are fixed `http.request` or `job.execute`. Their attributes contain
  only operation, outcome, and optional HTTP status. The browser error boundary below
  defines the separate `frontend.error` allowlist. Raw exceptions, events, links,
  arbitrary attributes, and data-bearing resource detectors are not exposed by the facade.
- Metric labels contain operation, outcome, and optional HTTP status. Identifiers
  are never labels. Each counter or duration histogram has a single implementation.

Bodies, cookies, tokens, IPs, user agents, customer identifiers (including hashes),
actual URLs/query strings, SQL containing data, Redis keys, job payloads, and raw
exception messages/stacks are excluded from every signal. There is no broad
auto-instrumentation, Morgan, pino-http, or automatic resource discovery.

`captureJobContext()` returns only versioned request/trace/span IDs. Store that
technical carrier separately from domain payloads in a trusted queue boundary;
`runJob(carrier, work)` rebuilds context from the allowlisted fields and preserves
the application's result or error. It accepts no baggage or trace-state fields.
The carrier is correlation metadata, never authentication or authorization. Do not
populate it from public request bodies. Cross-process tests cover serialization
and restoration. The assistant worker starts its job spans independently and
omits correlation fields from its completion logs.

Logs default to local JSON output. Trusted startup options allow local test sinks.
An explicitly opted-in OTLP/HTTP protobuf exporter uses the same private
provider and capture policy, with bounded batching and transport timeouts. It
ignores environment-driven resource attributes and never registers instrumentations.
Optional span export uses an authenticated private OTLP receiver. Platform-managed
telemetry must independently satisfy the [capture policy](deployment.md#observability-and-future-workers).
Shutdown is idempotent and bounded (one second by default, at most
five seconds); failures cannot rewrite application results or expose raw errors.

## Runtime boundaries

| Boundary    | Location             | Responsibility                                                                        |
| ----------- | -------------------- | ------------------------------------------------------------------------------------- |
| Public site | `apps/web/site`      | Localized Astro public pages served at the root.                                      |
| Auth        | `apps/web/app/auth`  | Localized sign-in, verification, and recovery on the auth host.                       |
| App         | `apps/web/app`       | Localized account and security pages on the app host.                                 |
| Vault       | `apps/web/app/vault` | Localized private application pages on the vault host.                                |
| API         | `apps/web/api`       | Express endpoints mounted at `/api` by the gateway.                                   |
| Gateway     | `apps/web/gateway`   | Public HTTP entry point composing the site, app, API and embedded realtime transport. |
| Realtime    | `apps/web/realtime`  | Connection auth, subscriptions and authorized notification delivery.                  |
| Local agent | `apps/cli/runtime`   | CLI, stdio MCP host and custody process for signed client Vault operations.           |

As shared code is introduced, keep browser utilities free of backend dependencies
and browser-only operations out of SSR execution. Platform-neutral contracts
should be usable without starting a server, opening a database, or importing a
frontend framework. Shared libraries should have clear owners and public entry
points; their names and layout can be decided when needed.

## Shared web origin

The gateway serves Astro at the root of `SITE_ORIGIN`, Angular under
`/app/en/` and `/app/es/`, the API under `/api`, and realtime under
`/socket.io`. One Angular build lazily loads Auth and Vault routes. Account
and Vault use the same revocable, host-only `__Host-visomi.sid` session on
HTTPS. The API keeps its independent session, access-level, fresh-proof,
exact-origin, CSRF, rate-limit and audit checks.

Known documents on the former web hosts redirect to the same app paths.
Those hosts also serve a retirement script for existing service workers. The
former Vault host keeps the published runtime's explicit API and realtime
surface. It checks the exact host and Origin, accepts that host's signed
session and sends browser approvals to the shared application.

Astro and Angular now share browser storage and script trust. Both restrict
scripts to this origin and authorized nonces. The app retains the Vault CSP,
including WebAssembly for its local cryptography. Astro owns browser telemetry
and visits. Links between Astro and Angular load a new document. The app's
service worker controls one locale path and does not handle the site's
documents, API or realtime requests.

Google sign-in uses an API authorization-code flow with PKCE. Its session-bound
state and verifier expire and are consumed before exchange. The API discards
Google tokens after checking the ID token and preserves the local account
confirmation and email verification steps. [Google web server OAuth flow](https://developers.google.com/identity/protocols/oauth2/web-server)

### Combined passkey ceremonies

The server issues one active passkey per account and PostgreSQL enforces that
limit. WebAuthn binds each challenge to the session, ceremony, exact site origin
and the `SITE_ORIGIN` hostname as the RP ID. The API enforces user verification
and one-use challenges. An anonymous registration consumes its challenge in
the transaction that stores the account and credential.

The browser sends only signed WebAuthn fields. The verifier receives no PRF
evaluation input or output. Personal and Household use separate PRF inputs and
authenticated key wrapping. Account-only authentication does not request PRF.
[WebAuthn RP IDs and origin verification](https://www.w3.org/TR/webauthn-3/#relying-party-identifier)

The Runtime device approval and signed vault membership protocols retain their
wire formats. Account sign-in and vault unlock share revocation of the combined
credential. Vault settings apply the existing local backup-first check and the
server transaction applies the existing last-sign-in-method check. Replacement revokes the old passkey and inserts its successor in one
transaction.

## Personal finance vault

The browser and the Nive runtime operate the same encrypted ledger as signed vault members.
The runtime authenticates through account device approval and uses signed vault sync for ledger
reads and writes. Its CLI and stdio MCP clients reach the unlocked agent through its private
Unix socket. The browser can link to the vault through agent-first onboarding and review
membership requests through the device flow.

The runtime prepares an import against the synchronized ledger using the shared finance rules.
Human approval through MCP form elicitation or a TTY covers a digest of the reviewed import plan.
The signed write commits the imported rows, budgets and receipt together. The browser also
supports local file import, with mapping and review on the device.

New guided Personal sign-up bootstraps the primary device before recovery.
The deferral endpoint exposes the account’s eligibility and the timestamp of
the committed epoch-one membership for a vault created with deferral. The
forward migrations leave existing account eligibility and vault markers null.
The signed membership protocol and runtime sync continue to use their existing
routes. Enrollment adds the encrypted copy and signed recovery approval together.

The browser evaluates seven elapsed days and ten distinct saved expenses from
the replica and durable local draft before starting a new Personal finance write.
Voided expenses still count once. Existing queued operations, atomic imports
already in progress, and runtime writes continue. Offline browsers reuse the
locally observed bootstrap time and learn about expenses on other devices when
their replicas sync. The server receives neither the expense count nor the
threshold decision.

See [Nive runtime](runtime.md) and [Personal finance imports](personal-import.md).

## Release evidence

Use the [MVP checklist](mvp-verification.md) for current synthetic and physical
verification status. [Persistence](persistence.md#privacy-limits) describes
the boundaries for readable account data, encrypted ledgers, telemetry and
agent clients. Independent crypto review and provider recovery are separate
from local verification.

Shared styling, themes and the current frontend runtime boundaries are documented
in [Web foundations](web-foundations.md).

### Browser error boundary

Angular and Astro own their framework adapters around `web-shared-observability`,
a portable browser capture policy. The gateway and the separate Angular Node
executable compose the shared backend intake with their own build asset allowlist,
process-local signing key and executable-owned observability runtime. Neither
frontend imports a backend runtime into its browser bundle.

`frontend.error` is an explicitly allowlisted operation. The server accepts only
bounded error categories and page labels, independently verifies source references
against immutable build assets, and exports through the private OTLP exporter.
Signed, expiring references can correlate an observed failed API request with a
browser error; arbitrary incoming client trace context is never trusted. Source
maps remain private build artifacts and can be resolved locally using the
operator tool described in [Deployment and telemetry](deployment.md#browser-error-reporting).
The complete capture and delivery limits are documented there.
