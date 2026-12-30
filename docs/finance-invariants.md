# Finance invariants

| Invariant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Enforcement                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Amounts use exact, signed minor-unit strings and `bigint` arithmetic. Currency determines the decimal scale. Transfers and account corrections stay in their original currency. Personal totals group by currency. Each household has one currency and expense sharing checks it before copying.                                                                                                                                                                                                                                                                                                                                            | [`ledger.ts`](../libs/shared/finance/src/lib/ledger.ts), [`daily-summary.ts`](../libs/shared/finance/src/lib/daily-summary.ts), [`household-ledger.ts`](../libs/shared/household/src/lib/household-ledger.ts) |
| A balance equals the account's opening amount plus the signed effect of its non-void movements through the requested date. A transfer debits and credits the same amount and changes neither net worth nor spending. Monthly summaries close on the last calendar day. Today shows active-account balances and recent movements through the local date.                                                                                                                                                                                                                                                                                     | [`ledger.ts`](../libs/shared/finance/src/lib/ledger.ts), [`daily-summary.ts`](../libs/shared/finance/src/lib/daily-summary.ts)                                                                                |
| Movement dates are calendar dates. Weeks run Monday through Sunday, half-months split after the 15th, and months end on their last calendar day. Each range includes both endpoints. The local date sets the default period and the current/previous-month correction window.                                                                                                                                                                                                                                                                                                                                                               | [`budget-period.ts`](../libs/shared/finance/src/lib/budget-period.ts), [`change-plan.ts`](../libs/shared/finance/src/lib/change-plan.ts)                                                                      |
| Budget spending is the sum of non-void Personal spending allocated to its account, category and dates. Available equals planned plus approved incoming carryover minus spent. Budget history includes periods with expenses in an established chain, even without a planned amount or approved carryover. Carryovers advance one period at a time, including deficits. Historical edits update spending while preserving approved amounts. Shopping estimates stay outside spending. Projected shopping shortfalls include any existing deficit. A purchase posts one expense. Price suggestions use recorded item amounts and unit prices. | [`budgets.ts`](../libs/shared/finance/src/lib/budgets.ts), [`shopping.ts`](../libs/shared/finance/src/lib/shopping.ts)                                                                                        |
| Edits and voids keep the movement ID and record prior values. Void movements stay visible in history and contribute zero. A bootstrap retry uses its saved receipt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [`ledger.ts`](../libs/shared/finance/src/lib/ledger.ts), [`bootstrap.ts`](../libs/shared/finance/src/lib/bootstrap.ts)                                                                                        |
| Household monthly spending reconciles to personal payments and Household account payments. Contributions reconcile to member subtotals. Voids stay visible in history and contribute zero.                                                                                                                                                                                                                                                                                                                                                                                                                                                  | [`household-ledger.ts`](../libs/shared/household/src/lib/household-ledger.ts)                                                                                                                                 |

Web, CLI and MCP consume these shared calculations. [Seeded Vitest fixtures](../libs/shared/finance/src/lib/finance-invariants.spec.ts) cover reconciliation, transfer neutrality, correction isolation, currency separation and calendar boundaries.

Import reconciliation is outside the scope of this change and will be tracked in a separate issue.

## Expenses paid from Personal for the Household

A completed Household expense link places the amount under **For the Household** in Personal.
The monthly summary groups it by currency and source account. Personal spending, category
allocations, budgets and recent Personal expenses exclude these amounts, including item-category
allocations. A pending copy still counts as Personal spending. A card payment remains a transfer.
Account balances, outstanding debt and cash-based forecasts still use the recorded cash and
debt effects. Budget availability measures the remaining plan, including previously approved
carryovers.

Each vault applies its own voids. Personal uses the completed link as the historical record of
sharing. It keeps that classification after a Household void or departure because those
events are outside the Personal ledger. The classification applies to existing links when
read. Existing ledger formats and stored block totals keep their serialization.

## Household accounts

