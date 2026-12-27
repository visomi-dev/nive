# Vault security review

Review changes in the paths below and resolved production dependency changes before merging.
Check what can execute during PIN entry, key unwrapping, or plaintext access. For CSP and
security headers, review each route served by the changed policy.

The CI warning reads the following path globs from both revisions of this document.
The vault app loads shared Angular rendering, session, navigation, and UI code on pages
that can handle plaintext. The review also covers the gateway, API, and realtime code
that routes vault requests and enforces the session and origin boundaries.

```vault-review-paths
apps/web/app/vault/**
libs/web/frontend/angular/**
libs/web/frontend/db/**
libs/shared/db/**
libs/shared/finance/**
libs/shared/household/**
libs/backend/db/src/lib/**
apps/web/api/src/app.ts
apps/web/api/src/auth/devices/**
apps/web/api/src/auth/passkeys/**
apps/web/api/src/auth/router.ts
apps/web/api/src/auth/runtime.ts
apps/web/api/src/auth/sessions/**
apps/web/api/src/db/**
apps/web/api/src/household/**
apps/web/gateway/src/api-module.ts
apps/web/gateway/src/app.ts
apps/web/gateway/src/application-module.ts
apps/web/gateway/src/entries/**
apps/web/gateway/src/main.ts
apps/web/gateway/src/realtime-module.ts
apps/web/gateway/src/web-origins.ts
apps/web/realtime/**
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

The closure starts with the production importers for the vault and account apps, the shared
Angular and vault libraries, the gateway, the API, realtime, and the CLI runtime. These
projects use the workspace root importer today. The runtime also has a separate distribution
manifest. CI follows resolved production and optional edges, including peer variants in their
resolved snapshots. It reports additions, removals, and package or snapshot changes such as
integrity and patch changes. A change to an importer range with the same resolution does not
trigger a dependency warning.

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
origin. Offline unlock requires WebAuthn user verification and a user handle and
credential ID that match the authorized account and its local wrapper.

Pre-split credentials remain usable for sign-in. Create a vault passkey after
opening existing vault data with a PIN or recovering it with the 12 words and recent account verification. Nive stores the recovery identity encrypted. Someone with the words needs account access that passes recovery verification or access to the database copy. Previously the v4 words required the separately held file. Revocation deletes the database row. Database backups can keep it until their retention period ends.

A fresh browser recovering with only the words anchors membership at the approval checkpoint inside the encrypted copy. A malicious server that kept an earlier copy and its signed log can show a consistent older state. Recovery files had the same limit.

Revoking a vault device leaves that browser’s account session active. The browser can still download its account’s surviving encrypted copies during the recent-authentication window. Opening a copy still requires the words.

During rollout, an older gateway rejects a new tab’s setup request with the additional recovery-copy field before it enrolls any identity. The tab cannot confirm the backup as ready.
