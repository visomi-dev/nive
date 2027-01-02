# Persistence retention and expired synchronization history

This is a provisional development contract implemented in
`PersistenceMaintenance`. It does not schedule work or authorize live deletion.
Provider backups, WAL, disk erasure and public privacy publication require separate
operational configuration and permission.

## Explicit bounded execution

The object-backed Vault endpoint
`POST /vault/tenants/:tenantId/scopes/:scopeId/domains/:domain/maintenance`
accepts only `{ "limit": 1..100 }`. The technical test harness also exposes
maintenance for its inline scopes. Maintenance uses the configured manifest and server
clock. It rejects caller dates, retention overrides and unknown fields. Each
phase handles at most that many rows. The caller must have a current verified
session, Origin/CSRF protection, delete authority, tenant ownership and the correct
domain authorization scope. Membership, writes, quotas and maintenance serialize
under the same tenant transaction lock. A database failure rolls back the
transaction. Object cleanup runs after that commit.

The response contains six counts: expired receipts, scrubbed SaaS records, purged
SaaS rows, compacted events, scrubbed encrypted tombstones and expired challenges.
It contains no record IDs, content or cryptographic material. Repeat batches until
eligible work is exhausted. No loop, scheduler, pool, listener or cleanup starts
merely by importing application code. Product operations must separately decide
when to invoke this endpoint; the implementation only invokes it in isolated tests.
Expired enrollment challenges can be removed before any key registry is initialized.
Cleanup derives only their authorized scope and never bootstraps a key to permit deletion.

Object-backed Vault workspaces also accept the owner operation in normal
composition. Backup uploads verify members in groups of up to 16 during the
60-second reservation. Publication waits for every member to pass verification.

Maintenance reports two additional counts for confirmed object cleanup.
`abandonedObjects` counts reclaimed objects from the expired upload reservation.
`publishedObjects` counts objects reclaimed from the reclamation queue, including
abandoned uploads moved there. Both share the request's object deletion limit.
If the limit is reached, the reservation retains the remaining object IDs for
the next run. A storage failure leaves the cleanup records available for a
subsequent run.

## Receipt expiry without executing an old request again

SaaS mutations and opaque writes now require canonical lowercase UUIDv7 operation
IDs. They contain immutable Unix-millisecond issuance time and random bits using
the [RFC 9562 section 5.7 layout](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7).
The public RFC A.6 vector is tested. Runtime adapters supply secure randomness;
this is not an authentication token, client identity, nonce or monotonic counter.
The timestamp is already part of the opaque adapter's declared timing metadata.

The retry window is the maximum of one day, `offlineWindowDays`,
`deletionGraceDays` and `tombstoneDays`. The server rejects issuance times more
than five minutes ahead or at/before the end of that window with the static
`operation_expired` error. The ID cannot acquire a newer issuance time while
remaining the same operation. Exact authorized retries within the window retain
the existing fingerprint/result behavior. Changed bodies still conflict; current
membership, device approval, generation and signature checks still apply.

Receipts can be deleted only after their server creation time is older than the
complete retry window plus the five-minute future allowance. Thus receipt expiry
does not turn an unchanged old request into a new mutation. A retry after expiry
must not silently acquire a new ID. An explicit client/domain decision can rebase
the retained encrypted change, with a new ID, nonce, revision, head and signature.
Changing content under the old ID is never retry logic.

This refines the still-unreleased provisional v1 contract in this branch. Old
UUIDv4 mutation IDs are rejected, not silently converted. The additive migration
marks previously unclassified SaaS receipts `unclassified`, preserving them rather
than guessing a domain for deletion. Old opaque event/receipt timestamps default
to migration time, conservatively restarting their retention age. Any actual
preexisting installation would need an explicit reviewed compatibility/backfill
plan; none is migrated by this task.

## SaaS content

`activeDays` measures age from creation, consistent with the existing read/list/
search/export filters. Maintenance scrubs title/body and marks eligible records
deleted at their effective expiry. Physical row deletion follows
`deletionGraceDays`; explicit user deletion already scrubs content immediately.
Grace does not keep a readable copy of deleted content. `activeDays: null` disables
automatic active-age expiry, not explicit deletion or receipt expiry. Work is
restricted to the exact tenant/scope/domain, including owner-only records whose
retention is fixed by that product policy. Retention maintenance does not grant
the owner a content-read bypass.

The current opaque adapter rejects non-null `activeDays` at composition. A server
cannot create an authenticated encrypted expiry tombstone. Pretending otherwise
would silently violate either retention or synchronization integrity. A future
client-authored expiry policy needs its own verified lifecycle before enabling it.

## Opaque history and tombstones

Maintenance compacts only a contiguous prefix older than the maximum of the
offline, tombstone and deletion-grace windows, at or below the latest valid
state checkpoint signed by an active device of the current generation. Without
that checkpoint, maintenance cannot advance the floor. A fresh event stops the batch even
if later events have older timestamps. Missing cursors or predecessor mismatch
abort rather than hiding corrupted history. The stream retains a monotonic floor
cursor and the exact checkpoint at that floor, atomically with prefix deletion.
The current head, latest live encrypted units and revision sequence remain intact.

