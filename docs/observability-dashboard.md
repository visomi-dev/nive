# Owner observability dashboard

Open **Observability** from the authenticated workspace sidebar or mobile menu.
The route is `/app/en/admin/observability` in English and
`/app/es/admin/observability` in Spanish. It uses the same operation, flow,
vault phase, and session loss classifications as the
[telemetry health report](deployment.md#auth-and-vault-health-report).

The dashboard defaults to 24 hours and offers 1, 6, 24, and 48-hour windows.
Select a feature to narrow the results, then select one of its returned backend
operations if needed. An API request with an operation infers its feature when
the feature is omitted. When both filters are supplied, their features must
match. Consented activity for the selected feature stays visible. Each feature's backend charts use 12 UTC buckets
and show volume, failure rate, and nearest-rank p50 and p95 latency in
milliseconds. Expand **View chart data by bucket (UTC)** for the underlying
numbers. A fully covered bucket without requests has zero count and omits the
failure-rate and latency points. Rejected and errored spans count as failures.
Cancellations have a separate count and remain in the denominator.

The **Not found** column counts rejected 404s for the reviewed `site.page`,
`site.unmatched`, and `app.render` operations. These public-page misses,
including bot requests to unknown pages, still contribute to volume and
latency. They are excluded from both parts of the failure rate and from the
failure list. A rate is unavailable if all requests were public-page misses.
404s from API operations, including unmatched API requests, and asset
operations remain failures. Classification uses controlled operation names
and the `not_found` category.

Jaeger searches for up to 100 traces per service and span name. The dashboard
uses Stack's coverage calculation when a search reaches that depth. Badger
ranks each trace by its newest matching span. Coverage starts after the
millisecond containing the oldest of those matches, allowing for ties at the
cutoff. The warning gives the common covered UTC range across all searches,
including both sources of Realtime spans. Summaries, usage, and failure groups
use that interval. The warning states when no complete interval is available.

Nive keeps the 12 bucket boundaries anchored to the requested window.
Buckets that start before coverage have null metrics. The charts show
gaps and the table reads **No data**, including for a bucket with only partial
coverage. A summary can include the covered portion of such a bucket. The
command-line report subdivides capped windows to recover older matches. It
reports an error if a window of one second or less still reaches the cap.

Recent failures group occurrences by reviewed activity and category, with
the count and latest UTC time for each group. Older traces and activity that
carry only an outcome use **Rejected** or **Error**. Household operations and
runtime/MCP activity each retain a separate allowance of up to 20 failure
groups. The **Operations and flows**
section includes the general browser flows, vault phases, and session loss.
**Nive browser flows** lists product-flow phases only. Find individual traces by
activity and time through the [private Jaeger access path](deployment.md#auth-and-vault-health-report).

An unset query configuration shows **disabled**. A successful search with no
matching spans shows **no matching traces**. Invalid configuration, timeouts,
upstream failures, and malformed or partial responses show **query failed**.
The API returns only the fixed error state for a failed query.

## Feature catalog and consent

| Feature                                                                   | Source of dashboard activity                                                                                                                                                                             |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication                                                            | The static auth API contracts, session checks, and consented sign-in, verification, recovery, and session-loss activity.                                                                                 |
| Vault                                                                     | Personal and household vault device, pairing, workspace, sync, and policy operations use the same server contracts. Vault browser activity includes pairing, unlock, and reviewed phases.                |
| Household                                                                 | Membership, directory, invitation, enrollment, and role API operations. Consented activity includes opening the household workspace and the existing invitation flow.                                    |
| Onboarding                                                                | Consented welcome steps and opening Agent setup.                                                                                                                                                         |
| Accounts, transactions, budgets, debt plans, goals, imports, and shopping | Consented personal-finance activity. Local ledger operations use the shared encrypted Vault API when they sync. Server traces cannot identify which finance record or action caused a sync.              |
| Realtime                                                                  | Server handshake, subscription, session check, and notification spans, plus the consented browser session-connect event.                                                                                 |
| Runtime and MCP                                                           | The runtime HTTP intake has its own backend operation and budget. The Agent section groups anonymous CLI commands under CLI runtime and tool calls under MCP when the local runtime opt-in permits them. |
| API, application, website, and observability                              | Fixed entrypoint, rendering, asset, intake, and admin operation labels. Browser opening events use fixed names for reviewed screens and pages.                                                           |

Backend HTTP and realtime diagnostics are independent of browser consent.
They contain reviewed names, controlled outcomes, validated HTTP status codes,
and coarse error categories. The existing **Share browser diagnostics and usage**
setting covers browser feature events, flow timings, visits, performance, and
automatic error reports. GPC and DNT override a saved choice. Feature activity
requires the same live grant at capture and delivery. Revocation cancels queued
and in-flight browser activity requests. Re-enabling sharing creates a new
grant and leaves earlier activity discarded. Usage counts describe events,
without measuring unique people or accounts.

## Grant or revoke owner access

The owner signs up and verifies their email through the normal account flow.
Apply the versioned database migration through the usual release process. On
the application database, confirm the verified account ID, then run the update
using the ID from that result. The example values below are placeholders.

```sql
SELECT id
FROM auth_users
WHERE email = 'owner@example.test'
  AND email_verified_at IS NOT NULL;

UPDATE auth_users
SET role = 'admin'
WHERE id = '<verified-account-id>'::uuid
  AND email_verified_at IS NOT NULL
RETURNING id, role;
```

Confirm the update returned exactly one row. To revoke access, run the same
update with `SET role = 'user'`. The database defaults current and new accounts
to `user`. The API checks the persisted role on every request under a full,
verified browser session. Local-agent sessions have no dashboard access. The
owner can reload the app to see the updated navigation. The API returns 403
without an admin session, and the application route returns 404. Both use
`Cache-Control: private, no-store`.

## Configure the private query connection

The Railway gateway gets `JAEGER_QUERY_URL` from
[`.railway/railway.ts`](../.railway/railway.ts). Set `JAEGER_QUERY_URL` in the
environment of any standalone API executable that serves the dashboard.

| Variable                                         | Value                                                                                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JAEGER_QUERY_URL`                               | `http://${{jaeger.RAILWAY_PRIVATE_DOMAIN}}:16686` on Railway. Use the private query base URL, without an API suffix, credentials or query string. |
| `JAEGER_QUERY_USERNAME`, `JAEGER_QUERY_PASSWORD` | Set both only when the private query endpoint is behind a Basic-auth proxy. The checked-in listener uses private network access.                  |

Keep port 16686 on the private network. The separate authenticated
[OTLP ingestion configuration](deployment.md#collector-configuration) controls
what gets stored. The API uses Jaeger's v3 HTTP `GET /api/v3/traces`, with a fixed
set of span-name searches for `web-gateway` and a `realtime.operation` search
for the standalone `realtime` service. Searches share a five-second
deadline and the API reads at most 2 MiB per upstream response. These settings
and the upstream address are server-only. [Jaeger 2.22 query API](https://jaegertracing.netlify.app/docs/2.22/architecture/apis/)

The API validates activity names and outcomes against the same allowlists used
at capture and validates trace and span IDs before aggregating. It sends
aggregate measurements and bounded failure rows. Trace IDs are used internally
to deduplicate spans. Private upstream attributes, identifiers,
raw exceptions, account information, and collector URLs are excluded. The
dashboard renders data after browser startup, and its snapshot is excluded
from Angular's HTTP transfer cache.

## Instrument an operation end to end

The dashboard’s **Run example** action calls a synthetic, read-only endpoint
with no inputs. The endpoint returns HTTP 204. It works with either browser
diagnostics preference and with Jaeger querying disabled.

1. **Name the server operation.** The API's [example route contract](../apps/web/api/src/observability/router.ts)
   uses `observability_example` as its static operation ID. Register
   `observability.example` in the [HTTP operation allowlist](../libs/web/backend/shared/src/lib/observability/lib/http-operations.ts).
   Match the static route before authentication through the
   [API's existing operation matcher](../apps/web/api/src/app.ts).
   The HTTP middleware emits `http.request` with the fixed operation name,
   feature, validated status, coarse error category, and outcome from the response lifecycle. A 204 is
   `success`, a 4xx is `rejected`, a 5xx is `error`, and an interrupted
   request can be `cancelled`.
2. **Name the browser flow.** Add `telemetry_example` to the shared
   [browser activity allowlist](../libs/web/shared/observability/src/lib/activity.ts).
   The [dashboard action](../apps/web/app/src/app/observability/dashboard/dashboard.ts)
   wraps the same-origin request with `measureFlow`. The wrapper preserves
   normal promise behavior and records the fixed flow, whole elapsed milliseconds,
   and a controlled outcome. The reporter checks the same live automatic
   diagnostics grant at capture and delivery. GPC and DNT take precedence.
3. **Keep the payload small and verify it.** Send technical names, timings, and
   outcomes only. The existing `/telemetry/activity` intake checks the origin,
   signed permit, budgets, and exact payload shape. It emits a fresh
   `frontend.flow` trace independent of the server request trace. In an
   authorized environment with trace export enabled, run the action with
   automatic diagnostics off and refresh after export. The operation should
   appear as `observability.example`. Enable automatic diagnostics, run the
   action again, and look for `telemetry_example` as well. Auth browser tests
   exercise this consent boundary using a synthetic query fixture.
