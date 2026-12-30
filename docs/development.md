# Development

Run workspace commands from the Nive repository root. Start with the
[locked installation](../README.md#install).

## Toolchain and project discovery

Use `.node-version` for Node, `package.json#devEngines` for runtime and package
manager requirements, `package.json` for declared dependencies, and `pnpm-lock.yaml`
for resolved versions. See the [README](../README.md#install) for setup.

Run Nx through pnpm. Inspect the resolved project configuration, including targets
inferred by plugins, before choosing commands:

```sh
NX_DAEMON=false pnpm nx show projects --json
NX_DAEMON=false pnpm nx show project web-api --json
```

Use Nx project names such as `web-api`, `web-gateway`, `web-auth`, `web-app`, `web-vault`, `web-site`,
`web-realtime` and `cli-runtime`. Follow the Nx skill guidance in
[AGENTS.md](../AGENTS.md).

The gateway listens on loopback and routes by hostname. Use the development
port from `pnpm --silent ports dev`.

Open `http://www.nive.localhost:<port>/es/` for Astro and
`http://www.nive.localhost:<port>/app/es/` for Angular. The API and realtime use
the same origin at `/api` and `/socket.io/`. The default RP ID is
`www.nive.localhost`. Set `SITE_ORIGIN` to override the site origin, and set
the former host origins if their redirect or runtime compatibility routes
need a custom local port.

## Database migrations

Drizzle configuration lives at `libs/backend/db/drizzle.config.ts`, alongside
`src/`. Domain schemas and migrations live in
`libs/backend/db/src/lib/`. Generate migrations from the workspace root:

```sh
pnpm nx run backend-db:db-generate -- --name describe-schema-change
```

With the [Compose settings](#container-database-initialization) in place, use
the initializer to migrate the checkout's PostgreSQL service. The final command
clears `APP_DATABASE_URL` to select that service's database.

```sh
pnpm dev:compose up -d postgres
pnpm dev:compose build database-init
APP_DATABASE_URL= pnpm dev:compose run --rm database-init
```

To migrate from the host, verify the target and set `MIGRATION_DATABASE_URL` to
its connection URL in your private shell. The command requires that value and
disables Nx dotenv loading.

```sh
DATABASE_URL="${MIGRATION_DATABASE_URL:?Select the database to migrate}" \
  NX_LOAD_DOT_ENV_FILES=false pnpm nx run backend-db:db-migrate
```

API integration and E2E suites create their own PostgreSQL projects and apply
the same migration history. Application imports and startup do not run migrations.
See the [API guide](../apps/web/api/README.md) for configuration and resource ownership.

## Local agent tooling

Run these steps on each new checkout created from the stack template. Use the
Node and pnpm versions described above. Install the workspace dependencies with
`pnpm install --frozen-lockfile` and run the remaining commands from the repo root.

1. Make the Codegraph and Context7 CLIs available on the host's PATH. Skip the
   install if both commands are already available.

   ```sh
   pnpm add -g @colbymchenry/codegraph@1.6.2 ctx7@0.10.0
   ```

2. Build the source and Markdown indexes for this checkout. Codegraph reads
   `codegraph.json` and QMD reads `.qmd/index.yml`.

   ```sh
   CODEGRAPH_TELEMETRY=0 codegraph init --yes
   pnpm --config.ignore-scripts=true dlx @tobilu/qmd@2.8.3 update
   ```

   Use `CODEGRAPH_TELEMETRY=0 codegraph index` after changing Codegraph's coverage.
   Rerun QMD's `update` after Markdown changes. The generated indexes are local
   to each checkout and ignored by Git.

3. Open the repo root as a trusted Codex project and start a new session. Codex
   loads the local Nx, Angular CLI, Codegraph, and QMD MCP servers from
   `.codex/config.toml`. Run `codex mcp list` from the repo root to inspect the
   configuration. QMD uses lexical search over the `visomi-docs` collection.

The bundled `find-docs` skill uses `ctx7` for public third-party documentation.
Send only public technology names and questions to Context7. See
[AGENTS.md](../AGENTS.md#code-and-documentation-lookup) for the QMD MCP and CLI
search workflow.

## Gateway development

```sh
pnpm nx serve web-gateway
pnpm nx build web-gateway
```

Serving watches the gateway source and builds its application dependencies first.
The gateway serves Astro at the public site root and Angular under `/app`.
The site root redirects to `/es/`. The app uses `/app/en/` and `/app/es/`. Rebuild a mounted application after
changing its source, then restart the gateway to load the new artifact.

Nx supplies `API_APP_PATH`, `SITE_APP_PATH`, and
`APPLICATION_APP_PATH` for
source-mode serving. Compiled startup defaults to sibling artifacts
`../api/app.js`, `../site/server/entry.mjs`, and `../app/server/server.mjs`,
independent of the working directory. Explicit overrides must point to these
compiled application exports; relative overrides resolve from the working directory.

The gateway emits ESM with matching package metadata; the API retains CommonJS.
Keep the complete gateway, API, Astro, Angular and realtime outputs as siblings
with their runtime dependencies. `node dist/apps/web/gateway/main.js` owns the public listener.
Importing either `app.js` only exposes a factory, without listening, connecting
to PostgreSQL or initializing telemetry. The gateway uses the API's existing
database and auth settings. It selects the site, auth or vault router from the
configured host and uses the compiled applications for each surface.
Its shutdown uses the same three-second HTTP drain, one-second telemetry flush
budget and five-second total deadline as the standalone API.

`APP_NAME` selects the Nx project built into the runtime image and the image's
entrypoint. It defaults to `web-gateway`, which includes the API, Angular application, Astro website
and realtime adapter. Select `web-api` for the standalone API or `web-realtime`
for the split realtime executable. To run the split service, use a launcher or
Compose overlay that passes both `DATABASE_URL` and `REALTIME_REDIS_URL`, with
the same database and auth settings as the API. The local Compose launcher
supplies the published port and matching local origins.

## Template formatting and editor linting

HTML, Angular templates and Astro use the local `workspace/template-sibling-newlines`
ESLint rule to separate sibling elements and control-flow blocks already written
on different lines. Inline text, comments and literal content in `pre`, `code`,
`textarea`, `script` and `style` retain their spacing. Prettier preserves the
inserted blank lines. `lint-staged` runs Prettier followed by ESLint fixes for both
HTML and Astro; the workspace editor settings enable formatting and ESLint fixes
on explicit save. Nx lint tasks enforce the same rule.

The editor selects the local ESLint configuration for each project. After shared
ESM lint configuration changes, use **ESLint: Restart ESLint Server** if diagnostics
still reflect an older configuration. `toSignal`, `signal` and `linkedSignal` belong
to the same Angular state group, before computed properties. Configuration tests
verify this ordering from both the workspace root and the application directory.

## Checkout ports

Run `pnpm ports` from this checkout to print the resolved base, service ports and
Compose project name. Use `pnpm --silent ports <service>` to print a single port.
For example, the integrated dev server is at
`http://vault.nive.localhost:$(pnpm --silent ports dev)` and the auth E2E gateway uses
`http://vault.nive.localhost:$(pnpm --silent ports e2eAuth)`.

The resolver hashes the real workspace root into one of 560 blocks of 32 ports.
Automatic bases run from 12000 through 29888. The offsets are:

| Offsets | Service names in order                                                             |
| ------- | ---------------------------------------------------------------------------------- |
| 0–6     | `dev`, `site`, `app`, `preview`, `api`, `gateway`, `realtime`                      |
| 7–10    | `postgres`, `redis`, `minio`, `minioConsole`                                       |
| 11–17   | `e2eApp`, `e2eAppGateway`, `e2eAuth`, `e2eApi`, `e2eGateway`, `e2eSite`, `browser` |
| 18      | `mailpit`                                                                          |

If a port is occupied or two working directories hash to the same block, export
`DEV_PORT_BASE` with the start of a free block in one checkout. Numeric bases
from 1024 through 65504 are accepted. Keep the override in the same shell for
the port command, server, Compose and test launches:

```sh
export DEV_PORT_BASE=31000
pnpm ports
pnpm nx e2e web-app-e2e --configuration=auth --skip-nx-cache
```

Hosted CI sets `DEV_PORT_BASE=legacy` explicitly. That preserves the
existing application E2E ports (4202–4204, 3307, 3317 and 3320) and browser port 9300. Test PostgreSQL, SeaweedFS and the OTLP observer use dynamically assigned loopback ports.
Chromium captures synthetic mail in the Gateway process. Compiled API E2E exercises SMTP inside its Compose project.
In auth E2E, use the Vault hostname as the RP ID for passkeys.

On viserver, use `pnpm dev:compose` for rootless Podman Compose. Its project
name is derived from the checkout path independently of the base. Each checkout
owns its network and named volumes, and published ports bind to loopback. The
existing `nive-local` volumes are separate from the new checkout volumes.
Disposable test projects keep their own per-run names and volumes.
If you copied an older `.env`, remove the old fixed `APP_PORT`, `AUTH_ORIGIN` and
`DATABASE_URL` values to use the checkout defaults. Keep any deliberate
overrides aligned with the actual listener and database.

Pass the checkout's application origin to the host runtime with
`export NIVE_WEB_ORIGIN="http://vault.nive.localhost:$(pnpm --silent ports dev)"`.

## Try Nive locally

`pnpm try` starts the compiled site, sign-in and vault with a disposable database and
prepares a synthetic account with a plan, expenses and a shared household. It takes about
three minutes, plus the builds on the first run. It uses no outside service.

On viserver, use rootless Podman and a free port block:

```sh
TEST_COMPOSE_CLI=podman DEV_PORT_BASE=47300 pnpm try
```

The terminal prints the address, email, password and 12 words, and then each emailed
code as it arrives. To enter the prepared account:

1. Open the app address and choose **Entrar con contraseña**. Copy the code from the terminal.
2. Choose **Usa tus 12 palabras** and **Usar un PIN**, then pick any new PIN.

You can also create a new account with any `@example.test` address. From another computer,
run the printed `ssh -L` command first and open the same address there. Use the browser's
phone view for mobile sizes: a real phone cannot resolve `*.nive.localhost`, and the vault
needs HTTPS on any other address.

Ctrl+C stops everything and deletes the data. Changes to the source need a new run. Use
[integrated live reload](#integrated-live-reload) while editing.

## Integrated live reload

The `pnpm dev` launcher serves the same website, Angular SSR application and
API together on the port printed by `pnpm --silent ports dev`. It uses one source-watching supervisor,
short-lived Nx builds with a concurrency of one, and a compiled gateway child
process. Angular and Astro watch servers and the Nx daemon are not started by
the supervisor. The direct launcher also avoids a long-running Nx task retaining
build output in memory. The optional `web-gateway:dev` target runs the same
supervisor under Nx. Nx's cache reuses unaffected builds. This is full browser reload,
not component HMR; both English and Spanish production-localized outputs are
built so the mounted runtime remains the same as the container runtime.

The supervisor owns the public port and injects an external, same-origin reload
client into HTML. The compiled gateway listens on a private loopback port, owns
authentication and SSR session context, and receives the original cookies and
Host header. The development client uses a local event stream, without external
telemetry. Production startup does not include this proxy or reload client.

While rebuilding, the public server returns a temporary 503 building page. It
uses the shared UI recipes, Tailwind theme and locally served fonts, with
English/Spanish copy and the saved or system light/dark preference. Its HTML and
CSS are prepared once at supervisor startup in a short-lived compiler process;
they require neither application build output nor additional watchers. Restart
the supervisor after editing this screen or its shared design recipes.

The supervisor starts a new gateway and reloads connected browsers only after a successful
build and API readiness check. Compilation or startup failures remain visible in
the terminal; editing a source file retries the build. Changes arriving during a
build are batched for the next build. Stopping the supervisor closes its source
watchers, event streams, build process group, and gateway.

### Gateway on the host

Use Node and pnpm from this workspace. Keep a private root `.env` with a unique
`SESSION_SECRET`; `.env.example` documents the local defaults. The supervisor
loads `.env` without overriding existing process variables. It defaults the
database connection to the published local PostgreSQL port and the credentials
used by Compose. Set `DATABASE_URL` explicitly for a different Compose database.
An explicitly empty `DATABASE_URL` allows a preview with authentication disabled.

For Vault onboarding, configure the [private bucket](#private-bucket-for-local-vault)
before starting the host gateway. If a Compose application is running, stop it
to release the public port. Start only dependencies and apply migrations when needed:

```sh
pnpm dev:compose stop app
pnpm dev:compose up -d postgres
pnpm dev:compose run --rm database-init
pnpm dev
```

If the checkout database is already running and migrated, run `pnpm dev` directly.
Stop development with Ctrl+C. Use the `serve` targets and their matching service
ports when working on one application.

#### Private bucket for local Vault

Vault initialization requires a private S3-compatible bucket. Before starting
the host gateway, create the bucket or select an existing private development
bucket. To create one with local Compose, run the MinIO initializer and wait for
it to exit successfully.

```sh
pnpm dev:compose up -d minio
pnpm dev:compose run --rm minio-init
```

Set all four `PRIVATE_S3_*` settings in your private shell or the gateway's
private root `.env`.
For Compose MinIO, use `http://127.0.0.1` with the port from
`pnpm --silent ports minio` as `PRIVATE_S3_ENDPOINT`. Set `PRIVATE_S3_BUCKET`
to the bucket initialized by `minio-init` (`visomi-opaque-sync` by default, or
your `OPAQUE_SYNC_S3_BUCKET` value). Match `PRIVATE_S3_ACCESS_KEY` and
`PRIVATE_S3_SECRET_KEY` to the MinIO credentials. If the MinIO image is
unavailable, use the endpoint, bucket name and scoped credentials for an
existing private development bucket. Start or restart `pnpm dev` after
setting these values. See the [S3 settings](configuration.md#application-settings)
for the required permissions.

### Gateway inside Podman

Stop a host development process first, then use the explicit development overlay:

```sh
pnpm dev:compose -f compose.dev.yaml up -d --build app mailpit
pnpm dev:compose -f compose.dev.yaml logs -f app
```

To test email verification, add these settings to the private root `.env`
before starting Compose:

```dotenv
SMTP_HOST=127.0.0.1
SMTP_PORT=1025
SMTP_FROM=Nive <auth@nive.example.test>
SMTP_ALLOW_INSECURE_LOCAL=true
```

Register with a synthetic address such as `signup@example.test` and find the
code in the Mailpit inbox on the port shown by `pnpm ports mailpit`. Use `MAILPIT_PORT` to
change the loopback port when running multiple checkouts.

The same supervisor runs inside the development image. The checkout is
bind-mounted as a directory, including atomic editor saves, while `node_modules`,
compiled output, temporary files and Nx workspace data use separate development
volumes inside the container. Host edits trigger a build, gateway restart and
browser reload without rebuilding the image. The
application's database URL continues to use container DNS `postgres:5432`.

Use one gateway development mode per checkout at a time and release its public
port before switching. Source, templates, styles, public assets, project
configuration and shared library changes
are watched; generated outputs, dependencies, tests and private environment files
are excluded. Restart the supervisor after changing `.env`, the supervisor itself,
or adding a new project/source subtree. After changing dependencies, run
`pnpm install --frozen-lockfile` on the host, or update the isolated container
dependencies with
`pnpm dev:compose -f compose.dev.yaml run --rm --no-deps app pnpm install --frozen-lockfile`
and restart the development service. The development volumes are disposable
build state and are separate from the PostgreSQL and MinIO data volumes.

To return to the ordinary container runtime:

```sh
pnpm dev:compose up -d --build app
```

The source-watching setup reduces persistent compiler processes; it does not cap
the memory needed for a build. Measure actual memory use before setting limits.
Check the development controller with `pnpm nx run web-gateway:development-check`.

## Container database initialization

The Dockerfile has separate `database-init` and `runtime` targets. The former
includes the migration entrypoint and shared database migrations; the latter runs
the selected compiled API or gateway with production dependencies. Neither image runs
migrations at build time. The API entrypoint does not run migrations or seeds.

Provide a high-entropy `SESSION_SECRET` of at least 32 bytes in your environment,
or in a root `.env` file (ignored by Git). Keep that file private, for example
with `chmod 600 .env`. Then run:

```sh
pnpm dev:compose up --build app
```

Compose starts PostgreSQL, waits for its health check, then runs the one-shot
`database-init` service. It executes `node libs/backend/db/tools/migrate.mjs` and
exits. `app` requires `service_completed_successfully`; a failed migration blocks
its startup. For account access, `up app` only needs PostgreSQL. For local
object-backed Vault, configure the host gateway with the private bucket settings
in [Configuration and secrets](#configuration-and-secrets). The base Compose
app does not pass through the private S3 settings.

Use a Compose provider with support for these dependency conditions. `podman-compose`
providers, including 1.6.0, can fail to start the application after the one-shot
dependency exits because of their native container dependency graph. Docker Compose
v2 can use the host's Podman API socket instead; this is a local provider limitation,
not a reason to move initialization into the API.

With the rootless Podman socket and Docker Compose v2 available, select it
as the provider:

```sh
PODMAN_COMPOSE_PROVIDER="$(command -v docker-compose)" pnpm dev:compose up -d --build app
```

To persist the selection, set `compose_providers` under `[engine]` in
`~/.config/containers/containers.conf`. Check `podman compose version` to verify
the active provider.

Both services use the same database URL, with container DNS `postgres:5432`.
The default URL is composed from the same `POSTGRES_USER`, `POSTGRES_PASSWORD`
and `POSTGRES_DB` values as PostgreSQL. Set `APP_DATABASE_URL` when credentials
need URL encoding or when using a different connection target. Both services
receive the same URL. Podman Compose 1.3 does not interpolate nested or empty defaults correctly and
its `port` command fails for dynamically allocated host ports. Use Docker Compose
v2 or Podman Compose 1.6.0 for the isolated test fixtures. To install the latter
for the current user without replacing distribution packages:

```sh
uv tool install podman-compose==1.6.0
podman-compose --version
```

Ensure `~/.local/bin` precedes `/usr/bin` in `PATH`. This updates the Compose
provider independently of the Podman engine; it does not upgrade the engine or
restart unrelated containers.

The Compose launcher defaults to the local hostnames above with the
resolved `dev` port. Compose passes the
declared settings to the API.

Migration generation stays a development action through `backend-db:db-generate`;
the initializer only applies the versioned SQL already in the image. There are no
required seeds for the current authentication schema: users are created only
after successful passkey registration. No default identities, credentials or test
fixtures are inserted. If a capability later needs reference data, its idempotent
seed belongs in this explicit initialization workflow after migrations, with a
failure preventing application startup.

Use the [Compose initializer commands](#database-migrations) to apply pending
migrations explicitly. Migration history makes successful reruns safe. Restarting
the API alone does not apply new migrations. Coordinate schema changes with
existing application instances: the startup dependency does not stop an already running API. Do not
delete volumes to rerun initialization or point test runs at developer data.

## Compose-backed tests

`pnpm nx e2e web-api` and `pnpm nx e2e web-gateway` build and run the selected
compiled application through `compose.yaml` plus `compose.test.yaml`. Playwright
and its optional `--ui` stay on the host. Test PostgreSQL uses the same image as
local Compose, with an independent project, volume, credentials and random
loopback database port for each run. These disposable databases use asynchronous
commit to avoid waiting on host disk flushes in every test transaction. Native
PostgreSQL and Redis are unnecessary.
The default suites skip Redis and the development MinIO service. The Vault object backup API and authenticated browser fixtures start a dedicated SeaweedFS service in their disposable Compose project.

Authenticated browser specs that need a local runtime request the test-scoped `runtime` fixture
from `auth/support/fixtures.ts` and call `await runtime(baseURL!)`. The fixture stops the agents
and their fixture-managed CLI and MCP processes before removing their directories. An agent
also exits if it loses its worker's IPC connection. A forcibly killed worker can leave the
runtime directory behind.

Tests default to `podman compose` locally. Use `PODMAN_COMPOSE_PROVIDER` to choose
its provider. Hosted CI sets `TEST_COMPOSE_CLI=docker`. The E2E wrapper explicitly
builds both required images. The app image packages the artifacts Nx built on the
host. The wrapper waits for the one-shot initializer to exit successfully before
starting the app, including with providers that mishandle
`service_completed_successfully`. The application and initializer images reuse one
tag per checkout and app. The wrapper reuses both images when they match the
working-tree build inputs. Nive fixtures use `nive-test-*` project names and
`dev.nive.testing.*` labels. Teardown removes the project's containers, network and
volumes. The E2E wrapper prunes dangling fixture images after tearing down a run
that attempted a build. Local telemetry is retained. SIGINT and
SIGTERM trigger teardown when the fixture process can handle the signal.

Fixture startup also sweeps abandoned projects. A locally recorded owner that has
exited can be cleaned immediately. For older projects without a live owner, the
default cutoff is six hours. Export a positive `TEST_STALE_HOURS` to change it. Run
`pnpm test:prune` to remove stopped leftovers, legacy per-run images and dangling
fixture images. Add `--force` to include running test projects with no live owner. See the
[E2E guide](../apps/web/api/e2e/README.md) for browser setup on Arch and fixture boundaries.

## Verification

Use the [MVP verification checklist](mvp-verification.md) for the full clean-clone
sequence and the synthetic evidence each suite supplies. Focused checks for the
API boundary and shared infrastructure are:

```sh
NX_DAEMON=false pnpm nx run-many -t lint typecheck typecheck-tests test build -p web-api web-gateway web-backend-shared backend-shared dev-testing
pnpm nx e2e web-api
pnpm nx e2e web-gateway
```

Every project's Vitest suite collects V8 coverage by default and requires 100%
statements, branches, functions and lines **per source file**. Each project includes
`src/**/*.ts`, including the exported helpers in the development testing library.
Modules not imported by tests are included; only test files
and type declarations are excluded. Reports are written to `coverage/<project-root>`
as HTML, JSON and LCOV. Unit and integration tests contribute to this source
coverage. Playwright E2E checks and compiled child processes verify their real
boundaries separately and do not contribute source coverage to these reports.
SQL migrations are verified against isolated PostgreSQL, not instrumented by V8.
`test-ci` delegates to the complete project `test` target, including its build
dependencies. Individual Nx test atoms are disabled: a single spec cannot satisfy
the project-wide include pattern and per-file coverage gate on its own.

`web-api:test` depends on its build so the import and startup tests exercise the
actual emitted application. These tests cover side-effect-free CommonJS imports
under an ESM parent and standalone startup/shutdown. Colocated shared unit tests verify policy, runtime lifecycle, context isolation,
job correlation, and adapter completion ownership. API integration tests exercise
real HTTP listeners and local in-memory OpenTelemetry sinks. Playwright request
tests run the compiled API in Compose and inspect telemetry exported to isolated local
files, including delivery during standalone shutdown. See the
[observability test guide](../apps/web/api/e2e/README.md) for suite ownership and commands.
Auth browser E2E also exercises the owner dashboard with synthetic Jaeger
responses. Its gateway uses a per-test synthetic scope for browser intake
budgets while preserving separate config, error, performance, and activity
buckets. The test-only scope is enabled only under the isolated test gateway.

Gateway colocated units cover composition, compiled-module validation and startup
ownership. Its `tests/integration/compiled.integration.spec.ts` starts the compiled
ESM executable, imports the sibling API, and verifies real HTTP, PostgreSQL-backed
passkey sessions, single telemetry completion and owned-pool cleanup. It reuses
runner-independent helpers from `@visomi-stack/dev-testing`; no production API source is imported. Its isolated
cluster and temporary files live under `tmp/api-e2e/gateway-*` and are removed
afterward. These are Vitest process integration checks. Both projects also own
Playwright request suites in their existing `e2e/` directories. The gateway suite
runs the compiled gateway in Compose, mounts the compiled API, and verifies inherited
authentication/errors, Helmet, correlation and privacy through local file exports.
Each project owns its Playwright fixture composition in `e2e/fixtures/http.ts`
and its Compose app selection, authentication database access and minimal telemetry
preload in `e2e/support/`. These files live under `apps/web/api/` or
`apps/web/gateway/`; neither project imports the other project's test files.
Shared support lives in `libs/development/testing`, an internal source library
exposed as `@visomi-stack/dev-testing`. Its `/playwright` entry exports the shared
telemetry fixture, Compose server lifecycle and teardown; `/telemetry` exports the reader and local exporters;
`/postgres` exports the owned-cluster helpers. The root entry exports PostgreSQL
and software-authenticator helpers without loading Playwright. Exported library
implementation lives in `src/lib/`, with Playwright-specific helpers grouped in
`src/lib/playwright/`. Each application wrapper explicitly selects its own target;
the shared Compose support maps that selection to the test build and loopback port.
Unit tests stay beside each helper and run through `dev-testing:test`, with the
same 100% per-file coverage gate over `src/`. Nx detects the
library dependencies for affected checks; production code cannot import it.
No separate unit-test directory or additional Nx project is introduced.
Neither suite certifies Angular SSR, queue delivery, external collectors or deployment.

For Markdown-only changes, check the touched files and review the diff:

```sh
pnpm exec prettier --check README.md docs/architecture.md docs/development.md
git diff --check
```

When API behavior changes, verify the relevant HTTP behavior. When UI work begins,
verify keyboard access, labels, focus, and responsive states alongside the affected
behavior. Distinguish local fixtures from real infrastructure and provider testing;
historical or unrelated results do not establish current coverage.

## Contribution conventions

- For pull requests that touch vault code or dependencies, follow the [vault security review checklist](vault-security-review.md).

- Keep changes small and reviewable. Discuss consequential choices before implementation.
- Write documentation, code, and comments in English. Update documentation when behavior changes.
- Keep feature logic close to its owner. Introduce shared abstractions when there is a concrete need.
- Follow Screaming Architecture with DDD: name feature folders for business domains
  and capabilities, keep domain boundaries explicit, and reserve shared for cross-cutting
  infrastructure. Add aggregates, repositories, interfaces, or layers only when justified.
- Follow the current formatter, linter, and compiler configuration. Propose policy changes explicitly;
  the root TypeScript configuration currently has `strict: false`.
- Prefer focused checks over broad suites unrelated to the change. Document skipped verification.
- Use Conventional Commit messages, enforced by Commitlint.

The Husky pre-commit hook runs lint-staged, which formats staged files and lints
staged code. The commit-message hook runs Commitlint.

The pre-push hook runs affected lint and type checks for each ref being
pushed, comparing the remote SHA with the local SHA supplied by Git:

```sh
pnpm exec nx affected -t lint typecheck --base="$base" --head="$local_sha" --nxBail
```

For a new remote ref, the base is its merge base with `origin/main`. Deletions
skip these checks. The comparison includes committed changes being published;
staged, unstaged and untracked edits are excluded from affected-file selection.
Checks execute in the current checkout, so push from the branch being validated
with a clean working tree. A failed check blocks the push. CI runs the affected
unit and integration suites and selected E2E checks.

The hooks use the Node version in `.node-version` when fnm is available. Otherwise
they use the Node and pnpm available on `PATH`. The API owns its Playwright E2E
configuration and directory; no separate E2E project is needed.

## Configuration and secrets

The [environment inventory](configuration.md) lists the variables read by the
executables and their adapters, the Compose inputs, and credential rotation
requirements. `pnpm dev` and `pnpm dev:compose` load the private root `.env`
without overriding exported values. Supply variables explicitly to built
executables, migrations and CI.

## Maintenance

Update Node and pnpm declarations, container references, and any hook or CI references
together. Keep Nx packages compatible and aligned. Review dependency and lockfile
changes as part of the same change; do not regenerate the lockfile merely to make
an installation error disappear.

Validate a frozen install and relevant targets after tooling changes. Container
build and deployment verification remain separate from running the local API.

When persistence and release workflows are introduced, preserve applied migration
history, make environment changes explicit, and verify backup restoration before
relying on it. Initializer reruns, key rotation, destructive database operations,
and deployment are not implicit maintenance steps.

## Web foundations

See [Web foundations](web-foundations.md) for the UI contract shared by the Angular
SSR apps and the Astro site, including themes and component checks.

## Authentication frontend

The gateway serves one `web-app` Angular build. Its Auth and Vault route libraries load within the localized app. The gateway owns the PostgreSQL, SMTP, origin and session
configuration used by the full authentication suite.

Run the browser suite with an owned synthetic database and mailbox:

```sh
pnpm nx e2e web-app-e2e --configuration=auth
```

It includes Chromium virtual passkeys and password/recovery workflows in Firefox
and WebKit. Select the installed Compose provider through `TEST_COMPOSE_CLI`
when necessary. No real Google account, customer records or developer database is
used. See the [application guide](../apps/web/app/README.md) for route, SSR and
challenge-restart behavior and the remaining manual device/provider checks.

CI, local auth runs, and `pnpm try` start the Household block writer. The auth
Playwright configuration defaults `E2E_HOUSEHOLD_BLOCKS` to `on` and rejects other
values. The auth fixture passes `HOUSEHOLD_BLOCKS=on` to its gateway process.
Compose provides the isolated backing services. The compatibility test creates
a legacy Household and reopens it with the normal blocks-enabled gateway. CI also sets
`E2E_HOUSEHOLD_ACCOUNTS=on`; the setting defaults to `off` in local runs.

## Affected end-to-end specs

Run an E2E project's affected specs with the same Nx and area filters as pull requests.
This compares committed changes from the merge base of `origin/main` and `HEAD`.
Set `NX_BASE` and `NX_HEAD` to compare other revisions.

```sh
pnpm exec tsx tools/e2e-impact/cli.ts run web-app-e2e
pnpm exec tsx tools/e2e-impact/cli.ts select
```

`run` accepts `web-app-e2e`, `web-api`, `web-gateway` or `web-site`.
For `web-app-e2e` it includes public sign-in pages and the applicable auth browsers.
`select` previews the area filter across all suites without running tests.
Add paths after `select` to preview a synthetic diff against the working tree.
Selection reasons appear on stderr. Stdout remains the JSON job list.

Use native Playwright area tags for the features the assertions verify. Signing
in or opening a vault as setup is covered by the specs that verify those flows.
Use `@pwd-auth` for password sign-up, sign-in, reauthentication, and changes. Use `@pwd-reset` for password reset.
For files that verify several features, tag individual tests or describes. The
selector runs whole spec files, so the guard allows up to three distinct area
tags across a file. Record genuine cross-feature exceptions and their allowed
tags in [the impact map](../tools/e2e-impact/map.ts).
Map feature-specific files and directories to their own tags and shared modules
to the features that use them.
Changed XLIFF units use their source locations from the compared revisions.
Localized catalogs can inherit locations by unit ID from the canonical catalog.
For listed shared code and Playwright helpers, the selector walks the reverse
import graph in both revisions to find importing specs or tagged sources.
Vitest specs and helpers select no E2E specs when the graph finds no production
or Playwright importers in either revision. Repository documentation and the
root `.env.example` template also select no E2E specs.
Changes to a project's `project.json` run all specs for its Nx-affected E2E
projects. The selector combines that result with the specs selected by other changes.
Lint rules and deployment scripts with their own checks select no Playwright specs.
Unresolved dependencies on an impact path, missing translation locations, and
unclassified changes run all specs for the Nx-affected E2E projects. An import
whose target cannot be determined can cross project boundaries and triggers a
full E2E run.
The impact check fails when the workspace contains such an import.
The CI workflow, lockfile, and workspace-wide configuration changes also trigger
full E2E runs. The workflow file itself does not invalidate Nx task caches.
Pushes to main use affected selection against the last main commit whose CI passed.
If GitHub Actions finds no prior successful main push, E2E runs the full suites.
Manual CI runs execute the full suites. There is no scheduled nightly run.
CI assigns each auth browser's selected files to up to three groups. It assigns
the heaviest file first, then puts each remaining file in the lightest group.
An unmeasured file uses the median for its browser, or its discovered test count
when that browser has no measurements. Each file runs in one regular group.
CI omits empty groups.
Pull requests also stress the first four directly changed `*.auth.spec.ts` files
in sorted path order, using the PR diff. CI runs one stress job per selected file
and eligible auth browser with `--repeat-each=3 --retries=0 --fail-on-flaky-tests`.
A stress failure fails the required CI check. Pushes and manual runs skip the stress pass.

### Refresh E2E timings

Regular E2E jobs upload one `e2e-durations-*` artifact each for seven days. Each
row contains a repository-relative spec path, Playwright project, summed test
milliseconds, and test count. Stress jobs do not collect timing summaries.

Download the duration artifacts from a successful full CI run on the revision
you want to measure. Use a fresh directory for the download.

```sh
timing_dir=$(mktemp -d)
gh run download "$run_id" --pattern 'e2e-durations-*' --dir "$timing_dir"
pnpm exec tsx tools/e2e-impact/cli.ts merge-durations "$timing_dir"
pnpm nx run web-app-e2e:e2e-impact-check
```

Set `run_id` to the GitHub Actions run ID before running these commands.
The merge replaces [durations.json](../tools/e2e-impact/durations.json) with the
median observed duration per project and spec. Review the diff before committing
the refreshed table. The guard checks the map, tags, selector, and timing paths
without starting browsers.
CI runs this check before building, so load compiled applications from test bodies or hooks.
