# Persistence protocol v1 — provisional implementation

Status: implemented in the branch under the
[ADR](../adr/persistence-saas-zk-hybrid.md). The user authorized reversible technical
choices and branch tests, without security acceptance, merge or deployment.
Independent review remains required. Recovery fixtures do not select Nive recovery
actors, custody or consent. This unpublished profile can still change through review.
Ciphertext predating v1 has no byte-compatibility guarantee.

## Canonical encoding

Encode cryptographic messages as UTF-8 without a BOM or trailing newline.
Use the compact JSON spelling of ECMAScript `JSON.stringify`. Preserve array
order and emit object members in schema order when constructing bytes to
serialize, hash, sign or authenticate. Emit integer
values in decimal, `null` for explicit nulls, and omit absent optional object
members. Escape `"` and `\`, and use `\b`, `\t`, `\n`, `\f`, `\r` or lowercase
`\u00xx` for control characters. Emit other Unicode characters as UTF-8, with
unpaired UTF-16 surrogates escaped as `\u` followed by four lowercase hex digits.
Preserve string contents without Unicode normalization. The message layouts below show
placeholders and line breaks for readability. [`serializeDataEnvelope` and `dataAad`][crypto-contract],
[`deviceProofMessage`, `deviceActionMessage` and `deviceDeliveryLabel`][device-contract],
[`membershipMessage`][membership], [`WebCryptoCipher`][cipher], [`WebCryptoDevices`][devices].

Objects use strict schemas. The field lists give their emission order, including
nested objects. The data **text** decoder is byte-canonical. It bounds the input
to 1,410,000 UTF-16 code units, parses JSON, validates the data envelope,
reserializes it and requires the exact original string. As a result it rejects
whitespace, reordered or duplicate members, alternate string escapes and alternate
number spellings in otherwise valid v1 JSON. `parseDataEnvelope` and the other
object schemas validate parsed values independently of the original JSON spelling.
[`parseDataEnvelope`, `serializeDataEnvelope` and `deserializeDataEnvelope`][crypto-contract].

Binary fields use the alphabet `A–Z a–z 0–9 - _`, without padding, whitespace or
empty strings. Length modulo 4 may be 0, 2 or 3. Unused low bits in the final
symbol must be zero (four bits when the remainder is 2, two bits when it is 3).
An `n`-byte fixed field has `ceil(8n/6)` characters. Decode these fields for
cryptographic operations that take their raw bytes. In JSON messages, retain
their canonical encoded strings. [`canonicalBase64url` and `encodedBytes`][crypto-contract],
[`encodeBytes` and `decodeBytes`][cipher].

| Binary value                                                                     | Decoded bytes |               Base64url characters |
| -------------------------------------------------------------------------------- | ------------: | ---------------------------------: |
| AES-GCM nonce                                                                    |            12 |                                 16 |
| Data ciphertext including the appended GCM tag                                   |  16–1,048,592 |                       22–1,398,123 |
| Raw DEK, HKDF input keying material and HKDF output                              |       32 each | Raw adapter inputs or internal key |
| Wrapper salt, enrollment challenge, SHA-256 fingerprint, body hash or checkpoint |            32 |                                 43 |
| Local wrapper ciphertext including the appended GCM tag                          |            48 |                                 64 |
| P-256 signature                                                                  |            64 |                                 86 |
| P-256 signing public key (SPKI DER)                                              |            91 |                                122 |
| RSA-3072 encryption public key (SPKI DER)                                        |           422 |                                563 |
| RSA-3072 delivery ciphertext                                                     |           384 |                                512 |

Sources are [`dataEnvelopeSchema`, `wrappedKeySchema` and `encodedBytes`][crypto-contract],
[`devicePublicKeysSchema`, `deviceProofSchema`, `deviceDeliverySchema` and `deviceActionSchema`][device-contract],
[`membershipRecordSchema`][membership], [`WebCryptoCipher`][cipher] and
[`WebCryptoDevices`][devices].

## Scope, key and data context

`product` and `domain` each match `[a-z][a-z0-9-]{0,63}`. Protocol IDs are
lowercase `8-4-4-4-12` hexadecimal UUIDs, with versions 1–8 and variant `8`, `9`,
`a` or `b` at the start of the fourth group. The nil and all-`f` UUIDs are also
accepted. `generation`, `schemaVersion`, `revision` and `epoch` are integers
from 1 to 2,147,483,647. [`protocolIdSchema`, `keyDomainSchema` and `dataContextSchema`][crypto-contract],
[`deviceActionSchema`][device-contract], [`membershipPayloadSchema`][membership].

| Scope kind | Object fields in order                | `scopeTuple(scope)`                           |
| ---------- | ------------------------------------- | --------------------------------------------- |
| `tenant`   | `kind, tenantId`                      | `["tenant", tenantId, null, null]`            |
| `group`    | `kind, tenantId, groupId`             | `["group", tenantId, groupId, null]`          |
| `resource` | `kind, tenantId, groupId, resourceId` | `["resource", tenantId, groupId, resourceId]` |

A resource requires `groupId` and uses `null` when it belongs directly to the tenant.
A tenant key covers all targets in that tenant. A group key covers the group and
its resources. A resource key covers only the resource with the same tenant,
parent group (including `null`) and resource ID. A DEK holder can read any
ciphertext it obtains under that key. Context binding distinguishes targets even
when they share the DEK. [`cryptoScopeSchema`, `scopeTuple`, `scopeContains` and `dataContextSchema`][crypto-contract],
[`WebCryptoCipher.open`][cipher].

## Data envelope and AAD

- Envelope order is `format, version, algorithm, context, nonce, ciphertext`.
  The fixed values are `"visomi.data"`, `2` and `"A256GCM"`.
- Context order is `key, target, objectId, schemaVersion, revision, kind, previousCheckpoint`.
  `key` has fields `product, domain, scope, generation`. `target` is a scope and
  `objectId` is a protocol UUID. `kind` is `record`, `event`, `snapshot` or
  `tombstone`, or the Personal-only `assistant-job-key`. `previousCheckpoint` is a 32-byte hash encoded as base64url or `null`.
- AES-256-GCM uses a 32-byte scope/generation DEK, a fresh random 12-byte nonce
  per seal, the UTF-8 bytes of the array below as AAD, and a 16-byte tag appended
  to the ciphertext. The encrypted bytes start with a four-byte big-endian plaintext length,
  followed by the plaintext and padding to a power of two of at least 4 KiB.
  The plaintext limit is 1,048,572 bytes.

[`dataEnvelopeSchema`, `dataContextSchema`, `keyDomainSchema` and `dataAad`][crypto-contract],
[`WebCryptoCipher.seal` and `WebCryptoCipher.open`][cipher].

```text
["visomi.data",2,"A256GCM",product,domain,scopeTuple(key.scope),scopeTuple(target),
 generation,objectId,schemaVersion,revision,kind,previousCheckpoint]
