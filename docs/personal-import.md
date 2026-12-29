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

With an existing destination account, the runtime can read up to 12,000 statement rows per
`nive_import_file` call. This is the total across the selected CSV files and XLSX worksheets.
Each file can be up to 5 MiB. An XLSX worksheet can have up to 12,000 data rows plus the header,
with up to 64 columns. The workbook also has limits on decompressed size, worksheets and cells.
Imports that include an XML file still accept up to 2,000 rows.

For a statement over 2,000 rows, review and approve each part separately. Nive shows proposed
totals by account and date range, rows already recorded, and rows that need a decision.
Select **Export all rows for review in the terminal** to check every detail and approve there.
Nive uses a terminal plan when a compact review has more than 20 decisions. Terminal export covers
the next unsaved part. After applying it, run the same import again for the next part.

A part can sync before you approve the next one. If you stop or the connection drops,
run the same import with the original files, mappings, account and request ID.
Nive recognizes saved rows by their original file digest and position. It shows how many parts
finished in this attempt and which rows are already there on replay. A statement with every row
already recorded reports `already_applied`.

For structured data, use `nive_prepare_import`. Nive accepts up to 2,000 rows across up to eight
account groups. For longer histories, send separate batches with distinct request IDs. Keep each
batch and its request ID for retries, and keep original file identities across batches. Blank CSV records do not count toward the limit. When more than ten transactions
match a row, that row offers Skip so you can review the earlier transactions before importing it. Name each
destination by its existing account UUID or provide the name, currency and opening amount for a new account. Use
exact minor-unit strings, such as `"725"` for MXN 7.25. Source locators can include an attachment
position, sheet, row, page or transaction reference. For file-based CLI and MCP imports, provide
each row's `file.digest` as the SHA-256 of the original bytes and `file.position` as follows.

- CSV uses the one-based logical record number, including the header as record 1. A quoted
  field spanning several lines is still part of one record.
- XLSX uses the sheet name and one-based sheet row. Use `sourceSheet` from the file preview when
  present, or `sheet` otherwise. Nive trims names, replaces unsupported characters with
  underscores, and keeps locators within 31 characters. It adds a suffix when needed to
  distinguish worksheets in the same file.
- PDF uses the one-based page and the one-based transaction ordinal on that page.
- A CFDI invoice uses `{"row":1}`. A payment complement uses one row per `Pago`, at the
  file position of that payment's first related document.
  Number the `DoctoRelacionado` elements starting at 1 in XML order across all payments in the file.
  Give every row the same file digest and its own one-based `file.position.row`.

Use the same file identity even when splitting a file across account groups. Without file
identity, the runtime uses the exact structured batch and the row's position in it. Keep original
files, paths and credentials out of the batch. Financial details shared with the agent may be
visible to its model provider.

Each group may specify weekly, biweekly or monthly category limits. Supply the first date
of the period as `periodStart` with `periodKind`, or use `month` for a monthly limit. Use the
destination account's currency and unique earlier `basisMonths` with observed expenses in the
category. Nive proposes posting clearly new bank rows and shows saved outcomes for replayed source
rows. A recorded bank movement automatically skips only the first row with the same account,
direction, reference, amount, and booked date. Other rows with that reference require a post or
skip decision. Record refunds as
income and charges as expenses, both with positive amounts. The owner chooses whether to post,
skip, or link ambiguous rows. A bank link requires an active movement in the destination account
with matching currency, direction, amount and booked date, and a compatible reference and category.
A bank reference found only on voided movements requires an explicit post or skip. Each target
can receive one link per batch for income and expenses. Standalone CFDI invoices can link across dates, including to a
bank payment posted by the same batch. Posting a standalone CFDI invoice requires settlement confirmation.

### Debt payments as transfers

For a payment from checking to a card or loan, set `kind` to `"transfer"`, `category` to `null`,
and add `transfer: { "side": "debit", "counterpartyAccountId": "<card or loan UUID>" }`
for a checking statement. For the card or loan statement, use `"side": "credit"` and the
checking account's UUID. The group account is the account printed on the statement. The review
shows the funding and receiving accounts in that order for either side. Accounts that share a name
have a short ID suffix in the picker and review. New transfers require two different active
accounts in the same currency. A link to an existing transfer can use an archived counterparty.

Nive looks for the same account pair, currency and amount within four calendar days of the
statement booking date. Exact dates appear first and nearby matches remain available. Voided
transfers and earlier versions trigger review. Links go to active movements only. An exact source
replay keeps its original outcome. A verified reference from the same
statement account, side and booking date can skip automatically. Review any manual transfer,
opposite statement side, or changed booking date and choose whether to post, link or skip. When
both sides are in one batch, you can post one and link the other to it. Each side can claim the
same transfer once per batch, including claims from replayed rows. Linking adds statement evidence
and preserves the transfer's booked date, so debt progress counts one payment. Possible matches to
income or expense require review. If the earlier movement also has the same reference on the same
statement account, correct it before posting a transfer. CFDI settlement uses the invoice flow.

If a destination is missing, incomplete, or unavailable, the tool returns `needs_review` with
the affected group positions. A row with uncertain or missing values can be skipped in review.
Correct those values and prepare the batch again to post or link the row.

The runtime presents a draft with the rows, account and budget effects, and a SHA-256 digest.
Accept the MCP client's human approval form to approve the selected actions.
If the client lacks form elicitation, structured import can export an owner-only plan file and return the
terminal command. File preview and import require MCP form approval of the resolved source paths before reading. `exportPlan: true` requests the same handoff explicitly.

To prepare the same structured batch directly from a terminal:

```sh
nive import --batch batch.json
```

