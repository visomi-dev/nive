# Visomi Stack UI review follow-up

The before captures use main at `cbcc8717e91f7706fe741a6fc48012623e9aa658`. Each browser fixture uses an isolated local gateway and synthetic data. The mobile and shorter keyboard viewport captures use emulation.

## upstream review Browser privacy

On desktop the compact card sits at the lower left, above the app’s account trigger and footer when present. It gives way while a separate control has visible keyboard focus and returns when its own controls receive focus. On narrow, short, and touch viewports it appears after the page content in the normal scroll order with safe-area spacing. Both buttons use Stack's secondary treatment and equal dimensions. A dedicated link below the buttons opens the localized public purpose and settings page, which also remains available from Privacy.

| Surface | Desktop, EN, light, before → after | Mobile, es-MX, dark, before → after → card in view |
| ------- | ---------------------------------- | -------------------------------------------------- |

Astro and Angular share the existing origin-local browser decision. Tests accept from each surface while both tabs are already open, reject from the other tab, cross the website/app boundary without another prompt, and reload after revocation. The website-to-app journey reproduced stale status text in an already-open Angular notice. The Angular notice now reads the effective choice on the same storage notification as the reporter. The production report of a second prompt remains unverified.

The network records include the approved endpoint paths, body fields, and response codes. Pending errors stay local until explicitly reported. Both directions delivered new opted-in errors and performance measurements. After revocation the sole telemetry delivery was the one explicitly selected manual report, accepted with 202. Separate browser-signal cases exercise GPC and DNT with a saved grant. Preferences remain scoped to the browser profile and origin.

## upstream review Six-digit account and new-device checks