```

### Personal assistant job key record

The live record uses `kind = "assistant-job-key"` and `schemaVersion = 1`.
It uses the `synthetic-example/private-resources` key domain with a resource
scope, null `groupId`, and the same scope for the target. The current vault
must be Personal. Keep the standard envelope version, AAD tuple, revision,
generation and checkpoint. A signed tombstone uses the same object ID with
`kind = "tombstone"`, `schemaVersion = 1`, the next revision and zero payload
bytes. Signed state stores its usual null-envelope revision fence.

Derive the object ID from the first 16 bytes of SHA-256 over this canonical
UTF-8 JSON array. Set the high nibble of byte 6 to `8` and the high two bits of
byte 8 to `10` (zero-based offsets), then write the bytes as a lowercase UUID.

```text
["visomi.assistant-job-key-object",1,accountId,tenantId,vaultId,jobId]
```

The payload is the 32 raw root bytes followed by a canonical UTF-8 JSON array
`[manifestDigestOrNull, originals]` of at most 65,536 JSON bytes. An original is
`[1,documentId,fileBytes,nameBytes,partCount,sealedFileDigest]`. The first
element is the saved file's format version. Document IDs are unique within
the array. File bytes are 0–10,000,000 and name bytes are 0–1,024. Part count
is the ceiling of `(6 + fileBytes + nameBytes) / 1048531`. Both digests are
32-byte SHA-256 values in canonical unpadded base64url. The manifest digest is
`null` until pinned. See the [synthetic byte vector](../../../libs/shared/assistant-job-format/fixtures/vault-record-v1.json).

Deploy the API and browser readers and publish the matching CLI/MCP runtime
to npm first. Enabling a writer requires separate approval and a minimum
reader gate for that vault. Older readers stop at the new kind and cannot
commit later events in that stream. The reader release rejects this kind in
sync pushes.

## Local DEK wrapping and HKDF

The wrapper field order is `format, version, algorithm, kdf, context, salt, nonce,
ciphertext`. The fixed values are `"visomi.wrap"`, `1`, `"A256GCM"` and
`"HKDF-SHA-256"`. The wrapping context order is `key, ownerId, deviceId, method,
methodId, origin, use`. Owner and device are protocol UUIDs. The method is
`passkey-prf`, `pin-argon2id` or `recovery-key`. `methodId` is 1–1,400 characters
from `[A-Za-z0-9_-]`, treated as literal text. `origin` is a literal string of
1–512 UTF-16 code units. The wrapper uses those values as supplied. For
`passkey-prf`, `use` must be `personal` or `household`. For PIN and recovery
wrappers, omit `use`.
[`wrappingContextSchema`, `wrappedKeySchema` and `wrappingAad`][crypto-contract].

HKDF-SHA-256 takes the selected method's raw 32-byte secret as input keying
material, the decoded 32-byte wrapper `salt`, and the UTF-8 bytes of
`wrappingAad(context)` as `info`. The output is 32 bytes for AES-256-GCM.
`wrap` and `prepareWrap` generate a fresh random salt. The resulting wrapper
carries that salt as base64url.
Append `use` to the tuple only for passkey wrappers. The same UTF-8 `info` bytes are the GCM AAD. Encrypt the raw 32-byte DEK with a
fresh random 12-byte nonce and append the 16-byte tag.
[`WebCryptoCipher.deriveWrappingKey`, `wrap`, `prepareWrap` and `wrapWithKey`][cipher].

```text
["visomi.wrap",1,"A256GCM","HKDF-SHA-256",product,domain,scopeTuple(key.scope),
 generation,ownerId,deviceId,method,methodId,origin,use]
