# Repository working agreement

## Scope and simplicity

- Work on the current requested step. A review or recommendation is read-only; it does not authorize implementation, commits, pushes, deployments, or unrelated cleanup.
- Prefer the smallest understandable change that satisfies the complete requirement. Preserve behavior during structural refactors; report unrelated bugs separately.
- Reuse approved libraries and existing patterns before adding custom infrastructure. Do not add dependencies, layers, factories, containers, or configuration for hypothetical future needs.
- KISS does not mean removing validation, authorization, privacy protections, lifecycle handling, or useful domain boundaries. A class or interface is justified by responsibility and invariants, not an arbitrary reuse count.
- Keep code, comments, documentation, and development artifacts in English. Comments explain non-obvious intent or constraints, not the editing history.
- Follow [the Nive voice guide](docs/voice.md) for all changes to user-facing text on the site, in app i18n catalogs, in emails, and on the blog.
- Keep changes reviewable and verify the relevant behavior. Report checks actually run and their limits; never claim tests passed from inspection alone.
- Preserve unrelated changes. Do not reset, stash, switch branches, or overwrite files to manufacture a clean baseline without checking ownership and obtaining the necessary approval.

## Architecture and runtime boundaries

- Every action a person can take in the vault app must also be available in the MCP and CLI runtime for both Personal and Household. Ship the app, MCP, and CLI support together. The product owner has approved keeping passkeys, passwords, PINs, recovery words, devices, Household member approvals, and vault or Household deletion in the app.
- Combine Screaming Architecture with Domain-Driven Design: organize features around business capabilities and bounded contexts, not global controller/service/repository folders.
- Technical layers may exist within a domain when they help. Put genuinely cross-cutting infrastructure in shared; do not merge domains merely because code looks similar.
- Keep reusable stack concerns separate from product-specific Nive or financial requirements. Reference projects are read-only unless the current request explicitly includes them.
- Separate application composition from startup. The gateway consumes compiled application exports; it must not import application TypeScript source or an entrypoint that calls listen().
- Process-wide resources are initialized and closed by the owning executable, not by importing an application module. Keep build output format and runtime package metadata consistent.
- Use generic, descriptive environment variable names such as `DEV_PORT_BASE` and `E2E_TELEMETRY_DIR`. Reserve project prefixes for tokens that must be globally unique, such as the SSR CSP nonce placeholder `__VISOMI_CSP_NONCE__`. The host runtime CLI and MCP also retain `NIVE_WEB_ORIGIN` and `NIVE_RUNTIME_DIR` because they share the user's shell with other tools.

## Local dependency services

On viserver, run dependency services through rootless Podman Compose using a unique project and volumes and loopback host ports. Use only synthetic data and limit watchers during verification.

## Privacy and evidence

- Operational telemetry must exclude customer information. Use allowlisted fields and controlled values; do not log arbitrary request, response, job, or error objects.
- Never record bodies, credentials, cookies, tokens, IP addresses, user agents, customer identifiers (including hashes), raw URLs/query strings, database values, Redis keys, or raw exception messages/stacks in telemetry.
- Use synthetic fixtures for tests and examples. Inspect screenshots, traces, HAR files, logs, and reports before sharing; do not upload customer data or secrets.
- Keep correlation IDs random and scoped to an operation. Do not assume a client-supplied identifier is safe because its syntax validates.
- Third-party instrumentation and exporters require an explicit capture policy; installing a skill is not permission to enable data collection or external transmission.

## Skill selection

- This agreement and the current user request take precedence over generic skill examples. Skills provide techniques, not authority to expand the task.
- Load only the skills relevant to the current step. Available skills are not a checklist to execute together.
- Use the local [e2e-impact skill](.agents/skills/e2e-impact/SKILL.md) when changing Playwright specs, E2E impact mappings, or CI grouping.
- Use the local kiss skill for simplicity decisions; see .agents/skills/README.md for routing and optional workflows.
- Check installed versions, actual files, and configured targets before copying commands or examples. Do not downgrade or migrate tooling merely to match a skill.
- UI accessibility and the existing design system take precedence over decorative recipes. Financial UX, marketing animation, SEO, PRDs, and exhaustive plans are conditional, not universal requirements.
- For UI work, follow the responsibilities and precedence in .agents/skills/README.md. Use ui-ux-pro-max for UX/UI design proposals, the framework skills for implementation, accessibility for accessibility requirements, web-design-reviewer for inspection, and impeccable-design-polish for requested refinement. Load only the roles needed for the current task.
- The Nx task preference below applies to project tasks. It does not replace the intentionally file-scoped ESLint/Prettier commands in lint-staged.
- Keep this agreement outside the generated Nx section so generator updates do not erase it.

## Code and documentation lookup

