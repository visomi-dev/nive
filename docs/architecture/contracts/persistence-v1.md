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
  The fixed values are `"visomi.data"`, `1` and `"A256GCM"`.
- Context order is `key, target, objectId, schemaVersion, revision, kind, previousCheckpoint`.
  `key` has fields `product, domain, scope, generation`. `target` is a scope and
  `objectId` is a protocol UUID. `kind` is `record`, `event`, `snapshot` or
  `tombstone`. `previousCheckpoint` is a 32-byte hash encoded as base64url or `null`.
- AES-256-GCM uses a 32-byte scope/generation DEK, a fresh random 12-byte nonce
  per seal, the UTF-8 bytes of the array below as AAD, and a 16-byte tag appended
  to the ciphertext. The plaintext is an opaque byte string of 0–1,048,576 bytes.

[`dataEnvelopeSchema`, `dataContextSchema`, `keyDomainSchema` and `dataAad`][crypto-contract],
[`WebCryptoCipher.seal` and `WebCryptoCipher.open`][cipher].

```text
["visomi.data",1,"A256GCM",product,domain,scopeTuple(key.scope),scopeTuple(target),
 generation,objectId,schemaVersion,revision,kind,previousCheckpoint]
```

## Local DEK wrapping and HKDF

The wrapper field order is `format, version, algorithm, kdf, context, salt, nonce,
ciphertext`. The fixed values are `"visomi.wrap"`, `1`, `"A256GCM"` and
`"HKDF-SHA-256"`. The wrapping context order is `key, ownerId, deviceId, method,
methodId, origin`. Owner and device are protocol UUIDs. The method is
`passkey-prf`, `pin-argon2id` or `recovery-key`. `methodId` is 1–1,400 characters
from `[A-Za-z0-9_-]`, treated as literal text. `origin` is a literal string of
1–512 UTF-16 code units. The wrapper uses those values as supplied.
[`wrappingContextSchema`, `wrappedKeySchema` and `wrappingAad`][crypto-contract].

HKDF-SHA-256 takes the selected method's raw 32-byte secret as input keying
material, the decoded 32-byte wrapper `salt`, and the UTF-8 bytes of
`wrappingAad(context)` as `info`. The output is 32 bytes for AES-256-GCM.
`wrap` and `prepareWrap` generate a fresh random salt. The resulting wrapper
carries that salt as base64url.
The same UTF-8 `info` bytes are the GCM AAD. Encrypt the raw 32-byte DEK with a
fresh random 12-byte nonce and append the 16-byte tag.
[`WebCryptoCipher.deriveWrappingKey`, `wrap`, `prepareWrap` and `wrapWithKey`][cipher].

```text
["visomi.wrap",1,"A256GCM","HKDF-SHA-256",product,domain,scopeTuple(key.scope),
 generation,ownerId,deviceId,method,methodId,origin]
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

**Device action.** Object order is `key, deviceId, operationId, epoch, action,
bodyHash, signature`. The object has no version member. The signed array
includes version `1` and has action `"sync"`. `operationId` uses the protocol
UUID schema here. Sync operation validation requires a lowercase UUIDv7 with
issuance time in its first 48 bits. The signature covers the following array.
[`deviceActionSchema` and `deviceActionMessage`][device-contract],
[`WebCryptoDevices.signAction`][devices], [`operationIdSchema` and `operationTimestamp`][operations].

```text
["visomi.device-action",1,product,domain,scopeTuple(key.scope),generation,
 deviceId,operationId,epoch,"sync",bodyHash]
