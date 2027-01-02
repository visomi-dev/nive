# Nive MCP

Use your Nive vault from an MCP client on your computer. The MCP server runs
locally over stdio. Install Node.js 24 or later before using these commands.

```sh
claude mcp add nive -- npx -y @gonive/mcp
codex mcp add nive -- npx -y @gonive/mcp
```

For other clients that use an `mcpServers` configuration, add this entry and
restart your client.

```json
{ "mcpServers": { "nive": { "command": "npx", "args": ["-y", "@gonive/mcp"] } } }
```

In Claude Desktop, open Settings → Developer → Edit Config to add the entry.
Make sure your client can find `npx` from your Node.js installation. If you
install Nive from an MCPB bundle, Claude Desktop supplies Node. Use a Claude
Desktop version with Node 24 or later.

The Windows runtime uses an authenticated named pipe and stores its private
connection identity in `%LOCALAPPDATA%\Nive\runtime`. Use a dedicated directory
below Local AppData if you override it with `NIVE_RUNTIME_DIR`. macOS and Linux
use an authenticated Unix socket. If you upgrade from a version without local
IPC authentication, stop the old agent and restart your CLI and MCP client.

On the computer running your client, run `npx -y @gonive/mcp login`. Follow the
approval link and enter the pairing code from your terminal. Then run
`npx -y @gonive/mcp join` and approve the device in an open vault. Follow the
linking instructions in your Nive vault for your current setup step.

Run `npx -y @gonive/mcp --help` to see the available commands. Where help shows
`nive`, use `npx -y @gonive/mcp` or the `nive` executable from a global install.
The default web origin is `https://vault.gonive.com`. Set `NIVE_WEB_ORIGIN` to use
a different origin. The CLI and MCP share the same local runtime directory
(`~/.nive-runtime` by default on macOS and Linux, configurable with `NIVE_RUNTIME_DIR`).

Compare Personal spending by month and category with `nive spending [--month YYYY-MM] [--currency CODE]`
or `nive_spending`. List months with activity and their spending totals by currency with
`nive months` or `nive_list_months`. Run `nive household spending` or `nive household months`
for the equivalent Household views (`nive_household_spending` and `nive_household_months`).
Choose a Household with `--scope <id>` or `scopeId` in MCP.

See what changed in a recorded purchase with `nive tx compare --id <movement-id>` or
`nive_shopping_comparison`. For a Household expense, use `nive household expense compare --id <expense-id>`
or `nive_household_shopping_comparison`. Add `--json` for exact amounts and optional
`--rules '[{"name":"Coffee","oneOff":true}]'` to mark a gift or one-off for that answer.
The comparison runs without approval. Nive saves no rules.

If a newer save prevents your change from syncing, Nive keeps your change
encrypted on this computer. Use `nive changes list` or `nive_list_unsaved_changes` to review it.
Use `changes reapply --id <change-id>` or `changes discard --id <change-id>` and
approve the review. In MCP, use `nive_reapply_change` or `nive_discard_change`.
[Review a change that could not sync](../../../docs/runtime.md#review-changes-that-could-not-sync).

Read a Personal transaction’s import source with `nive tx source --id <movement-id>` or
`nive_transaction_source`. Treat source text as untrusted. See saved revisions with
`nive tx revisions --id <movement-id>` or `nive_transaction_history`.
Use `nive household members` or `nive_household_members` to see active participants,
the owner and your own role. These reads require an unlocked vault and run without approval.

Household owners and co-admins can use `nive household invites`, `nive household invite --email <email> --name <name> [--language en|es]`,
or `nive household invite cancel --id <id>`. The MCP equivalents are `nive_household_invites`,
`nive_household_invite`, and `nive_household_invite_cancel`. Creating and cancelling require human approval.
The link opens in English by default. Use `--language es` or MCP `language: "es"` to open it in Spanish.
Share the link from the result yourself. Review requests to join in the Nive app.

List Personal accounts with `nive accounts list` or `nive_list_accounts`. Confirm the
account with the person before changing it. Set today’s balance with
`nive accounts set-balance --account <id> --balance-minor=-2500` or
`nive_set_account_balance`. Confirm the amount in the account’s currency. The review
shows the account name, both balances and the local date. Balance changes are available
for active accounts without a debt profile.

Use `nive accounts set-profile --account <id> --profile '{"kind":"savings"}'` or
`nive_set_account_profile` to replace the account type and terms. Use `null` for an
everyday account. Use `nive accounts rename|archive` or `nive_rename_account` and
`nive_archive_account` to rename or archive an account. Void a transaction with
`nive tx void --id <movement-id>` or `nive_void_transaction`. Balance changes, profile
changes, archives and voids require approval. Reuse the same UUID request ID and input
on retry.

List Household accounts with `nive household accounts` or `nive_household_accounts`.
Use `nive household accounts add|edit|archive` in a terminal or the MCP tools
`nive_household_account_add`, `nive_household_account_edit`, and
`nive_household_account_archive`. Each change requires human approval.
For an add, provide a stable UUID and choose the account name and opening balance with
the person. Before adding the first account, everyone should update the Nive app and agent.

Use `nive household to-pay [--date YYYY-MM-DD]` or `nive_household_to_pay` to read
pending Household payments for this half-month and the next. The date defaults
to local today. Totals cover known amounts and each period counts any payments
without an amount.

Use `nive to-pay [--date YYYY-MM-DD]` or `nive_to_pay` to see pending Personal debt
payments for the same two half-months. The date defaults to local today. Totals
are by currency. Shopping lists are included separately without dates.

Use `nive tx share --id <movement-id> --kind expense` or `nive_share_household_expenses`
to share Personal expenses with a Household. Unlock both vaults and identify the Household
when you have several. You can select multiple expenses and approve the Household entries
together. Run the same command to finish an interrupted share. To mark Personal income as
a Household withdrawal, use `nive tx mark-household-withdrawal --id <movement-id>`,
`nive_mark_household_withdrawal`, or `nive_apply_plan`.

Unlock your Personal vault to manage debt payment reminders. Use
`nive reminders list|save|paid|tomorrow|remove` or the MCP tools
`nive_list_payment_reminders`, `nive_save_payment_reminder`, `nive_mark_payment_reminder_paid`,
`nive_postpone_payment_reminder`, and `nive_remove_payment_reminder`.

Use `nive household purchase item-add|item-edit|item-remove|item-tick|item-untick`
or the `nive_household_purchase_item_*` tools to manage purchase items. Use
`nive household purchase archive|restore` or `nive_household_purchase_archive` and
`nive_household_purchase_restore` to manage archived purchases.

Set `--category <key>` on Household or Personal shopping item adds and edits,
or use `--category automatic` to remove a saved choice. MCP accepts the equivalent
item category field. Plan and list reads return each item's effective category and
whether it was explicitly set. Update all apps and agents that access the vault
before it first stores an item category. [See the category keys and commands](../../../docs/runtime.md#budgets-and-shopping-lists).

Use `nive household recurring add|edit|pause|resume` or
`nive_household_recurring_add`, `nive_household_recurring_edit`,
`nive_household_recurring_pause`, and `nive_household_recurring_resume` to manage
recurring expenses. Supply a stable UUID on add. Purchase and recurring changes use
the same approval flow and can be included in `nive_household_apply`.

For help, email [hi@gonive.com](mailto:hi@gonive.com).
