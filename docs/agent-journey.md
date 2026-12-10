# Local MCP agent journey

The [authenticated browser spec](../apps/web/app-e2e/auth/agent-journey.auth.spec.ts)
uses the official MCP SDK over stdio against the compiled personal runtime and
its local vault agent. Playwright creates a synthetic personal vault, deposits
a synthetic opening deposit and a prior-month grocery expense, and pairs the
runtime through the web UI. The prior expense provides the budget's observed
spending history.

The MCP client reads the existing ledger and submits two grocery movements and
one monthly budget as a bulk import. The test rejects a tool argument that
claims approval and checks the terminal handoff for a client without form
elicitation. It verifies that declining leaves the ledger unchanged and that
changing the budget changes the reviewed SHA-256 digest. It kills the MCP
process and vault agent with a confirmation pending, then unlocks the
restarted agent, verifies the original ledger, and approves the plan over a new
MCP connection. Retrying the same import with the same request ID leaves one
copy of each write. A client without elicitation can still enter a daily
movement. Reads and writes are refused while locked and after device revocation.

The web app syncs the vault and shows each account, movement, and budget once.
The test checks the local runtime diagnostics, gateway logs, and actual API
trace exports in the isolated auth fixture for the synthetic financial amounts,
descriptions, and identifiers. MCP results and the human review prompt contain
the ledger details needed to use the vault. The auth fixture has no metrics
exporter.

Run the same spec for each auth browser. Give concurrent runs separate port
blocks and Playwright output directories. The auth fixture provisions its
disposable Postgres and S3 services through rootless Podman Compose.

```sh
DEV_PORT_BASE=24400 pnpm nx run web-app-e2e:e2e --configuration=auth --args="--project=auth-chromium --repeat-each=3 --retries=0 --fail-on-flaky-tests agent-journey.auth.spec.ts"
```

The managed agent, Private Files, and a physical iPhone are outside this
journey's coverage.