```

## Device proof, delivery and action

Sign the exact UTF-8 message bytes using ECDSA P-256 with SHA-256. Encode the
signature as IEEE P1363, the 32-byte unsigned big-endian `r` followed by the
32-byte unsigned big-endian `s`. Convert DER signatures at a native API boundary
if needed. Both public keys use SPKI DER. The RSA key has a 3,072-bit modulus
and exponent 65,537. [`devicePublicKeysSchema` and `deviceProofSchema`][device-contract],
[`WebCryptoDevices.createIdentity`, `publicKeys`, `prove` and `verify`][devices],
[`verifyDeviceAction`][device-proof].

**Enrollment.** Challenge order is `format, version, key, ownerId, deviceId,
requestId, challenge, expiresAt, keys`. Use `"visomi.device-enrollment"` and `1`.
`expiresAt` uses the UTC `YYYY-MM-DDTHH:mm:ss.sssZ` spelling with a valid date
and time and seconds 00–59. `keys` has `signing, encryption` in that order.
A proof appends the `proof` signature field. The fingerprint is the base64url
SHA-256 digest of the UTF-8 message below. Challenge expiry, consumption and
authorization are checked separately from signature verification.
[`deviceChallengeSchema`, `deviceProofSchema` and `deviceProofMessage`][device-contract],
[`WebCryptoDevices.verify` and `fingerprint`][devices].

```text
["visomi.device-enrollment",1,product,domain,scopeTuple(key.scope),generation,
 ownerId,deviceId,requestId,challenge,expiresAt,keys.signing,keys.encryption]