A request beyond the current head still fails `sync_rollback_detected`. A request
below the retained floor, including cursor zero, needs a signed checkpoint.
Clients that have not opted in or lack an eligible checkpoint receive
`sync_history_expired`.
A request exactly at the floor must present its exact checkpoint. Requests above
the floor retain normal checkpoint/order/AEAD validation. An old SQL restore
cannot be legitimized by advancing/clearing a client pin or accepting a server
snapshot. A compromised server is not a trusted source of a new anchor.

After an encrypted tombstone is both older than the horizon and covered by the
compacted floor, its ciphertext is removed. A minimal gravestone retains object
ID, revision, generation, cursor/checkpoint and deletion metadata. It still counts
against the scope unit quota. Deleting that revision fence would let stale creates
resurrect an object. A deliberately authorized later revision can represent a
domain-chosen recreation; replaying an old operation or expected revision cannot.
Gravestone metadata is retained for the scope's lifetime, not advertised as full
metadata erasure after the ciphertext retention window.

### Object-backed history

Object-backed streams use the same signed checkpoint ceiling and retention
windows. At publication, the API verifies the signed state against the
ciphertext, then saves the proof and immutable references needed for recovery.
A recovery pull fetches and verifies the referenced envelopes and rechecks
current authority before returning them. The client verifies and imports the
same signed state format as for inline storage.

When maintenance compacts an event, it records the object ID for reclamation
in the same PostgreSQL transaction that removes the event and advances the
floor. An object can be reclaimed only after it has no remaining event, current
unit, tombstone ciphertext or checkpoint snapshot reference in its scope.
For example, an older revision can stay live solely through the latest signed
snapshot until a later checkpoint replaces it. Tombstone fences keep their
revision metadata after their object reference has aged out.

Maintenance selects eligible keys under the tenant lock and issues idempotent
S3 deletes after the database commit, outside the lock. Published keys cannot
be reused by a push, and checkpoint publication can only copy current
references at the checked head. A crash after the commit can leave orphaned
objects. The next maintenance run can retry those keys, including a key S3
already deleted before the API recorded completion. A concurrent pull that
loses an object to compaction can retry from its pinned cursor. The paths and
database records are scoped to the authorized Vault workspace.

## Expired clients and recovery boundary

The browser and local runtime verify the signer, scope and full state before atomically importing
the checkpoint and resuming from its head. It preserves the exact pending
ciphertext for explicit rebase, including across storage reopen. On failed
verification or import the previous pin, units and outbox survive. A legacy floor
without a checkpoint needs a surviving complete replica to sign the current
state. Increasing retention cannot recreate deleted history.

The [key and sync contract](persistence-keys-sync.md#authenticated-recovery-after-history-compaction)
describes generation changes and why freshness cannot be proved after total
device loss.

No Nive recovery actors, custody or consent are selected here. Independent protocol
review, physical devices/native runtimes and provider operations remain release
gates. The maintenance implementation and negative tests are development work;
those gates are not reasons to defer that code or silently weaken its checks.

## Vault space usage

`POST /vault/tenants/:tenantId/scopes/:scopeId/domains/private-resources/space-usage`
uses version 1 and an enrolled device's authorization over the session CSRF token.
Personal and Household members with read access receive
`{ usedBytes, limitBytes, historyCleanupEnabled }` when the warning switch is on.
Usage is the current unit bytes plus retained event bytes, the same accounting
used for writes. The warning applies at 80% of the 64 MiB limit. When the switch
is off, the signed read returns `{ "enabled": false }` before querying usage.

## Automatic cleanup release gate

Removing the snapshot signer invalidates the proof for an ordinary device below
the floor. During the ensuing rotation, even a caught-up device's signed pull
cannot publish a replacement. Removing a different device leaves the proof
eligible until rotation changes the generation.

After rotation completes, the next successful signed sync from a surviving
replica with the retained anchor and the necessary keys can publish a snapshot
for the new epoch and generation. Chromium fixtures with PostgreSQL and S3
demonstrated this for both removal cases. The returning replica verified the
replacement, preserved its pending write for review, and applied the reviewed
replacement once.

A rotation that stops after revocation can leave ordinary devices below the
floor unable to sync. An authorized manager can finish the key change. A
surviving replica needs to unlock and sync with the new key to make a fresh
checkpoint available. If every eligible replica with the retained anchor is
gone, ordinary sync alone cannot recover. Verified enrollment through a
recovery identity may allow recovery using an older-generation checkpoint
with the necessary historical keys. That path has its own freshness limits.
The live ciphertext and pending local edits survive a failed recovery.

The gateway runner defaults to off. Under the tenant lock it requires a
`ready` registry and a retained snapshot signed at the current epoch and
verified for the current generation. It compacts history older than 30 days
and scrubs eligible tombstones. The owner operation handles receipt, challenge,
and upload reservation expiry. PostgreSQL retains the runner's reclamation
records until S3 deletion is confirmed. A later membership change can still
invalidate the snapshot.

Before turning cleanup on, the owner must decide how to handle (1) a removal
whose key change never finished and (2) loss of every up-to-date device.
Compaction has no undo. Old activity loses authorship, and provider backups
can retain deleted history for up to 27 additional days.
