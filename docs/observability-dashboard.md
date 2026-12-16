# Owner observability dashboard

Open **Observability** from the authenticated workspace sidebar or mobile menu.
The route is `/app/en/admin/observability` in English and
`/app/es/admin/observability` in Spanish. It uses the same operation, flow,
vault phase, and session loss classifications as the
[telemetry health report](deployment.md#auth-and-vault-health-report).

The dashboard queries the previous 24 hours on refresh. Jaeger searches for up
to 100 traces per span name, and the dashboard flags windows that reach that
search depth. Counts describe returned spans. The command-line report can split
full windows into smaller searches for a more complete count. Failure rate is
the fraction of returned events that were rejected or errored. Cancellations
remain in the denominator and have a separate count. Latencies are nearest-rank
p50 and p95 in milliseconds. Session loss has no duration. The Household
section shows the same measurements for Household API operations. Each section
shows up to 20 recent failures with their UTC timestamp, controlled outcome,
and activity name.
Search by activity and time in Jaeger through the
[private SSH tunnel](deployment.md#auth-and-vault-health-report).

An unset query configuration shows **disabled**. A successful search with no
matching spans shows **no matching traces**. Invalid configuration, timeouts,
upstream failures, and malformed or partial responses show **query failed**.
The API returns only the fixed error state for a failed query.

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
what gets stored. The API uses Jaeger's v3 HTTP `GET /api/v3/traces`, with four
fixed span-name searches scoped to `web-gateway`. Searches share a five-second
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

The dashboard's **Run example** action calls a synthetic, read-only endpoint
with no inputs. The endpoint returns HTTP 204. It works with either browser
diagnostics preference and with Jaeger querying disabled.

1. **Name the server operation.** The API's [example route contract](../apps/web/api/src/observability/router.ts)
   uses `observability_example` as its static operation ID. Register
   `observability.example` in the [HTTP operation allowlist](../libs/web/backend/shared/src/lib/observability/lib/http-operations.ts).
   Match the static route before authentication through the
   [API's existing operation matcher](../apps/web/api/src/app.ts).
   The HTTP middleware emits `http.request` with the fixed operation name,
   validated status, and outcome from the response lifecycle. A 204 is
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
