# Device authority and opaque synchronization v1

Status: provisional branch implementation. This document records reversible
technical choices, not independent protocol approval or production acceptance.
See [the ADR](../adr/persistence-saas-zk-hybrid.md),
[crypto bytes](persistence-v1.md), and [executed evidence](../../reviews/persistence-milestone.md).

## Authority and enrollment

Cloud identity, current membership, inherited scope grants, and possession of a
client key are distinct requirements. A verified session may request a five-minute
challenge, read authorized ciphertext and public device metadata. It cannot obtain
plaintext or silently enroll a recipient into an existing key scope.

Enrollment binds product, domain, tenant/group/resource key scope, generation,
owner, device, request, fresh 256-bit challenge, expiration, P-256 signing SPKI and
RSA-3072 encryption SPKI. ECDSA uses SHA-256 and a fixed 64-byte IEEE-P1363 `r || s`
signature, not ASN.1 DER. RSA uses exponent 65537, OAEP SHA-256/MGF1-SHA-256 and a
contextual UTF-8 label. Public keys use SPKI DER. See the shared contract's exact
array encodings; JSON object property order is not the signed enrollment message.

The challenge is consumed in a committed transaction before verification. A failed
attempt requires a fresh challenge. Only the tenant owner may bootstrap an absent
key scope, using possession proof. Bootstrap is permanently unavailable once that
registry exists, even after all devices are lost. Existing scopes require a
current authorized identity's signature, the applicable approval authority, recipient
membership/grant, and an individually contextualized encrypted delivery. The
server validates proof and binding but never constructs or unwraps that delivery.

Sync actions sign the product, domain, key scope and generation, exact authorized
target, signer device, operation ID, current roster epoch, and SHA-256 of the
canonical action body. `deviceActionMessage` defines the version 2 signed array.
Writes hash `{protocol, operationId, expectedRevision, head, envelope}` in that
field order. Pulls and notification subscriptions sign distinct messages bound
to the session. An inherited tenant or group key can serve more than one stream,
and each proof is valid only for its signed target and domain.

Inline and object-backed storage share the same scope policy, current device,
and request proof checks. The API rechecks object-backed pulls after fetching
ciphertext and rechecks each watch before delivering a cursor. Realtime cursors
are routed by stream target and domain. A zero cursor signals reconciliation for
the affected membership or target. Pulls may continue during rotation for
devices that remain current. Pushes and watches require a ready key scope.
Encrypted key delivery checks the same current recipient status at its key
scope and returns the current signed membership record containing that
recipient's encrypted grant.

Recipient fingerprints cover the full enrollment message. Backed Vault
review links use a single 8-digit code and OPAQUE. The recipient is the OPAQUE
client and the approving device generates the OPAQUE server setup and
registration record in memory for this attempt. Both peers derive the OPAQUE
identifiers from the account, key scope, generation and request. The recipient
identifier also binds its device ID, enrollment fingerprint and proof signature.
The approver identifier binds its device ID, signing key, and membership pin.
The approver wraps the data key only after authenticating the recipient. The recipient pins the approver's key
only after successful client authentication.

The HTTP relay stores three public messages in order, once per pending challenge.
Socket notifications prompt a fresh HTTP read. The code and private login state
are held in memory. A reload before the final message requires a fresh request
and code. The recipient can resume after that message using its locally recorded
public signer pin. The manual protocol fixture compares both
fingerprints.

The delivery endpoint returns the signed enrollment or rotation record granting
the current generation. The client verifies the signed log against an independent
checkpoint before opening any recipient delivery.

### Household recovery authority

A full browser session with active Household access can approve its own recovery
identity and v1 encrypted copy using an active browser device of the same account.
The recovery identity can sign approval of a replacement browser device for that
same account after recent account verification. Each path checks the scope,
generation, checkpoint, signed proof, active signer and delivery capacity under
the tenant lock. Existing Household pairing and invitation authorization still
applies. Local-runtime sessions and runtime signing identities have no added
recovery authority.

