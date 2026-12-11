# Personal finance imports

## Import through the signed vault runtime

Sign in, enroll and unlock the [personal runtime](personal-runtime.md) before importing. The
agent reads the files you share with it and sends a structured batch to `nive_prepare_import`.
Nive accepts up to 50 rows across up to eight account groups. Name each destination by its
existing account UUID or provide the name, currency and opening amount for a new account. Use
exact minor-unit strings, such as `"725"` for MXN 7.25. Source locators can include an attachment
position, sheet, row, page or transaction reference. When available, provide each row's `file.digest`
as the SHA-256 of the original file and `file.position` with the source row and, when applicable, its
sheet or page. Without file identity, Nive uses the exact structured batch and the row's position
in it. Keep original files, paths and credentials out of the batch. Financial details shared with
the agent may be visible to its model provider.

Each group may specify weekly, biweekly or monthly category limits. Supply the first date
of the period as `periodStart` with `periodKind`, or use `month` for a monthly limit. Use the
destination account's currency and unique earlier `basisMonths` with observed expenses in the
category. Nive proposes posting clearly new bank rows, skips recorded bank references for the
same account and direction, and shows saved outcomes for replayed source rows. The owner chooses
whether to post, skip, or link ambiguous rows to eligible movements. A bank reference found
only on voided movements requires a post or skip decision. For CFDI evidence, the owner can
link the invoice to a payment or confirm settlement before posting it as a movement.

If a destination is missing, incomplete, or unavailable, the tool returns `needs_review` with
the affected group positions. A row with uncertain or missing values can be skipped in review.
Correct those values and prepare the batch again to post or link the row.

The runtime presents a draft with the rows, account and budget effects, and a SHA-256 digest.
Accept the MCP client's human approval form to approve the selected actions.
If the client lacks form elicitation, the tool exports an owner-only plan file and returns the
terminal command. `exportPlan: true` requests the same handoff explicitly.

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
ledger changes before apply, prepare a fresh plan. To replace an older export, save its embedded
`batch` as a JSON file and prepare it with `nive import --batch`. Exports contain plaintext financial
details and are created with owner-only permissions.

The vault stores the request UUID, batch digest, approved plan digest, and each row's outcome
in the same encrypted write as the approved changes. Retrying the identical approved plan or
preparing the same input with the same request ID returns `already_applied`. A recorded request
ID with changed input or choices returns `import_conflict`. A new request ID for the same source
rows can be reviewed to add a receipt while keeping their saved outcomes.

## Import CSV or CFDI in the browser

Open **Personal finances**, unlock the vault, and choose **Import CSV or CFDI on this device**.
For a UTF-8 comma-delimited statement, map the header columns by position. Correct ambiguous
fields and choose what to post, skip or link. A CFDI 4.0 XML supplies its total, currency, issue
date and stamped UUID when present. Confirm settlement or link it to a saved charge. Approve
the reviewed batch to save it to the encrypted vault. The browser reads the file locally.

A synthetic statement for the browser flow is available in
[the import fixtures](fixtures/personal-import/statement.csv).
