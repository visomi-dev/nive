# Deployment and telemetry

This guide describes build artifacts, release verification and telemetry capture
contracts. Keep environment inventories, hosting-provider details, resource IDs,
regions, private endpoints, dashboard links and access instructions in private
operational records rather than public documentation.

## Build and runtime

The repository-root `Dockerfile` defaults to `APP_NAME=web-gateway`. Its Nx build
also builds the API, Angular app, Astro site and realtime adapter. Production dependencies are
installed in a separate build stage. The final image preserves
`dist/apps/web/{gateway,api,auth,app,vault,site,realtime}` together, runs as the unprivileged `node`
user, and contains neither pnpm nor the root development tooling. The Node base
is pinned by version and multi-platform image digest. Update the version and
digest together and verify both images after updating. Compose defaults to
`web-gateway` unless `APP_NAME` is supplied.

Application composition loads compiled sibling artifacts without starting extra
listeners. The owning executable initializes and closes process-wide resources.
Configure ingress, health checks and shutdown allowance in the target environment;
do not infer them from development-container settings.

The Cloudflare Worker in `apps/web/edge` validates percent encoding before an
upstream proxy can turn malformed paths into 502 responses. It returns 400 for
invalid paths and forwards valid requests unchanged. It has no request logging
or tracing. Its deployment, request-quota behavior and rollback are documented
in [the edge project](../apps/web/edge/README.md). Application releases do not
deploy this Worker.

The gateway also packages an explicit allowlist of versioned brand assets under
`/static/brand/`, independently of localized frontend builds. Its build prerequisite
checks the assets and their retention; the production smoke check verifies their
bytes and HTTP behavior. See [email branding and BIMI](email-branding.md) for the
mail-origin configuration, immutable URLs, rollback constraints and separate BIMI
activation requirements.

## Jobs worker

The production Railway definition declares `payment-reminders-worker` as a
private service with one replica and a 256 MiB memory limit. Railway passes
`APP_NAME=jobs-worker` to the shared Dockerfile to select the worker entrypoint.
Both the gateway and the worker set `PAYMENT_REMINDERS=on`. The worker connects
to PostgreSQL over the private network and references the gateway's Web Push key
pair. Delivery traces go to the private OTLP receiver. The worker has no HTTP
listener, public domain or HTTP health check. Its 17-second drain allows up to
15 seconds for draining and closing dependencies and one second for telemetry.
The test assistant handler is restricted to development and test.

For the first rollout and any release that changes the schema used by the worker,
hold the worker deployment and release the gateway first. Wait for its pre-deploy
migration to succeed and for the gateway to become healthy before deploying the
worker from the same approved revision. On the first rollout, complete the
gateway deployment before applying any infrastructure change that starts the
worker.

The worker checks database connectivity at startup. If PostgreSQL is reachable
but the reminder table is missing, the poll fails before it can change reminder
rows or deliver a push. The worker reports the failure and stays running, polling
again after 30 seconds. If the startup connection check fails, the worker exits
with an error and Railway can restart it up to three times.

To develop locally with test data on a free port block, use the checkout's
rootless Podman Compose launcher. The local profile uses Redis database 1 for
wake-ups and publishes no worker port. Supply invented prices in
`ASSISTANT_MODEL_PRICES` and a positive whole-minute
`ASSISTANT_MONTHLY_SERVER_MINUTES` value in the local environment before starting.

```sh
ASSISTANT_JOBS=on pnpm dev:compose --profile assistant up -d --build jobs-worker
```

For payment reminders, supply the same Web Push key pair to the web server and
worker. The Compose `reminders` profile uses PostgreSQL and exposes no worker
port. It does not depend on Redis.

```sh
PAYMENT_REMINDERS=on pnpm dev:compose --profile reminders up -d --build app payment-reminders-worker
```

