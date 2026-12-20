# Web foundations

## Shared design contract

`styles.base.css` at the workspace root is the shared Tailwind v4 entry point.
It imports self-hosted Latin fonts: Inter for body text, Manrope for headings,
and JetBrains Mono for technical details. It customizes typography and defines the shared `ui-focus-ring` accessibility utility.
Radii, shadows, spacing and content widths use Tailwind's standard scales.
Surfaces, touch targets and text rhythm are composed with Tailwind classes in
templates; visual component recipes belong to the UI library. The body canvas,
text colors and minimum viewport height belong to Angular's `src/index.html` and
Astro's `src/layouts/base.astro`, expressed with Tailwind utilities.

Use Tailwind's standard zinc surfaces, blue actions and green/red/amber status
colors. Status meanings also need visible labels. Component classes can use
`font-sans`, `font-heading`, `font-mono`, `rounded-lg` and `rounded-xl`.
Keep the standard spacing scale. No Nive palettes, compatibility aliases or
application-specific validation rules are included.

The Angular and Astro style entry points import this base and explicitly scan
their own source files and the shared UI library. Tailwind automatic scanning is disabled at the
shared entry point so unrelated applications and backend code do not influence
bundles. The shared UI source path is explicitly included in both entry points.
Astro Nx commands explicitly disable CLI telemetry. Its development target stays
in the foreground so Nx owns its lifetime. Angular uses the root PostCSS configuration. Astro uses the Tailwind Vite plugin
and disables PostCSS plugin discovery to avoid processing Tailwind twice.
Prettier reads the same stylesheet for custom utility ordering.

Both builds hash the shared stylesheet, TypeScript theme sources and dependency lockfile.
Changes to those files invalidate their Nx build caches.

## Themes and accessibility

Each frontend owns its theme behavior in TypeScript. Angular's
`select[appUITheme]` directive connects native selectors to the `Theme` service,
whose signals and media listener initialize after rendering and clean up with
its injector. Following the Nive/v0 browser-settings pattern, `colorScheme` and
`isDark` are computed from the saved preference and a system-preference signal.
A browser-only render effect synchronizes `.dark` and the native `color-scheme`;
system changes never overwrite the saved preference. Astro's `ThemeSelect` wraps its existing native `Select` adapter;
Astro compiles its component script once per page as part of the normal build.
The shared UI library contains visual recipes only.

Both implementations store `light`, `dark` or `system` under `nive.theme` and
synchronize multiple `[data-theme-select]` controls. Missing or invalid values
follow the system; explicit preferences override system changes. Blocked storage
affects persistence only. The resolved scheme applies `.dark` to the document
root without rewriting rendered markup.

There is no separate theme entry, generated asset, compiler configuration or
watch task. Saved preferences apply when the frontend's browser code starts;
the server initially renders the default light theme. A stored dark preference
can therefore appear after the first paint while the framework code loads.

The gateway's existing self-only script policy remains intact. Astro disables
asset inlining so even small processed scripts stay external. Fonts and scripts
are served locally; no external telemetry or font services are enabled.

Use semantic landmarks, translated labels, visible keyboard focus, adequate
contrast and 44px control targets. Scrolling respects reduced motion; components must apply the same preference
to any animation they introduce. The initial pages are readable without JavaScript. The checks described
below do not constitute a full accessibility conformance audit.

## Routes and runtime boundaries

| Surface | English | Spanish | Runtime                                  |
| ------- | ------- | ------- | ---------------------------------------- |
| Website | `/en/`  | `/es/`  | Compiled Astro through Express gateway   |
| Webapp  | `/en/`  | `/es/`  | Compiled Angular through Express gateway |
| API     | `/api/` | Same    | Existing embedded Express API            |

The website root and standalone webapp root redirect to English. Astro messages
live with the site. Angular uses XLIFF, localized build outputs and `withI18nSupport()` for hydration
of translated blocks. Localizing UI
copy does not change the English convention for code, comments and documentation.

The gateway executable imports only compiled API, Angular and Astro modules. It validates
the Astro middleware contract and passes the handler and absolute public-asset
directory into its import-safe composition function. `SITE_APP_PATH` overrides
the compiled Astro entry for local execution; its default is the sibling
`../site/server/entry.mjs`. The matching `client` directory is derived from that
entry, independently of the process working directory.

