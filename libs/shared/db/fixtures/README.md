# Persistence test vectors

These fixtures contain public synthetic data, fixed test keys and nonces.
Use them only in tests. The PKCS#8 private keys are intentionally public.
The [persistence contract](../../../../docs/architecture/contracts/persistence-v1.md)
specifies the protocol types, canonical bytes and failure classes.

- `crypto-v1.json` contains the first data envelope and local DEK wrapper, with
  expected AAD strings, plaintext, DEK, wrapping secret and derived key.
- `devices-v1.json` contains a device possession proof, RSA-OAEP delivery, exact
  message and label strings, and fixture private keys. `devices-history-v1.json`
  uses those keys for current and historical grants tied to a generation-two
  enrollment proof, with a label and expected DEK for each grant.
- `pin-v1.json` contains the separate offline PIN profile's derivation vector.
- `data-matrix-v1.json` is an array of cases keyed by `id`. `serialized` is the
  exact compact envelope JSON string and `aad` is the exact AAD string. Use
  UTF-8 for both. Decode `dataKeyHex` and `plaintextHex` as raw hex bytes.
  The matrix covers tenant, group and resource keys, each valid key/target scope
  combination, sibling targets sharing a group key, and a tag-only envelope.
  The original data vector also covers a resource directly under a tenant.
- `negative-v1.json` has `data`, `wraps` and `deliveries` arrays. Each case has an
  `id` and expected `parse` and `open` results. Materialize the input as follows.

| Cases        | Starting object                                                                                                                                                             | Expected binding and key inputs                                                                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data`       | Parse the matrix row named by `base`                                                                                                                                        | Use the `expected` row's unmodified context if supplied, otherwise the `base` row's context. Import the `base` row's DEK.                                                                            |
| `wraps`      | Use `crypto-v1.json` → `wrapped`                                                                                                                                            | Use the unmodified wrapper context and decoded `secretHex`.                                                                                                                                          |
| `deliveries` | `enrollment` means `devices-v1.json` → `delivery`. `current` and `historical` mean `devices-history-v1.json` → `delivery` and `history[0]`, respectively. Select by `base`. | Use the unmodified `expected` delivery's binding if supplied, otherwise the `base` delivery's binding. Import the RSA private key from `devices-v1.json` → `encryptionPrivatePkcs8` (base64url DER). |

Replace any top-level fields given by `overrides` in the starting object.
A replacement object is used whole, including its field order. For the data
text parser, serialize the resulting object in its existing field order as
compact JSON. Apply the parser and the opening operation separately. `parse:
"ok"` means schema acceptance, and the other values identify the parser's
rejection class. Wrapper and delivery schema rejection is recorded as
`malformed` at the adapter boundary. `open` gives the reference error code for
data open, local unwrap or device open.

## Sync transcripts

`sync-v1.json` contains fixed, synthetic v1 wire exchanges and ordered replica
steps. Start each `transcripts` entry with an empty replica. Use the key domain,
target and object ID from `events.first.envelope.context`, and import the AES
keys in `dataKeys` as raw hex by generation. `signing` is the device's base64url
SPKI and `csrf` is the synthetic session value used to sign pulls. The requests
use device-action framing version 2 and sign the authorized target separately
from the key scope. Operation IDs have fixed timestamps. HTTP replay needs a fixture clock within their
validity window.

- `pushes` contains complete negotiated requests and receipts. An `enqueue`
  step stages the named request without its transport-only `protocols`. A
  `push` step flushes that pending write. `lostReceipt` drops the recorded
  response after the push so the next flush retries the same signed write.
- `pulls` pairs a named signed request in `requests` with an HTTP status and
  response body. If the exchange supplies `protocols`, replace the request's
  offer with that array and retain the original signature. For a successful
  response, replace each name in `body.events` with its full entry in `events`.
  A step's `pulls` lists responses in request order. `complete: true` requests
  one atomic multi-page pull. With a `push`, those pulls happen during flush.
- After each step, `expected` gives the error code or `null` for success, the
  resulting `pin` by name in `pins`, the stored `unit` by event name, and the
  `pending` write by push name. A `null` unit or pending write means it is absent.

The transcripts cover legacy and negotiated signed pulls, negotiated pushes,
unsupported and modified offers, duplicate pushes after receipt loss, stale
history before acknowledgement, invalid checkpoints, AEAD tampering, replayed
events, reordering, rollback, tombstones, and generation and epoch advances.
The frontend DB suite replays all steps through the production replica, shared
page verifier, WebCrypto and Chromium IndexedDB. The API suite checks the
recorded requests with the production signature verifier and version selector.
The transcripts are prepared for native client implementation and verification.

## Signed state checkpoints

`checkpoint-v1.json` includes a signed membership genesis and pin, the target
and key domain, a live state and a state with a tombstone fence. `messages` gives
the exact UTF-8 state, body and action inputs for the live proof. Import
`dataKeyHex` as raw AES key bytes to authenticate the live envelope. The
`negative` entries each specify the response and expected verifier code.
Use their supplied `pin` when present and start with an empty replica pin
otherwise. The incomplete state, wrong scope and wrong signer cases have
valid signature bytes so verifiers must also check structure and authority.
Regenerate this file with
`node libs/web/frontend/db/tools/checkpoint-vectors.mjs --generate`.

## Running the checks

`NX_NO_CLOUD=true pnpm nx run web-frontend-db:vectors-check` checks the committed
Node reference vectors, including the data matrix, along with the fixed device
PIN and sync signature vectors. Run
`node libs/web/frontend/db/tools/device-vectors.mjs --sign-sync` from the
workspace root to re-sign the fixture requests after updating their proof
framing. `cipher.spec.ts` and `devices.spec.ts` exercise the public matrix
and rejection cases through the production parsers and WebCrypto adapters.
They also use Node crypto to check decryption or authentication failure for the
applicable vectors. These APIs can share a cryptographic provider. The files
are prepared for native clients. Executed interoperability here is between the
Node crypto and WebCrypto APIs, with other runtime evidence tracked in the
[persistence milestone review](../../../../docs/reviews/persistence-milestone.md).
Swift, Kotlin and desktop interoperability and independent review remain pending.
