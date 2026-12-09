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

`NX_NO_CLOUD=true pnpm nx run web-frontend-db:vectors-check` checks the committed
Node reference vectors, including the data matrix, along with the fixed device
and PIN vectors. `cipher.spec.ts` and `devices.spec.ts` exercise the public matrix
and rejection cases through the production parsers and WebCrypto adapters.
They also use Node crypto to check decryption or authentication failure for the
applicable vectors. These APIs can share a cryptographic provider. The files
are prepared for native clients. Executed interoperability here is between the
Node crypto and WebCrypto APIs, with other runtime evidence tracked in the
[persistence milestone review](../../../../docs/reviews/persistence-milestone.md).
Swift, Kotlin and desktop interoperability and independent review remain pending.