```

**Delivery.** Object order is `format, version, algorithm, binding, ciphertext`.
Use `"visomi.device-key"`, `1` and `"RSA-OAEP-3072-SHA-256"`. `binding` has fields
`key, ownerId, deviceId, requestId, challenge, fingerprint, encryption`, where
`encryption` is the recipient SPKI. Use RSA-OAEP with SHA-256 and MGF1-SHA-256,
the label below as UTF-8 bytes, and the raw 32-byte DEK as plaintext. The opener
compares the expected label with the envelope binding before decrypting. The web
adapter accepts a 32-byte result and left-pads a 1–31-byte result with zeros for
WebKit compatibility. Zero-length or oversized results give `key-invalid`.
[`deliveryBindingSchema`, `deviceDeliverySchema` and `deviceDeliveryLabel`][device-contract],
[`WebCryptoDevices.seal`, `open` and `assertRsaKey`][devices], [`restoreRsaOaepPlaintext`][rsa-oaep].

```text
["visomi.device-key",1,"RSA-OAEP-3072-SHA-256",product,domain,scopeTuple(key.scope),
 generation,ownerId,deviceId,requestId,challenge,fingerprint,encryption]
```

**Device action.** Object order is `key, target, deviceId, operationId, epoch,
action, bodyHash, signature`. The object has no version member. The signed
array uses device-action framing version `2` and action `"sync"`. The sync
protocol uses version `2`. The key domain identifies the registry. The target
tuple identifies the authorized stream independently of the registry's scope. `operationId` uses the protocol
UUID schema here. Sync operation validation requires a lowercase UUIDv7 with
issuance time in its first 48 bits. The signature covers the following array.
[`deviceActionSchema` and `deviceActionMessage`][device-contract],
[`WebCryptoDevices.signAction`][devices], [`operationIdSchema` and `operationTimestamp`][operations].

```text
["visomi.device-action",2,product,domain,scopeTuple(key.scope),generation,
 scopeTuple(target),deviceId,operationId,epoch,"sync",bodyHash]
```

`bodyHash` is base64url SHA-256 of the UTF-8 compact JSON body. A push signs
`["visomi.sync-batch",2,operationId,head.cursor,head.checkpoint,writes]`.
Each signed member is `[expectedRevision,serializedEnvelope]` in request order.
The envelope is embedded as a canonical JSON string. Append the
`"household-blocks"` element when the capability is set. Both inline and
object-backed pulls hash `["pull",offer,cursor,checkpoint,limit,csrf]` and
any ordered extensions. The offer is the exact
`protocols` array containing `2` or the numeric `protocol` of `2`. Use the
parsed limit (default 25). For a watch, hash `["watch",1,csrf]`. `csrf` is the
verified session's CSRF token. Every sync operation requires a current device
owned by the session principal and the current key generation and epoch. A
missing proof or a device that is absent, frozen, or revoked yields
`device_approval_required` (HTTP 403 or the watch connection error). A proof
bound to a different target, key domain, generation, or epoch yields
`device_state_conflict`. A changed signed field fails signature verification.
Device-action framing version `1` is retired. Previously signed requests and
outbox entries need the new proof format.
[`syncBatchBody`, `syncHeadSchema`, `syncReadBody` and `syncWatchBody`][sync-contract],
[`signSyncBatch`][sign], [`signedSyncAction`][vault-transport], [`OpaqueSync.read` and `write`][opaque],
[`verifyDeviceAction`][device-proof], [`createVaultWatch`][vault-watch].

The sync checkpoint hashes the UTF-8 bytes of
`["visomi.sync-checkpoint",1,cursor,previous,serializedEnvelope]`, then encodes
the digest as base64url. `serializedEnvelope` is the canonical JSON string
inserted as a JSON string element, and `previous` is a checkpoint string or `null`.

### Signed state checkpoints

History event hashes and signed state checkpoints are distinct. A signed state
checkpoint covers the current state of one target at a nonzero stream head.
Its `proof` object has `head`, `membershipCheckpoint`, `stateDigest` and
`authorization`. The checkpoint's device action uses the existing version 2
framing, action `sync`, and the signer's key domain, target, generation, device
ID, operation ID and membership epoch. The body hash covers the UTF-8 bytes of
`["visomi.sync-state",1,head.cursor,head.checkpoint,membershipCheckpoint,stateDigest]`.
Use the ECDSA P-256/SHA-256 P1363 encoding specified for device actions. The
proof's operation ID expires for publication. The stored signature remains
verifiable after that window.

Each snapshot unit contains `objectId`, `revision`, `generation` and
`envelope`. A live unit carries its canonical data envelope. A fence for a
tombstone carries `null` in `envelope` and keeps its last revision and
generation. Compute `stateDigest` as unpadded base64url SHA-256 over the
UTF-8 compact JSON array of
`[objectId,revision,generation,serializedEnvelopeOrNull]` entries. Sort the
lowercase object UUIDs in ascending ASCII order and include each exactly once.
The live envelope is inserted as a JSON string using the canonical data
serializer. Its scope, object ID, revision and generation must agree with the
unit and checkpoint. The revisions across all live units and fences must sum to
the stream cursor because every event advances exactly one object by one
revision. A generation must be positive and no higher than the checkpoint
signer's generation. Limit a checkpoint to 10,000 units and 64 MiB of
canonical live envelopes.

For `POST …/sync/checkpoint`, send the proof alone. The API compares its digest
to the complete current state and checks its head and membership pin under the
scope transaction. For object-backed state, it fetches the envelopes outside
the transaction and rechecks the committed heads and device authority before
saving the proof and object references. Publication needs the current enrolled
device's proof. Clients sign state from their locally verified replica at the
advertised head.

To opt in, send `signedState: true` on `POST …/sync/pull` and append
`"signed-state"` as the last element of the signed pull body, after optional
`"writer-state"`. A ready page may set `checkpointRequested: true`.
For a cursor below the floor, an authorized response is
`{protocol:1,floor,proof,units}`. Check that the floor is ahead of the local
cursor and the signed head is at or above it. If the cursors match, the hashes
must match. Verify the proof against the independently anchored signed
membership log, match the target and key domain, recompute the state digest,
and authenticate each live envelope. Then pull from the checkpoint head with
the current membership generation and epoch. Install the checkpoint and the
verified page or pages atomically with the pin. Existing local object fences
and revisions cannot regress. Any pending signed ciphertext requires explicit
conflict resolution and remains in the local outbox.
The client also verifies AEAD under the expected context.
[`syncCheckpointMessage`][sync-contract], [`SyncReplica.verifyPage`][replica].

## Signed membership records

Vault data predating signed membership is unsupported. Membership has its own
version `2`. The strict record contains `version`, `payload`, `signature` and
`next`. Payload schema order is
`ownerId, key, epoch, signer, previous, change`.
`signer` is the signing device UUID, `previous` is the preceding checkpoint or
`null` at genesis, and `next` is the recomputed checkpoint. Use the same
P-256/SHA-256 signature format as device actions. Sign this UTF-8 array built
from the payload. Verification parses the outer object by field name.
[`membershipRecordSchema`, `membershipPayloadSchema` and `membershipMessage`][membership],
[`membershipCrypto` and `WebCryptoDevices.signMembership`][devices].

```text
["visomi.vault-membership-transition",2,ownerId,product,domain,scopeTuple(key.scope),
 epoch,generation,signer,previous,change]