A Household account balance equals its signed opening balance plus non-void contributions and
incoming transfers, minus non-void expenses and outgoing transfers. All calculations use
`bigint` in the Household currency. A transfer has two distinct accounts and zero net effect
on the Household's combined balance, spending, shopping plan and member totals. Voiding either
kind of entry preserves its history. Editing keeps the original entry ID.

A Household-paid expense contributes to that account's monthly spending. Its stored payer
preserves the participant reference. Members' paid amounts reflect direct payments and their
contributed amounts reflect contributions, including money brought over from Personal. In
Personal, a completed contribution link classifies the source movement as a transfer.

Linked entries, including voids, must be dated on or after each account's opening date.
A recurring template posts from its assigned account beginning with the first due date on or
after opening. Active templates prevent archiving the account. Archived accounts keep their
balances and links. Existing entries can retain an archived account on edit. A Household
can keep up to 20 accounts, including archived ones.

Version 2 counts transfers in the 400-entry allowance shared with contributions. Expenses
retain their separate 400-entry allowance. Version 3 counts all three types in the combined
15,000-entry allowance. Accounts live in the v3 index and transfers in the existing monthly
blocks. An absent account or transfer field stays absent on serialization.

## Household purchases

Household ledgers can contain an optional `plannedPurchases` header field. Block-format ledgers
put it in the v3 index. Each purchase keeps its date, group, optional manual estimate, archived
state, optional expense link, and items. A half-month plan and its group totals are calculated
from purchase dates. The amount left is the estimated total minus the actual amounts of recorded
purchases in that plan. Unrecorded archived purchases stay in history and come out of plan totals.
Deleting a purchase removes its plan data and leaves the linked expense and monthly totals
intact. Purchase and item names, groups, and unit labels reject control characters and lone
surrogates to bound the UTF-8 index size.

Item quantities are positive decimal strings with up to three fractional digits. Multiply each
priced quantity by its minor-unit price using integer arithmetic and round to the nearest minor
unit, with half rounding up. Sum the priced lines when any price is present. Use the manual
estimate when all prices are absent, including a purchase with no items. Repeating into another
half-month clears checks and the expense link. If the original had no priced items and was
recorded, the recorded total becomes the new manual estimate.

Expenses can keep a group and up to 200 item lines. Recording a purchase creates one grouped
expense and links it in the same revision. It copies checked, priced lines if their combined
amount fits the amount paid. If they exceed it, the expense records the paid total and the plan
keeps the original checks and estimates. Voiding keeps recorded item lines and clears the
purchase link. The existing revision conflict check guards purchase and expense writes.
Checklist ticks are idempotent item intents. The browser buffers them in memory and replays them
against the verified ledger after a conflict, dropping intents whose items are gone. A signed
batch already in the encrypted outbox uses the existing sync receipt checks.

Month lists are derived from existing entries and grouped by currency in Personal. Personal
spending uses the monthly summary rules. A refund recorded as income stays income.

## Expense breakdowns

Personal and Household share a 200-item limit, names of up to 60 characters, positive decimal
quantities with up to three fractional digits, and nonnegative amounts and optional unit prices
in exact minor units. A line amount includes any discount and tax. The difference between
the expense total and the sum of its lines is calculated on demand. Adding or editing an expense
rejects a sum above the expense total. Income and transfers carry no items. Voiding an expense
keeps its breakdown in history and removes it from balances, budgets and price history.

Personal budgets allocate each line to its own category or the expense category, then allocate
any unitemized amount to the expense category. The portions reconcile exactly to the expense.
Household has one currency and no item categories. Copying a Personal expense to Household keeps
the quantities and prices and removes the personal item categories.

Item history compares whole names after trimming, folding case and removing accents. It counts
one purchase per non-void expense. It returns the latest line amount and the recorded unit price,
or an exact price derived from amount divided by quantity when that value fits the currency.
Personal returns separate results per currency. Neither the history nor the unitemized difference
is stored. A cleared Personal breakdown stays explicitly empty so importing an invoice again
respects the edit.