For example, this batch creates a synthetic account and imports one expense.

```json
{
  "requestId": "1b4e320f-4cfe-455d-bddc-e5cc050dd987",
  "groups": [
    {
      "account": { "name": "Synthetic checking", "currency": "MXN", "openingMinor": "0" },
      "rows": [
        {
          "source": { "format": "csv", "row": 2, "reference": "synthetic-1" },
          "kind": "expense",
          "date": "2026-10-12",
          "currency": "MXN",
          "amountMinor": "725",
          "note": "Synthetic books",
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

The vault stores the request UUID and digest in the same encrypted write as the approved changes.
It also stores the approved plan digest with new row outcomes and newly learned file identities.
Retrying the identical approved plan returns `already_applied`. When preparing an import
again, choose the account created by the earlier import. Nive names that account when you
choose to create another one for the same source rows. A recorded request
ID with changed input or choices returns `import_conflict`. A new runtime request for the same
source rows can add a request receipt. Skipped CFDI rows can be reviewed again.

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

### Results with synthetic files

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

If the invoice could be one you sent or received, tell Codex your RFC so it can identify your role.
A PPD invoice stays pending until you import the payment complement. It adds no cash transaction.
The interactive Codex approval form was outside this validation.

## Import a file in the browser

Open **Personal finances**, unlock the vault, and choose **Import a file on this device**.
The browser accepts up to 2,000 rows per import. For a CSV or XLSX statement, map the header columns by position. Use **CSV separator** if the
file uses a different separator or automatic detection finds more than one. Choose the destination
account and review the row values. To import a card or loan payment, choose **Transfer**,
select whether money left or entered the statement account, and select the other account. The
review shows both accounts and labels the statement date and movement date for a transfer link.
Save your RFC to identify invoices you issued or received. CFDI 4.0 and 3.3 use the
invoice total, currency, date and stamped UUID. Nive saves PPD invoices as pending.
Each `Pago` in a Tipo P payment complement settles the referenced invoices up to their
remaining balances. The allocations must add up to `Monto`, and the payment, invoices
and destination account must share the same supported currency. A payment complement
never adds a cash movement. Cash movements come from bank statements and other existing
movement sources. Each pending allocation settles the invoice in its recorded account. Nive treats
allocations to invoices already posted by the older importer as recorded. A payment that settles
invoices across accounts settles without a movement link.

Nive offers links when all the settled invoices belong to the selected account. Nive automatically
links a settlement when there is exactly one eligible candidate and it is an exact match.
The existing movement must be active and unlinked, use the selected
account and invoice direction, and match the settled amount in `MonedaP` and the calendar date in
`FechaPago`. The entire movement note must match the other party’s RFC or name, ignoring
case, extra whitespace and equivalent Unicode spelling. Generic RFCs cannot establish
identity. Both sides need a matching reference. The movement’s bank references must agree
with `NumOperacion` or with the complement’s `Folio` as a fallback for a single `Pago`.

You can confirm a proposed link or save the payment on its own. Among active, unlinked
movements in the same account and direction, Nive proposes a movement when the reference
matches or at least two of the amount, date and counterparty match. A missing or conflicting
reference, multiple candidates, competing payments and statement rows awaiting approval require
confirmation to link. When some allocations are already recorded, the review shows how much
this import will settle out of the full payment amount. Nive offers a link only if a single
candidate matches the amount to settle. A movement can link to one payment,
even when that payment settles several invoices.
Voiding the movement or changing its amount, date, account or direction clears the link
and keeps the invoice settlement. An RFC correction keeps each recorded invoice’s
direction. If your RFC is missing or doesn’t match either party, save the correct RFC
while the XML file is selected. Nive refreshes the review with your saved RFC and waits
for your approval before importing anything.
Check uncertain statement values against the source. The review explains each row's status and lists eligible link targets by date and note.
Choose an action for each ambiguous row, review the exact values, and approve the batch to save
it to the encrypted vault. If the ledger changes before saving, review the refreshed
statement plan or select the XML file again to check it against your current RFC.

The browser hashes the original file locally and records each outcome with its source position.
Uploading the same file again shows **Already imported** for recorded rows, including bank movements
you skipped, edited, or voided. You can retry a skipped CFDI invoice or payment complement after correcting the issue.
If you void an invoice movement from an older import and register the invoice as pending, import
its complement again to settle the newly pending allocation. Replay choices are locked, and a browser
batch containing only replays leaves the vault unchanged. A paired browser and runtime recognize
each other's saved outcomes once the vault has synced and the runtime batch supplies the same
file digest and positions. Imported receipts created before row outcomes were available retain
their original batch digest.

A synthetic statement for the browser flow is available in
[the import fixtures](fixtures/personal-import/statement.csv).

## Items on invoices

A received CFDI 3.3 or 4.0 paid in one installment can bring its items into the expense.
Review shows the item count and any unitemized amount. Nive uses the first concept description
for the note when the invoice has items. Each line amount is its original amount less its
discount, plus transferred taxes and less withheld taxes. The importer uses the listed tax
amounts and skips exempt transfers. It reconciles minor-unit rounding on the largest line.

If an invoice has more than 200 concepts, a quantity needs more than three decimal places
after removing trailing zeroes, or the item amounts cannot fit the total, review explains that
you can save the invoice total without a breakdown. A larger document total leaves the
difference unitemized. Refund, income and payment-complement behavior follows the existing
review. Pending invoices do not create an expense.

Select the original account when importing a saved invoice again. Review can add its items
to the existing expense if it has no breakdown and the amounts fit. If someone has already
saved or cleared its breakdown, that choice stays in place. Update connected assistants before
approving an import with items.
