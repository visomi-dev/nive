# Nive

Nive is a personal finance workspace for tracking payments, balances and budgets.
Personal and Household ledgers live in encrypted vaults. You can use the web app
or connect the local Nive CLI and a compatible MCP client. See the
[product vision](docs/product/vision.md) for the budgeting model.

## Install

Use Node **24.15.0** from `.node-version` and pnpm **12.15.0** from
`package.json#devEngines.packageManager`. Nx **24.0.1** and the application
dependencies are resolved by the checked-in lockfile.

```sh
pnpm install --frozen-lockfile
```

Follow [local development](docs/development.md) to start the gateway and its
dependencies. The [MVP verification checklist](docs/mvp-verification.md)
contains the clean-clone commands, results and pending device checks.

## Use Nive

- [Web and Vault](docs/vault.md) covers setup, unlock, syncing, device approval and recovery.
- [Nive runtime](docs/runtime.md) covers the `nive` CLI, MCP, agent onboarding and Personal and Household spending reports.

  [Review changes that could not sync](docs/runtime.md#review-changes-that-could-not-sync).

- [Personal finance imports](docs/personal-import.md) covers importing files and reviewing a plan.

Agents older than 0.8.0 cannot open a vault with merchants. Before adding the first merchant,
finish syncing any pending changes on every computer and update the app and agents that open
the vault. Use agent version 0.8.0 or later. See [Merchants](docs/runtime.md#merchants).

## Maintain Nive

- [Architecture](docs/architecture.md) covers the gateway, compiled applications and shared infrastructure.
- [API authentication and persistence](apps/web/api/README.md) covers API configuration, migrations and authentication.
- [Configuration and secrets](docs/development.md#configuration-and-secrets) covers environment variables and rotation.
- [Persistence](docs/persistence.md) covers storage policies, privacy limits and backup and restore.
- [Deployment and telemetry](docs/deployment.md) covers CI, release verification and telemetry policy. Release actions require separate authorization.
- [Agent guidance](AGENTS.md) covers repository conventions.

## Attribution

Based on [Visomi Stack, merge #48](https://github.com/visomi-dev/visomi-stack/commit/caa7e5597906f389fa515002ce1f5a1e17815349).
See the [MIT license](LICENSE) and the [font notices](licenses).
