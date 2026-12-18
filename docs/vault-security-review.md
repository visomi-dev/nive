# Vault security review

Review changes in the paths below and resolved production dependency changes before merging.
Check what can execute during PIN entry, key unwrapping, or plaintext access. For CSP and
security headers, review each route served by the changed policy.

The CI warning reads the following path globs from both revisions of this document.

```vault-review-paths
libs/web/frontend/db/**
libs/shared/db/**
libs/backend/db/src/lib/**
apps/web/api/src/db/**
apps/web/vault/**
libs/web/frontend/angular/src/server/**
apps/web/api/src/auth/passkeys/**
apps/web/api/src/auth/sessions/**
apps/web/gateway/src/web-origins.ts
apps/web/api/src/app.ts
apps/web/gateway/src/app.ts
apps/web/edge/src/worker.ts
libs/web/backend/shared/src/lib/http/security-headers*
apps/cli/runtime/src/vault-*
apps/cli/runtime/src/vault-*/**
patches/**
tools/vault-review/**
docs/vault-security-review.md
pnpm-workspace.yaml
.github/workflows/ci.yml
```

The closure starts with the crypto projects and their production importers. The browser,
shared vault libraries, and API use the workspace root importer. The runtime's package is
built from that same importer and has a separate distribution manifest. CI follows resolved
production and optional edges, including peer variants in their resolved snapshots. It
reports additions, removals, and package or snapshot changes such as integrity and patch
changes. A change to an importer range with the same resolution does not trigger a
dependency warning.

The release delay is three days (4,320 minutes). It gives registry operators and maintainers
time to detect and remove a compromised release while keeping routine updates within the week.
If a fix cannot wait, review the exact release and its lockfile diff, then add only
`'package-name@exact.version'` under `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`.
Record the reason and supporting advisory or upstream review in the PR. Remove the exception
once the release clears the delay. [pnpm 12.15 dependency resolution settings](https://github.com/pnpm/pnpm/blob/v12.15.0/pnpm/docs/settings/dependency-resolution.md#minimumreleaseageexclude)

## WebAuthn scope

Sign-in passkeys use the `gonive.com` relying party. Vault unlock passkeys use
`vault.gonive.com` as the RP ID. Vault PRF output is bound to that RP ID, so
scripts on other `gonive.com` subdomains cannot request it. The vault API
verifies registrations and online assertions for the vault purpose, RP ID, and
origin. Offline unlock uses a previously enrolled local wrapper and requires
WebAuthn user verification.

Pre-split credentials remain usable for sign-in. Create a vault passkey after
opening existing vault data with a PIN or a recovery key.
