# Angular web applications

| Project     | Host               | Routes                                                                                                                                                                                |
| ----------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web-auth`  | `auth.gonive.com`  | Localized sign-in, registration, verification, password reset, Google account confirmation and linking, passkey enrollment, reauthentication, recovery, and device approval requests. |
| `web-app`   | `app.gonive.com`   | Localized account, security, device review, and the operations dashboard.                                                                                                             |
| `web-vault` | `vault.gonive.com` | Localized Vault and private financial pages.                                                                                                                                          |

When someone first signs in with Google and the email already belongs to a
verified Nive account, the auth app asks them to confirm with their existing
passkey or password. Passkey confirmation runs on the Vault host and returns to
the same auth tab. After connecting Google, they can sign in directly with it.

The gateway handles cross-host handoff documents and redirects on their existing hosts.
It loads the compiled auth, app, and vault SSR modules from
`dist/apps/web/auth`, `dist/apps/web/app`, and `dist/apps/web/vault`.

`web-app` owns `apps/web/app/src`. The nested `auth/` and `vault/` directories
are separate Nx projects with their own sources and targets. Browser tests live
in `apps/web/app-e2e` as `web-app-e2e`.

The apps use Angular 22.2 standalone, zoneless rendering with SSR, hydration,
native compile-time localization and cookie-backed authentication through the
Express gateway. The gateway serves the compiled applications at `/en/` and
`/es/`. The root directs the current session to sign-in, email verification,
restricted recovery enrollment or the account page.

## Run and verify

Run from the workspace root:

```sh
pnpm nx serve web-auth
pnpm nx serve web-app --configuration=development-es
pnpm nx run-many -t build,test -p web-auth,web-app
pnpm nx run web-auth:preview
pnpm nx run web-app:preview
pnpm nx run-many -t extract-i18n -p web-auth,web-app,web-vault
pnpm nx e2e web-app-e2e
pnpm nx e2e web-app-e2e --configuration=auth
```

Use the gateway to exercise flows that cross hosts or depend on the auth runtime.

Authentication E2E uses a dedicated configuration, an isolated PostgreSQL database,
a synthetic SMTP mailbox, the compiled gateway, and Chromium/Firefox/WebKit. Its
resources belong to the test run and are closed on termination. It never reads a
developer database URL. Tests use rootless Podman Compose locally and run at
`auth.nive.localhost`, `app.nive.localhost`, and `vault.nive.localhost` with RP ID `nive.localhost`.
Chromium uses a virtual authenticator. Physical passkeys and actual Google
accounts require separate manual validation.

## Platform observability

The auth and app entrypoints merge their route configuration with providers
from `libs/web/frontend/angular`. The browser configuration registers `BrowserErrors` as `ErrorHandler`
and Angular's global browser error listeners. It writes a fixed diagnostic to the
local console. The public Astro site owns browser consent, capture, and manual
reporting.

The SSR configuration registers `ServerErrors` as `ErrorHandler`. It emits only the
fixed `app.render_failed` event without inspecting or serializing exceptions, in
both development and production. Its HTTP pipeline retains the auth interceptor
without browser telemetry. Platform selection happens through DI configuration.

## Authentication composition

Services stay with their owning capability and use explicit lifetimes:

| Responsibility                   | Location                    | Scope                                        |
| -------------------------------- | --------------------------- | -------------------------------------------- |
| Route activity and heading focus | `shared/navigation.ts`      | Application; runs after browser rendering    |
| Theme                            | `ui/theme/theme.ts`         | Application                                  |
| Session                          | `auth/session/`             | Browser application or individual SSR render |
| Auth return navigation           | `auth/shared/navigation.ts` | Application                                  |
| Pending challenge journey        | `auth/shared/journey.ts`    | Access layout and its child pages            |
| Action progress and feedback     | `auth/shared/action.ts`     | Individual screen or control                 |
| Capability HTTP clients          | Their `auth/` capability    | Owning screen or control                     |

`Action` uses `@Service({ autoProvided: false })`; each consumer declares its own
provider and injects it. Nested controls, such as resend and backup-code actions,
own separate instances. Busy state, pending action names, errors and notices are
private writable signals exposed as read-only signals. The service owns state
changes, duplicate-action guards and completion/error handling; callers use its
methods instead of writing signals. `Journey` and auth notification state follow
the same read-only boundary. Native form models and presentation-only state stay
with their consuming views.

`Navigation` exposes a read-only `loading` signal derived from Angular Router's
current navigation. The root composes `PageLoader` as a thin, indeterminate bar at
the top of the viewport while guards, resolvers or lazy pages are pending. Router
completion, cancellation, errors and skipped navigations clear it automatically.
The service exposes a computed `headingFocus` request, derived from completed
page paths through `toSignal()`. Each page marks its owning `h1` with
`appNavigationHeading`; the directive binds focus attributes and applies the
necessary native focus call after rendering. Initial navigation and fragment-only
changes retain their existing focus. RxJS retains adjacent completed paths before
signal updates can be coalesced.
The loader announces page loading in the current language, respects reduced
motion and preserves identical initial SSR/hydration markup.

Effects and render hooks are named readonly properties, ordered after methods by
ESLint. Computed values derive state and bindings without side effects. Element
attributes belong to templates or directive host bindings, and view queries or
host references identify owned elements. Native focus, dialog methods, QR canvas
drawing and the fixed-URL Google SDK loader remain explicit browser integrations.
The theme uses Angular host bindings on `app-root`; CSS propagates the document
surface and color scheme. Backup-code downloads use a template-owned anchor and
revocable browser Blob URLs.

The root owns the router outlet and global infrastructure. `AuthLayout` supplies
the centered access composition. The account layout uses the shared Angular controls and the vault layout composes the shared `AppShell`. Guards enforce the session access level independently of the chosen
visual layout. Backend authorization remains authoritative.

The `auth/` domain groups session, passkeys, password, email, Google, TOTP, recovery
and device approval capabilities. Views use Signal Forms and native controls with
the existing UI adapters. Auth components keep templates in adjacent `.html` files;
the Nx and Angular component generators default to external HTML and CSS. Shared
visual recipes stay in the UI library. Access and fallback pages share its Card
surface; forms, methods and return navigation use explicit vertical gaps. Inline
security confirmations retain their disclosure trigger and return focus to it on
cancellation. The current language is marked as text; the alternate language uses
a native link with a comfortable touch target. Form submissions use Signal Forms' `onInvalid`
and bound-control focus; feedback owns its alert focus after rendering. Browser SDK
and QR work use view queries and lifecycle cleanup. Page-scoped HTTP clients cancel
work when their view is destroyed. A scoped journey retains only pending challenge metadata between auth
pages; it is destroyed when leaving the access layout. Passwords and codes are
not stored in URLs, browser storage or transferred SSR state.

`Session` is the shared contract consumed by pages, guards and capability services.
The browser configuration provides `BrowserSession`; the server configuration
overrides it with `ServerSession`, both through `useExisting` aliases. Common
derived access signals stay on the contract without platform checks. This follows
[Angular's platform-specific provider pattern](https://angular.dev/best-practices/performance/ssr#providing-platform-specific-implementations).

`BrowserSession` shares reads, rejects responses older than a later session transition,
retains rotated CSRF tokens in memory and revalidates on focus. Cross-tab messages
contain only a fixed invalidation signal. Temporary failures lock private content
without asserting that the server has revoked the identity.

`ServerSession` reads only the current `REQUEST_CONTEXT`, with no HTTP or browser
dependencies. Its render state is isolated per injector, and browser mutations are
rejected. It transfers an allowlisted public snapshot; the browser consumes and
removes that initial state before obtaining a CSRF token through the API.

The owning auth runtime creates a public snapshot for each render request. The
host passes it through Angular's request context; hydration reuses the same initial
view. No SID, CSRF token, proof or permission grant enters that snapshot. HTTP auth
responses are excluded from the hydration transfer cache, and documents remain
`no-store`. All mutations obtain a CSRF token through `/api/auth/session` and send
it only to the same-origin API. Sensitive mutations are never retried automatically.

## Routes and recovery behavior

- `auth/sign-in` and `auth/sign-up` redirect anonymous sessions to `passkey/sign-in`
  and `passkey/sign-up` on the vault origin, preserving an allowed return target.
- `auth/sign-in/other` and `auth/sign-up/other` offer Google on the auth origin when
  enabled. `auth/sign-in/password` leads to the mandatory second factor at
  `auth/sign-in/verify`. Password registration starts at `auth/sign-up/password`.
- `auth/verify-email` verifies email on the auth origin, including for older
  identities without an email. Passkey registration verifies email on the vault origin.
- `auth/forgot-password`, `auth/reset-password`: uniform reset request and completion
  without automatically signing in.
- `auth/google/verify-email`, `auth/reauthenticate`: provider verification and recent
  proof before sensitive changes. Google reauthentication also accepts an email
  challenge, verifies it on the same page and returns to the requested task.
- `auth/recovery`, `auth/recovery/verify`, `auth/recovery/enroll`: recovery proof and
  restricted replacement enrollment. A replacement passkey must authenticate;
  a replacement password must prove its required second factor. Enrollment codes
  cannot use generic resend; restarting password preparation requests a new code
  without losing a valid restricted session and clears the previous password.
- `auth/device-approval`: browser-bound pairing request. `security/devices/review`
  lets a different full session approve or deny it with recent authentication.
  Approval grants enrollment, not application access. Pairing codes stay out of links.
  Changing the review request within the same route clears the pairing field and
  cancels the previous request; obsolete results cannot update the next review.
  Cancelling or restarting a requesting device also aborts its pending status
  query, so a late result cannot block polling the replacement request.
- The app host serves `account`, `security` and its capability pages for verified
  email, passkeys, password, Google linking, authenticator, backup codes, and
  session revocation. The vault host serves `home`.

Pending challenge metadata remains in memory. Reloading a password factor, Google
verification, reset or recovery proof requires restarting that step. A valid
unverified or restricted server session is still restored and directed to its
permitted task. Switching language uses a stable route and does not carry proofs.

Password management keeps a submitted password only in its owning component while
an in-place identity check is pending. Successful proof completes that requested
save automatically. Cancellation, departure, a changed account or session
invalidation clears the draft; it never enters URLs or browser storage. Other
security pages continue using the routed reauthentication flow and review step.

TOTP QR codes are generated locally in a lazily loaded module. The manual key is
also available. Backup codes are displayed only immediately after creation and
can be copied or downloaded explicitly. They are cleared on departure; a reload
requires generating a replacement set. The client never sends QR content to an
external service.

The gateway opens the official Google button on a dedicated page on the auth
origin. The vault exchanges a one-time handoff code for its own session after a
full navigation. Vault documents use a CSP with local scripts and nonce-authorized
styles, and browser capture is disabled. See [browser origins](../../../docs/vault.md#browser-origins).

## Localization and validation limits

Each app extracts English messages into its own `src/locales/messages.xlf` and
keeps its Spanish translations in `src/locales/messages.es.xlf`. Missing production translations fail the build.
New passwords follow the backend's 12–128 Unicode-character policy after NFC
normalization; login does not impose the new-password policy.

Automated tests cover native forms, keyboard behavior, screenshots, real SSR,
virtual passkeys, TOTP and backup codes, recovery and two-browser approval. The
CI browser job runs public sign-in pages and the `auth` configuration whenever
`web-app-e2e` is affected, installing Chromium, Firefox and WebKit. The auth step
fails if a test needs a retry, so an intermittent failure cannot produce a green check. The
presentation cases exercise both themes at 320, 390 and 1280 CSS pixels, including
Spanish password controls, code/resend spacing, security actions and confirmations
above the mobile navigation. They do
not establish screen-reader conformance or replace manual checks of real password
managers, mobile keyboards, physical authenticators and Google provider behavior.
See [Web foundations](../../../docs/web-foundations.md) for the shared UI contract.

## Vault

The authenticated Vault at `/{en,es}/vault` starts setup only
when the visitor chooses **Set up my vault**. It asks the browser for an existing
passkey for the current site and checks the credential's actual PRF result.
Finishing setup verifies that same credential against the vault binding. If the
browser needs fresh activation after the picker, **Verify passkey** continues
setup with a new tap. Both requests are local vault ceremonies.

The page offers **Use a local PIN** after a confirmed lack of PRF support.
An interrupted request or a browser error leaves setup retryable. Browsers can
report both dismissal and a missing credential as `NotAllowedError`, so that
response does not establish that PRF is unavailable. Vault setup uses the
existing credential without registering a new entry in the sign-in picker.

The synthetic note is encrypted on first open and stays in the account-scoped
example database in this browser. Reloading requires local unlock. The example
opens existing PIN vaults with their original binding and ciphertext. After
unlocking with the PIN, **Add passkey** runs a separate local PRF ceremony. A
successful addition leaves the vault open and the original PIN usable. The next
unlock offers the passkey and an explicit choice to use the PIN.

The browser SDK reuses its current authenticated wrapping format. It unwraps
the exact PIN envelope authenticated by the open session, wraps the same data
key for the verified passkey and clears the transient bytes. Both wrappers bind
to the same owner, device, origin, key scope and generation. The alternate entry
is stored under a reserved ID in the example database's existing `units` store.
The version-one `keys` row and data ciphertext retain their format and contents.
Both methods reserve encryption from the same `keys` row. Legacy clients can
still open the original PIN wrapper and use the same budget.

An enrollment transaction checks that the original wrapper is still current and
that the alternate entry is empty. A lock, logout or cancellation can abort
the transaction before commit. A lock after commit clears the session while
retaining the completed enrollment. The reserved entry stays in the isolated
example database. Deleting the local key through the SDK removes both wrappers
in one transaction. Account authentication and vault sync, recovery and device
approval use their existing paths.

The `vault-demo.auth.spec.ts` suite covers the setup gesture, opt-in fallback,
wrong PIN, local unlock by either method, and logout during enrollment. The SDK
checks in `tests/pin.spec.ts` compare both unwrapped keys and stored ciphertext,
track the shared budget and exercise rollback and concurrent enrollment.
Chromium uses a native virtual authenticator for PRF and no-PRF assertions.
WebKit exercises simulated WebAuthn responses with browser-native Web Crypto and
IndexedDB. Physical iPhone Safari and passkey-provider behavior still require
device verification.
