# Architecture

Nive builds on Visomi Stack. The gateway is the common origin for the public
site, authenticated app, API and realtime notifications.

## What exists today

```text
apps/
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

The container runtime defaults to the gateway. The `APP_NAME` build argument
also supports `web-api` and `web-realtime`. Compose applies migrations through
a one-shot database initializer. The HTTP executables own startup and shutdown.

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
and restoration; no queue or worker application has been integrated yet.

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

## Public and vault origins

One gateway executable serves Astro at `SITE_ORIGIN`, public Angular sign-in
at `AUTH_ORIGIN`, account and security at `APP_ORIGIN`, and the vault Angular app, vault API and realtime at `VAULT_ORIGIN`. The three authenticated hosts share a revocable server session through individually signed host-only cookies.
Auth uses `__Host-visomi.auth`, app uses `__Host-visomi.app`, and vault uses
`__Host-visomi.sid` on HTTPS. The one-use handoff expires after 60 seconds
and binds a cookie to its destination origin and browser proof. Signing out or
revoking the server session invalidates all three cookies.

The gateway matches the exact configured host and keeps session cookies and
API traffic on their owning origins.

The handoff document renders a localized progress state and a retry action on
failure. Its stylesheet and brand assets load from the same origin, and the
document uses no-store and no-referrer. Open tabs hide protected screens while
checking the session. If the check cannot connect, they offer a retry. Tabs
that receive an explicit logout notice show a signed-out confirmation. When
the session ends without that notice, they show the general session-ended
message. The sign-in link keeps the validated return path. Public auth flows
keep their own results and next steps.

### Combined passkey ceremonies

The server issues combined credentials only for new passkey signups enabled by
`SINGLE_PASSKEY_SIGNUP`. The API stores a distinct credential purpose and binds
the registration and sign-in challenges to the session, ceremony, vault RP ID
and exact vault origin. It enforces user verification and uses the existing
one-use challenge and authenticator counter controls. An anonymous combined
registration consumes its challenge in the transaction that stores the account
and credential. The browser can retry the pending registration while the same
challenge is valid or authenticate with the selected credential if it was
already registered.

Only the vault origin serves the combined ceremony and PRF code. The browser
builds registration and assertion requests from signed WebAuthn fields. Their
strict schemas reject client extension results and extra keys. The verifier
checks the original signed authenticator data. It receives no PRF evaluation
input or output. Vault CSP continues to constrain scripts, connections and
embedding. The vault hostname must remain free of delegated child origins.
[WebAuthn RP IDs and origin verification](https://www.w3.org/TR/webauthn-3/#relying-party-identifier).

The browser generates a random, versioned PRF input before creation and stores
it locally by credential ID. It passes the 32-byte evaluation into the existing
HKDF and authenticated wrapping at the point of enrollment or unlock. Resource
and device wrappers retain separate context and authenticate their origin,
account, credential, device and key scope. Account-only authentication does not
request PRF. A verified vault-origin combined session can use the existing
browser-verifier and CSRF handoff to auth or app. The receiving origin learns
the session and its allowed return path.

The Runtime device approval and signed vault membership protocols retain their
wire formats. Account sign-in and vault unlock share revocation of the combined
credential. Vault settings apply the existing local backup-first check and the
server transaction applies the existing last-sign-in-method check. Startup
validates the signup setting. The combined verifiers and readers run in every
mode after the additive database migration.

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
