#!/usr/bin/env bash
set -euo pipefail

engine=${CONTAINER_ENGINE:-docker}
image=visomi-stack:ci

"$engine" build --target runtime --tag "$image" .
test "$("$engine" image inspect --format '{{.Config.User}}' "$image")" = node
port=$(node -e 'const server = require("node:net").createServer(); server.listen(0, "127.0.0.1", () => { process.stdout.write(String(server.address().port)); server.close(); });')
if [[ ! "$port" =~ ^[0-9]+$ ]]; then
  printf 'Expected a numeric loopback port, got %q\n' "$port" >&2
  exit 1
fi
origin=http://www.nive.localhost:$port
app_origin=http://app.nive.localhost:$port
auth_origin=http://auth.nive.localhost:$port
vault_origin=http://vault.nive.localhost:$port
legacy_origin=http://legacy.old-nive.localhost:$port
apex_origin=http://nive.localhost:$port
project=visomi-stack-ci-$$
fixture_dir=$(mktemp -d)
fixture=$fixture_dir/compose.yaml
cat >"$fixture" <<YAML
services:
  gateway:
    image: "$image"
    read_only: true
    tmpfs: [/tmp]
    ports: ["127.0.0.1:$port:8080"]
    environment:
      SITE_ORIGIN: "$origin"
      AUTH_ORIGIN: "$auth_origin"
      APP_ORIGIN: "$app_origin"
      VAULT_ORIGIN: "$vault_origin"
      LEGACY_ORIGIN: "$legacy_origin"
      APEX_ORIGIN: "$apex_origin"
YAML
trap '"$engine" compose -p "$project" -f "$fixture" down --volumes >/dev/null; rm -f "$fixture"; rmdir "$fixture_dir"' EXIT
"$engine" compose -p "$project" -f "$fixture" up --detach
container=$("$engine" compose -p "$project" -f "$fixture" ps -q gateway)

for attempt in $(seq 1 60); do
  if curl --fail --silent --resolve "vault.nive.localhost:$port:127.0.0.1" "$vault_origin/healthz" >/dev/null; then
    break
  fi
  sleep 1
done

node --require ./libs/development/testing/src/loopback-origins.cjs tools/deployment/smoke.mjs "$origin" "$vault_origin" "$auth_origin" "$legacy_origin" "$apex_origin" "$app_origin"
"$engine" exec "$container" node --input-type=module -e '
  import assert from "node:assert/strict";
  import { spawnSync } from "node:child_process";
  import { existsSync } from "node:fs";
  assert.notEqual(process.getuid(), 0);
  for (const surface of ["app", "vault"]) {
    assert.ok(existsSync(`dist/apps/web/${surface}/server/server.mjs`));
    for (const locale of ["en", "es"]) {
      assert.ok(existsSync(`dist/apps/web/${surface}/browser/${locale}`));
    }
  }
  for (const entrypoint of ["libs/backend/db/tools/migrate.mjs", "libs/backend/shared/tools/database/migrate.mjs"]) {
    const result = spawnSync(process.execPath, [entrypoint], { env: { ...process.env, DATABASE_URL: "" }, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "database_migration_failed\n");
  }
  for (const path of ["node_modules/nx", "node_modules/typescript", "node_modules/vitest", "/usr/local/bin/pnpm"]) {
    assert.equal(existsSync(path), false, "Build tooling must stay outside the runtime image");
  }
'
"$engine" stop --time 10 "$container" >/dev/null
test "$("$engine" inspect --format '{{.State.ExitCode}}' "$container")" = 0
