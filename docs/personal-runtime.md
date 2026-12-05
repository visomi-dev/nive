# Nive personal runtime guide

The Nive runtime can create a personal vault, become its first signed member device, and load
the initial ledger. It can also join a vault created in the browser. Both devices read the same
[encrypted vault](vault.md).

## Build and connect

Use Node 24 and the repository's locked dependencies.

```sh
pnpm nx build personal-runtime
alias nive='node /absolute/path/to/nive/dist/apps/personal-runtime/cli.mjs'
export NIVE_WEB_ORIGIN="http://localhost:$(pnpm --silent ports dev)"
```

For local development, use the [gateway Compose setup](development.md#gateway-inside-podman).
Set `AUTH_ORIGIN` to the same origin if you override the Compose default. Use HTTPS for a hosted Nive.

The MCP server can run alongside the CLI. Configure your MCP client to launch the stdio entrypoint.
Give both clients the same `NIVE_WEB_ORIGIN` and, if set, `NIVE_RUNTIME_DIR`.

Use this example for clients that accept the JSON `mcpServers` format. Substitute the
gateway origin you exported above for the example value in either client configuration.

```json
{
  "mcpServers": {
    "nive": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/nive/dist/apps/personal-runtime/main.mjs"],
      "env": {
        "NIVE_WEB_ORIGIN": "http://localhost:8080"
      }
    }
  }
}
```

Use this example for clients that accept TOML.

```toml
[mcp_servers.nive]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/nive/dist/apps/personal-runtime/main.mjs"]

[mcp_servers.nive.env]
NIVE_WEB_ORIGIN = "http://localhost:8080"
```

## Onboarding

After registering, choose **Connect my agent**. Build the runtime, configure your stdio MCP
client if you use one, and run `nive login --email you@example.com`. Paste the printed approval
link into Nive, then enter the six-digit code from the terminal. Nive may ask you to confirm
your identity again. When the agent signs in, setup advances.

Run `nive init` and save your recovery file. If you already have a browser-created vault, run
`nive join` and approve the runtime from an unlocked browser through **Link a device → Review request**.
If the runtime is already linked, unlock it and run `nive accounts list` to confirm the connection.

To link this browser, request pairing in setup, run `nive pair --request <requestId>` in the
unlocked runtime, and enter the eight-digit browser code. Keep the page open while it links
and pulls the encrypted ledger. Once setup is complete, open **Personal finances**. Try asking
your agent “Set up my budget with my accounts.” The agent presents sensitive changes such as
initial accounts, transactions and budgets for approval in the terminal or MCP client. Daily
operations need no approval.

Choose **Set up on the web** to create the vault in your browser and add the first account
and movement there. **Home** links back to agent setup when the account has no ledger data.
When the vault is locked, unlock it so Nive can check your progress.

## Sign in the runtime

```sh
nive login
nive status
nive logout
```

`login` prompts for your account email in a terminal. Use `login --email you@example.com`
when supplying it directly. Open the URL printed by the CLI in a browser signed in to that
account, enter the displayed pairing code, and approve the request. Nive may ask you to
confirm your identity again. The runtime listens over the existing approval WebSocket.
It occasionally checks status for missed notifications and uses bounded backoff if the
socket is unavailable or disconnects. The request ends when the code expires. Press
Ctrl+C to cancel.

The runtime has its own session, shown as **Nive local agent** in **Security → Sessions**.
It can call the vault and finance APIs under their usual access rules. Account-security
changes require a full browser session. Signing in is separate from pairing the runtime
with a vault.

The CLI stores the credential, account ID, origin and sign-in time in
`~/.nive-runtime/account-session.json` (or under `NIVE_RUNTIME_DIR`). The directory must
have mode `0700` and the file mode `0600`, both owned by your user. `status` checks the session
with Nive and shows a masked email. `logout` revokes the session before removing the file.
You can also end it from **Security → Sessions**, and the next `status` will remove the
stale credential.

## Initialize or join a vault

- Run `nive init` to create the vault and its empty personal ledger. Enter a new six-digit PIN
  twice in the terminal. Choose a recovery file location or accept `./nive-recovery-key.txt`.
  Use `--recovery /path/to/key.txt` to specify the location on the command line. The command
  writes a mode `0600` v3 recovery file with the header `# Nive recovery key`. Copy it somewhere
  safe outside the device, then type `saved` to publish the signed enrollment. An existing vault
  requires `nive join`.
- Run `nive join` to enroll the runtime in an existing vault. Enter a new local PIN twice.
  On an already enrolled browser, unlock the vault and open **Link a device → Review request**.
  Enter the eight-digit code printed in the terminal and approve the new member.
- To add the first browser after `nive init`, open **Link a device** in that browser and request
  pairing. Keep the browser request open. Find `requestId` in **Review link for the other device**.
  Run `nive pair --request <requestId>` in your unlocked runtime. Enter the browser's eight-digit
  code and confirm the pairing in the terminal. Then open the vault and Personal finances in
  the browser.

## Unlock and lock

```sh
nive unlock
nive unlock --for 2h
nive vault-status
nive lock
```

The CLI reads the PIN through the terminal with echo suppressed. The MCP tool never asks for a
PIN. The agent locks after 15 minutes of idle time by default. `--for` accepts whole minutes
or hours up to eight hours. Vault use renews the idle window. Realtime events do not renew it.
`nive lock`, `nive logout`, and an agent restart discard unlocked custody.

One process owns the unlocked vault per runtime directory. The CLI and MCP talk to its Unix socket
inside the mode `0700` directory. The mode `0600` socket and directory permissions enforce the
local OS account boundary. Node's socket API does not expose peer credentials. Use a trusted OS
account and trusted MCP client. The agent stores PIN-wrapped keys, encrypted device identity and
replica ciphertext in a mode `0600` file. The runtime holds unlocked keys in memory and clears
disposable buffers on lock. The user-held recovery file is a separate copy of recovery authority.

## Approve the initial ledger

Save this synthetic plan as `plan.json` and run `nive bootstrap --plan plan.json` in a terminal.

```json
{
  "accounts": [{ "name": "Synthetic cash", "currency": "MXN", "openingMinor": "10000" }],
  "transactions": [
    {
      "account": "Synthetic cash",
      "kind": "expense",
      "date": "2026-10-20",
      "amountMinor": "2450",
      "note": "Synthetic books"
    }
  ],
  "budgets": [
    {
      "account": "Synthetic cash",
      "month": "2026-10",
      "category": "Books",
      "limitMinor": "5000",
      "basisMonths": ["2026-09"]
    }
  ]
}
```

Use unique account names as references. A transfer also has a `destination` account in the same
currency. Amounts are strings in exact minor units. The terminal shows counts, every row and the
SHA-256 digest. Type `y` to apply. A script with piped stdin cannot approve the plan.

The `nive_bootstrap` MCP tool accepts `{ "plan": { ... } }` and requests approval with a form in
the MCP client. The form shows the exact plan and its digest. Declining or cancelling leaves the
ledger untouched. If the client lacks form elicitation, ask the tool to export the plan. It will
write a private file under the runtime directory and return its path for terminal review.
The exported file contains the plan in plaintext, so keep it private.

Sensitive operations ask for approval through the CLI's TTY prompt or the MCP client's
elicitation dialog. Any process running as the same OS user, including an agent with shell
access, can call the runtime's Unix socket directly and bypass that approval. The owner
accepted this trade-off for convenience.

Bootstrap writes one encrypted ledger revision through the signed sync outbox. Applying the same
digest again returns the original outcome without duplicating entries. A different plan needs
its own approval and an empty ledger.

## Daily finance and reviewed changes

The runtime must be signed in, enrolled and unlocked. Use `nive login`, `nive init` or
`nive join`, and `nive unlock` as needed. The socket checks membership before reading or
writing. Successful writes go through the signed sync outbox and appear in the browser after
vault sync. The browser labels archived accounts and void transactions. Both remain in
history, and void transactions contribute zero to balances and spending.

| Approval                              | Operations                                                                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daily, applies immediately            | Read queries, add or rename one account, add one income, expense or transfer, change a category or note, set one monthly budget line                                                                     |
| Daily, within the two eligible months | Edit the amount, date, source account or transfer destination when the stored date and any proposed date are both in the current or previous local calendar month                                        |
| Sensitive, review and approve         | Void a transaction, archive an account, edit the amount, date or accounts when either date is outside the two eligible months, apply any multi-write batch or import, or set budgets for multiple months |

Each budget operation sets one limit for its target month. Basis months record the periods
used to inform that limit. Setting limits for multiple months requires a batch.

An account's opening amount and all movement and budget amounts use integer minor-unit strings.
For example, `725` means MXN 7.25, `725` JPY, or KWD 0.725. Transfers and transaction account
corrections stay within the original currency. Archived accounts cannot receive new transactions.
Corrections increment the movement revision, starting at 1, and preserve the movement ID.

### CLI reference

Use `--json` on any finance command. A successful read returns `{"status":"ok","data":{…}}`,
and a successful write returns `{"status":"applied","data":{"results":[…]}}` with one account
or movement reference per operation. A declined terminal review returns `{"status":"declined"}`.
Errors return `{"status":"error","error":"…","message":"…"}` and a nonzero exit code.
Schema errors also return `field`. Prompts and review text go to stderr when using JSON mode.

| Command                 | Arguments                                                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nive accounts [list]`  | `[--as-of YYYY-MM-DD]`. Lists accounts and balances, optionally through the given date inclusive                                                                                                                                                      |
| `nive accounts add`     | `--name <name> --currency <code> [--opening-minor <amount>]`. Opening defaults to zero                                                                                                                                                                |
| `nive accounts rename`  | `--account <id> --name <name>`                                                                                                                                                                                                                        |
| `nive accounts archive` | `--account <id> [--plan-out <file.json>]`                                                                                                                                                                                                             |
| `nive tx [list]`        | `[--account <id>] [--month YYYY-MM] [--category <name>] [--kind <kind>]`. Kinds are income, expense and transfer. Account filters match both sides of transfers                                                                                       |
| `nive tx add`           | `--account <id> --kind <kind> --amount-minor <amount> --date YYYY-MM-DD [--note <text>] [--category <name>]`. Transfers also require `--destination <id>`                                                                                             |
| `nive tx edit`          | `--id <movement-id>` and any of `--amount-minor`, `--date`, `--account`, `--destination`, or `--note`. Use `--plan-out <file.json>` to export                                                                                                         |
| `nive tx void`          | `--id <movement-id> [--plan-out <file.json>]`                                                                                                                                                                                                         |
| `nive tx categorize`    | `--id <movement-id> --category <name>` or `--id <movement-id> --clear`                                                                                                                                                                                |
| `nive budget [list]`    | `[--month YYYY-MM]`                                                                                                                                                                                                                                   |
| `nive budget set`       | `--account <id> --month YYYY-MM --category <name> --limit-minor <amount>`. Repeat `--month` for a reviewed batch. Supply one or more `--basis-month YYYY-MM` if applicable. The basis defaults to the target month. Supports `--plan-out <file.json>` |
| `nive summary`          | `[--month YYYY-MM]`. Defaults to the current local month and returns all-date balances and the chosen month's income and expenses by currency                                                                                                         |
| `nive apply`            | `--plan <file.json>`. Displays the ordered changes and digest, then asks `[y/N]` on the TTY. Redirected stdin cannot approve                                                                                                                          |

Writes accept `--request-id <UUID>`. The CLI generates one when omitted. For reliable automation retries,
supply and persist a UUID before the first call, then repeat the same command and UUID. The signed
ledger commits the result reference together with the change. Identical retries return the original
result, and reusing the UUID for different input returns `request_conflict`.

Example output from `nive accounts list --json` with synthetic data.

```json
{
  "status": "ok",
  "data": {
    "accounts": [
      {
        "id": "10000000-0000-4000-8000-000000000001",
        "name": "Synthetic cash",
        "currency": "MXN",
        "openingMinor": "10000",
        "balanceMinor": "9275"
      }
    ]
  }
}
```

Example output from `nive tx add --json` with synthetic data.

```json
{
  "status": "applied",
  "data": { "results": [{ "movementId": "10000000-0000-4000-8000-000000000002" }] }
}
```

A generic plan contains a UUID `requestId` and ordered `operations`. For example, save this
synthetic plan and run `nive apply --plan change.json`.

```json
{
  "requestId": "10000000-0000-4000-8000-000000000003",
  "operations": [{ "kind": "void_transaction", "movementId": "10000000-0000-4000-8000-000000000002" }]
}
```

The operation kinds are `add_account` with `account`, `rename_account` with `accountId` and
`name`, `archive_account` with `accountId`, `add_transaction` with `movement` and optional
`category`, `edit_transaction` with `movementId` and `changes`, `categorize_transaction` with
`movementId` and nullable `category`, `void_transaction` with `movementId`, and `set_budget`
with `budget`. A budget specifies `accountId`, `month`, `category`, `limitMinor` and
`basisMonths`. An add operation can supply its own `accountId` or `movementId` UUID so later
operations in the same plan can reference the new record. The agent commits the full list
together after approval for its canonical SHA-256 digest. Export with `--plan-out` to write a private plaintext file for later review.

### MCP tool reference

| Tool                          | Input                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nive_list_accounts`          | Optional `asOf` date                                                                                                                              |
| `nive_add_account`            | `requestId`, and `account` containing `name`, `currency`, `openingMinor`                                                                          |
| `nive_list_transactions`      | Optional `accountId`, `month`, `category`, `kind`                                                                                                 |
| `nive_add_transaction`        | `requestId`, optional `category`, and `movement` containing `kind`, `accountId`, `amountMinor`, `date`, `note`, and `destinationId` for transfers |
| `nive_edit_transaction`       | `requestId`, `movementId`, and one or more `changes` fields (`amountMinor`, `date`, `accountId`, `destinationId`, `note`)                         |
| `nive_categorize_transaction` | `requestId`, `movementId`, and `category` (use `null` to clear)                                                                                   |
| `nive_summary`                | Optional `month`                                                                                                                                  |
| `nive_apply_plan`             | `plan` in the generic format above, with optional `exportPlan`                                                                                    |

If a daily tool returns `approval_required`, send the same UUID and operation in a plan to
`nive_apply_plan`. Only the MCP client's human form response can approve from MCP. Declining
or canceling leaves the ledger untouched. If the client lacks form elicitation, the tool
exports an owner-only plan file and returns the `nive apply --plan …` command. Use
`exportPlan: true` to explicitly request that handoff.

## Revoke a runtime member

From an enrolled browser, open **Vault access**, select the runtime under **Another device**, and
confirm **Revoke device**. After verifying the signed removal on the next reconciliation, the
runtime reports `revoked` and removes its local wrappers and ciphertext replica. Reconciliation
uses WebSocket hints and checks status when the connection is unavailable. The server also checks
device authority on every signed sync request. To authorize the installation again, use
`nive join` and approve its new device from a member browser.

## Legacy browser proposal preview

Signed vault membership replaces the browser lease for signed-in runtime profiles. The three preview
tools below remain available in unsigned loopback preview profiles. Their grants and data copy
belong to the legacy browser workflow. For that workflow, enable `LOCAL_AGENT=1` in the Compose
environment, launch the MCP server without a stored account session, and use its owner-only
`pairing-code` within five minutes. Keep port 43871 local to the machine. If both workflows are
needed, use a separate runtime directory for the preview.

1. Open **Local runtime** in Personal finances.
   Unlock the Nive vault, enter the one-use code and confirm trust. An existing import-only
   enrollment can finish its drafts. To enable the new permissions, revoke that enrollment, restart
   the runtime and pair it with a fresh code.
2. Choose the tools to authorize and click **Authorize for 15 minutes**. **Share account names,
   balances and monthly totals** captures a read-only copy of the latest saved web revision.
   **Prepare individual movement proposals** and **Prepare import proposals** are separate grants.
   A fresh authorization replaces the previous selection. Keep the MCP client session and its runtime
   running when you close the tab.
3. Reopen Nive and unlock the vault to see a pending proposal. **Check for proposals** retries
   if the runtime became available after unlock. Review exact values and explicitly approve
   the movement or the import batch. The Web uses its current ledger, so a stale read copy
   cannot authorize or overwrite a write. A proposal remains reviewable after the runtime
   lease expires or the runtime restarts.

### Reproduce with a synthetic movement

Create a fresh test account with an opening balance of MXN 100.00. Grant summary and movement
preparation, leave import unchecked and close all Nive tabs. Ask your MCP client for
`nive_financial_summary` for the test month. Use the account ID it returns and a new UUID to ask
`nive_prepare_movement` for an expense of 725 minor units in that same month. The tool should
return `pending`. Restart your MCP client with the same runtime directory. The summary should return
`locked` until you grant access again.

Reopen the same browser profile. Unlock the vault and review the draft before saving. There
should be zero movements until approval and one afterwards. Reload, unlock, grant summary and
movement preparation again, and ask your MCP client to retry the identical request and ID. It should
return `applied` with a single posting in the web ledger. The new summary should return balance
`9275` and expenses `725`. The tested recovery also drops the encrypted `finish` response after
the runtime processes it. The browser commits the review receipt and posting together, so losing
that acknowledgement leaves the same result.

### Custody, freshness and revocation

The local model follows the device, custody and operation boundaries of v6 M13. The browser
authenticates the user with the account session and the vault unlock. The one-use
pairing code proves local possession. The browser and enrolled runtime authenticate subsequent
control messages with a per-installation key, an expiring one-use challenge and AES-GCM. The
request and response bind the operation, challenge and direction. The browser uses the fixed
loopback address with cookies omitted. The runtime checks the exact configured origin and host.

The owner-only runtime directory stores the device control secret, a commitment to the separate
proposal key, and ciphertext. The runtime generates a distinct AES-GCM key for the current read
copy and retains it only in memory during an active summary authorization. The copy contains the
saved accounts, movement amounts and dates, categories and budget records. It excludes private
notes, attachment references, approval receipts and browser key material. A summary uses the
shared finance calculation and returns the snapshot revision and capture time. To refresh the
copy after a web change or process restart, authorize summary again from an unlocked web vault.
Movement and import grants do not release the read-copy key. A movement-only proposal is checked
against the actual accounts when reviewed in the web vault.

The runtime keeps one encrypted unresolved proposal at a time. The browser retains its proposal
key so it can recover the draft after a runtime restart. It commits the final decision with the
reviewed ledger revision and acknowledges the runtime afterwards. A lost acknowledgement can be
retried. The financial receipt remains in the authoritative encrypted ledger.

Closing the tab, locking it or signing out suspends web review. A previously granted runtime
authorization expires within its original 15-minute window. Restarting the runtime discards
all active permissions and in-memory keys. Use **Revoke this installation** to record revocation
in the shared vault immediately and discard the runtime copy and pending proposal when reachable.
If the runtime cannot be reached, the local lease may continue until its original deadline.
Retry when it returns. A trusted local OS account and runtime directory are part of this preview.
Software with control of the same OS account or an unlocked process may bypass that boundary.
Revocation cannot recall summaries already given to the MCP client or its model provider.

The separate tab-bound preview remains available for earlier setups. Its grants end on lock,
sign-out, navigation or timeout. This preview keeps data on one computer and does not synchronize
the read copy or the proposals remotely.

### Preview tools and review

| Tool                     | Input                                                                                                                                                                       | Result                                                                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nive_financial_summary` | Calendar month in `YYYY-MM` format                                                                                                                                          | Account names, IDs, currencies, balances and monthly per-currency totals. Enrolled-device summaries include the read copy revision and capture time. |
| `nive_prepare_import`    | Up to 50 structured rows in up to eight account groups, source locators and optional monthly budget lines.                                                                  | Proposal ID and status. The browser validates and reviews the plan before saving.                                                                    |
| `nive_prepare_movement`  | Unique `requestId` UUID and a movement with account ID, type, date, positive minor-unit amount and note. Transfers also require a destination account in the same currency. | A proposal ID and status for the authorized workspace.                                                                                               |

The financial values returned by the summary are decimal strings in integer minor units. For
example, `2500` in MXN means MXN 25.00. Names and values returned in a query may be visible to the
agent and its model provider. Authorize only the capabilities and data you want them to have.

The tab-bound preview queues one proposal at a time for up to five minutes. The paired runtime
keeps one pending proposal until disposition. In Nive, edit or reject the proposed movement. **Review exact values** shows the amount, currency, dates, accounts and
note that will be committed. **Approve and save movement** writes the reviewed version, then the
movement and balances appear in the browser. Reauthorize summary to update the paired copy. Reuse the same request ID on
a retry. Changing a previously used ID's payload is rejected. Approval exists only in the web UI.

For a local check, use a synthetic account and a synthetic expense. Check that the balance changes
once after explicit approval and that refreshing and unlocking the same browser shows the same
movement. Try denying one capability, locking the vault, and revoking the grant. The build's
`personal-runtime:test` target exercises the official MCP client over real stdio with local fixtures.
