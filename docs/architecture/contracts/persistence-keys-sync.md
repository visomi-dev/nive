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
current authorized device's signature, current sharing authority, recipient
membership/grant, and an individually contextualized encrypted delivery. The
server validates proof and binding but never constructs or unwraps that delivery.

Actions sign product/domain/key scope/generation, signer device, random operation
ID, current roster epoch, controlled action, and SHA-256 of the strictly parsed
request body without its authorization field. Clients must construct schema-normalized
DTOs before hashing. `deviceActionMessage` is the signed array encoding. Enrollment
approvals hash `{proof, delivery}` or, for an explicit historical grant,
`{proof, delivery, history}` in that field order. Revocation hashes `{deviceId}`, rotation hashes
`{deliveries}`, and sync hashes `{protocol, operationId, expectedRevision, head, envelope}`
in that field order. Epoch/generation mismatches reject replay; membership is read
again under the same tenant lock as the mutation.

Recipient fingerprints cover the full enrollment message. Backed Vault Example
review links use a single 8-digit code and OPAQUE. The recipient is the OPAQUE
client and the approving device generates the OPAQUE server setup and
registration record in memory for this attempt. Both peers derive the OPAQUE
identifiers from the account, key scope, generation and request. The recipient
identifier also binds its device ID, enrollment fingerprint and proof signature.
The approver identifier binds its device ID and signing key. The approver wraps the data key
only after authenticating the recipient. The recipient pins the approver's key
only after successful client authentication.

The HTTP relay stores three public messages in order, once per pending challenge.
Socket notifications prompt a fresh HTTP read. The code and private login state
are held in memory. A reload before the final message requires a fresh request
and code. The recipient can resume after that message using its locally recorded
public signer pin. The manual flow in the hybrid harness still compares both
fingerprints.

The v1 delivery endpoint retains a signed enrollment or rotation witness.
`WebCryptoDevices.accept` and `DeviceCustody.open` require an independently
trusted signing pin and verify the witness before OAEP decryption.

### Enrollment after rotation

A new device starts at cursor zero and must authenticate retained events, including
obsolete revisions and tombstones. Receiving only the current DEK is insufficient
after rotation. The optional `history` array is an explicit grant of up to 64
earlier-generation recipient deliveries, sorted by strictly increasing generation.
The current authorized sharing device signs the entire normalized approval body;
the server never creates historical keys or infers consent to distribute them.
The same recipient, challenge/fingerprint, product, domain and key scope must bind
every delivery. Duplicate/current/future or substituted contexts fail with
`device_history_invalid`. Omitting a generation needed by retained replay fails
with `device_history_required` before enrollment commits. A failed attempt still
consumes its challenge. HTTP body limits also apply to the complete request.

The client verifies the complete witness and separately trusted signer before
opening either the current delivery or a selected historical member.
`BrowserVault.deliverHistory` prepares a grant only from an already locally held,
PRF-wrapped historical key in the same scope. `DeviceCustody.open` takes an explicit
historical generation while its expected binding remains the current recipient
binding. After verification, `BrowserVault.installHistory` wraps that key under
the recipient's own PRF context with its local encryption budget exhausted.
It preserves the selected current writing generation. Historical decryption
unwraps the retained local key transiently, checks AEAD under that exact generation,
and clears temporary key/plaintext bytes on success, failure and lock races.
The historical PRF context uses the same owner/device/credential/origin binding;
different wrapping credentials are not guessed or recovered automatically.

Historical grants disclose the retained ciphertext history protected by those
scope keys, including older revisions; they cannot restrict an old DEK to selected
records. A product that forbids that disclosure needs a separately authenticated
complete-state bootstrap instead. This branch deliberately retains full AEAD
replay and introduces no server-trusted snapshot or historical-key derivation from
the current DEK. Re-encryption, deleting history or skipping AEAD is not a fallback.
Revoked recipients receive no future generation. Old keys cannot decrypt new data;
previously copied history cannot be cryptographically revoked retroactively.

`SyncReplica` requires the known `KeyDomain` generation and accepts a minimum
roster epoch in addition to its durable pin. New recipients use their verified
current approval's generation and authorization epoch plus one. The example also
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

This pre-release extension preserves existing current-only signed bytes where no
historical grant is needed. A client without historical-grant support must reject
such a witness; strict parsing and `device_history_required` are not bypassed for
compatibility. The example still has no complete recipient approval/rotation UI.
Install an enrollment grant before its delivery is superseded by a later rotation;
the API retains one current delivery, not an unlimited delivery archive. A missed
grant requires a fresh authorized enrollment flow, not trust in a cloud roster.
Compacted/expired history continues to return `sync_history_expired`; receiving old
keys does not reconstruct removed events or authorize resetting a surviving pin.