API handling, Angular at `/app` and reserved `/api` and `/app` 404s precede public static assets and
Astro SSR. Angular keeps the full URL prefix for its localized SSR manifest and assets. The gateway owns the listener, security headers, authentication chain,
telemetry and resource shutdown. Authentication runs only for `/api` and `/app`, so public assets
remain available during a session-store outage.

Astro builds localized error documents using the shared UI foundations. The gateway serves them for
browser requests, retaining the original 4xx or 5xx status and any retry headers. API and telemetry
errors keep their JSON contracts. Angular keeps its router-owned 404 for in-app navigation. SSR
document requests share a 600-per-minute instance budget after a 60-per-minute client budget.
The gateway passes its explicit trusted proxy ranges to Angular so the client budget works behind
configured ingress. Static assets and non-document requests bypass both limits.

The pinned frontend SSR packages have pnpm patches for the gateway's runtime policy:
middleware errors delegate to Express, importing or rendering either frontend installs no global
error/rejection handler, and failed stream cancellation never logs URLs or exception
details. Angular host-validation failures return a fixed JSON 400 without logging
the URL, and its redirect/critical-CSS diagnostics use controlled event codes. The configured site logger emits controlled event codes only. See
[patch maintenance](../patches/README.md); keep these files in dependency installs
and build-cache inputs until replacement versions pass the regressions.

Nx builds the site, auth, account, vault, API, and realtime projects before the gateway. Preserve their sibling
output directories, including site chunks and client assets. The existing Docker
build copies `dist/apps/web` into the runtime image; dependencies required there
remain in the root production manifest. The gateway serves Angular at `/en/` and `/es/` alongside the website and API.

Angular's compiled `server/server.mjs` exports `createApp()` and `clientDirectory`.
The gateway validates that contract, injects its existing observability runtime,
and owns authentication, Helmet, final error handling, the listener and shutdown.
`AUTH_APP_PATH`, `APPLICATION_APP_PATH`, and `VAULT_APP_PATH` can override the adjacent
compiled auth, account, and vault artifacts.
Importing Angular composition installs no SDK, listener or shutdown handler. The
Angular SSR engine is created lazily for each mounted application.

For independent execution, `pnpm nx run-many -t standalone-build -p web-auth,web-account`
compiles each Angular composition and its own `server/standalone.mjs` executable.
The `preview` targets start those executables with the shared Node startup and
telemetry setup. Use the gateway for flows that require the account and auth hosts.