An owner or co-admin can retire an ordinary member's exact old recovery identity
with a signed revoke and rotation in one transaction, once the member has an
active encrypted copy enrolled after the retiring identity. The server identifies
the retiring account from the signed roster and verifies that account's newer
copy. The approver receives no words or encrypted copies belonging to that member.

Household member removal verifies the departing account and the exact current
signed removal set under the same lock used by enrollment. If enrollment changes
the head before removal, the caller must review the refreshed set. If removal
commits first, the removed account loses access to approval and pending
challenges. An interrupted rotation retains the write barrier. Each remaining
identity receives a delivery, including the surviving accounts' recovery identities.

### Enrollment after rotation

A new device starts at cursor zero and must authenticate retained events, including
obsolete revisions and tombstones. Receiving only the current DEK is insufficient
after rotation. The optional `history` array is an explicit grant of up to 64
earlier-generation recipient deliveries, sorted by strictly increasing generation.
The current authorized sharing device signs the entire normalized approval body;
the server never creates historical keys or infers consent to distribute them.
The same recipient, challenge/fingerprint, product, domain and key scope must bind
every delivery. Duplicate/current/future or substituted contexts fail with
`device_proof_invalid`. Omitting a generation needed by retained replay fails
with `device_history_required` before enrollment commits. A failed attempt still
consumes its challenge. HTTP body limits also apply to the complete request.

The client opens current and historical deliveries from verified membership
records using each grant’s generation-specific binding.
`BrowserVault.deliverHistory` prepares a grant only from an already locally held,
PRF-wrapped historical key in the same scope. After verification,
`BrowserVault.installHistory` wraps that key under
the recipient's own PRF context with its local encryption budget exhausted.
It preserves the selected current writing generation. Historical decryption
unwraps the retained local key transiently, checks AEAD under that exact generation,
and clears temporary key/plaintext bytes on success, failure and lock races.
The historical PRF context retains its owner, device, credential, origin and vault
use. The generation remains part of the HKDF and AES-GCM context for each wrapper.

Historical grants disclose the retained ciphertext history protected by those
scope keys, including older revisions; they cannot restrict an old DEK to selected
records. A product that forbids that disclosure needs a separately authenticated
complete-state bootstrap instead. This branch deliberately retains full AEAD
replay and introduces no server-trusted snapshot or historical-key derivation from
the current DEK. Re-encryption, deleting history or skipping AEAD is not a fallback.
Revoked recipients receive no future generation. Old keys cannot decrypt new data;
previously copied history cannot be cryptographically revoked retroactively.

`SyncReplica` requires the known `KeyDomain` generation and accepts a minimum
roster epoch in addition to its durable pin. New recipients use the verified
membership head’s generation and signed epoch. The example also
retains its known current vault binding as a generation floor. Old control state is rejected even
when old event AEAD can now be verified. Pins, revisions and pending writes still
commit through the existing atomic IndexedDB rules. Missing local historical keys
raise `recovery-required` without advancing the pin or clearing the outbox.

Active binding selection also checks locally retained key-wrapper metadata through
`IndexedDbVaultStorage.getCurrentKey`. The example rejects a cloud request to open
an older generation when a higher wrapper is already present in that same local
key scope. Explicit archival reads continue to use their selected historical key.
This requires no local schema migration and does not claim detection after trusted
local state is erased or lost.

