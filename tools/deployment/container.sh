#!/usr/bin/env bash
set -euo pipefail

engine=${CONTAINER_ENGINE:-docker}
image=visomi-stack:ci
container=visomi-stack-ci-$$

"$engine" build --target runtime --tag "$image" .
test "$("$engine" image inspect --format '{{.Config.User}}' "$image")" = node
port=$(node -e 'const server = require("node:net").createServer(); server.listen(0, "127.0.0.1", () => { process.stdout.write(String(server.address().port)); server.close(); });')
if [[ ! "$port" =~ ^[0-9]+$ ]]; then
  printf 'Expected a numeric loopback port, got %q\n' "$port" >&2
  exit 1
fi
origin=http://localhost:$port
vault_origin=http://127.0.0.1:$port
"$engine" run --detach --read-only --tmpfs /tmp --name "$container" --publish "127.0.0.1:$port:8080" \
  --env "AUTH_ORIGIN=$origin" --env "VAULT_ORIGIN=$vault_origin" "$image"
trap '"$engine" rm --force "$container" >/dev/null' EXIT

for attempt in $(seq 1 60); do
  if curl --fail --silent "$vault_origin/api/" >/dev/null; then
    break
  fi
  sleep 1
done

node tools/deployment/smoke.mjs "$origin" "$vault_origin"
"$engine" exec "$container" node --input-type=module -e '
  import assert from "node:assert/strict";
  import { spawnSync } from "node:child_process";
  import { existsSync } from "node:fs";
  assert.notEqual(process.getuid(), 0);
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