- Start with Codegraph's `codegraph_explore` for indexed code, including symbols, call paths, dependencies, and related tests. Reuse the current source it returns and read files directly when the index is unavailable, stale, or missing the detail you need.
- Use the `find-docs` skill for external framework, library, SDK, and CLI documentation. Match the installed version and keep lookup queries free of proprietary code, credentials, and customer data.
- Use the local QMD MCP to find sections by content in repository Markdown. Call `query` with a `lex` search, `collections: ["visomi-docs"]`, `rerank: false`, and a small result limit. Use the returned document ID and line to call `get` with `file`, `fromLine`, and `maxLines` for just the relevant excerpt.
- When QMD MCP is unavailable, use `pnpm --config.ignore-scripts=true dlx @tobilu/qmd@2.8.3` from the repository root with `search "<keywords>" -c visomi-docs -n 3 --json` and `get '<docid>:<start>:<count>'`. Run `update` with the same CLI on first use and when the index needs refreshing. See [local agent tooling setup](docs/development.md#local-agent-tooling).
- For exact text in a known file, unindexed files, or an unavailable QMD index, search within the relevant files or read the relevant lines directly.

## Frontend composition

- Use existing components directly in layout templates. Create a wrapper only when it owns distinct behavior or customization.

- Assign Angular effects and render hooks to named readonly class properties, ordered after methods. Keep computed values pure; derive element attributes through template or host bindings. Navigation services expose focus requests as signals; a directive on the owning heading applies its bindings and handles the necessary native focus call after rendering. Use Angular-owned elements and view queries for browser/SDK integrations rather than global DOM searches or rewriting attributes.

- Angular services use `@Service()` with `inject()` dependencies. Root provisioning is implicit; use `@Service({ autoProvided: false })` with explicit providers for local scope. Reserve `@Injectable` for required scopes or provider metadata that `@Service` cannot represent, and document the reason. Keep this convention in generator defaults and Angular ESLint rules; do not rename service classes or files merely to add a `Service` suffix.
- Prefer `inject()` in readonly fields and avoid service constructors when field initializers and lifecycle APIs suffice. Initialize state needed by the first consumer synchronously. Use `effect()` to synchronize signals with imperative APIs, `afterNextRender()` for one-time browser setup after rendering, and `DestroyRef` for teardown.
- Choose an attribute directive when adding reusable appearance or behavior to an existing element without owning a template. Choose a component when it owns markup, projected parts, or structural accessibility responsibilities. Component size alone does not decide this, and not every UI primitive must use the same abstraction.
- Preserve native controls and their attributes, events, focus and form bindings. A component may use an attribute selector on a native host when it needs its own template; a custom tag is not required. Component selectors use the `app` prefix and kebab-case; attribute directives keep the existing prefixed camelCase convention, including `appUI`.
- Angular component inputs use kebab-case names in templates, with aliases preserving camelCase TypeScript members. Angular directive selectors and inputs retain camelCase. Astro public component props use kebab-case in templates and `Props` declarations, with camelCase local aliases where needed. Shared TypeScript recipe options retain camelCase. Visual props such as Astro's `ui-size` or Angular directives' `uiSize` must preserve native attributes such as numeric `size`.
- Use composition components such as `Field` to own labels, descriptions, error presentation and stable association IDs while projecting the native control. Keep validation values, submission policy and form models with the consumer; do not republish every native control property through a generic wrapper.
- Internal markup required for behavior or animation belongs in the component template. Consumers must not have to reproduce implementation-only wrappers such as an error message's inner span.
- Keep shared visual recipes framework-independent. Angular and Astro may own different markup adapters around the same recipes; do not introduce a shared framework runtime to avoid a small amount of framework-specific markup.
- Keep SSR and hydration deterministic. Derive association IDs from stable caller-provided IDs, and use templates and host bindings rather than DOM rewriting to create component structure. Verify native semantics and relevant interaction after changing an abstraction.
- Prefer the smallest abstraction that owns the current responsibility. Do not convert every directive into a component, add speculative configuration, or make performance claims without measurements.

<!-- nx configuration start-->
<!-- Leave the start & end comments to automatically receive updates. -->

## General Guidelines for working with Nx

- For navigating/exploring the workspace, invoke the `nx-workspace` skill first - it has patterns for querying projects, targets, and dependencies
- When running tasks (for example build, lint, test, e2e, etc.), always prefer running the task through `nx` (i.e. `nx run`, `nx run-many`, `nx affected`) instead of using the underlying tooling directly
- Prefix nx commands with the workspace's package manager (e.g., `pnpm nx build`, `npm exec nx test`) - avoids using globally installed CLI
- You have access to the Nx MCP server and its tools, use them to help the user
- For Nx plugin best practices, check `node_modules/@nx/<plugin>/PLUGIN.md`. Not all plugins have this file - proceed without it if unavailable.
- NEVER guess CLI flags - always check nx_docs or `--help` first when unsure

## Scaffolding & Generators

- For scaffolding tasks (creating apps, libs, project structure, setup), ALWAYS invoke the `nx-generate` skill FIRST before exploring or calling MCP tools

## When to use nx_docs

- USE for: advanced config options, unfamiliar flags, migration guides, plugin configuration, edge cases
- DON'T USE for: basic generator syntax (`nx g @nx/react:app`), standard commands, things you already know
- The `nx-generate` skill handles generator discovery internally - don't call nx_docs just to look up generator syntax

<!-- nx configuration end-->