Below the compacted floor, an opted-in replica can import [eligible signed state](#authenticated-recovery-after-history-compaction).
Otherwise the API returns `sync_history_expired`. Historical grants alone cannot replace removed events.

## Revocation and rotation

Revoking a device makes its delivery unavailable and enters `rotating`. Writes stop until a
single transaction validates a new generation's delivery for every remaining active
device and installs all of them. A partial/failed request leaves the barrier in
place. Old-generation writes and stale roster signatures fail. An interrupted
rotation can be retried against the unchanged state with an authorized device.
The signed removal retains the signer so it can complete rotation.

Membership resets/revocations and changed grants conservatively revoke that user's
devices across the tenant and require rotation for affected key scopes. Rejoining
does not reactivate old device keys or grants. This is deliberately more restrictive
than attempting to infer whether a nested role change preserved every permission.

Revocation cannot erase plaintext, old ciphertext or keys already copied by a
client. Remaining authorized clients can retain old generations to decrypt history;
new writes use the current generation. Historical re-encryption is a client domain
operation, never server decryption. Generation/epoch counters are bounded, fail
closed on exhaustion, and require a separately reviewed migration before reset.

## Signed membership checkpoints v2 (VIS-126)

### Checkpoint and records

The proposed checkpoint is the unpadded base64url encoding of the SHA-256 digest
of the UTF-8 bytes of the following `JSON.stringify` array.

```text
["visomi.vault-membership", 2, ownerId, product, domain, scopeTuple(scope),
 epoch, generation, members, previous, transitionDigest]
```

The owner, product, domain, scope tuple and generation use the same values as
`keyDomainId`. Each member is `[deviceId, signing, encryption, kind]`, with
canonical SPKI encodings and kind `device` or `recovery`. Sort by device ID using
a locale-independent comparison and reject duplicate IDs. `previous` is the
preceding checkpoint digest and is `null` at genesis. `transitionDigest` is the
unpadded base64url SHA-256 digest of the canonical signed payload. Distinct
signature encodings of the same payload represent the same transition.

Version 2 membership signatures cover the UTF-8 bytes of the following
`JSON.stringify` array. Strict schemas fix the property order inside `change`
and recursively normalize enrollment proofs and deliveries before serialization.

```text
["visomi.vault-membership-transition", 2, ownerId, product, domain,
 scopeTuple(scope), epoch, generation, signer, previous, change]
```

`generation` is the resulting generation. The signed `change.kind` selects the
transition, and `change.memberKind` identifies a newly enrolled member's kind.
The verified predecessor and the signed fields determine the resulting members
and checkpoint `next`. The wire record carries the payload, its version,
`next`, and the signature. The signature and `next` are outside the payload.

- `bootstrap` is self-signed using the first device's signing key and binds its
  full possession proof, including the proof's signature, and its kind. An
  initial recovery identity is enrolled in a following `approve` record.
- `approve` adds a member at the current generation. It signs the existing
  approval body, including the recipient proof, current delivery and any history
  deliveries, along with the new member's kind.
- `revoke` signs the device IDs and removes exactly the named
  members. The product requires confirmation of the affected identities and
  keeps the device making the decision. A device-only revocation keeps recovery identities. Household member removal names
  only that account’s active devices, runtimes and recovery identities in the scope.
- `rotate` signs the deliveries. It preserves the signed member
  set after revocation and advances the generation by exactly one. A surviving
  device generates a fresh DEK and delivers it to exactly those members. Each
  delivery binds the registered recipient and the target generation.

Except at genesis, the signer must be active in `previous`. Each transition
advances the signed epoch. An unsigned administrative freeze can block writes,
but cannot advance the signed epoch or change the verified members. An unlocked
verified member reviews and signs the removals before distributing a fresh DEK.
The server compares and sets the head against `previous` in the transaction
that verifies signer authority, appends the record, and commits the state change.
Exactly one transition can succeed from a given predecessor. A client encountering
a concurrent change verifies the new head before retrying or asking the user to
confirm a changed set of removals. After an interrupted revoke the verified head
supplies the surviving recipients for the rotation.

### Trust anchors and verification

- Bootstrap pins its independently computed `(epoch, checkpoint)` locally.
- Both pairing peers include the approver's claimed epoch and checkpoint in the
  OPAQUE server identifier, alongside the existing approver identity. The
  approver supplies those values from its verified local membership state. The
  recipient checks the OPAQUE exchange before pinning the authenticated values.
- Recovery TXT v4 and legacy TXT v3 include `Checkpoint:` and `Epoch:` in the recovery data.
  V4 encrypts the recovery identity with a key derived from six separately saved words. New backups store a versioned encrypted copy on the server and derive its key from 12 user-held words. The copy authenticates the same recipient binding, approver and membership pin.
  The file pins the checkpoint that enrolled its recovery identity. Recovery
  validates the file's scope and identity, verifies membership from that pin,
  and requires the identity to be active at the verified head. If the identity
  stays active through later rotations, any subsequent current-generation
  delivery is verified against the signed log. History grants are taken from the
  verified approvals and rotations for that identity. Recovery grants the new
  device the current DEK and the history needed for authenticated replay.

Personal and Household can use the same words through independent v1 copies.
Each scope generates its own recovery keypair, salt and nonce. Associated data
continues to authenticate the scope, account, signer, challenge, generation and
pin. The browser verifies the caller’s own Personal copy before reusing the
words in Household backup settings. During fresh-browser recovery, the browser
verifies each scope independently. The API has no shared recovery record or
field asserting phrase equality. It can infer reuse by correlating authenticated
requests, such as copy downloads followed by successful scope-specific approvals.
Files and existing per-vault words remain readable. Household backup requests
declare their enrollment purpose for the per-account challenge limit. The API
checks the same limit and recent verification when committing. Recovery-signed
device approvals require signing and encryption keys that have never appeared
in that scope’s signed enrollment history. The shared log verifier and stored
formats remain compatible.

The client reconstructs membership in log order and recomputes the checkpoints,
including the checkpoint matching its pin. It checks the epoch, predecessor,
transition, signer and signature before using a record at or after that anchor.
The verified member set determines eligible recipients. The server roster must
agree with it. Approval dates from the server are display hints. Persist pins
monotonically across concurrent operations and reloads. Advance the local writing
generation only after verifying and installing the corresponding delivery, and
keep older keys for authenticated history. Pairing and recovery at a later
generation carry verified history grants explicitly. The roster advertises
which generations retained replay needs. The server checks the signed grants
against the retained data during enrollment, within the existing 64-grant limit.

The bootstrap device stages its locally computed genesis pin before submitting
the operation so a lost response can be reconciled against the committed log.

Opening, syncing and pairing refresh membership and advance the local pin.
Revoking or rotating requires a fresh fetch and verification of the head within
the same operation before signing. Any intervening local pin change requires
verification against the advanced pin.

### Supported vault data

Every vault starts at generation one and epoch one with a signed `bootstrap`
genesis. Vault data predating signed membership is unsupported. Words-only recovery uses the encrypted copy and an independently authenticated membership checkpoint and epoch. Legacy TXT v3 and v4 pin the same signed membership data.

### Security review

The PAKE and recovery copy or file anchors authenticate the member set at the pinned
checkpoint. Replacing an earlier log with one rooted in a server-controlled
device changes that checkpoint, even if the server replays the genuine approval.
Canonical member kinds and signed removals prevent the server from changing a
recovery identity's kind or treating an unsigned freeze as an approved removal.

The signed epoch, scope, generation and `previous` constrain replay and log
ordering. A gap or a prefix ending below the local pin fails verification. Once
a signed removal is visible in the verified chain, later signatures by that
removed identity fail membership checks. An authorized signer can still approve
a recipient, disclose keys it already holds, or supply a ciphertext that fails
recipient decryption. An honest server serializes
concurrent revokes and requires a new decision against the current head for the
losing request. A device uses a proposed rotation key only after verifying
committed membership and a delivery for that key. The server can deny service or withhold a valid suffix from a
stale client. Refreshing before use and conditional writes prevent stale
membership decisions against an honest server. A pin is a freshness floor. A
malicious server could withhold a revoke and collude with the revoked device to
induce a stale member to deliver a later key on a fork that still includes it.
Closing that risk requires independent authenticated freshness evidence.
A fresh profile using an old recovery copy or file can be shown the earlier prefix in
which its identity was active. It can recover previously granted keys if the
server supplies the old deliveries. Once a client verifies a file’s revocation,
recovery requires a new
identity and file. Revoked identities lack the DEK installed by the genuine
rotation. Data produced by a stale client still using the old DEK retains the
old key's exposure.

Suppose devices A and C survive a signed revoke and both try
to finish rotation from checkpoint `R`. A signs deliveries of fresh key `X` to
A and C. C independently signs deliveries of fresh key `Y` to A and C. Both
records have the same predecessor `R`, epoch, generation and member set. Both
signatures verify against signers active at `R`. Their signed payloads have
different signer IDs and deliveries, so the transition digests and the resulting
checkpoints differ under SHA-256 collision resistance. Compare-and-set commits
one rotation. A server presenting the other cannot match a pin at or after the
committed rotation, and a signed approval naming one rotation's checkpoint
cannot be replayed onto the other. Clients still pinned to `R` have the stale-pin
limitation above.

## Client custody

`WebCryptoDevices` supplies possession and recipient-delivery operations.
`provisionDeviceIdentity` exposes provisioning bytes only to a trusted local
encryption callback, imports nonextractable operational private keys, validates
key-pair consistency on restoration, and clears temporary byte copies. A consumer
must encrypt this material under a device-local PRF-controlled custody key separate
from any shared resource DEK. It must not persist raw private keys, use a shared
resource DEK to protect device signing authority, or send provisioning material to
the API. The Angular development composition uses this independent custody vault and binds
its lifecycle to account cancellation and explicit lock. Physical device guarantees
still require platform evidence.

PRF assertions and derived output remain local. Managed runtimes can retain
temporary copies: byte clearing and dropping references are best effort. Native
secure stores require separate adapters and executed vectors. Browser execution
does not establish hardware-backed custody on every platform.

## Transport and conflict behavior

Inline storage uses private PostgreSQL JSONB ciphertext. With object storage
configured, Nive Vault resources created directly under a tenant can use
private S3-compatible storage for canonical envelopes. PostgreSQL stores the
object references, and the API checks size, digest and generation on server-side
reads before returning an envelope. Signed object URLs stay on the server.
Each authorized target has an independent cursor/checkpoint stream, even when
its key is inherited from a tenant or group. Protocol v1 supports bounded
encrypted records, events, snapshots and tombstones. Domain merge is client-owned.
[`BackupPayloads.read`](../../../apps/web/api/src/db/backup-payload.ts),
[`createPersistenceRouter`](../../../apps/web/api/src/db/router.ts),
[`syncReadSchema`, `syncWriteSchema` and `syncPageSchema`](../../../libs/shared/db/src/lib/sync-contract.ts).

### Sync protocol negotiation

Both peers currently support only protocol `1` and require a minimum of `1`.
For `POST …/sync/pull`, the client sends `protocols` with its head and optional
limit and a current device proof. A singleton request supplies `protocol: 1`
as an implicit offer.
The server chooses the highest common version at or above its minimum and
returns it as `protocol` on the page. The client checks the selection against
its offer and minimum before using the page. Offers contain 1–16 positive safe
integers. Order and duplicates have no effect on selection. All pulls sign
`["pull", offer, cursor, checkpoint, limit, csrf]` using the literal offered
array or the numeric singleton offer. The ordered optional suffixes for writer
state and signed state checkpoints are specified in the
[v1 wire contract](persistence-v1.md#signed-state-checkpoints).

For `POST …/sync/push`, the signed body already contains its `protocol`.
A negotiated request adds `protocols` as transport metadata outside the signed
body. The server requires the selected version to equal the signed body’s
version and verifies the existing device proof before applying the write.
The negotiated receipt adds the selected `protocol` to the original cursor and
checkpoint. A legacy push without an offer keeps the original receipt shape and
implicitly uses v1. The browser offers only the version already signed in its
pending operation and requires a matching receipt before pulling history.
The v1 signed body bytes, idempotency fingerprints and data-envelope bytes are
the same across both request forms. Both forms require device-action framing
version 2. Existing clients must enroll before pulling, and pending requests
signed with the previous proof framing cannot be retried as-is. The personal
runtime continues to use the numeric v1 request form with v2 proofs. On upgrade,
older stored outbox ciphertext is retained. A replica can acknowledge it if
authenticated history shows the exact write. Otherwise it requires resolution.

Negotiation errors use HTTP 400.

| Code                        | Condition                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `request_invalid`           | The request shape or version offer is malformed.                                                        |
| `sync_protocol_unsupported` | The offer contains no common version at or above the server minimum.                                    |
| `sync_protocol_mismatch`    | The push declares a different protocol from the server’s selection.                                     |
| `device_proof_invalid`      | The proof does not verify against the canonical action body, including the push protocol or pull offer. |

A missing proof or a device that is absent, frozen, or revoked yields HTTP 403
`device_approval_required`. A mismatched target, key domain, generation, epoch,
or operation ID yields HTTP 409 `device_state_conflict`.

For sync protocol v2, first deploy server support for both versions and dispatch each payload
to its selected version’s schema and handler. Then clients can offer both on
pull, validate the selection and use it when signing new writes. Keep existing
outboxes pinned to their signed version. Raise a peer’s minimum only after the
rollout accounts for clients and pending writes that still need v1.

### Writes and replica state

Writes require current write/delete authority and a current device signature.
The transaction checks expected object revision, stream cursor, prior checkpoint,
target/key context, current generation, quotas and idempotency. Duplicate identical
requests return the original cursor/checkpoint. Changed bytes under an operation ID
conflict. Role or generation changes can intentionally reject an old retry instead
of making its former authority permanent.

Checkpoints hash the exact `syncCheckpointMessage` bytes. AEAD authenticates the
previous checkpoint and object context; an unkeyed hash alone is not authenticity.
The web replica verifies contiguous order, contextual AEAD, hashes and its locally
pinned generation/epoch/head before committing ciphertext units and the new pin in
one IndexedDB transaction. Old pins, invalid revisions and concurrent tab updates
fail atomically. Reopening preserves pins and starts without plaintext/key unlock.

The outbox holds a bounded pending encrypted change per stream. Offline/network
failure preserves it. Retries use identical signed bytes. The replica acknowledges a
write only after its exact envelope appears in authenticated history. To resolve a
conflict, `resolve` rebases the chosen local version with an unlocked key against the
current authenticated head and revision, or discards that exact pending operation.
It rejects stale or wrong-operation decisions. A verified nonce-budget rotation
allows [automatic rebase of eligible writes](persistence-v1.md#key-lifecycle-and-nonce-accounting).
Each scope has its own replica and lock lifecycle, so corruption in one stream
cannot authorize discarding others.

Locally pinned checkpoints detect rollback relative to that surviving state. Total
loss of all trusted client state cannot prove server freshness. A restored server
may be behind a surviving client and is rejected until explicit recovery/reconciliation.
No transparency log, remote attestation or universal rollback protection is claimed.

Current history consumes the configured byte quota along with current ciphertext.
Writes append events; explicit owner-only [maintenance](persistence-retention.md)
compacts aged inline and object-backed prefixes only through the latest valid signed state
checkpoint. It retains the floor, current units and tombstone revision fences.
Nive’s object-backed Vault workspaces can
receive realtime cursor hints after publication. The socket checks current
session, scope and device authority at subscription and again before each
delivery. Clients fetch and verify the corresponding history over HTTP.
An object-backed pull authorizes the session, scope and signed device action,
then selects a page of immutable references under the tenant lock. The API fetches
the objects outside the transaction and verifies their size, SHA-256 digest and
envelope generation. Before returning the complete page, it rechecks the session,
scope, device and signed epoch under the tenant lock. This final check orders
disclosure against authority changes. A revocation committed before it denies the
whole page. A revocation ordered after it applies to subsequent requests and can
race delivery of the already-authorized response. The page retains its original
head so an unrelated append during the fetch can be read on a subsequent pull.

An object-backed push commits its staging reservation first, then uploads and
verifies the immutable object outside the transaction. The publication transaction
rechecks authority, the signed epoch and generation, the expected head and revision,
and the live reservation. It commits the reference and receipt and clears the
reservation atomically. A retry uses the same staged key while its reservation
is live, or receives the committed receipt. An expired reservation remains charged
until the abandoned object has been deleted.

### Authenticated recovery after history compaction

The API requests a checkpoint on a ready pull when a nonempty stream
lacks one, its membership epoch has changed, or
the next uncovered event has aged past the retention horizon. A replica signs
only after reaching the advertised head and reading its committed ciphertext
and tombstone fences at that pin. The write condition at the API rejects a
head that has advanced in the meantime. The API keeps one bounded snapshot per
stream. The response includes the live envelopes, so enrollment and recovery
must grant the generations needed by both snapshot envelopes and retained events.
Object-backed snapshots retain references to the live envelopes. Publication
verifies those envelopes against the signed state before rechecking the head
and device authority under the tenant lock. Recovery fetches the envelopes
outside the lock and rechecks authority and the selected proof before delivery.
The [retention contract](persistence-retention.md#object-backed-history) describes
when maintenance can reclaim individual keys.

An expired replica verifies the signer against its independently anchored
membership log. For the current generation, the signer must have been enrolled
at the stated membership epoch and still be an active device. The replica
checks the signed scope and head, the complete state digest, all live envelopes
and its surviving local revision and generation floors. It verifies the next
pull from that head before atomically committing the snapshot, pulled events,
tombstone fences and new pin. Pending ciphertext stays in the outbox until the
user explicitly rebases or discards it.

Where user-held recovery identities are enabled, the signed membership
log proves that the recovered device was enrolled by a recovery identity.
After recovery and rotation to a new generation it may import a checkpoint
from an earlier generation whose signer was active at that checkpoint's signed
epoch. The recovered device needs its historical data-key grants to open the
snapshot. With total device loss, **freshness cannot be guaranteed**. The server
can withhold a newer valid checkpoint or suffix, and the old signature proves
neither when signing took place nor that the offered head is the latest.
Compaction requires a checkpoint signed by a device still active in the current
generation. An expired ordinary replica can wait for a surviving current
device to refresh an unusable checkpoint after revocation or rotation.

Deploy the server's signed-state support before clients opt in. A legacy client
still receives `sync_history_expired` below the floor. Floors created before
deployment need a surviving complete replica to supply a signed state.

[`OpaqueSync.read` and `write`](../../../apps/web/api/src/db/opaque.ts),
[`createVaultWatch`](../../../apps/web/api/src/db/vault-watch.ts),
[`attachVaultWatch`](../../../apps/web/realtime/src/vault/watch.ts).

Encrypted backup imports remain locked and mark the restored wrapper read-only.
An enrolled writer can resume after an authenticated sync verifies history and
reconciles its reservation counter. User-held recovery grants access to the data
key separately from signing authority. See the [v1 nonce policy](persistence-v1.md#key-lifecycle-and-nonce-accounting).

A data-key-only wrapper restores decryption access. Cloud device enrollment
after total signing-device loss requires surviving signing custody or an
enrolled recovery identity. The inline fixture uses `recovery: none`. Nive’s
backed Vault requires the manifest grant `objectBackedRecovery: user-held-recovery-key`.
The owner enrolls a recovery identity and receives a
[encrypted recovery copy opened by 12 user-held words](../../vault.md#recovery-revocation-and-deletion).
