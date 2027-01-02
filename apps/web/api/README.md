# API authentication and persistence

Authentication uses Express 5, Passport, PostgreSQL-backed sessions, Drizzle and
SimpleWebAuthn. The application factory is import-safe. The standalone executable
and gateway each own their database pool, SMTP transport, listener and shutdown.

## Configuration and ownership

Supply configuration to the owning executable; imports do not load environment
files, connect resources, migrate schemas or create seeds.

| Variable                     | Purpose                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `DATABASE_URL`               | PostgreSQL connection. Without it, public routes remain available and `/auth` returns 503.      |
| `SITE_ORIGIN`                | Exact application origin. Its hostname is the WebAuthn RP ID.                                   |
| `VAULT_ORIGIN`               | Former Vault origin for published-runtime compatibility in the gateway.                         |
| `SESSION_SECRET`             | Shared high-entropy session/HMAC secret, at least 32 bytes.                                     |
| `AUTH_TRUST_PROXY`           | Verified proxy CIDRs/addresses or explicit reviewed `1-hop`; unset/blank disables trust.        |
| `SMTP_HOST`, `SMTP_PORT`     | SMTP server; port defaults to 587.                                                              |
| `SMTP_SECURE`                | `true` for implicit TLS, usually port 465; otherwise STARTTLS is required.                      |
| `SMTP_FROM`                  | Sender address.                                                                                 |
| `SMTP_USER`, `SMTP_PASSWORD` | Optional paired SMTP credentials.                                                               |
| `SMTP_ALLOW_INSECURE_LOCAL`  | Test/development exception for loopback hosts only.                                             |
| `GOOGLE_AUTH_CLIENT_ID`      | Optional Google OAuth web client ID. Requires the matching secret.                              |
| `GOOGLE_AUTH_CLIENT_SECRET`  | Optional Google OAuth client secret, read only by the API.                                      |
| `AUTH_TOTP_ENCRYPTION_KEY`   | Optional dedicated 32-byte key encoded as 43 base64url characters. Required to enroll/use TOTP. |

Keep the TOTP key stable while enrollments exist. It is independent of the session
secret; replacing it requires an explicit re-enrollment/key migration procedure.
Changing the session secret also changes challenge, backup-code and rate-limit HMAC
verifiers and invalidates existing sessions/proofs. Do not rotate either casually.

SMTP construction does not connect. The owning executable closes its transport
and database after draining HTTP work, then flushes telemetry. Missing mail
configuration never substitutes an in-memory production transport. Email-dependent
operations fail closed; public recovery responses intentionally hide delivery and
account-existence differences. Security changes report `notificationSent` when
notification delivery is attempted after the committed change.

Production cookies are secure, HttpOnly, host-only `__Host-visomi.sid`, with
`SameSite=Lax` and path `/`. Lax lets SSR read the existing session on top-level
GET navigations from other sites. API mutations require the configured origin
and a CSRF token matched against the session. Loopback HTTP uses `visomi.sid`.
Only configured proxy addresses may influence forwarded-protocol handling.

