# Assistant job format v1 vectors

All contents are invented. The published RSA private key and root are test material.

- [format-v1.json](format-v1.json) contains the packed document, compact HKDF info and GCM AAD, salt, nonce, derived key, ciphertext and tag, complete seal and its SHA-256 digest. It includes a sealed manifest and part layout cases from the empty file through the largest legal upload.
- [handoff-v1.json](handoff-v1.json) contains a fixed RSA-OAEP wrap of the root in the format fixture, the exact UTF-8 label as a JSON string, and the receiver's SPKI and PKCS#8. Keys and ciphertext in this fixture use unpadded base64url. Fresh wraps use randomized OAEP and are checked by opening them.

The same fixtures run against the library in Node and Chromium. A Node test independently computes the HKDF and GCM values through `node:crypto` and opens the fixed RSA wrap. See the [wire format](../../../../docs/architecture/assistant-job-keys.md#version-1-wire-details).