Angular documents use a fresh CSP nonce for each response. The build-time
`ngCspNonce` placeholder also covers Angular's early hydration bootstrap script;
the server replaces that placeholder before writing the HTML, removes stale
length/ETag headers and sends `Cache-Control: no-store`. The browser receives the
same nonce in HTML and Helmet's script/style directives. Astro and API retain the
existing policy. The parent must supply the nonce when inheriting Helmet.
See [Angular CSP guidance](https://angular.dev/best-practices/security#content-security-policy).

Static middleware serves assets but skips HTML, including encoded `.html` paths.
Angular's engine handles documents so `/en/index.html` follows Angular's
route normalization and receives the same nonce transformation as `/en/`.
The generated `index.csr.html` remains in the build for Angular's internal use;
requesting it directly falls through to a 404 instead of exposing its nonce placeholder.
This is specific to our per-response CSP policy, not an Angular recommendation
to delete CSR templates: Angular also documents their use with service workers.
See [AngularNodeAppEngine](https://angular.dev/api/ssr/node/AngularNodeAppEngine)
and [service worker cache contents](https://angular.dev/ecosystem/service-workers/getting-started#whats-being-cached).
Both standalone Angular and the gateway reject malformed path encoding with a
fixed `400 request_invalid` response before routing, without reflecting the URL.

## Verification

```sh
pnpm nx run-many -t build,lint,typecheck -p web-site,web-auth,web-account,web-gateway,web-app-e2e
pnpm nx run-many -t test -p web-auth,web-account
pnpm nx test web-gateway
pnpm nx run-many -t e2e -p web-site,web-app-e2e
```

Angular tests use `vitest-angular` and the workspace's Vitest 5. `@angular/build`
22.2.4 supports Vitest 5; declare/install it before generating the application.
The generator ran with `--skipPackageJson` to preserve Express and Vitest versions.
Native optional Angular cache modules are disabled in pnpm's build-script policy.

Gateway integration tests verify compiled imports, unchanged API behavior,
PostgreSQL-backed authentication and graceful shutdown. Browser suites exercise
both languages, real SSR and Angular hydration, static assets, strict site CSP,
reserved routes, theme choices, blocked storage, reduced motion, keyboard focus,
mobile layout and JavaScript-disabled content. Screenshots stay in local
`dist/.playwright` test output; fixtures contain no customer data.

## Shared component styles

`web-frontend-ui` is a framework-independent TypeScript library generated with
`@nx/js:library`. Import `button` from `@visomi-stack/web-frontend-ui` and call
`button.classes({ variant: 'secondary', size: 'sm' })`. The function composes
complete Tailwind classes, defaulting to `primary` and `md`. It has no framework
runtime dependencies and no independent build artifact.

Angular uses a native `<button appUI>` directive; Astro uses its own
`button.astro` component. Both receive the same typed variants and sizes and
retain native disabled, focus, keyboard and form behavior. Interaction belongs
to each application. Astro evaluates the recipe on the server and needs no
client hydration for the styled button itself. Angular hydrates its native
button normally.

The isolated Astro sample is
available at `/en/button/` and `/es/button/`; it includes a small counter script
and a native GET form that works without JavaScript. No Angular Elements runtime
is loaded. See the [library README](../libs/web/frontend/ui/README.md) for usage
and verification commands.

The production gateway sample loads the Astro theme-control script and the
counter, within a combined 4 KiB raw-script budget.
The shared button recipe adds no browser JavaScript to Astro. The Playwright script-payload test records these
resources in `javascript-cost.json`; CSS, fonts and HTTP headers are excluded.
Astro's tsconfig explicitly includes `src/**/*.astro` so Vite can apply the
workspace-generated import paths to those files.

## Component catalog

The website's `/en/ui/` and `/es/ui/` routes document 37 shared recipe families,
with live previews and usage for both frameworks. The homepage links to them.
The [compendium](frontend-ui-catalog.md) records the reference comparison,
selection, behavior contracts and deferred widgets; the
[library README](../libs/web/frontend/ui/README.md) lists typed options.

Angular control and styling adapters use native elements selected with `appUI`
and a static marker where necessary. `app-field` owns field composition and
projects the native control; `p[app-error]` owns the message animation wrapper. Form controls use `uiSize` in Angular and `ui-size` in Astro for visual size, preserving native
numeric `size`. Integration tests cover selector isolation, form values,
attributes, events, visual changes and native modal delegation. The catalog
renders entirely through Astro SSR; only the external theme-control script and small native
demo script run in the browser, within the existing CSP. The tests cover all
families, both languages, JavaScript-disabled controls, dialog focus and Escape,
local validation, reduced motion and mobile/desktop layouts in both themes.

The compiled catalog loads two scripts: the Astro theme-control script and a
documentation enhancement. The recipes add no browser
JavaScript. The browser test caps their combined raw size at 6.5 KiB, including
the coordinated theme-color transition lifecycle and excluding
CSS, fonts and HTTP headers.

Field errors and responsive table options are described in the shared library
README. Their state and layout selectors remain in the component recipes.
The website catalog and Angular sample demonstrate error reveal/collapse,
Signal Forms and the responsive table options (`mobileCards` / `stickyHeaders`
in Angular, `mobile-cards` / `sticky-headers` in Astro); the website requires no client
code for error transitions or table layout conversion.

The component/directive choice is documented in the repository working agreement.
Field components own label/description/error markup and stable IDs, while the
consumer owns native control bindings and validation. The shared library README
contains Angular `appField` reference helpers and equivalent Astro markup.

The component catalog also links to full-page shell examples at `/en/ui/shell/`
and `/es/ui/shell/`. These exercise the shared sidebar, application header and
mobile navbar recipes through Express SSR. The Angular vault layout uses the
matching composition, with native routing and hydration. Shell layout needs no
website client script; only the existing appearance preference script is loaded.

## Public website experience

The homepage introduces the stack and its broader product direction. The
Astro visual samples live at `/en/foundations/` and `/es/foundations/` on the site origin.
The localized `/architecture/` and `/docs/` pages explain the runtime boundaries
and local setup. Shared public navigation also wraps the existing component
catalog. See [the website guide](website.md) for page ownership and verification.