```

`bodyHash` is base64url SHA-256 of the UTF-8 compact JSON body. For a push, the
object order is `protocol, operationId, expectedRevision, head, envelope`, with
`protocol` equal to `1` and `head` ordered `cursor, checkpoint`. Embed the
envelope as an object in its schema order. A push offer is outside the signed
body. For an object-backed pull, hash `["pull",offer,cursor,checkpoint,limit,csrf]`
using the parsed limit (default 25). Use the offered array as sent, or the numeric
protocol for a legacy pull.
For a watch, hash `["watch",1,csrf]`. `csrf` is the verified session's CSRF token.
[`syncWriteBody`, `syncHeadSchema`, `syncReadBody` and `syncWatchBody`][sync-contract],
[`signSyncWrite`][sign], [`signedSyncAction`][vault-transport], [`OpaqueSync.read` and `write`][opaque],
[`verifyDeviceAction`][device-proof], [`createVaultWatch`][vault-watch].

The sync checkpoint hashes the UTF-8 bytes of
`["visomi.sync-checkpoint",1,cursor,previous,serializedEnvelope]`, then encodes
the digest as base64url. `serializedEnvelope` is the canonical JSON string
inserted as a JSON string element, and `previous` is a checkpoint string or `null`.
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

The local store reserves at most 2^20 encryptions per scope/generation. Reservation
commits before encryption. The server bounds active devices at 64 and requires
rotation after revocation. These constraints are not a claim of an unlimited or
cryptographically enforceable global random-nonce budget. The independent review
must settle cross-device/copy/restore accounting and collision bounds before release.
A duplicate check after encryption cannot undo reuse already observed by a server.

Encrypted backup batches contain a wrapper and at most 100 encrypted units/16 MiB.
Restore is empty-destination-only and atomic, stays locked, validates owner/origin/
context and a supplied trusted generation floor, and exhausts the restored local
write counter. User-held recovery also installs a read-only wrapper until rotation;
it does not reset the old generation's budget. Deleting a local wrapper drops local
access but cannot recall another client's copies.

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
Its encrypted outbox
survives offline/conflict/ack loss and is removed only after the exact envelope
appears in authenticated history. Explicit client/user conflict resolution can
rebase into a fresh nonce/revision/head or discard that exact pending operation;
retry logic never chooses automatically.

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

Snapshot payload meaning/coverage is domain-owned. This generic adapter does not
silently replace a history with an unverified snapshot. An explicit owner-only [maintenance adapter](persistence-retention.md) compacts
aged prefixes and removes eligible tombstone ciphertext while retaining revision
fences and a checkpoint floor. Expired clients fail closed; automatic
expired-horizon bootstrap remains unsupported. Metadata/time retention declarations do not perform provider
backup deletion. These limits must remain visible in product integration/release
review, rather than promising completed physical retention enforcement.

A surviving newer checkpoint rejects an older restored server. Total rollback of
server and every trusted client anchor cannot be detected by AEAD alone. First-use
trust, unavailable devices and historical generation custody remain explicit parts
of the consumer threat model. Storage metadata is never automatically loggable.

## Compatibility and migration

The server and browser negotiate sync v1 as described in the
[sync contract](persistence-keys-sync.md#sync-protocol-negotiation). The server
also accepts the legacy v1 request format used by existing clients, including
the personal runtime. Each domain validates its supported plaintext schemas on
the client and keeps its configured readers when a client capability is unavailable.
Policy hashes reject silent manifest changes. Reader/key scope/recovery/schema/
envelope changes require an explicit reviewed migration and rollback plan.

Shared contracts contain no platform runtime types. Native clients implement their
own crypto, secure custody and transport, match canonical bytes and vectors, and
execute lifecycle/two-client tests on real runtimes. Swift, Kotlin and desktop
applications do not exist in this repository and remain unimplemented/unverified.
No new native applications are implicitly included in the web port.

Recovery of a data key does not itself grant cloud device-administration authority.
If every authorized signing identity is lost, a surviving independently encrypted
custody backup or a product-defined, reviewed recovery authority is required. The
current synthetic profile chooses neither implicitly. Do not promise full cloud
write/enrollment recovery from a resource recovery wrapper alone.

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
[vault-transport]: ../../../apps/web/app/src/app/db/vault-transport.ts
[opaque]: ../../../apps/web/api/src/db/opaque.ts
[backup-payload]: ../../../apps/web/api/src/db/backup-payload.ts
[device-proof]: ../../../apps/web/api/src/db/device-proof.ts
[vault-watch]: ../../../apps/web/api/src/db/vault-watch.ts