```

The strict `change` object is serialized recursively in these field orders. Proofs
and deliveries use the object layouts above, including their signature or
ciphertext fields. Preserve the supplied array order in the signed message.

| Kind        | Ordered fields                               | Payload                                                                                            |
| ----------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `bootstrap` | `kind, proof, memberKind`                    | Enrollment proof and literal `device` member kind                                                  |
| `approve`   | `kind, proof, memberKind, delivery, history` | Enrollment proof, `device` or `recovery`, current delivery and optional history of 1–64 deliveries |
| `revoke`    | `kind, deviceIds`                            | 1–64 protocol UUIDs                                                                                |
| `rotate`    | `kind, deliveries`                           | 1–64 recipient deliveries                                                                          |

[`changeSchema` and `membershipMessage`][membership], [`deviceProofSchema`,
`deviceDeliverySchema` and `deviceHistorySchema`][device-contract].

Compute `transitionDigest` as base64url SHA-256 of the signed message bytes.
Next compute `next` as base64url SHA-256 of the UTF-8 array below. `members` is
the resulting roster of `[deviceId, signing, encryption, memberKind]` arrays,
sorted by device ID in ascending lexicographic order. Verify the transition,
signature, predecessor and computed checkpoint against the independently trusted
membership pin before selecting a delivery for a device and generation. See the
[key and sync contract](persistence-keys-sync.md#signed-membership-checkpoints-v2-vis-126)
for the lifecycle checks.
[`membershipCheckpoint`, `verifyMembershipRecord` and `verifyMembershipLog`][membership].

```text
["visomi.vault-membership",2,ownerId,product,domain,scopeTuple(key.scope),
 epoch,generation,members,previous,transitionDigest]
