# MVP verification checklist

## Clean-clone run

Run from the source checkout with the [pinned host toolchain](../README.md#install),
Git, rootless Podman Compose, and Chromium system libraries available. The commands
below use the VIS-115 checkout's port block. Pick an unused block for another run.
PostgreSQL and S3 fixtures use separate per-run Compose projects and dynamically
assigned loopback ports. Browser binaries stay in the clone.

```sh
verification_dir="$(mktemp -d /tmp/nive-vis115.XXXXXX)"
git clone --branch "$(git branch --show-current)" "file://$(pwd)" "$verification_dir/repo"
cd "$verification_dir/repo"
git rev-parse --short HEAD
test ! -e dist && test ! -e node_modules
pnpm install --frozen-lockfile

export DEV_PORT_BASE=25400 TEST_COMPOSE_CLI=podman
export NX_DAEMON=false NX_NO_CLOUD=true ASTRO_TELEMETRY_DISABLED=1
export PLAYWRIGHT_BROWSERS_PATH="$PWD/tmp/playwright"
pnpm --silent ports --check e2eApi
pnpm nx run web-app-e2e:e2e-impact-check --skip-nx-cache
pnpm nx run-many -t lint typecheck typecheck-tests emails-check deployment-check vectors-check --parallel=2 --skip-nx-cache
pnpm exec playwright install chromium
pnpm nx run-many -t build test --parallel=2 --skip-nx-cache --output-style=static
pnpm nx e2e web-api --skip-nx-cache --output-style=static
```

Baseline `5432e4b` was cloned through `file://` with no existing `dist` or
`node_modules`. Host Node was 24.15.0 and pnpm 12.15.0. The frozen install
selected Node 24.22.1 for pnpm-managed commands and Playwright 1.64.1. The
rootless Podman Compose provider was Docker Compose v2.26.1-4. No local `.env`,
host database, system package installation or deployment credentials were needed.

- [x] Frozen install, Chromium install and loopback port preflight passed. The
      pnpm store used the clone's filesystem under `/tmp` because the usual
      store could not hard-link onto that filesystem. Dependency-provided agent
      skills were optional.
- [x] E2E impact precheck passed before build. All 50 tasks in the lint, typecheck,
      email freshness, deployment validation and vector batch passed.
- [x] Build and test passed for 17 projects and three prerequisite tasks.
      Vitest reported 1,851 tests across 240 files, including 472 API tests.
- [x] `web-api:e2e` passed all 16 HTTP tests using the compiled API and an
      isolated Compose project.
- [x] The built stdio server's `tools/list` returned 30 schemas in an isolated
      `NIVE_RUNTIME_DIR`.

After rebuilding `personal-runtime` in the worktree, verified that
`node dist/apps/personal-runtime/cli.mjs --help` and `-h` print usage to stdout
and exit 0. The bare command prints the same text to stderr and exits 1.

[GitHub CI](../.github/workflows/ci.yml) uses affected checks on PRs and pushes to
`main`, and full workspace checks on manual dispatch. PR E2E selection uses the
diff, with stress repeats for selected auth specs. Main push and manual runs
select all E2E suites. The required job checks verification and the selected E2E,
auth and container jobs. CI uses Docker on the hosted runner. The local run
uses rootless Podman and verifies the subset listed above. See the
[Railway deployment trigger and release prerequisites](deployment.md#railway-production).

## Synthetic coverage

| Area                         | Suite and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compiled services            | `web-gateway:test` exercises mounted API, SSR, sessions and owned resources. `web-api:e2e` exercises compiled HTTP auth, WebAuthn signatures, CSRF, session handling, lifecycle, correlation and telemetry exclusions.                                                                                                                                                                                                                                                                                                                                                                                                            |
| Vault, storage and rollback  | `web-api:test` includes [object backup and restore](../apps/web/api/tests/integration/vault-objects.integration.spec.ts), [storage isolation](../apps/web/api/tests/integration/vault-object-isolation.integration.spec.ts), [SaaS SQL restore](../apps/web/api/tests/integration/persistence.integration.spec.ts), and [browser verification and rollback of restored history](../apps/web/api/tests/integration/vault-browser.integration.spec.ts).                                                                                                                                                                             |
| Client cryptography          | `web-frontend-db:test` covers production WebCrypto and ciphertext-replica behavior in Chromium. `web-frontend-db:vectors-check` checks the committed protocol vectors.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| CLI, MCP and custody         | `personal-runtime:test` includes CLI argument and TTY checks, [stdio MCP](../apps/personal-runtime/src/stdio.spec.ts) with elicitation, [agent socket and custody](../apps/personal-runtime/src/vault-agent.spec.ts), and finance and Household tests.                                                                                                                                                                                                                                                                                                                                                                            |
| Browser journeys in auth E2E | `web-app-e2e:e2e:auth` contains [agent onboarding](../apps/web/app-e2e/auth/onboarding-agent.auth.spec.ts), [runtime pairing and revocation](../apps/web/app-e2e/auth/runtime-vault.auth.spec.ts), [Vault restore and realtime](../apps/web/app-e2e/auth/vault-object-backup.auth.spec.ts), [configured reload](../apps/web/app-e2e/auth/configured-vault-reload.auth.spec.ts), and [offline draft sync](../apps/web/app-e2e/auth/personal-offline-sync.auth.spec.ts). Run with `pnpm nx e2e web-app-e2e --configuration=auth` after installing the selected browsers. These browser E2E specs were outside this clean-clone run. |

## Local restore drill

The [restore procedure](persistence.md#backup-and-restore) describes the recovery
set. This drill uses the repository's PostgreSQL and SeaweedFS fixtures to copy
one public synthetic ciphertext envelope and a matching SQL reference. It removes
the migrated source before restoring both artifacts into an empty target with
its own volumes. The existing application tests cover recovery keys, signed
pulls and access checks. This drill checks storage recovery mechanics and bytes.
The development MinIO image returned an authorization error when pulled on
viserver. The drill used the pinned SeaweedFS service already used by repository tests.

From the installed clone, run the following with the same base. The setup and
teardown helpers own both Compose projects. The dump and object remain together
in the private temporary directory printed by the successful run.

```sh
export DEV_PORT_BASE=25400 TEST_COMPOSE_CLI=podman
umask 077
node --import tsx <<'JS'
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { runTestCompose } = require('./libs/development/testing/src/lib/compose.ts');
const { testPostgres } = require('./libs/development/testing/src/lib/postgres.ts');
const { backupS3Client, testBackupS3 } = require('./libs/development/testing/src/lib/s3.ts');

const key = 'vault-backups/synthetic.json';
const digest = (text) => createHash('sha256').update(text).digest('hex');
const ciphertext = JSON.stringify(require('./libs/shared/db/fixtures/crypto-v1.json').data);
const db = (fixture, command, ...args) => runTestCompose(fixture.compose, [
  'exec', '-T', 'postgres', command, '-U', 'visomi_test', '-d', 'visomi_auth_test', ...args,
]);
const bucket = async (fixture) => backupS3Client((await testBackupS3(fixture.compose)).endpoint);

async function drill() {
  const dir = await mkdtemp(join(tmpdir(), 'nive-restore-'));
  const dump = join(dir, 'postgres.sql');
  const object = join(dir, 'synthetic.json');
  const source = await testPostgres();

  try {
    const s3 = await bucket(source);
    await (await s3('PUT', key, ciphertext)).body?.cancel();
    await db(source, 'psql', '-v', 'ON_ERROR_STOP=1', '-c',
      `CREATE TABLE mvp_restore_probe (object_key text PRIMARY KEY, sha256 text NOT NULL);
       INSERT INTO mvp_restore_probe VALUES ('${key}', '${digest(ciphertext)}');`);
    await writeFile(dump, (await db(source, 'pg_dump', '--no-owner', '--no-privileges')).stdout);
    await writeFile(object, await (await s3('GET', key)).text());
  } finally {
    await source.stop();
  }

  const target = await testPostgres(undefined, 'web-api', undefined, { applyMigrations: false });

  try {
    const s3 = await bucket(target);
    await (await s3('PUT', key, await readFile(object, 'utf8'))).body?.cancel();
    await runTestCompose(target.compose, ['cp', dump, 'postgres:/tmp/mvp-restore.sql']);
    await db(target, 'psql', '-v', 'ON_ERROR_STOP=1', '-f', '/tmp/mvp-restore.sql');
    const row = (await db(target, 'psql', '-Atc', 'SELECT object_key, sha256 FROM mvp_restore_probe')).stdout.trim();
    const restoredDigest = digest(await (await s3('GET', key)).text());
    if (row !== `${key}|${restoredDigest}` || restoredDigest !== digest(ciphertext)) {
      throw new Error('Restored reference or bytes did not match');
    }
    console.log(`Restored object SHA-256 matches the SQL reference and original bytes. Artifacts: ${dir}`);
  } finally {
    await target.stop();
  }
}

drill().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
JS
```

- [x] `pg_dump --no-owner --no-privileges`, S3 GET, S3 PUT, Compose `cp` and
      `psql -v ON_ERROR_STOP=1 -f` restored the pair successfully. The restored
      SQL row referenced the original object key and its SHA-256 matched the
      restored object and original bytes.

## Physical iPhone Safari pending

Use a physical iPhone and a synthetic account in an approved test environment.
Playwright WebKit and Chromium virtual authenticators provide synthetic browser
evidence. Record the iOS version, screen, action and observed result for each
device check.

- [ ] With an existing verified session and configured vault, reload the locked
      Vault, reload immediately after unlock, and reload Home after opening the
      Vault. Check that Home stays on Home, Vault returns through its dedicated
      unlock page, and the workspace stays the same. Repeat with a hard reload
      if available.
- [ ] Sign in with the existing passkey, attempt Vault PRF setup or unlock, and
      record the actual system prompt and outcome. Check cancellation and the
      explicit PIN option if PRF is unavailable. Use a separate synthetic account
      for fresh passkey signup and email verification.
- [ ] After loading the locale shell online, use a configured PIN vault offline.
      Reload Personal finances, verify the local draft survives, and reconnect.
      Confirm the draft syncs to the enrolled second device.
- [ ] Pair an additional browser with a member device, check that the expected
      ledger opens, and recover a fresh profile with a saved synthetic TXT key.
      Exercise runtime or device revocation with a spare enrolled device.

For a sign-in redirect, record the first document status and destination
category, the first session response status and access level, the displayed
button label, and whether a passkey prompt appeared. If available, record cookie
presence and whether it was sent as booleans. Keep URLs, credentials, account
identifiers, cookie values and raw traces out of shared evidence.