The account-email and new-device email-code forms submit when the native six-digit input becomes complete. Typing, formatted paste, and synthetic autofill replacement use the same input. The length remains in the accessible description. A visible live status accompanies verification, and the existing error alert receives focus on failure. A new entry is required for another request. The password challenge keeps its Start again destination as a text link. Authenticator and backup codes, recovery, confirmation flows, and vault PINs keep their existing submission behavior. The browser coverage simulates the autofill event that populates the native field. System autofill on a physical device remains unverified. [Browser form reference](https://web.dev/articles/sms-otp-form)

## Historical review of the authenticated shell and sample dashboard

The inset panel keeps the toolbar and footer outside the content scroll area. Workspace can expand and collapse in the desktop sidebar. Compact mode keeps route icons, accessible names, and active styling. The account trigger opens a native popover with identity, Account, Security, an expandable group of existing security destinations, and the separated Sign out action. The mobile drawer has the same account destinations. Its account disclosure opts into a subtle Stack surface without a perimeter border or shadow. The native summary still toggles by keyboard and keeps its focus-visible outline. The desktop account trigger uses its raised floating popover. One brand link leads Home in each visible navigation surface.

The Home example uses fixed synthetic check counts. The 7- and 14-day controls update the summary cards, line chart, text summary, and table together. The visit analytics contract and its private summary have their existing authorization boundary. [Visit analytics](../visit-analytics.md)

Composition follows [sidebar-08](https://ui.shadcn.com/view/new-york-v4/sidebar-08). Interaction references were [sidebar-07](https://ui.shadcn.com/view/new-york-v4/sidebar-07), [sidebar-05 and sidebar-06](https://ui.shadcn.com/blocks/sidebar#sidebar-05), and [dashboard-01](https://ui.shadcn.com/view/new-york-v4/dashboard-01). The available `.legacy/the previous Nive design` sources included `apps/web/app/src/app/shared/layout/layout.html`, `apps/web/app/src/app/shared/layout/sidebar-menu/sidebar-menu.html`, and `apps/web/app/src/app/shared/layout/sidebar-menu/sidebar-menu.ts`. The same sidebar menu paths were present under `.legacy/visomi-stack-v0`. They provided a reference for the compact-width transition, preserved labels, and separate mobile drawer interaction.

### Stack design-system mapping

upstream review uses shadcn’s dashboard hierarchy as a composition reference. The visual recipes come from Stack.

| Area               | Shared path                                                                                                                                                                                                                                                                                                                                      | Local composition                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Summary and status | `Card` supplies surfaces. `Badge` supplies the existing success and neutral tones. `Heading`, `Text`, and `Table` cover the surrounding content and daily totals. Compact tables tighten cell spacing on narrow screens.                                                                                                                         | Home owns the grid, numeric hierarchy, synthetic values, headings, and table columns.                                                    |
| Range controls     | The existing secondary `Button` recipe styles native `aria-pressed` in both themes and keeps the shared focus ring and target size.                                                                                                                                                                                                              | Home owns the labels, selected period, and updates to its cards, summary, series, and table.                                             |
| Chart              | The framework-independent `lineChart` recipe owns plot bounds, grid, scale, and light/dark strokes. The Angular `LineChart` composes the existing subtle `Card` and muted `Text` for the date ticks.                                                                                                                                             | The caller supplies numeric values, tick labels, and IDs for the accessible name and summary. Home supplies the accompanying data table. |
| Shell              | `AppShell`, `Sidebar`, `Topbar`, and `NavItem` own the inset panel, compact sizing, reduced motion, focus, and visually hidden compact labels. The real route links use the existing `aria-current` styling. `Avatar`, `Button`, `Card`, and the existing `Disclosure` and `Dialog` primitives handle account presentation and mobile dismissal. | The authenticated layout owns route groups, profile actions, icons, and native submenu and popover placement.                            |

The chart and shell screenshots exercise the shared recipes in light and dark themes. Browser checks cover keyboard focus, pressed range controls, the changing series and accessible summary, table rows, compact labels, and native menu dismissal.

## upstream review Vault and second-device enrollment

The example centers the controls in a constrained card. The six equal cells fill the card's content width. A fixed synthetic note and the PIN setup stay in the local browser's isolated example database. New setup uses the example's explicit PIN action. The unavailable-passkey wording appears only on a negative capability result. Stored bindings keep their own method, and cancellation retains its existing message and behavior.

### Same encrypted scope and independent device unlock

upstream review in
[PR #34](https://github.com/visomi-dev/visomi-stack/pull/34) calls for access to
one encrypted scope from two explicitly paired devices. Each device uses its
own enrolled method. A valid vault PRF ceremony uses the credential's actual PRF
result and current vault binding. A client or credential with confirmed lack of
PRF support can offer explicit local PIN setup for new custody. An existing
PIN binding remains usable when capabilities change. Cancellation and ceremony
errors keep PIN setup closed. The account login ceremony and the vault ceremony
remain distinct. [WebAuthn PRF extension](https://www.w3.org/TR/webauthn-3/#prf-extension) ·
[upstream review PIN contract](../architecture/contracts/offline-pin.md)

The vault now distinguishes cancellation and unexpected WebAuthn errors from
confirmed unavailability. PRF unlock checks the credential, challenge, origin,
RP ID and verification flags before classifying an absent PRF result. A malformed
output fails closed. This uses the existing local wrappers, keys, and account
authorization. The existing `DeviceCustody.open` and `WebCryptoDevices.accept`
still require an independently verified signing pin and the current signed
delivery. [Authority and synchronization contract](../architecture/contracts/persistence-keys-sync.md)

#### Synthetic verification

The [browser integration](../../apps/web/api/tests/integration/vault-browser.integration.spec.ts)
uses independently authenticated Chromium contexts with separate IndexedDB and
virtual authenticators. It exercises PRF on desktop- and mobile-sized profiles and
confirmed unsupported PRF on both viewport sizes. The PRF profiles abort one
creation attempt and then retry PRF. The PIN profile writes a record before
approval. After pairing, the PRF profile opens and edits that same record and the
PIN profile reads the update. Each profile closes custody and reopens it with its
own method. A wrong PIN keeps the vault locked. The PRF profile has no local PIN
provider. The existing cross-account case still covers a stale write,
encrypted outbox, and SQL restore rollback.

The test runner conveys independently computed fingerprints between the profiles.
A wrong recipient fingerprint leaves the delivery absent. A wrong approver
fingerprint prevents local key installation. The recipient checks the matching
signer and signed witness and sets the replica's minimum roster epoch from that
approval. The suite also checks scope authority, generation and roster floors,
historical replay, rotation, retention and ciphertext-only storage. Virtual
authenticators and viewport variation exercise the protocol. Physical iPhone
PRF remains unverified.

The uncached Nx run passed 77 vault library tests, 357 API tests at the
configured 100% coverage, 227 Angular tests, and 16 shared UI tests. The
22 focused Playwright cases for the capability and drawer changes passed across the configured Chromium, Firefox,
and WebKit projects. They included both email OTP flows, Chromium's virtual
account passkey, local PIN reopen, the isolated Vault, and the mobile
account disclosure. The disclosure checks covered opening, closing, full
drawer width, keyboard focus, both themes, and the desktop popover's raised
surface.

#### Development and test Security reference

The default gateway and standalone API have no product policy that mounts an
encrypted-sync scope. Both obtain persistence solely from the existing opt-in
development or test example selector. The only concrete synchronized
`private-resources` manifest is the synthetic fixture. Its app route requires
that exact manifest and the profile selector rejects production use. The
production-capable Vault has its own isolated browser-local database.
[Gateway composition](../../apps/web/gateway/src/main.ts) ·
[Standalone API composition](../../apps/web/api/src/main.ts) ·
[API mounting](../../apps/web/api/src/app.ts) ·
[Profile guard](../../libs/shared/db/src/lib/example.ts) ·
[Product persistence contract](../persistence.md)

Open the existing synthetic private resource, unlock it on the approving
device, and select **Vault devices** to open the scoped **Security** action.
Open the same Security address on the other signed-in device. It creates a
public request for the selected scope with its own local binding. On the
approving device, paste the request and enter the fingerprint displayed
directly on the new device. The new device enters the fingerprint displayed
directly on the approving device. This checks the candidate signer before the
existing signed delivery is opened. The API receives public enrollment metadata
and wrapped key material. Unlock secrets stay on each device. The recipient stores the verified generation and roster floor and wraps
the received data key with its own local method.

The action renders only for an explicit workspace target after the authenticated
API confirms the exact synthetic policy for the current origin. It uses the
existing Security route and profile guard. The development reference accepts
the initial generation and fails closed if the scope needs historical grants or
rotation handling. Requests are kept in the current page until pairing finishes.
The browser-local Vault and the Account/Sessions approval keep their
separate roles. The default production composition has no supported scope for
this feature. [Account approval contract](../../apps/web/api/src/auth/devices/contract.ts) ·
upstream review custody ·
upstream review lifecycle ·
upstream review product composition

The [rendered browser journey at the historical revision](https://github.com/visomi-dev/nive/blob/98bdd7bff6f7b54f6fea805b51d7bde24884a79a/apps/web/app-e2e/auth/persistence.auth.spec.ts)
uses the actual authenticated app in independent Chromium profiles. It covers
email OTP sign-in, PIN initialization on the first device, an emulated PRF
credential and simulated cancellation on the second, rejection of each
mismatched fingerprint, and the absence of the action when the policy endpoint
is missing. The two profiles open and update the same pre-existing synthetic
record, synchronize it, and reopen it with their own methods after lock.
The test checks that private record text and local unlock values stay out of
persistence request bodies. It also verifies the localized Spanish action. The
reference run passed all 25 targeted browser cases and all 227 Angular tests.
Extraction and the EN and es-MX catalogs had 357 matching message IDs.

The protocol fixture prebuilds its browser entry with the workspace's Vite
version and serves the bundle over the same loopback origin as the test API.
This removes on-demand module transformation from Chromium startup after two
CI attempts timed out there. The existing test deadlines, assertions and
coverage gates still apply. [Vite build API](https://vite.dev/config/build-options#build-write)