See [worker configuration](configuration.md), [payment reminder delivery](architecture.md#payment-reminders)
and [assistant job recovery and limits](architecture.md#assistant-jobs).

## Web Push

Set `WEB_PUSH_PUBLIC_KEY` and `WEB_PUSH_PRIVATE_KEY` on `web-gateway` to enable
notification settings. The Railway definition preserves both values across
deploys and the worker references them from the gateway. Replacing the pair
invalidates subscriptions. See
[configuration and secrets](configuration.md#application-settings) for key generation.

## Continuous integration

`.github/workflows/ci.yml` runs on every PR and push to `main`:

1. `nrwl/nx-set-shas` resolves the last successful CI commit on `main` and the
   current head. The verification job uses full Git history.
2. `nx affected` selects lint, type checks, generated-email checks, builds, unit
   tests, and isolated PostgreSQL integration tests from that shared range.
3. Pull requests select E2E spec files within the affected Nx projects. Pushes
   to `main` run every E2E suite. Each selected E2E project builds its required
   artifacts. The production-container check uses the affected Nx projects.
   Pull requests also repeat directly changed auth specs using the
   [PR diff](development.md#affected-end-to-end-specs).
4. The container task builds the complete gateway image, checks public routes
   and CSS, runs it with a read-only filesystem and temporary `/tmp`, verifies
   its unprivileged user and absence of build tools, and checks SIGTERM exit.

The GitHub Actions workflow ends with verification. Railway handles the
[gateway and worker deployment triggers](#railway-production).
Manual `workflow_dispatch` runs use `run-many` for a full workspace check and
select every E2E project and the container. Actions are pinned to verified
upstream commit SHAs; update those SHAs deliberately with their version comments.

The runtime bundle runs on Windows for pull requests, pushes to `main`, and manual runs.
It also runs on macOS for pull requests. Both platforms use Node `24.22.x` and `24.x`.

The `required` job always runs. It accepts a skipped E2E/container job only when
selection explicitly said there was no work for that job. Missing selection,
failed verification, failed jobs, and cancelled jobs fail the gate. A docs-only
change can therefore pass without building unrelated applications. Do not add
workflow-level path filters that prevent this required status from being reported.

The `required` status from GitHub Actions is the merge gate for `main`. Verify
that the repository ruleset enforces it before relying on branch protection.
The workflow cancels superseded PR runs and lets every `main` run finish.

### Inputs and selection regression checks

Nx 24 selects tasks using inputs and consumed dependency outputs; `dependsOn`
alone only orders tasks. Browser and HTTP E2E targets declare
`{ "dependentTasksOutputFiles": "**/*", "transitive": true }` because they run
against compiled applications, including their JavaScript, CSS, assets and
metadata. `transitive` follows the complete build chain, such as website tests
→ gateway → API and Astro site. It is not a default required on every target.
The API and gateway compiled-artifact tests also consume these outputs, including
`.mjs`, `package.json` and source maps. Global styles and theme changes therefore
select website and Angular E2E, and changes to the gateway/API select the
website tests that actually serve through that gateway.

Shared tooling, dependency manifests, lockfile, TypeScript configuration, and CI
workflow changes are explicit shared inputs. The deployment validation target
also declares infrastructure definitions and deployment-tool inputs. Its regression tests query
Nx itself to check selection for shared styles, API/gateway changes, deployment
configuration, and docs-only changes. They also verify that Angular-only changes
do not select the gateway production image.

```sh
pnpm nx run web-gateway:deployment-check
pnpm nx show projects --affected -t e2e --files=styles.base.css --json
pnpm nx run web-gateway:container-check
```

On viserver, run local container fixtures through an isolated rootless Podman
Compose project.

### Release selection

Keep release path filters aligned with the runtime dependency graph when adding
a mount, worker, library or executable. Filtering selects whether to build; the
container build still includes the complete compiled runtime. Do not use
`affected` inside a fresh image build to omit required dependencies.

## Infrastructure changes and release verification

Review infrastructure plans separately from application releases. Installing an
SDK or merging code does not authorize applying a plan or enabling telemetry.
Keep environment-specific selections and credentials in operator-controlled
configuration, outside the public documentation.

### Railway production

[The Railway definition](../.railway/railway.ts) manages one gateway, the private
payment reminders worker, private PostgreSQL, authenticated private Redis,
private Jaeger and the private `private-files` S3 bucket. PostgreSQL stores
authentication and application state. Redis carries transient realtime messages
over Pub/Sub. The bucket stores Vault backup objects and files and uses an
authenticated HTTPS endpoint. Jaeger receives authenticated traces from the
gateway and worker and stores them in Badger with 48-hour retention. Each
service has one replica. PostgreSQL, Redis and Jaeger retain their attached volumes.

Redis starts as UID 999 through the image's entrypoint in `/tmp`, with AOF
and RDB snapshots disabled. The attached `/data` volume is retained. On the
initial rollout the entrypoint found `lost+found` on the volume and skipped
ownership repair. Redis then failed to open its AOF directory. The Pub/Sub
service now uses `/tmp` and sets `SKIP_FIX_PERMS=1`.

The root Dockerfile builds the gateway, website, app and API together. Astro
uses the canonical origin in its [site configuration](../apps/web/site/astro.config.mjs)
for canonical URLs and social metadata.
The gateway and worker sources track GitHub `main` with `checkSuites: true`.
When autodeploy is enabled, a push to `main`, including a PR merge, triggers
Railway's deployment pipeline for each service whose `watchPatterns` match.
The deployment check compares both lists with the Nx project graph. The patterns
cover the runtime apps and libraries, build inputs and IaC. The gateway also
watches brand assets. A push that changes only CI workflow files or `docs/` falls
outside the watch patterns. Railway's Wait for CI evaluates GitHub Actions
workflow conclusions for that commit before proceeding.
[Railway GitHub autodeploys](https://docs.railway.com/deployments/github-autodeploys)

The image supplies the gateway entrypoint, bind address and production mode.
Server trace export uses the application allowlist and private OTLP receiver.
Railway edge tracing stays disabled and automatic browser capture continues to
require consent.
The Railway gateway gets `JAEGER_QUERY_URL` from
[`.railway/railway.ts`](../.railway/railway.ts). Standalone executables that
query Jaeger set it in their own environment.

1. For separately approved releases, verify Railway autodeploy is disabled
   for `web-gateway` and `payment-reminders-worker` before merging watched
   changes into `main` and before starting the release. Confirm the exact
   approved GitHub `main` SHA has a successful CI run with a successful `required` job.
2. Install workspace dependencies with `pnpm install --frozen-lockfile` and link
   the Nive production environment. Use Railway CLI 5.74 or later. Save the
   redacted plan for review, keeping the JSON artifact in a private directory
   outside the checkout. Before asking for approval, review every plan for
   removed variables, replaced volumes, and removed backup schedules.

   ```sh
   umask 077
   nive_plan_dir=$(mktemp -d)
   railway config plan --out "$nive_plan_dir/plan.json"
   ```

3. Before the first approved rollout, provision any missing
   [service credentials](#railway-service-credentials) and the two
   [shared receiver variables](#railway-receiver-credentials) in production.
   Regenerate the redacted plan against that state. PostgreSQL, Redis, Jaeger
   and the gateway require their credentials at first startup. Follow the
   [gateway-first release order](#jobs-worker) when introducing the worker or
   changing the schema it uses.
4. After approval, apply the reviewed plan with
   `railway config apply --plan "$nive_plan_dir/plan.json" --yes`. Replan and
   review again if the target or source changed. The plan preserves the
   PostgreSQL password, Redis password and session secret. Railway supplies
   the bucket connection through credential references. Manage optional SMTP or
   Google credentials in Railway variables. Outbound SMTP needs
   [Railway Pro or above](https://docs.railway.com/networking/outbound-networking#email-delivery).
   Verify PostgreSQL, Redis and Jaeger have private endpoints and no public
   domain or TCP proxy. Check the Redis subscription, an authenticated test
   backup round trip and a test server trace through the private collector.
5. Railway's IaC planner does not register a new custom domain. After the
   gateway exists, register it once with
   `railway domain www.gonive.com --port 8080 --service web-gateway`.
   Use the returned DNS records to update only the Nive hostname. Publish the
   CNAME in DNS-only mode and add the Railway verification TXT record. Wait
   for ownership verification and the HTTPS certificate. Keep this hostname
   aligned with the auth settings and Angular SSR allowlist in the IaC and the
   canonical origin in Astro.
6. Confirm the gateway deployment SHA and health check at `/api/`. Railway
   runs `node libs/backend/db/tools/migrate.mjs` in a separate pre-deploy
   container using the final image and private database connection. If the
   first migration starts before PostgreSQL is ready, wait for the database
   and retry the same approved revision via Railway's deployment history.
   After the successful gateway migration and health check, deploy the worker
   from the approved revision.

After a release passes its health checks, verify its public origin.

```sh
node tools/deployment/smoke.mjs https://www.gonive.com https://vault.gonive.com https://auth.gonive.com https://gonive.com https://app.gonive.com
```

Check that a fresh browser can reach sign-in from the app entry point, read an
anonymous session and see the expected providers. Use a test account and
approved mailbox to verify registration and sign-in when SMTP is configured.
Record which capabilities were exercised together with the CI run, deployment
ID, SHA and smoke result. Avoid publishing raw HTTP logs, headers, exceptions,
traces or credentials.

The smoke check validates the HTTP status and media type before parsing
JSON. A network failure or HTTP 5xx fails the check. The gateway returns
HTTP 404 JSON for denied or missing static resources and HTTP 400 JSON for
invalid path encoding. The optional edge Worker includes
`x-nive-path-guard: rejected` on its own HTTP 400 response. The smoke reports
a confirmed edge rejection only once that response also meets the full
HTTP 400 JSON contract. The smoke also accepts a non-JSON HTTP 400 with
`server: cloudflare` and reports that Cloudflare rejected the request before it
reached the origin. Both responses must omit the test query marker. Use a
direct gateway run to check the application's malformed path handling.

During the initial public smoke on November 25, 2026, the operator observed a
plain-text HTTP 502 where a probe expected JSON 404. Website, API and public
sign-in had responded normally. At review time, DNS pointed directly to the
Railway custom domain target. The gateway's deployment-scoped HTTP logs
contained ordinary successful and 404 responses, with no matching 502 or
synthetic path record in the available sample. The layer that produced the
502 remains unconfirmed. To investigate the occurrence, correlate its
existing request ID and timestamp with Railway's response details and
upstream fields. An edge routing header identifies the POP that handled a
request and is insufficient for attributing the rejection.
[Railway HTTP logs](https://docs.railway.com/cli/logs#http-logs)

For later releases, deploy the approved, CI-verified revision through the
provider and repeat the smoke check. If a release must be rolled back, select the previous
successful gateway deployment in Railway after checking compatibility with the
applied database migrations. An image rollback leaves the database schema and
volume in place. On the first release there is no prior Nive deployment to
restore. Restore the saved Nive DNS records if the cutover must be undone.

Before deploying protocol 2, apply the batch staging and rollback cleanup
migrations. Keep both migrations in place when rolling back the gateway image.
If the older gateway clears an expired reservation, the database moves its
additional object IDs into the reclamation queue. When the older gateway freezes
a vault for deletion, it queues those IDs before the gateway collects what to
delete. An active reservation can still delay cleanup until it expires. Both
paths work with the older image during an emergency rollback, without a manual drain.

Protocol-2 pushes use a 45-second HTTP deadline per attempt in the browser and
runtime. A 64-member backup can use four rounds of 16 uploads, each with a
4-second PUT and a 4-second verification GET. The deadline allows 32 seconds for
object requests and 13 seconds for validation, reservation, and publication.
Protocol-1 pushes and ordinary vault requests keep their 15-second deadline.

#### Railway service credentials

The initial IaC bootstrap sent the generator expression as a literal value
for the three credentials below. The production values have been corrected.
The IaC declares them with `preserve()` so future plans leave the stored
values in place. The planner cannot provision a missing preserved value.

For a fresh environment, create the service slots ahead of the first rollout.
Use each service's Railway **Variables** tab to enter the missing credentials
before enabling its deployment. Generate strong random values in an approved
password manager. Use URL-safe passwords, such as hex-encoded random bytes,
for the two connection URI references. The session secret requires at least
32 bytes.

- `Postgres` uses `POSTGRES_PASSWORD`.
- `Redis` uses `REDIS_PASSWORD`.
- `web-gateway` uses `SESSION_SECRET`.

Provision the [Web Push key pair](#web-push) on `web-gateway` before starting
the payment reminders worker.

Use Railway's secret storage and verify that the next redacted plan has no
updates to these keys. Existing values belong to their deployment environment.

#### Railway receiver credentials

The Railway IaC can reference shared environment variables but cannot derive a
matching bcrypt htpasswd entry and HTTP Basic header from a secret. In Railway,
open the linked project's **Settings → Shared Variables** for production. Use a
new random password of at least 32 bytes for the `gateway` receiver identity.
Generate both values from that same password in a private process and save them
as production shared variables in Railway.

- `JAEGER_HTPASSWD_LINE` contains one bcrypt htpasswd line of the form
  `gateway:<bcrypt hash>`, without a trailing newline.
- `OTLP_AUTH_HEADER` contains `authorization=` followed by the
  URI-encoded string `Basic <base64 of gateway:password>`. Encode the entire
  Basic credential value, including the space.

Keep both values out of source, command history, logs and plan output. Reuse the
existing pair on later deploys. Rotate both values together so the receiver and
exporter agree.

## Authentication configuration

Attach the public hosts to the existing `web-gateway` service on port 8080.
Use `/healthz` as the Railway startup probe. Apply the gateway's values together
when rolling out the image.

| Gateway setting    | Existing production value                         | Purpose                                                                                    |
| ------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `SITE_ORIGIN`      | `https://www.gonive.com`                          | Astro, Angular at `/app/{en,es}/`, API at `/api`, Socket.IO and browser telemetry on Astro |
| `AUTH_ORIGIN`      | `https://auth.gonive.com`                         | Redirects former sign-in documents                                                         |
| `APP_ORIGIN`       | `https://app.gonive.com`                          | Redirects former account documents                                                         |
| `VAULT_ORIGIN`     | `https://vault.gonive.com`                        | Redirects former Vault documents and serves the published runtime's API and websocket      |
| `APEX_ORIGIN`      | `https://gonive.com`                              | Optional 301 to the site                                                                   |
| `NG_ALLOWED_HOSTS` | `auth.gonive.com,app.gonive.com,vault.gonive.com` | Existing value. The gateway explicitly supplies the site hostname to Angular SSR.          |

The production profile retains the current host attachments and values.
[Railway custom domains](https://docs.railway.com/networking/domains/working-with-domains)

Optional Google authentication requires both `GOOGLE_AUTH_CLIENT_ID` and
`GOOGLE_AUTH_CLIENT_SECRET`. Register the exact authorized redirect URI
`https://www.gonive.com/api/auth/google/callback` for the production web
client. The gateway and standalone API derive it from `SITE_ORIGIN`. Keep
the secret in the runtime environment. If either value is blank, startup
continues with Google disabled. [Google web server OAuth configuration](https://developers.google.com/identity/protocols/oauth2/web-server)

The app derives its WebAuthn RP ID from the site hostname. The published
runtime continues to authenticate with a signed, host-only cookie on the
former Vault host. The gateway checks the exact request host and Origin for
that API and websocket surface.

Provision a private PostgreSQL service and supply its connection through
`DATABASE_URL`. Supply a random session secret
of at least 32 bytes and
a reviewed proxy policy in `AUTH_TRUST_PROXY`. The checked-in Railway profile
and environment example select `1-hop`. That policy requires one sanitizing HTTP
ingress, no raw TCP exposure of the Node port, and only trusted private-network
callers. It trusts the nearest forwarded address, not the entire address chain.
Verified comma-separated Express proxy addresses/ranges are still supported.
Unset/blank values disable proxy trust; bare numeric strings are not hop modes.
Revalidate the boundary when public networking or private callers change.

Do not set `1-hop` on a running image that predates support for that mode: the
older address-only parser cannot start with it. Release the compatible image
before applying the new environment value. When rolling back to an older image,
restore its compatible address/CIDR setting as part of that operation.

The API reads `HOUSEHOLD_BLOCKS` at startup. It defaults to `off` and accepts
only `off` or `on`. While on, compatible clients create new Households in the
block format. Existing legacy Households keep their format and limits. When off,
clients can still read block-format Households.
Production sets it to `on` in [`.railway/railway.ts`](../.railway/railway.ts).

Leave `VAULT_SPACE_WARNING` unset or `off` until separate approval. The
gateway and standalone API accept only `off` or `on`. The setting controls
the signed space-usage route and its 80% warning threshold.

Leave `VAULT_HISTORY_CLEANUP` unset or `off` until the owner approves enabling
the gateway runner. The
[release gate](architecture/contracts/persistence-retention.md#automatic-cleanup-release-gate)
covers unfinished key changes and loss of every up-to-date device. Compaction
has no undo. People lose old activity authorship, and provider backups can
retain deleted history for up to 27 additional days.

Angular SSR validates the shared origin in production. HTTPS app document requests must carry exactly one matching `Host`,
`X-Forwarded-Host` and HTTPS `X-Forwarded-Proto`. Duplicates, comma lists, foreign
hosts/ports and insecure protocols are rejected before rendering. Development,
standalone rendering without a public origin and local HTTP test origins do not
enable forwarded-URL trust. This canonical-origin check limits rendering URLs;
it does not establish the network identity of private callers.

The official Angular Node adapter creates a separate Web Request. Network
identity headers, including `Forwarded`, `X-Forwarded-For` and the listed
provider IP/geo headers, are removed only from that rendering copy. Express
retains its original headers, raw headers and socket for sessions and rate
limits. Cookies, method/body, cancellation and request-scoped authentication
context are preserved. SSR engines are scoped to each composed application and
rendered responses are not cached, including when a parent owns Helmet.

Deploy each locale’s `app-shell-worker.js`, `ngsw-worker.js`, `ngsw.json`,
`index.csr.html`, and hashed assets together under `/app/en/` and `/app/es/`.
Serve both worker scripts and the manifest with `Cache-Control: no-cache`.
The entry script gives Angular only locale navigations and build assets. The
browser sends API, realtime and cross-origin requests directly with
their original request options. The worker tries the network first for navigation,
so online documents still use SSR, `no-store`, and a fresh nonce. If the network
fetch fails, the worker serves that locale’s generic CSR shell. The shell has its
own CSP for same-origin scripts and WebAssembly. The gateway supplies a nonce
for Angular's runtime styles and updates the shell entry in the worker manifest
to match the served HTML. The shell contains no SSR state and uses Angular’s
client-render marker to bypass hydration.
The manifest caches only build assets and contains no API cache rules. New
versions take effect on navigation without reloading an open editor.

Run the checked-in migrations as an explicit release step before enabling the
database-backed service. Compose uses the `database-init` image. Railway's gateway
pre-deploy command runs `migrate.mjs` with the migration history bundled in the
production image. Gateway startup does not run migrations. Email verification
needs SMTP configuration. See the [API guide](../apps/web/api/README.md) and
[database initialization](development.md#container-database-initialization).

### Activate Household accounts

The API reads `HOUSEHOLD_ACCOUNTS` at startup. It accepts `off` and `on` and
defaults to `off`. The authorized Household device roster reports the setting
when enabled. It controls creating the first account in each Household. Any
Household with existing accounts keeps them available when the setting is off.

`.railway/railway.ts` sets it to `on` in production. For a new environment:

1. Deploy the compatible API and web app with `HOUSEHOLD_ACCOUNTS=off`.
2. Publish `@gonive/mcp` 0.6.0 or later.
3. Set `HOUSEHOLD_ACCOUNTS=on`.
4. Before adding the first account, update every linked assistant and reload older browser
   tabs and installed web apps that open the Household.

A Household without accounts keeps the format that agent 0.5.0 reads. That version and
older app builds reject the Household ledger once it contains an account. Turning the setting off stops new Households from adopting accounts. Older
clients still need an update to open ledgers that already contain accounts, so keep
a compatible app and runtime available.

## Close one account

**Irreversible. Michael must approve each run.** Confirm the request before
looking up or deleting any data. A sender can forge the From header. Reply to
the account's own address and ask the person to answer that message with a
random phrase that you supply for this request. Never ask for a password,
verification or recovery code, PIN, or the 12 recovery words.

1. Use a trusted checkout with the pinned dependencies and the gateway's
   resolved storage settings listed under [Full data reset](#full-data-reset).
   Run the command on the private network. Supply the verified address on
   stdin. In Bash, turn off shell tracing and use a silent prompt:

   ```bash
   set +x
   read -r -s -p 'Verified account email: ' account_email
   printf '\n'
   builtin printf '%s\n' "$account_email" |
     NODE_ENV=production node --import tsx tools/deployment/close-account.mjs
   unset account_email
   ```

2. Review the account UUID, affected row counts, backup and document object counts, and
   confirmation token with the owner. The token binds the PostgreSQL host
   and database, backup endpoint and bucket, and account UUID. An
   administrator is refused. If a Household still has another active
   member, a departing owner must delete the Household in the app. A
   departing member or co-admin must be removed in the app by the owner
   or a co-admin. A sole owner with former members must also delete that
   Household in the app. That decision belongs to its owner because the
   Household can still contain former members' encrypted entries.
3. After approval, stop and drain the gateway and any other writers,
   including deployment and migration jobs. Keep them stopped through
   verification so a fresh signup or upload cannot race the closure.
   Repeat the stdin command with
   `--apply --confirm 'EXACT TOKEN FROM DRY RUN'`. Retry state lives in
   `tmp/close-account` by default. Set `CLOSE_ACCOUNT_STATE_DIR` to an
   operator-owned directory with mode `0700` on persistent storage if
   the execution filesystem is temporary. Keep the retry files private
   and use the same directory, storage settings, address and token on
   every retry. The command removes the retry file when it completes.
4. If the command reports a live upload reservation, wait for it to expire
   and repeat. A reservation in someone else's Household must be cleared
   by its owner using vault maintenance. After an interruption, repeat the
   confirmed command. It can resume after the address has been detached
   or the PostgreSQL row has been deleted. Successful completion means
   the database deletion committed and a final listing found the owned
   backup and document prefixes empty. Run the read-only command again for the address
   and confirm it reports no matching verified account before restoring
   service. Then reply to the verified address to confirm closure.
   A person who registers again with that address creates a new account.

Provider backups may retain old data until they expire. Check the provider's
current backup and retention settings before making any statement about
timing. Files and copies on the person's devices remain. In someone else's
Household, encrypted entries and the signed history remain. The history
contains the random author UUID and public signing information required
for verification. The command deletes the former account row and its
revoked membership and device rows. Rate-limit windows expire separately.

## Full data reset

**Irreversible. Michael only.** Use this manual procedure when the app must
start with empty user data. Every user, including administrators, must register
again. Schedule downtime and stop the gateway and all other writers, including
deploy and migration jobs, before applying the reset. Keep them stopped until
the storage reset and trace cleanup are complete.

The operator command runs from a checkout with the pinned workspace dependencies
installed and private-network access to the correct Railway environment. Supply
the gateway's resolved `DATABASE_URL`, `REALTIME_REDIS_URL`,
`PRIVATE_S3_ENDPOINT`, `PRIVATE_S3_BUCKET`, `PRIVATE_S3_ACCESS_KEY`, and
`PRIVATE_S3_SECRET_KEY` through that execution environment. Run it as a one-off
operator command. The gateway image, startup, pre-deploy hooks, and migrations
have no reset entrypoint.

```sh
NODE_ENV=production node --import tsx tools/deployment/reset-all-data.mjs
```

Review the table inventory, row counts, Redis database and key count, bucket
prefix and object count, and the exact confirmation token. The token binds the
PostgreSQL host and database, Redis host and database, and bucket. To apply, use
the same command with `--apply --confirm 'EXACT TOKEN FROM DRY RUN'` and the same
connection settings. The script checks the targets again before connecting and
stops on mixed test and production settings. Its output contains names and counts.

### Single-passkey release order

For the approved cutover, disable gateway autodeploy, close signup and writes,
and drain the previous replicas. Review the reset dry run and get the owner's
confirmation before clearing the database, sessions, and vault objects. Apply
the forward migration to the cleared database, then bring up the new image and
matching browser assets. Verify with a test account before reopening.

The migration rejects multiple active credentials for one account. It also
rejects retired credential or challenge purposes and pre-cohort NULL values.
An early migration failure rolls back, and Railway's pre-deploy command blocks
the new deployment. Perform the approved reset before retrying. Use the gateway
origins listed above for the production deployment. The gateway requires the
Auth, App and Vault origins to share a parent domain, protocol and port.

### What the reset clears

| Store                            | Data                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL authentication        | `auth_users`, `auth_credentials` with one active passkey per account, `auth_sessions`, `auth_challenges`, `auth_flows` including email, Google and recovery flows, `auth_federated_identities`, `auth_totp_enrollments`, `auth_recovery_codes`, `auth_device_approvals`, and `auth_rate_limits`.                                                                                                                                              |
| PostgreSQL workspaces and access | `persistence_tenants`, `persistence_memberships`, `persistence_scopes`, `persistence_grants`, `persistence_records`, `persistence_commands`, and `cloud_share_links`.                                                                                                                                                                                                                                                                         |
| PostgreSQL vaults and runtime    | `vault_key_scopes`, `vault_key_membership`, `vault_key_devices`, `vault_key_challenges`, `vault_recovery_copies`, `vault_household_invites`, `vault_opaque_streams`, `vault_opaque_units`, `vault_opaque_events`, `vault_opaque_commands`, `vault_sync_publish_proofs`, `vault_backup_staging`, and `vault_backup_reclamation`. These include encrypted ledger history, runtime pairing and grants, backup references, and queued operations. |
| PostgreSQL notifications         | `notification_push_subscriptions` and `notification_payment_reminders`.                                                                                                                                                                                                                                                                                                                                                                       |
| PostgreSQL assistant             | `assistant_jobs` and `assistant_job_steps`, including all jobs and checkpoints. The reset also clears `documents` and `assistant_job_documents`. Any remaining queue wake-ups refer to deleted jobs and have no effect.                                                                                                                                                                                                                       |
| PostgreSQL observability         | `site_visit_days`. Administrator roles and sessions are cleared along with all other accounts.                                                                                                                                                                                                                                                                                                                                                |
| Redis                            | All keys in database 0 of the dedicated standalone app broker, including realtime state, using synchronous `FLUSHDB`. Postgres holds Express sessions and auth rate limits.                                                                                                                                                                                                                                                                   |
| Private S3 bucket                | Every object under `vault-backups/` and `documents/`. Listing and deletion are paginated. The production target is Railway's `private-files` bucket, which supports unversioned objects. The script refuses a bucket that reports versioning.                                                                                                                                                                                                 |
| Jaeger                           | All stored traces after the operator replaces the Badger volume as described below.                                                                                                                                                                                                                                                                                                                                                           |

Railway's managed buckets have no object versioning. [Railway bucket compatibility](https://docs.railway.com/storage-buckets#s3-compatibility)

The PostgreSQL wipe list comes from the Drizzle schema. The script inventories
tables across the database, refuses unknown or missing tables and out-of-scope
cascade targets, and applies `TRUNCATE … RESTART IDENTITY CASCADE` in one
transaction. It retains the schema and `drizzle.__drizzle_migrations`. It also
retains other Redis databases, bucket objects outside those prefixes,
service configuration, and browser and runtime files on user devices.
Browser consent and stored passkeys are device data. Cleared server registrations
and grants invalidate them for account sign-in and vault access.

PostgreSQL, Redis, and S3 cannot share one transaction. If a later stage fails,
keep writers stopped, address the failure, and repeat the dry-run and confirmed
reset. Each completed stage can be repeated against empty storage.

### Clear Jaeger before reopening

The `jaeger` service stores Badger keys and values under `/badger/keys` and
`/badger/values` on the persistent `jaeger-volume` volume. Stop the Jaeger
deployment, remove that volume and its retained snapshots, and attach a fresh
empty volume at `/badger`. Restart Jaeger and check its health before restarting
the gateway. Restarting with the same volume retains traces.

## Observability and future workers

The owning executable initializes its allowlisted JSON logger and OpenTelemetry
providers. Span export starts when the private receiver configuration is complete.
Metric readers require an explicit owner and are independent of span export.
OpenTelemetry is not a database or telemetry query backend.

Platform-managed logs and tracing have independent capture policies. Application
filtering cannot sanitize separately generated platform telemetry. Do not enable
capture of raw request paths or untrusted client context outside the application's
approved allowlist.

### Collector configuration

Application spans can be exported to an authenticated OTLP/HTTP receiver. Keep
receiver endpoints, credentials, storage settings and administrative access in
private environment configuration. Provision and verify a receiver before
enabling export; do not expose collector or administration endpoints publicly.
Choose retention, capacity and persistence deliberately. TTL-based cleanup is
not an instantaneous disk-erasure guarantee.

The runtime uses provider-independent OTLP settings:

```text
OTEL_EXPORTER_OTLP_ENDPOINT=<private-receiver-base-url>
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=<receiver-authentication-header>
```

The three receiver settings activate application trace export together. With
all three absent or empty, the executable runs without a span exporter.
Partial or invalid settings fail startup with `observability_configuration_invalid`.
Use the private Jaeger service address provided by the hosting environment or a
loopback address for local verification. The header must supply a single
`authorization` value using Basic or Bearer credentials, with spaces encoded
as `%20`. Trace-specific header overrides are unsupported. This exporter
does not enable Railway edge tracing or automatic resource attribution.

The exporter retains its bounded 512-span queue, batches of at most 128,
one-second schedule, 500 ms transport timeout and existing shutdown deadline.
Receiver failures do not block HTTP requests. An unsuccessful final flush can
still make shutdown exit unsuccessfully; export is best effort, not durable
application delivery. Explicit test exporters retain precedence.

The HTTP/job capture policy permits only the following fields. Browser errors use
the separate explicit allowlist under [Browser error reporting](#browser-error-reporting):

- Operational span names `http.request`, `job.execute`, and `realtime.operation`, random trace/span IDs, timing,
  kind and status code; no status messages, events, links or baggage.
- Attributes `operation`, controlled `outcome`, and validated numeric
  `http.response.status_code` for HTTP completions, plus `feature` and
  `error.category` for reviewed HTTP and realtime operations. API operations use
  [the reviewed operation table](../libs/web/backend/shared/src/lib/observability/lib/http-operations.ts),
  matched through static Express route contracts before auth and request validation.
  Operation outcomes are `success` for completed responses below HTTP 400,
  `rejected` for completed 4xx responses, `cancelled` for client disconnects
  before the response finishes, and `error` for 5xx, server-side failures after
  headers are sent, or forced shutdowns. All HTTP request spans use `cancelled`
  for client disconnects and keep the name `http.request`.
- Resource fields from the existing service, version and environment allowlists,
  and the fixed `visomi-stack.operational` instrumentation scope.

Jaeger's Badger compatibility conversion may display the numeric HTTP status as
`http.status_code`; the application export uses `http.response.status_code`.

Client request IDs, `traceparent`, `tracestate`, baggage, and arbitrary resource
environment variables are ignored. Bodies, credentials, customer identifiers,
paths, queries, IPs, user agents and original exceptions are never exported.

### Verify locally

The container check starts the real pinned Jaeger image and the compiled gateway
with synthetic private markers. It checks receiver authentication, stored OTLP
attributes/resources/events/links, fresh IDs, shutdown flush, receiver outages,
persistence after restart and the configured TTL. It does not wait 48 hours to
test expiry. Run it through Nx, alongside the existing wire-level exporter tests:

```sh
pnpm nx run web-gateway:jaeger-check
pnpm nx run web-backend-shared:test
```

On viserver, use a rootless Podman Compose fixture with the pinned image,
`jaeger.yaml`, a private network and a dedicated Badger volume. The
`jaeger-check` target uses Podman Compose locally and Docker Compose in hosted CI.

Use the approved private access path from an authorized workstation to inspect
stored spans. Use application-generated trace IDs from allowlisted operational
logs. Do not publish collector access details, raw captures or credentials.

### Auth and vault health report

The report can show historical browser auth and vault health events. The current
Angular application produces no browser telemetry. Historical events use
`duration_ms` in whole milliseconds, capped at one hour.

| Span                   | Allowed attributes                                                                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frontend.flow`        | `flow` is `signup`, `email_verify`, `signin_passkey`, `signin_password`, `signin_google`, `recovery`, `vault_pairing` or `vault_unlock`. `outcome` is `success`, `cancelled` or `error`. Includes `duration_ms`. |
| `frontend.vault.phase` | `phase`, `outcome` and `duration_ms`. Optional `temperature` is `warm` or `cold` where prepared state is known. Optional `prf_outputs` is `none`, `first` or `both`, only for `webauthn_result`.                 |
| `auth.session.lost`    | No custom span attributes. A consent-gated boolean in tab storage remembers authenticated state across reloads. Sign-in arrival consumes it, and explicit logout clears it.                                      |

Historical Vault phase names are `click_to_webauthn`, `webauthn_result`,
`code_exchange`, `approval_to_install` and `first_verified_sync`. PRF output
labels describe presence only.

From an authorized workstation, create an OpenSSH alias for the private Jaeger
service and keep a loopback-only tunnel running. The Railway CLI supports alias
generation and OpenSSH supports forwarding to the service's loopback listener.
[Railway SSH forwarding documentation](https://docs.railway.com/cli/ssh#forward-a-port-with-ssh--l)

```sh
railway ssh config --service jaeger --environment production --alias visomi-jaeger
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:16686:127.0.0.1:16686 visomi-jaeger
```

In a second terminal, run the report from the repository:

```sh
JAEGER_QUERY_URL=http://127.0.0.1:16686 pnpm telemetry:report --since 24h
```

The checked-in query listener relies on private network access. The collector's
htpasswd applies to OTLP ingestion. If the query URL goes through a Basic-auth
proxy, supply its settings in `JAEGER_QUERY_USERNAME` and
`JAEGER_QUERY_PASSWORD` using the operator's environment. A scheduled command
can use the same report with an authorized tunnel or a private in-network query
URL. The local smoke check verifies the query API with synthetic traces.

The report queries the Jaeger v3 HTTP API for stored gateway and standalone
Realtime spans within the requested window, up to the 48-hour retention. It
subdivides searches that reach the trace limit and returns an error if the
limit still applies at one second or less. The output lists counts, public-page
404s, failure rates, cancellations, nearest-rank p50/p95 durations, and feature
labels. Public-page 404s are excluded from the failure rate. Cancellations
remain in its denominator. Failure rows group by reviewed activity and error
category, with a count and latest UTC timestamp. Session loss is an error
signal without a duration. Missing rows mean no matching stored events in the
window. For an individual trace, open the
Jaeger UI through the same tunnel and search `http.request`, `frontend.flow`,
`frontend.vault.phase`, `frontend.usage`, `realtime.operation`, or `auth.session.lost`
under `web-gateway`. Filter using `feature`, `operation`, `flow` or `phase` as applicable.

The authenticated app also offers a bounded dashboard and an instrumentation
example. See [owner observability setup](observability-dashboard.md).

### Disable export

In an authorized operational change, remove the three receiver settings together
to disable export, then verify application readiness. An earlier executable may
also require its retired tracing toggle when rolling back. Review any IaC plan
separately, including proposed variable deletions. Retain Jaeger storage for its
configured retention interval.

References: [Jaeger storage](https://www.jaegertracing.io/docs/2.22/storage/badger/),
[Collector Docker images](https://opentelemetry.io/docs/collector/install/docker/),
and [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production).

### Browser error reporting

The gateway mounts browser error and performance intake for the public Astro site
on `SITE_ORIGIN`. Angular uses browser error listeners for fixed, local
diagnostics. Automatic client capture and delivery on the public site require an
active browser opt-in. The privacy dialog lets a visitor send one selected sanitized report
while automatic sharing is off. Accepted reports use the same bounded server
export to the authenticated private OTLP receiver when it is configured.
Platform-managed telemetry must independently satisfy the capture policy.

The independent Angular Node executable owns its telemetry runtime and closes
it on SIGTERM/SIGINT.
`APP_VERSION` optionally supplies a bounded numeric service version; otherwise the
service version is `unknown`. The Node composition and executable import
backend telemetry.

The gateway mounts the Angular composition with its existing telemetry runtime;
Angular does not initialize or close a second SDK. The gateway browser intake uses
the Astro asset allowlist and owns the permit and correlation signing key,
rate-limit store, and shutdown.

Astro's browser listeners distinguish unhandled exceptions and rejections.
Source positions come from approved asset frames. The browser inspects those
frames locally and sends only verified positions. Intake validates each report
and its signed permit.

The browser POSTs individual reports to `/telemetry/errors`; it never receives
collector credentials. `/telemetry/config` supplies a short-lived reporting permit
and a public build asset allowlist with `Cache-Control: no-store`. POSTs require the
configured Origin, JSON content, a valid HMAC-signed permit and at most 2 KiB of
uncompressed input. Extra fields and arbitrary values are rejected with fixed
error codes. The process has a shared budget of 120 intake requests per minute,
including configuration reads. Nive’s intake limiter keeps a shared count without
storing IPs or browser identifiers. [Railway’s request logs](https://www.gonive.com/en/privacy/#railway-request-logs)
are separate. Performance uses a separate fixed budget. Exhaustion drops telemetry
while normal application routes continue. The limiter reuses the installed
`express-rate-limit` memory store with fixed error/configuration and performance
keys; the owning executable closes that store during shutdown. This public
reporting endpoint is not proof of a human user or trustworthy error.

The approved `frontend.error` span has only:

- `operation=frontend.error`, `outcome=client_error` and the existing three resource fields.
- `frontend.application`: `web-site` for the gateway's current browser intake.
- `frontend.error.code`: `unhandled_exception`, `unhandled_rejection`, `request_failed` or `startup_failed`.
- `frontend.error.kind`: `Error`, `TypeError`, `RangeError`, `ReferenceError`, `SyntaxError` or `unknown`.
- `frontend.screen`: `home`, `ui` or `unknown`; no raw route or history.
- An optional verified `code.asset` build fingerprint, `code.line` and `code.column`.
- `frontend.release`: the current approved asset-set fingerprint when a code location
  was verified, otherwise `unknown`. It is not a client-provided release value.

No raw error object, message, stack, URL, query, body, credential, cookie, IP,
user agent, customer identifier, baggage, event or exception is exported. Source
positions are accepted only when the asset exists in the executable's immutable
build and the position is inside that file. Third-party scripts and stale assets
produce unlocated reports rather than unverified code references. There is no
session replay, interaction tracking, persistent browser ID or external RUM SDK.

For explicitly observed API failures, `x-telemetry-context` carries a server-issued
HMAC-signed reference to that request's random trace/span IDs. The intake verifies
its signature, purpose and five-minute expiry before linking a browser error to
that backend trace. Invalid references are discarded and the browser error starts
a fresh root trace. Incoming `traceparent` remains ignored. Signing keys are random
and process-local: restarting or crossing replicas invalidates old references and
permits. Such reports may be dropped until the next permit refresh; there is no
shared key store or cross-replica delivery guarantee.

Angular and Astro production builds emit hidden source maps. The gateway and
Angular Node executable reject direct and percent-encoded `.map` requests before
static/SSR handling. Keep the matching build artifact privately while debugging;
rebuilding different source is not equivalent. Jaeger stores only code fingerprints
and positions, not the source maps or source contents. To resolve a location locally:

```sh
node tools/deployment/resolve-browser-error.mjs \
  --directory dist/apps/web/site/client \
  --asset <code.asset> --line <code.line> --column <code.column>
```

The command uses Node's built-in source-map reader and prints the original source
path and line and column. Keep source maps available only to operators with access
to the private build artifact and review source paths before sharing resolved
locations.

Verification includes reporter tests, real site requests, the site-to-app round
trip, source-map access denial, intake privacy and abuse tests, and the pinned
Jaeger integration check. The
latter stores and inspects an accepted browser error linked to its backend request,
then also checks restart persistence and collector outages. Initial failures before
the reporting script starts and telemetry delivery after leaving a page remain
best effort. Error grouping and a dedicated error-tracking dashboard are outside
this initial implementation.

### Browser performance reporting

Astro uses a revocable browser choice for automatic error and performance
reporting. GPC and DNT take precedence. The performance module
loads only on a document that started with a valid grant, so accepting on an
open page does not read that page's buffered measurements. Revocation disconnects
the observers, clears their pending aggregates and prevents further sends.
Server diagnostics and export follow their own configuration. SSR does not
initialize browser observers.

Capture uses the pinned navigation timing instrument and disconnectable browser
performance observers. A synchronous allowlist
copies approved numbers before creating SDK records. Only CLS, FCP, INP, LCP,
TTFB, DOM interactive, DOM content loaded and load completion are transmitted.
No URLs, query strings, metric IDs, client timestamps, DOM targets, attribution,
interaction history, exception details, or arbitrary SDK records are sent.
Timings are milliseconds, rounded to two decimals and capped at 300,000; CLS is
dimensionless, rounded to four decimals and capped at 10. All values must be finite
and nonnegative. Measurements use the document's initial screen category.

The browser sends strict reports to `/telemetry/performance`, using the same
origin, permit, payload limit and credential/referrer omission as errors. Reports
contain only the fixed application, fixed screen and up to eight unique named
measurements. The server independently rejects unknown fields, applications,
categories, duplicates and out-of-range values. Client trace context is ignored.
A separate 12-attempt browser budget leaves the error budget intact. The server
also uses a separate fixed 120-request performance budget per minute, preserving
the existing 120-request error/configuration budget. Permit refresh, replica
limitations, no-retry behavior and best-effort unload delivery also apply to performance.

The approved `frontend.performance` span contains `operation=frontend.performance`,
`outcome=success`, `frontend.application`, `frontend.screen`, and numeric
`frontend.performance.<name>` attributes for `cls`, `fcp`, `inp`, `lcp`, `ttfb`,
`dom_interactive`, `dom_content_loaded` and `load`. Its random
IDs are server-generated; its span duration measures ingestion, not browser work.
The numeric attributes hold the actual browser measurements. These spans use the
existing authenticated private OTLP tracing export and existing resource allowlist.
The server also records same-named histograms (`ms`, or `1` for CLS) with only
application and screen attributes for configured metric readers. No external
metric exporter or browser-facing collector is enabled.

FCP/TTFB/navigation measurements can arrive after load; INP needs an interaction,
and final Web Vitals may arrive on visibility change. Browser support varies.
The reporter stops SDK emission on destruction; underlying Web Vitals listeners
may remain installed due to the upstream library's lifecycle limits. Error capture
continues to use the existing custom path. See the
[browser library](../libs/web/shared/observability/README.md#browser-performance)
for the capture and lifecycle policy.
