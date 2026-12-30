---
name: e2e-impact
description: Use when adding, moving, or tagging Playwright specs, mapping source or fixture paths, fixing the E2E impact check, or balancing CI groups.
---

# Keep E2E selection precise and CI groups balanced

Use [Affected end-to-end specs](../../../docs/development.md#affected-end-to-end-specs) for Nive's tag conventions,
selection rules, and timing refresh procedure. Run commands from the repository root.

## Split and verify specs

When a file dominates its CI group, look for journeys that can run independently. Move their tests without rewriting
the bodies. Preserve titles, enclosing describes, tags, hooks, fixtures, and browser coverage. Keep dependent steps
in the same test and share setup only where the new files need it. Check filename-based `testIgnore` entries in the
[app E2E config](../../../apps/web/app-e2e/playwright.config.mts) before moving auth tests.

Before editing an auth spec, save this Playwright inventory in Bash or Zsh. The comparison keeps project names,
describe and test titles, tags, expected status, and duplicate entries while ignoring file paths and line numbers.
For another suite, use its config and keep the same projects before and after.

```sh
e2e_lists=$(mktemp -d)
list_e2e() (
  set -o pipefail
  E2E_AUTH=true pnpm exec playwright test --config apps/web/app-e2e/playwright.config.mts --list --reporter=json |
    jq -ce '
      def entries($groups):
        (.specs[]? | .title as $title | (.tags // []) as $tags |
          .tests[] | [.projectName, $groups, $title, $tags, .expectedStatus]),
        (.suites[]? | entries($groups + [.title]));
      .suites[] | entries([])
    ' |
    LC_ALL=C sort
)
list_e2e > "$e2e_lists/before"
```

After editing, both listings must succeed and the diff must be empty.

```sh
list_e2e > "$e2e_lists/after" && diff -u "$e2e_lists/before" "$e2e_lists/after"
```

## Preview selection and run the guard

Extend the smallest matching rule in [the impact map](../../../tools/e2e-impact/map.ts). Check overlapping
`sourceTags` globs, use `viaImportGraph` for shared modules with traceable importers, and keep broad selection for
inputs that genuinely affect the whole suite. Preview with repository-relative paths.

```sh
pnpm exec tsx tools/e2e-impact/cli.ts select apps/web/app-e2e/auth/vault-recovery.auth.spec.ts
pnpm exec tsx tools/e2e-impact/cli.ts ci full
pnpm nx run web-app-e2e:e2e-impact-check
```

Read selection reasons on stderr and check the JSON on stdout. A regular auth browser can have up to three CI groups.
After renaming or splitting files, refresh the measurements using the CI artifacts and resolve stale entries caught
by the guard. Preserve existing coverage and stress rules when changing the matrix.