## Revocation and rotation

Revoking a device removes its delivery and enters `rotating`. Writes stop until a
single transaction validates a new generation's delivery for every remaining active
device and installs all of them. A partial/failed request leaves the barrier in
place. Old-generation writes and stale roster signatures fail. An interrupted
rotation can be retried against the unchanged state with an authorized device.
The last device can be revoked, but that can irreversibly eliminate signing/key
authority when the configured product has no explicit recovery flow.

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
  keeps the device making the decision. The Vault Example includes every active
  recovery identity in a device revocation.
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
- Recovery TXT v3 adds `Checkpoint:` and `Epoch:` to the recovery data section.
  The file pins the checkpoint that enrolled its recovery identity. Recovery
  validates the file's scope and identity, verifies membership from that pin,
  and requires the identity to be active at the verified head. If the identity
  stays active through later rotations, any subsequent current-generation
  delivery is verified against the signed log. History grants are taken from the
  verified approvals and rotations for that identity. Recovery grants the new
  device the current DEK and the history needed for authenticated replay.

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

### Existing unsigned scopes

A scope with no v2 log is legacy. At generation 1 it keeps the existing pairing
and TXT v2 recovery paths. An unlocked device with the current generation key
can sign an upgrade genesis at that generation, including scopes the API
previously rotated. The user confirms the complete current roster and member
kinds as the starting trust anchor. The signed roster preserves the original
enrollment challenges, which may come from earlier generations. The server
checks the generation, roster and rotation requirement against its current
registry when it commits the upgrade. A frozen scope stays frozen until an
authorized device signs the required removals and rotation. Other clients need
an independently authenticated v2 pin before they can rely on that genesis.

### Security review

The PAKE and recovery file anchors authenticate the member set at the pinned
checkpoint. Replacing an earlier log with one rooted in a server-controlled
device changes that checkpoint, even if the server replays the genuine approval.
Canonical member kinds and signed removals prevent the server from changing a
recovery identity's kind or treating an unsigned freeze as an approved removal.
A confirmed upgrade deliberately establishes new trust, since the legacy proof
history is unavailable.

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
A fresh profile using an old recovery file can be shown the earlier prefix in
which its identity was active. It can
recover previously granted keys if the server supplies the old deliveries. TXT
v2 gives a fresh profile no independent evidence that a legacy scope has since
upgraded. Once a client verifies a file's revocation, recovery requires a new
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

The first storage adapter uses private PostgreSQL JSONB ciphertext, without public
object URLs or an external bucket. Each authorized target resource has an independent
cursor/checkpoint stream, even when its key is inherited from a tenant or group.
The server implements explicit v1 negotiation, bounded units, encrypted records,
events, snapshots and tombstones. Domain merge is client-owned.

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
failure preserves it. Retries use identical bytes. The entry is deleted only after
the exact envelope appears in authenticated committed history. Conflicts and
rotation keep the pending copy for an explicit domain rebase with an unlocked key;
there is no blind overwrite or cloud merge. The explicit `resolve` port can rebase
a chosen local version against the current authenticated head/revision, or discard
that exact pending operation. It rejects stale/wrong-operation decisions. The
example exposes both choices after a conflict and does not choose automatically. Each scope has its own replica/lock
lifecycle; corruption of one stream does not authorize discarding others.

Locally pinned checkpoints detect rollback relative to that surviving state. Total
loss of all trusted client state cannot prove server freshness. A restored server
may be behind a surviving client and is rejected until explicit recovery/reconciliation.
No transparency log, remote attestation or universal rollback protection is claimed.

Current history consumes the configured byte quota along with current ciphertext.
Writes append events; explicit owner-only [maintenance](persistence-retention.md)
compacts aged prefixes while retaining a checkpoint floor and minimal revision
gravestones. Expired clients fail closed with their pin/outbox preserved. There is
no automatic expired-history bootstrap or provider backup expiry. Products that
require fresh-device bootstrap after compaction need a trusted-state recovery path
before enabling that operation. Notifications/realtime and external object-storage
adapters remain disabled; polling reads apply current authorization every time.
Enabling an adapter later requires the same access checks and metadata capture policy.

Encrypted backup imports remain locked and exhaust the restored local encryption
counter. User-held recovery does the same. Reads can recover historical content;
new writes require a fresh generation. No provider backup expiry, physical purge
or automatic history compaction is implied by these local restore operations.

Recovery of a data key does not itself grant cloud device-administration authority.
If every authorized signing identity is lost, a surviving independently encrypted
custody backup or a product-defined, reviewed recovery authority is required. The
current synthetic profile chooses neither implicitly. Do not promise full cloud
write/enrollment recovery from a resource recovery wrapper alone.