Google requires both OAuth values. Its exact redirect URI is
`<SITE_ORIGIN>/api/auth/google/callback`. The API stores a session-bound state,
nonce and S256 verifier, consumes the attempt before exchanging the code, and
discards the provider's tokens after verification. Pending account confirmation
and email verification stay in the server session. [Google web server OAuth configuration](https://developers.google.com/identity/protocols/oauth2/web-server)

### Web Push and payment reminders

The standalone API and gateway advertise payment reminders when both Web Push
keys are configured. Without keys, either server can start and owners can
still list and remove saved reminders. The worker uses the same key pair to
deliver reminders.

### Railway deployment

`.railway/railway.ts` declares PostgreSQL and Redis with their volumes, the gateway's
private database reference, public and former origins, ingress proxy allowlist
and pre-deploy migration command. `preserve()` retains the session secret and
the SMTP and Google settings already held by Railway. Redis provides the private
realtime transport; authentication sessions remain in PostgreSQL. Revalidate the proxy allowlist when ingress networking
changes; it is a deployment setting rather than a platform-wide guarantee.

Provision PostgreSQL in the same project and environment as `web-gateway` and
reference its private `DATABASE_URL`. Set `SITE_ORIGIN` to the shared public HTTPS origin and generate a
high-entropy `SESSION_SECRET` directly
through a secure variable workflow. Keep SMTP, Google and TOTP configuration
independent; do not enable optional providers to work around missing persistence.

The production image includes the existing SQL migrations and a separate command
that uses the installed Drizzle ORM migrator, without development dependencies:

```sh
node libs/backend/db/tools/migrate.mjs
```

The checked-in Railway profile and local `backend-db:db-migrate` target use
this entrypoint. It applies pending migrations and exits nonzero with a
controlled message on failure. Application imports and startup never migrate.
See the [configuration inventory](../../../docs/configuration.md) for secret
sources and rotation.

Before enabling the deployment, confirm any new database/storage charges and
verify the ingress proxy configuration. The checked-in Railway profile and
environment example select `AUTH_TRUST_PROXY=1-hop`: one sanitizing HTTP ingress,
no raw TCP exposure of the Node port, and only trusted private-network callers.
This mode trusts only the nearest forwarded address; it does not authenticate
private callers or validate an arbitrary client-supplied forwarded host/protocol.
Keep the boundary under review when networking changes. Verified comma-separated
proxy addresses/CIDRs remain supported; an unset/blank setting disables proxy
trust, and a bare numeric string is not the single-hop mode.

Deploy an image containing `proxyConfiguration` before changing an existing
service variable to `1-hop`. Older images parse the string as an address and
cannot start with it. Update the application image and configuration together;
do not independently activate this value on an incompatible release.

Do not infer a stable allowlist from one request or trust arbitrary forwarded
headers. Check `/api/auth/session` and
`/api/auth/providers` on the public origin, verify that the host-only secure cookie
persists across requests, and verify SSR session state. A successful health check
on `/api/` alone does not establish that authentication works.

Email verification, password second-factor email and recovery still require an
SMTP provider. Verify production delivery only with an authorized test recipient;
isolated SMTP fixtures do not demonstrate real delivery.

## Identity and authorization

Registration asks for email before creating the initial passkey or password.
A completed credential registration establishes an `unverified` session. It can
inspect its state, request verification, verify its email and log out, but cannot
enter protected account routes. Email verification enables a `full` session.
`SITE_ORIGIN` owns passkey signup, sign-in, step-up, enrollment, replacement,
and recovery. Its exact hostname is the WebAuthn RP ID. PostgreSQL
enforces one active credential per account. Attempts to add another return
`409 active_passkey_exists`. A duplicate WebAuthn credential ID returns
`400 passkey_invalid`.

`GET /auth/session` retains `authenticated`, `user` and `csrfToken`, and adds
`access`, `method` and `nextStep`. A non-anonymous session is not necessarily
fully authorized. Protected routes use the runtime's
`requireVerifiedSession` guard rather than relying on `isAuthenticated()` alone.
Passport rechecks the user's security version and current authentication method
against PostgreSQL on every request.

Passkeys are the primary method. Passwords are optional and use Argon2id, NFC
normalization and a 12–128 Unicode-character policy. Four concurrent derivations
per process bound memory usage; excess work receives a retryable 429. Password login always needs a
second step: email code, or TOTP/one-use backup when TOTP is active. Email cannot
bypass an active TOTP enrollment. TOTP secrets are authenticated-encrypted;
accepted time steps cannot be replayed, including across concurrent requests.
Ten high-entropy backup codes are displayed once; regeneration invalidates all
previous codes. TOTP and backups are not standalone primary login methods.

Passkey registration also retains the authenticator's AAGUID as nullable display
metadata. Management responses resolve it through a local provider-name catalog
and return only `providerName`, alongside the existing label, backup flags and
creation/last-use dates. The catalog is a frozen 2026-11-12 snapshot of
[community AAGUID names](https://github.com/passkeydeveloper/passkey-authenticator-aaguids),
upstream blob `e97ba94ce7f73faa58314110ce3314438bc355c0`. That source is deprecated;
unknown or zero AAGUIDs remain valid and use generic display labels. Updates are
deliberate local data changes; authentication never fetches metadata remotely.
Provider names are UX hints, not attestation or authorization evidence. They
describe the provider at registration, which may differ from a credential's
current location. See the [lookup guidance](https://github.com/passkeydeveloper/passkey-authenticator-aaguids/wiki/RP-Fallback).
No user-agent inference is used. Existing credentials without an AAGUID retain
their names and authentication behavior; the UI can still show their type and
dates. Custom labels remain independent of provider metadata. New registrations
and renames also record whether a label was explicitly chosen, including a custom
label that happens to be exactly `Passkey`; legacy records have an unknown label source.

Google tokens are verified by `google-auth-library`, including audience, issuer,
expiry and a session-bound nonce. A linked `(issuer, subject)` always determines
the identity, even when Google changes its email. Without an existing link, a
verified Nive account with the matching email must confirm with its existing
passkey or its password and configured second factor. Google connects and signs
in only after that confirmation. If both methods are unavailable, use account
recovery. Gmail and Workspace may establish email ownership directly. External
addresses also need our SMTP code before account confirmation. A previously unverified signup has
its planted credentials and sessions revoked before Google enables access.
A revoked Google identity requires explicit authenticated relinking; it cannot be
silently transferred to another user.

Security changes require authentication within five minutes. Management changes
retain the timestamp and factor evidence of the last authentication proof. Reauthenticate with
a passkey assertion, linked Google, or password plus the configured second factor.
Removing the last usable primary method is rejected transactionally. Password,
email and factor changes invalidate stale proofs and other sessions. Credential
revocation immediately invalidates sessions authenticated with that credential.

Password recovery proves the verified email and creates a restricted enrollment
session. When TOTP is active, also prove TOTP/a backup, or use an authenticated
primary method or approved device. Losing every factor, backup and authenticated
device does not permit email-only bypass of TOTP. Recovery does not decrypt data.
A replacement password must be proved with its second factor. Vault passkey
recovery uses its own restricted grant and requires proof with the candidate
passkey before activation. Completing recovery invalidates previous sessions
and pending permissions.

New-device requests are browser-bound and paired with a six-digit code. A different
full session reviews and approves with fresh authentication. Approval is one-use,
expires, and is rechecked against the approver's live session, method and security
version. It grants enrollment permission, never direct full access.

## HTTP contract

Paths below are relative to `/auth`; the gateway mounts the same API at `/api/auth`.
First fetch `/session`, retain its cookie and send its `csrfToken` as
`X-CSRF-Token`, together with the configured `Origin`, on every mutation. Replace
the CSRF token after session rotation. Responses disable caching. JSON is bounded
to 32 KiB and rejects unexpected fields.

| Method       | Path                                                                            | Input / result                                                                   |
| ------------ | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| GET          | `/session`, `/providers`                                                        | Session state / public provider capabilities.                                    |
| POST         | `/passkeys/combined/registration/options`                                       | `{email}` for anonymous signup.                                                  |
| POST         | `/passkeys/combined/registration/verify`                                        | `{challengeId,response,resume?}`; session plus email challenge when unverified.  |
| POST         | `/passkeys/combined/authentication/options`                                     | `{credentialId?}`; discoverable or session-constrained WebAuthn options.         |
| POST         | `/passkeys/combined/authentication/verify`                                      | `{challengeId,response}`; rotated session.                                       |
| GET          | `/methods`, `/passkeys/vault-credentials`                                       | Active account methods and owned WebAuthn credential IDs.                        |
| POST         | `/passkeys/combined/step-up/{options,verify}`                                   | Signed intent for recent account proof.                                          |
| POST         | `/passkeys/change/{start,registration/options,registration/verify}`             | Independent proof and first passkey for a verified account.                      |
| POST         | `/passkeys/change/replace/*`, `/passkeys/recovery/*`                            | Scoped replacement and passkey recovery.                                         |
| POST         | `/password/sign-up`                                                             | `{email,password}`; unverified session and email challenge.                      |
| POST         | `/password/sign-in`                                                             | `{email,password}`; pending `{flowId,factor,expiresAt}`.                         |
| POST         | `/password/verify`                                                              | `{flowId,factor:{kind,code}}`; full session after proof.                         |
| POST         | `/email/request`, `/email/verify`                                               | `{email?}` / `{flowId,code}`. Start or complete email verification.              |
| POST         | `/email/change/request`, `/email/change/verify`                                 | `{email}` / `{flowId,code}`. Notify the previous address.                        |
| POST         | `/challenges/resend`                                                            | `{flowId}`; replaces code without resetting attempt budget.                      |
| POST         | `/reauth/password/start`, `/reauth/password/complete`                           | `{password}` / `{flowId,factor:{kind,code}}`.                                    |
| POST         | `/password/add`, `/password/change`, `/password/remove`                         | `{password}` / `{password}` / `{}`.                                              |
| POST         | `/google/start`                                                                 | `{intent?: 'login' \| 'link' \| 'reauth'}`; public client ID and nonce.          |
| POST         | `/google/complete`, `/google/email/verify`                                      | `{flowId,idToken}` / `{flowId,code}` for external email.                         |
| POST         | `/google/account/password/{start,verify}`                                       | Confirm the matched account with its password and email or authenticator factor. |
| POST         | `/google/account/passkey/{start,complete}`                                      | Begin passkey confirmation and finish it in the originating auth session.        |
| POST         | `/google/account/vault/{options,verify}`                                        | Vault-only assertion options and short-lived proof.                              |
| POST         | `/google/account/cancel`                                                        | Cancel the originating session’s pending confirmation.                           |
| DELETE       | `/google/:id`                                                                   | Unlink owned provider identity.                                                  |
| POST         | `/totp/setup`, `/totp/confirm`                                                  | `{}` / `{enrollmentId,code}`; confirmation returns one-time backup codes.        |
| DELETE       | `/totp`                                                                         | Remove TOTP and invalidate backups.                                              |
| POST         | `/recovery-codes/regenerate`                                                    | `{}`; replace backup set.                                                        |
| POST         | `/password/reset/request`, `/password/reset/complete`                           | `{email}` / `{flowId,code,password,factor?}`; reset does not sign in.            |
| POST         | `/recovery/request`, `/recovery/verify`                                         | `{email}` / `{flowId,code,factor?}`; restricted session.                         |
| POST         | `/recovery/password`, `/recovery/password/complete`                             | `{password}` / `{flowId,password,factor}`; stage then prove replacement.         |
| POST         | `/device-approval/request`                                                      | `{email}`; `{requestId,userCode,expiresAt}`.                                     |
| POST         | `/device-approval/status`, `/device-approval/review`                            | `{requestId}`; requester / authenticated owner.                                  |
| POST         | `/device-approval/approve`, `/device-approval/deny`, `/device-approval/consume` | `{requestId,userCode}`.                                                          |
| POST         | `/device-approval/cancel`                                                       | `{requestId}` from the requester.                                                |
| GET / DELETE | `/sessions`, `/sessions/:id`                                                    | Minimal sessions with opaque public handles / revoke selected session.           |
| POST         | `/sessions/revoke-others`, `/logout`                                            | `{}`.                                                                            |

Factor kinds are `email`, `totp`, and `recovery_code`. Public session handles are
not SIDs and cannot be used as cookies. No IP address or user agent is retained as
session metadata. Password/Google removal may end the current session.

Vault unlock and passkey management are under `/vault/unlock-passkeys`
(`/api/vault/unlock-passkeys` in the gateway). The directory returns the owned
credential and public metadata. Rename and revoke use `/:id`. The independent
unlock assertion uses `/authentication/options` and `/authentication/verify`.

## Service composition

`createAuthentication()` creates a separate `injection-js` graph per runtime using
only the DI exports from `backend-shared`. PostgreSQL, the pool, optional SMTP and
`AUTH_CONFIG` are explicit value providers. Passwords, email identity, sessions,
method discovery, passkeys, flows, factors, Google, recovery and devices resolve dependencies with
`inject()` during construction, sharing instances only within that graph.
Controller classes resolve only their own dependencies from the same graph.
`SessionResponses` owns HTTP session establishment, CSRF rotation and logout
responses. Controllers retain no request state. Imports do not construct services
or open resources, and standalone/gateway application exports remain unchanged. Service tests use provider overrides instead of positional constructors.

## HTTP composition

`createAuthRouter()` installs the common security middleware and composes one
router per authentication capability. Each capability keeps route registration in
`router.ts`, an injectable controller class in `controller.ts`, business operations
in `service.ts`, and the shared routing/validation/documentation contract in
`contract.ts`. Routers receive their controller explicitly and pass arrays of contract/handler
objects to `routes.register()`, passing the controller once so the utility preserves
`this` for every method. Router construction has no process-wide state or
import-time resources.

| Directory        | Responsibility                                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth/password/` | Password registration, login, reauthentication, management and Argon2id.                                                                             |
| `auth/email/`    | Email normalization, verification and address changes.                                                                                               |
| `auth/passkeys/` | WebAuthn registration, login and credential management.                                                                                              |
| `auth/google/`   | Google verification, account linking and unlinking.                                                                                                  |
| `auth/totp/`     | Authenticator enrollment, replay protection, encrypted secrets and backup codes.                                                                     |
| `auth/recovery/` | Restricted recovery and replacement-method proofs.                                                                                                   |
| `auth/devices/`  | Pairing and approval from another authenticated session.                                                                                             |
| `auth/sessions/` | Current session, logout, session listing/revocation, HTTP session responses and the PostgreSQL session store.                                        |
| `auth/methods/`  | Overview of the account's usable authentication methods.                                                                                             |
| `auth/shared/`   | Configuration, principal/authorization invariants, proof lifecycle, HTTP parsing/session responses, request limits and common cryptographic helpers. |

Unit tests live beside the capability they verify. Cross-capability HTTP and
persistence scenarios stay in `tests/integration/`, with the existing E2E suites
covering standalone, inherited and compiled gateway hosting. The root `auth/`
contains only runtime and router composition and their tests.

SMTP, typed message content, rendering and MJML resources remain in
`backend-shared`. Auth's shared notification adapter chooses a security notice and
reports delivery success without owning the transport or duplicating mail content.

## Authentication and authorization middleware

The authentication runtime exposes reusable Express middleware for individual
routes or whole routers:

- `auth.anonymous` allows only requests without an identity. Unverified and
  restricted identities are still signed in and are rejected.
- `identified` is the internal identity-only guard for email verification and
  restricted enrollment. It validates the principal without granting full access.
- `auth.authenticated()` requires a valid, full, email-verified principal. It also
  accepts an array of required permission names or a synchronous/asynchronous
  requirement predicate.
- `auth.authorized(requirements)` checks additional requirements after a router's
  global authentication guard. It retains a cheap full-principal prerequisite so
  missing/misordered guards fail closed, without repeating Passport deserialization
  or the database session load.

```ts
router.use(auth.authenticated());
routes.register(
  router,
  [
    {
      contract: documentContracts.read,
      handler: controller.read,
      beforeValidation: [auth.authorized(['documents.read'])],
    },
  ],
  controller,
);

anonymousRouter.use(auth.anonymous);
// On a mixed router: beforeValidation: [auth.anonymous] or [auth.authenticated(...)].
```

The executable can supply `createAuthentication({ ...resources, authorize })`.
`authorize(permission, { principal, request })` returns a boolean or promise for
one permission in the current context. This is the integration point for ABAC;
no roles, policy tables, policy engine or permission claims in serialized sessions
are introduced. Every permission in an array must yield exactly `true`. Without
a policy, nonempty permission arrays are denied. Decisions run again on each
request, so policy changes are not hidden by session-level permission caching.

A route can instead use a predicate:
`auth.authenticated(({ principal, request }) => accessPolicy.allows(principal, request))`
or `auth.authorized(...)` after a global guard. Predicates also require exactly
`true`; exceptions become a controlled authorization error. Explicit public
`HttpError` decisions retain their status/code. Arbitrary errors are sanitized as
`503 authorization_unavailable`.

Mount the owning runtime's session/Passport middleware first, including with
inherited composition. Controllers behind identity/full-session guards use the native Passport request
refinement through `IdentifiedRequest` and read `request.user` directly. All route
authentication checks live in middleware, rather than being repeated in controllers.
Guards run before contract parsing, so predicates/policies
must treat raw request values as untrusted and load authoritative resource
attributes on the server. Domain services keep their transactional identity,
method, proof and revocation checks; middleware is not a replacement for those
invariants at mutation time. No policy or customer attributes enter telemetry.

## Validated contracts and OpenAPI

Zod `4.6.6` and `zod-openapi` `6.0.2` are pinned dependencies. Each operation's
contract defines its method, path, request schema, documented responses and
security requirements. `routes.register()` uses each contract's method/path and parses
one Zod object containing the configured `body`, `params`, `query` and `headers`.
Each contract exports a named input type inferred from the schema's parsed output.
The controller imports that type and receives `result.data`:

```ts
// devices/contract.ts
export type RequestApprovalInput = z.output<typeof devicesContracts.requestApproval.request>;

// devices/controller.ts
import type { RequestApprovalInput } from './contract';

async requestApproval(
  request: Request,
  response: Response,
  input: RequestApprovalInput,
) {
  const pending = await this.devices.request(request.sessionID, input.body.email);
  response.status(201).json(pending);
}
```

Input and output may differ after normalization or coercion: use `z.input` for
unparsed contract input and `z.output` to define the exported controller input types. No cast, request-wide
validated-data bag or second parse is needed. Request bodies remain strict at
operation boundaries; parsed parameters/query/header values are passed separately
without mutating Express's query getter. Domain authorization, proof lifetimes,
password policy and cryptographic verification remain enforced by the services.
WebAuthn requests allowlist signed credential fields. Strict schemas reject
client extension results and unknown fields. SimpleWebAuthn verifies signatures
and claims.

The shared adapter maps only explicitly allowlisted validation codes to public
HTTP errors. It never returns or logs raw Zod issues, paths or input values.
Origin/CSRF checks and shared request limits run before operation validation;
route guards preserve anonymous and passkey authorization boundaries.

`GET /openapi.json` is available without database, SMTP or Google configuration.
Composed API instances can set an OpenAPI server base while keeping the same
operation paths. The document includes
cookie/CSRF schemes, provider capabilities, account access levels, payloads,
responses, proof restrictions and controlled errors. Document composition is
local to each application instance and does not inspect Express internals or
maintain a global mutable route registry. A documentation UI is not installed.

## Persistence and builds

`backend-db` owns `authSchema` and the single migration history. Each owner
creates its own pool; imports never run migrations. Authentication and mutations
serialize on user/session/proof rows. Email and provider-subject claims also use
transaction advisory locks to prevent duplicate identities during concurrent
unification. Challenges and grants are scoped to a purpose, browser session and
security version. Six-digit codes expire in ten minutes, allow five attempts and
have a sixty-second resend cooldown, including replacement requests through the
email verification/change routes. Replacements retain the original attempt budget
and expiry; failed SMTP delivery permits immediate retry. Shared PostgreSQL limits supplement those
budgets. WebAuthn ceremonies expire after three minutes. Sessions have an absolute
30-day lifetime from creation and do not roll forward with activity. Revoked SID
tombstones remain immutable and are not pruned.

The auth router uses `express-rate-limit` with an injected PostgreSQL store for
60 requests per exact address per minute. The vault router gives each verified
account two 60-per-minute budgets across all its connections, one for activity
reads and one for other vault requests. Vault requests rejected by the session,
CSRF or same-origin guard use a separate 60-per-minute exact-address budget.
The auth and vault routers share the 1,000-per-minute
global ceiling. Account IDs and addresses are HMACed before reaching storage
using separate inputs for each budget. Expiration resets counters during an atomic
upsert; no memory store, maintenance timer or database connection is created by
the middleware. Storage failures stop the request. Rate-limit diagnostics are
discarded because they can include client/database values; controlled failures
continue through the owning HTTP error boundary. The dependency is pinned to
`8.5.2`, whose request path has no environment-enabled debug output.

```sh
pnpm nx run backend-db:db-generate -- --name describe-schema-change
pnpm nx run backend-shared:emails-build
pnpm nx run backend-shared:emails-check
```

With the [local Compose settings](../../../docs/development.md#container-database-initialization)
in place, migrate the checkout's PostgreSQL service:

```sh
pnpm dev:compose up -d postgres
pnpm dev:compose build database-init
APP_DATABASE_URL= pnpm dev:compose run --rm database-init
```

For host migration, set `MIGRATION_DATABASE_URL` to the intended database and
run the [host migration command](../../../docs/development.md#database-migrations).
It requires that URL and disables dotenv loading with `NX_LOAD_DOT_ENV_FILES=false`.
The tests supply their own isolated database configuration.

`backend-shared` owns the SMTP adapter, authentication email content, MJML
templates, rendering and generation tooling. Auth selects typed message purposes
and translates delivery failures into controlled HTTP responses. MJML is a
development-only dependency. Its strict compiler embeds HTML in generated
TypeScript; runtime rendering escapes values and adds a plain-text alternative.
Templates contain no tracking pixels or remote fonts. Regenerate resources after
editing templates. The API build depends on the library's generation target.

Managed mode installs session and Passport middleware in the API. Inherited mode
installs the same runtime once on the real parent, before mounting the API, with
`authMode`, `helmetMode` and `errorMode` set to `inherited`. The runtime is exported
from compiled `app.js`. The gateway never imports API TypeScript or `main.js`.
Generated runtime manifests include external dependencies; retain complete output
directories and chunks when deploying the CommonJS API beside the ESM gateway.

## Verification and privacy

```sh
pnpm nx run-many -t lint typecheck typecheck-tests -p web-api web-gateway backend-db backend-shared dev-testing
pnpm nx run-many -t test -p web-api web-gateway backend-db backend-shared dev-testing
pnpm nx run-many -t build e2e -p web-api web-gateway
```

Integration uses isolated Compose PostgreSQL, a synthetic mail transport, real Argon2id,
real ES256 assertions and Google tokens signed with synthetic RSA keys. Only the
Google certificate retrieval boundary is replaced; token verification is real.
Container E2E uses a test-only loopback SMTP mailbox loaded by its preload; it is
absent from production startup. All identities, messages and credentials are
synthetic. These checks are not physical-authenticator or email-client certification.

The shared observability path remains the only operational telemetry. It excludes
bodies, email addresses, customer identifiers, credential material, codes, tokens,
SIDs, database values, raw errors and SMTP protocol traffic. The test mailbox is
stored separately from telemetry and must never receive production data.
