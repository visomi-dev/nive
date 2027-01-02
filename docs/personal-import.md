# Personal finance imports

## Upgrading

Personal saves use the version 5 encrypted index with movement and import
receipt blocks. The reader assembles version 2 for ordinary financial
operations and version 4 where CFDI data is present. Before staging a large
save, Nive checks scope capacity. The last published ledger stays readable
until the new index commits.

Use a runtime that supports sync v2 for every write. A 0.3.0 runtime can read
the index but receives an update-required response for single-object writes.

## Import through the signed vault runtime

Sign in, enroll and unlock the [Nive runtime](runtime.md) before importing. The
runtime reads CSV, XLSX and CFDI XML directly with [`nive_import_file`](runtime.md#mcp-tool-reference).
Use `nive_preview_file` to choose statement columns, then review the import plan.
Use `nive_prepare_import` when you already have structured rows.

The [personal finance import skill](../libs/backend/assistant-import/src/lib/personal-import-skill.ts)
contains the versioned rules for file limits, column mapping, source positions, CFDI,
transfers, review and replay. The cloud assistant and MCP use this runtime content.

For a long statement, choose **Export all rows for review in the terminal** to check
every detail in the next unsaved part. After applying a part, run the same import
again to review the next part. You can resume with the original inputs if you stop
or the connection drops.

## Import a file in the terminal

Open a terminal in the folder with your files or use absolute paths. Preview a
CSV or XLSX file to find the worksheet name and the zero-based column indices.
For a CSV with an ambiguous delimiter, pass `--delimiter` with a comma, semicolon,
or literal tab. Preview shows up to five sample rows per sheet. An XML preview
shows row counts.

```sh
nive import preview ./statement.csv
nive import preview ./register.xlsx --json
```

Save your column mapping as JSON. This mapping works with the example statement
and workbook in the [sample files](fixtures/personal-import/).

```json
{
  "date": 0,
  "dateFormat": "yyyy-mm-dd",
  "kind": 1,
  "amount": 2,
  "currency": 3,
  "note": 4,
  "reference": 5
}
```

```sh
nive accounts list
nive import --file ./statement.csv --account <account-id> --mapping ./mapping.json
nive import --file ./register.xlsx --sheet November --mapping ./mapping.json \
  --new-account "Demo checking" --currency MXN --opening-minor 0
```

Replace `<account-id>` with the ID from `nive accounts list`. For a new account,
the opening amount defaults to zero. Use `--opening-minor` to enter it in signed
minor units. Approve each plan in an interactive terminal. Add `--json`
for a single result on standard output and review prompts on standard error.

Save your RFC before importing CFDI XML so Nive can identify whether you issued
or received each invoice. Run `nive sat rfc` to check the saved value, provide
your RFC to save it, or use `nive sat rfc --clear` to remove it. Saving and
clearing both require terminal approval.

```sh
nive sat rfc <RFC>
nive import --file ./invoice.xml --account <account-id>
```

Repeat `--file` to review multiple CFDI XML files together. Use `--mapping`,
`--sheet`, and `--delimiter` with one file at a time. Each file can be up to
5 MiB, with up to 50 files per import. Imports that include XML accept up to
2,000 rows. A statement can have up to 12,000 rows. Use an existing account for
more than 2,000 rows and approve each part in order. To resume, run the same
command with the original file and options. If you give the import a
`--request-id <UUID>`, reuse it to retry that request.

```sh
nive import --file ./statement.csv --account <account-id> --mapping ./mapping.json --plan-out review.json
nive apply --plan review.json
```

`--plan-out` exports a plan for later approval. For a long statement, it exports
the next unsaved part. Apply that plan and rerun the export for the following
part. Plan files contain plaintext financial details and have owner-only
permissions.

## Import a structured batch in the terminal

Use `--batch` when you already have structured rows.

```sh
nive import --batch batch.json
```

This sample batch creates a demo account and imports one expense.

```json
{
  "requestId": "1b4e320f-4cfe-455d-bddc-e5cc050dd987",
  "groups": [
    {
      "account": { "name": "Demo checking", "currency": "MXN", "openingMinor": "0" },
      "rows": [
        {
          "source": { "format": "csv", "row": 2, "reference": "demo-1" },
          "kind": "expense",
          "date": "2026-10-12",
          "currency": "MXN",
          "amountMinor": "725",
          "note": "Demo books",
          "category": "Books",
          "needsReview": false
        }
      ],
      "budgets": []
    }
  ]
}
```

To export and review in two steps:

```sh
nive import --batch batch.json --plan-out review.json
nive apply --plan review.json
```

The terminal collects unresolved choices, then shows the final actions, account and budget effects,
and the SHA-256 digest for confirmation. Declining or canceling leaves the ledger unchanged. If the
ledger changes before apply, prepare a fresh plan. Exports contain plaintext financial
details and are created with owner-only permissions.

## Review SAT invoices in one batch

Save your RFC with `nive sat rfc <RFC>` in a terminal or `nive_set_owner_rfc` through
your assistant. To review a batch with your assistant, use `nive_sat_import`
with the absolute path to the folder or ZIP you downloaded from SAT. Your
assistant must support approval forms. To review the batch in a terminal, run
this command.

```sh
nive sat import ./sat-download
```

Add `--json` to send the result to standard output as JSON. Nive reads the files
locally and recognizes invoices by fiscal folio. Review possible matches and
approve the batch to link invoices to existing expenses. When more than 10
expenses match, Nive narrows the list to expenses dated from 35 days before
through 7 days after the invoice date. If that leaves zero or more than 10
matches, Nive offers no match for that invoice. The import creates no expenses
or pending invoices, and the original files are not saved in Nive.

If a save stops partway through, run `nive changes list` or `nive_list_unsaved_changes`
to find the remaining links. Review and approve them again to resume. Groups
already confirmed stay saved, and you can resume without the folder or ZIP.

Include the SAT metadata text file to identify cancelled invoices. Without it,
the XML cannot show whether an invoice was cancelled. Review up to 2,000 files
and folder entries at a time, with up to 100 MB of expanded data and 50 MB per ZIP.

## Prepare an import with Codex

Put the file in a folder you can open with Codex. Giving Codex access to a file shares its
contents with your AI provider. In this flow, Nive receives the proposed rows and source
details. Nive does not receive or forward the original file. Use a PDF with selectable text.
Scanned PDFs and OCR are outside this workflow.

1. [Build, link and unlock the Nive runtime](runtime.md#build-and-connect). Take note of the
   workspace path, vault origin and runtime directory. The CLI and Codex use the same runtime directory.
2. Open a terminal in the folder with the file. Run Codex with Nive as a stdio MCP server and
   disable `nive_import_file` and `nive_preview_file` to use the structured import flow. In this
   example, `nive_root` is the absolute path to the built workspace, and `NIVE_WEB_ORIGIN` and
   `NIVE_RUNTIME_DIR` are set for your linked runtime.

   ```sh
   codex exec --ignore-user-config --ephemeral --sandbox read-only --skip-git-repo-check \
     -c 'mcp_servers.nive.command="node"' \
     -c "mcp_servers.nive.args=[\"$nive_root/dist/apps/cli/runtime/main.mjs\"]" \
     -c "mcp_servers.nive.env.NIVE_WEB_ORIGIN=\"$NIVE_WEB_ORIGIN\"" \
     -c "mcp_servers.nive.env.NIVE_RUNTIME_DIR=\"$NIVE_RUNTIME_DIR\"" \
     -c 'mcp_servers.nive.disabled_tools=["nive_import_file","nive_preview_file"]' \
     'Prepara la importación de este archivo en Nive y exporta el plan para que yo lo revise en la terminal. Marca solo las filas con datos faltantes o ambiguos. No inventes datos.'
   ```

   Name the destination account if Codex cannot tell which account to use. Ask for a terminal
   export explicitly. In the tested `codex exec` version, an import could return `cancel`
   when Codex requested an approval form with no terminal export.

3. Open the exported plan with the `nive apply --plan` command Nive returns. Check the
   destination account and compare amounts, dates, currency and references with the file.
   Resolve any rows that need review. At the final prompt, enter `y` to save or `n` to decline.
   Keep the exported plan private because it contains readable financial details.

### Results with sample files

Each format ran in a separate `codex exec` session. Nive saved no transactions during
preparation or after declining. Approving in the terminal saved the reviewed transactions.
Preparing and applying the same source again added no duplicate transactions. All five approved
transactions appeared in the web vault at a 390 px viewport. With the runtime vault locked,
Codex received `locked` and the vault revision stayed the same.

| Fixture                                                        | Date       | Codex CLI | Sandbox   | Result | Limits                                                                                                            |
| -------------------------------------------------------------- | ---------- | --------- | --------- | ------ | ----------------------------------------------------------------------------------------------------------------- |
| [Bank statement (CSV)](fixtures/personal-import/statement.csv) | 2026-12-26 | 0.178.0   | Read-only | Pass   | Three transactions. The first prompt made every row skip-only.                                                    |
| [CFDI 4.0 invoice (XML)](fixtures/personal-import/invoice.xml) | 2026-12-26 | 0.178.0   | Read-only | Pass   | One PPD invoice saved as pending. Without an owner RFC, Codex left its direction blank and flagged it for review. |
| [Register (XLSX)](fixtures/personal-import/register.xlsx)      | 2026-12-26 | 0.178.0   | Read-only | Pass   | One worksheet and one transaction.                                                                                |
| [Receipt (PDF)](fixtures/personal-import/receipt.pdf)          | 2026-12-26 | 0.178.0   | Read-only | Pass   | One page and one transaction. Codex used `pdftotext`.                                                             |

The interactive Codex approval form was outside this validation.

## Import a file in the browser

Open **Personal finances**, unlock the vault, and choose **Import a file on this device**.
Choose the destination account. Map CSV or XLSX columns by position and use
**CSV separator** if the separator needs to be set manually. For a card or loan
payment, choose **Transfer**, select whether money left or entered the statement
account, and choose the other account. For an invoice, save your RFC to identify
whether you issued or received it. If you correct your RFC with the file selected,
Nive refreshes the review for your approval.

Check each row against the source, choose actions for ambiguous rows, and approve
the batch. If the ledger changes before saving, review the refreshed statement
plan or select the XML file again. On replay, the browser displays
**Already imported** beside recorded rows.
Update connected assistants before approving an import with items.

Use the [sample statement](fixtures/personal-import/statement.csv) to try the browser flow. The
[import skill](../libs/backend/assistant-import/src/lib/personal-import-skill.ts)
covers how review handles invoice items, settlements, transfer links and replays.

## Import debt payments already in today’s balance

Set the movement type to **Transfer** and choose the funding account and the loan or credit
card. Review the exact values, then select **These payments are already in today's balance**
if both accounts already reflect those payments. The option starts unchecked.

The review shows each affected account’s balance before and after these payments, the count
and total, and whether its starting balance will change. Approve once to save the payments
with their original dates and adjust the starting balances together. Payments dated this
month count toward this month’s payment progress. Future payments and other rows follow the
usual import rules. Link the other statement’s row to the existing transfer when you import
the second side.

Editing or voiding a payment later changes the balance as usual. The starting balance
adjustment remains in place. This can also change the balances shown for earlier dates.
The app assigns transfer accounts one row at a time. For a longer history, use a structured
batch in the CLI or through your assistant.
