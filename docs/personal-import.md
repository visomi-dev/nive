# Personal finance imports

## Import through the signed vault runtime

Sign in, enroll and unlock the [personal runtime](personal-runtime.md) before importing. The
agent reads the files you share with it and sends a structured batch to `nive_prepare_import`.
Nive accepts up to 50 rows across up to eight account groups. Name each destination by its
existing account UUID or provide the name, currency and opening amount for a new account. Use
exact minor-unit strings, such as `"725"` for MXN 7.25. Source locators can include an attachment
position, sheet, row, page or transaction reference. Keep original files, paths and credentials
out of the batch. Financial details shared with the agent may be visible to its model provider.

Each group may specify weekly, biweekly or monthly category limits. Supply the first date
of the period as `periodStart` with `periodKind`, or use `month` for a monthly limit. Use the
destination account's currency and unique earlier `basisMonths` with observed expenses in the
category. Nive skips rows whose source reference already identifies a movement in the
destination account. Matching amounts, dates and movement types without a shared reference
require a decision, even when the descriptions agree. The runtime reports these rows and new
CFDI evidence for review. Use the browser importer to choose whether to post, skip or link
each row. A CFDI invoice alone does not establish payment.

If a destination is missing or incomplete, or a row has `needsReview` or a null field, the
tool returns `needs_review` with one-based group and row positions. Resolve these with the person
before resubmitting. Review covers the entire batch.

The runtime presents the plan, which includes the batch, duplicate decisions and a digest of
the ledger it was reviewed against. Accept the MCP client's human approval form to apply.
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

The confirmation in the MCP form or terminal binds approval to the plan's SHA-256 digest.
Declining or canceling leaves the ledger unchanged. If the ledger changes before apply, prepare
a fresh plan. Files used for export contain plaintext financial details and are created with
owner-only permissions.

The vault stores a receipt with the request UUID and batch digest in the same write as the
approved changes. Retrying the identical batch and request ID returns `already_applied`.
A recorded request ID with a different digest returns `import_conflict`. A new request ID for
identical content can be reviewed to add its receipt without posting the batch again.

## Import CSV or CFDI in the browser

Open **Personal finances**, unlock the vault, and choose **Import CSV or CFDI on this device**.
For a UTF-8 comma-delimited statement, map the header columns by position. Correct ambiguous
fields and choose what to post, skip or link. A CFDI 4.0 XML supplies its total, currency, issue
date and stamped UUID when present. Confirm settlement or link it to a saved charge. Approve
the reviewed batch to save it to the encrypted vault. The browser reads the file locally.

A synthetic statement for the browser flow is available in
[the import fixtures](fixtures/personal-import/statement.csv).