```

## Failure classes

These results describe the contract and primitive adapters. HTTP and vault
workflows apply their own validation and authorization.

| Condition                                                                                                                                          | Reference result                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Invalid data shape or semantics, including a nonce with the wrong length, noncanonical encoding, missing version or a target outside the key scope | `malformed`                                                                                                                 |
| Failed data object validation with a present `version` whose value differs from numeric `1`, including `0`, `2`, `"1"` or `null`                   | `unsupported-version`                                                                                                       |
| Invalid wrapper or delivery, including a version other than `1`, or an invalid expected context/binding                                            | `malformed`                                                                                                                 |
| Structurally valid inputs with unequal expected and envelope context or binding                                                                    | `context-mismatch` before decryption, including a valid sibling target or different generation                              |
| Matching contexts with AES authentication or OAEP decryption failure                                                                               | `integrity-failure`, including well-formed ciphertext/nonce tampering or a wrong operational key that passes the key checks |
| Data text decoder length limit or plaintext above the seal limit                                                                                   | `quota-exceeded`                                                                                                            |
| Invalid AES operational key, invalid HKDF secret length, or invalid RSA operational key                                                            | `key-invalid`                                                                                                               |
| Unavailable WebCrypto cipher runtime or provider failure during key derivation or encryption                                                       | `crypto-unavailable`                                                                                                        |

`WebCryptoCipher.open` validates the key handle, then the input envelope and the
expected context. The data text decoder checks size and JSON syntax before
classifying the parsed object, then checks canonical spelling. Local unwrap and
device open check both schemas before comparing context. A changed context that
passes this comparison still has to pass cryptographic authentication.
`WebCryptoDevices.verify` returns `false` for invalid proofs, including a bad
version or signature. Membership record version/shape failures are schema errors.
Failed transition, checkpoint or signature checks in membership replay can raise
`VaultError('corrupt')`. [`CryptoContractError`, `parseDataEnvelope` and `deserializeDataEnvelope`][crypto-contract],
[`WebCryptoCipher.open`, `unwrap`, `deriveWrappingKey` and `assertKey`][cipher],
[`WebCryptoDevices.open` and `verify`][devices], [`verifyMembershipRecord` and `verifyMembershipLog`][membership].

## Public vectors and runtime evidence

The [fixture guide](../../../libs/shared/db/fixtures/README.md) describes the
portable inputs and expected results. The existing `vectors-check` target
checks the committed Node reference vectors. The cipher and device suites also
run the data matrix and rejection corpus through the production schemas and
WebCrypto adapters, with Node crypto cross-checks for the applicable primitive
operations. Both APIs can share a provider. Swift, Kotlin and desktop
interoperability and independent security review remain pending.

Chromium tests cover PRF ceremonies with a virtual authenticator, missing PRF,
contextual AEAD, ciphertext IndexedDB, atomic pins, locking, encrypted recovery
and backup, and device custody. The public sync transcripts replay through the
production replica and page verifier in Chromium. The API test checks their
signed requests and version selections. The
[executed evidence](../../reviews/persistence-milestone.md) records the browser
and server flows exercised.

## Key lifecycle and nonce accounting

Cloud login never implies private unlock. Initialization is an explicit operation
for an empty scope. Existing scopes require an authorized device's possession/
approval or configured recovery. Challenges are five minutes, server-generated and
consumed before verification. Every lifecycle mutation rechecks current membership,
key scope, generation and roster epoch under the tenant transaction lock.

Device signing/decryption material is encrypted under a separate local
`device-custody` vault using explicit PRF or PIN unlock. The optional short-PIN
profile and its offline-guessing limitation are specified in [the PIN contract](offline-pin.md).
It is not protected by a shared resource DEK. Operational
private keys are nonextractable. Byte clearing/dropped references are best effort
in managed runtimes; malicious served code can invoke unlocked keys.

Revocation clears a delivery and enters a write barrier. Rotation validates a
complete set of generation `g+1` recipient deliveries and commits atomically.
Partial/interrupted rotations leave the barrier. Old writes/signatures fail.
Historical re-encryption is client-owned; revocation cannot erase old copied keys
or plaintext. Recovery configuration is explicit; total key loss without a recovery
method can be irreversible. Password reset recovers identity only.

The local store commits a reservation before each encryption and caps its
counter at 2^20 per owner, key scope and generation. Failed seals and abandoned
local writes spend their reservations. Retries use the original envelope.

A synchronized writer starts read-only until a device-authenticated pull
verifies the current generation, epoch and complete checkpoint chain and commits
the replica pin. A cold reopen or restore cannot prove writer continuity from
local state alone. While open, a changed replica pin or a reservation row behind
the live session's last reservation blocks sealing or queueing until reconciliation.
Local ciphertext that can be authenticated remains readable. After the pull,
reconciliation raises the local reservation counter to the greatest available
floor from the retained counter, live session reservations and the server's
accepted count for this device in this key generation. It leaves the DEK in place.
A missing key or device identity still requires the appropriate custody recovery.

Encrypted backup batches contain a wrapper and at most 100 encrypted units/16 MiB.
Restore is empty-destination-only and atomic, stays locked, validates owner/origin/
context and a supplied trusted generation floor. A restored wrapper is read-only
until an authenticated synchronized writer reconciles it. A standalone Vault
without a sync authority keeps it read-only. User-held key recovery grants read
access separately from writer reconciliation. Legacy exhausted wrappers lack a
restore marker and retain their exhausted counter. Deleting a local wrapper drops
local access but cannot recall another client's copies.

The server admits at most 2^30 new sealed units per key scope and generation by
default, across devices and targets. Every accepted record, snapshot and
tombstone counts once, including object-backed publications. The count, event
and idempotency receipt commit in the same tenant transaction. Exact retries
under the current authorized generation return the original receipt at the
limit. Staging, rejected writes and rolled-back transactions spend no server
budget. A successful rebase counts once for the newly accepted envelope.
After the limit, the server returns HTTP 409 `nonce_budget_exhausted` on new
pushes in that generation. An authorized device uses the signed rotation flow
to deliver a fresh key to the current roster. Rotation atomically resets the
generation's admission count. After verifying a budget-driven rotation, the Nive web
client can automatically reseal a pending write under the new key if its expected
revision still matches the verified replica and the outbox permits automatic replacement.

An opt-in v1 pull adds `writerState: true` to the request and appends the literal
`"writer-state"` after the CSRF field in the signed pull tuple. Its response
includes `writerAccepted`, the authenticated device's count of committed units
under the active key scope and generation. Pulls without the opt-in retain the
existing request and response bytes. The v1 data envelope and push signature
inputs stay unchanged. Migration counts retained events in the active generation
and conservatively charges compacted prefixes. Per-device counts start at
migration because historical events do not persist the signing device. Deleted
pre-migration targets leave no events or compaction floors to recover.
Clients must support rotation from a ready roster before the first budget-driven
rotation. The signed record uses the existing rotation encoding and keeps the
entire current roster.

The server count bounds accepted ciphertext. It cannot observe offline or
discarded encryptions, and state fully rolled back between sessions may lose
local reservations for them. Independent review of cross-device and copied-state
collision bounds remains required before release.

## Opaque sync, conflicts and retention

Private PostgreSQL stores bounded encrypted records/events/snapshots/tombstones,
current units and append-only event/checkpoint history. Object-backed workspaces
store canonical envelopes in private object storage with references in PostgreSQL.
Streams are independent per
authorized target/domain even when keys are inherited from a broader scope. Writes
bind expected revision/cursor/predecessor, operation ID, generation and current device
signature. Exact retries return their original receipt; changed payloads conflict.
No server decryption or domain merge occurs. [`BackupPayloads.read`][backup-payload],
[`OpaqueSync.read` and `write`][opaque].

The web replica verifies contextual AEAD, predecessor/hash order and surviving
local pins, then commits ciphertext/revisions/pins atomically. The shared page
verifier accepts a runtime SHA-256 digest and an envelope authentication callback.
The encrypted outbox survives offline, conflict and acknowledgement loss. The replica
acknowledges a write only after it authenticates the exact envelopes in history or
recovered state. An unanswered push can retry with the original operation ID and
signed bytes. A definite rejection triggers a check of authenticated history. Conflict
resolution requires an explicit choice to rebase with a fresh nonce, revision and
head, or discard that operation.
After a [verified nonce-budget rotation](#key-lifecycle-and-nonce-accounting), the Nive web client can automatically rebase an eligible pending write.

A surviving device can reconnect after rotation with a write encrypted for the
previous generation. The API rejects those original bytes with HTTP 409
`envelope_context_invalid`, leaving the local pin and outbox intact. After
verifying the new membership, opening the new key grant and pulling current
history, the device can use the retained old key to open the pending envelope
when the user explicitly chooses to keep it. The client encrypts a replacement
under the new key and signs it with a fresh operation ID at the current epoch,
head and revision. The replica clears the replacement after authenticating it
in pulled history. The offline rotation integration test covers this path with
a competing edit from the new generation.

An explicit owner-only [maintenance adapter](persistence-retention.md) compacts
aged inline and object-backed prefixes only through a valid signed state
checkpoint and retains a checkpoint floor and revision fences. An expired
replica can then import the signed state. A legacy floor created before signing
requires a surviving complete replica to publish a checkpoint. Object-backed
snapshots retain the published objects needed for recovery. Provider backups
have separate retention bounds.

A surviving newer checkpoint rejects an older restored server. After total
device loss, a replacement device enrolled by a verified recovery identity can
import a checkpoint signed by a device active at the checkpoint's membership
epoch in a previous generation. Without a surviving data pin or independent
freshness evidence, the server can withhold a newer valid checkpoint or suffix
and replay older signed state. The signature alone cannot establish when it was
made. First-use trust and historical key custody remain part of the consumer
threat model. Storage metadata is never automatically loggable.

## Compatibility and migration

The server, browser and runtime use sync v2 as described in the
[sync contract](persistence-keys-sync.md#sync-protocol). Clients that request
an unsupported version receive `sync_protocol_unsupported`. Each domain
validates its supported plaintext schemas on the client.
Policy hashes reject silent manifest changes. Reader/key scope/recovery/schema/
envelope changes require an explicit reviewed migration and rollback plan.

Shared contracts contain no platform runtime types. Native clients implement their
own crypto, secure custody and transport, match canonical bytes and vectors, and
execute lifecycle/two-client tests on real runtimes. Swift, Kotlin and desktop
applications do not exist in this repository and remain unimplemented/unverified.
No new native applications are implicitly included in the web port.

A data-key-only recovery wrapper restores decryption access. Cloud device
enrollment after total signing-device loss requires surviving signing custody
or an enrolled recovery identity. The synthetic inline fixture uses
`recovery: none`. Nive’s backed Vault declares
`objectBackedRecovery: user-held-recovery-key`, enrolls a separate recovery identity
and stores its [encrypted recovery copy](../../vault.md#recovery-revocation-and-deletion) with the approval.
The client derives its key from 12 words, authenticates the origin and signed membership bindings, and keeps the words and plaintext outside the server. The optional copy does not alter signed membership records.

[crypto-contract]: ../../../libs/shared/db/src/lib/crypto-contract.ts
[device-contract]: ../../../libs/shared/db/src/lib/device-contract.ts
[membership]: ../../../libs/shared/db/src/lib/membership.ts
[sync-contract]: ../../../libs/shared/db/src/lib/sync-contract.ts
[operations]: ../../../libs/shared/db/src/lib/operations.ts
[cipher]: ../../../libs/web/frontend/db/src/lib/crypto/cipher.ts
[devices]: ../../../libs/web/frontend/db/src/lib/crypto/devices.ts
[rsa-oaep]: ../../../libs/web/frontend/db/src/lib/crypto/rsa-oaep.ts
[replica]: ../../../libs/web/frontend/db/src/lib/sync/replica.ts
[sign]: ../../../libs/web/frontend/db/src/lib/sync/sign.ts
[vault-transport]: ../../../apps/web/app/vault/src/app/db/vault-transport.ts
[opaque]: ../../../apps/web/api/src/db/opaque.ts
[backup-payload]: ../../../apps/web/api/src/db/backup-payload.ts
[device-proof]: ../../../apps/web/api/src/db/device-proof.ts
[vault-watch]: ../../../apps/web/api/src/db/vault-watch.ts
