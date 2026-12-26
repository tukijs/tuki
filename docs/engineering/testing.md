# Testing and tooling

## Testing

New public JavaScript API behavior should be tested through standalone JavaScript
conformance tests by default. Use Rust tests when verifying native implementation
details, engine integration, embedding contracts, or behavior that cannot be exercised
through a standalone runtime process. Tests should specify Tuki's observable behavior
rather than depend on LibJS implementation details.

Run `pnpm test:runtime` for public behavior, `pnpm test:harness` for runner reliability,
and `cargo test --workspace` for Rust contracts. Use `pnpm test:differential` for the
pinned Node comparison and `pnpm test:wpt` for the separate upstream subset. Install
the pinned npm fixtures with `pnpm test:npm:install` before `pnpm test:npm`.
See `apps/website/content/docs/runtime-testing.mdx` and `tests/migration-inventory.json`.

For asynchronous APIs, also test:

- Concurrent operations.
- Top-level await.
- Operations that are not explicitly awaited.
- Runtime termination.
- Callback re-entry.
- Cancellation during execution.
- Microtask ordering.
- Multiple independent runtime instances where applicable.

When implementing Node.js compatibility, use differential tests against Node.js where practical.

Regular CI runs the default release build on Linux x86-64, macOS and Windows x86-64.
It also runs the debug, JavaScript-only release and isolated core/extension configurations
on Linux. Every default release job reuses its CLI for JavaScript conformance, WPT,
Node differential tests and npm smoke, then tests an independent Cargo consumer.
Linux debug checks both Clippy feature configurations and uses its CLI for formatting.
The tooling job also tests documentation-only changes without compiling the runtime.

The full matrix adds JavaScript-only release builds and isolated core/extension tests
on macOS and Windows. It runs weekly, is available through manual CI dispatch with
`full: true`, and must pass before the release workflow changes draft or published
assets. Run `bash tools/test_components.sh` locally to reproduce the isolated feature
tests. Native jobs prepare the compiler and archive cache through
`.github/actions/libjs`. Windows uses clang-cl and the Windows SDK with JIT enabled.
Keep benchmarks out of regular CI. Gate platform-specific tests with `cfg` and a
comment explaining why.

Run the relevant checks before completing changes:

```bash
cargo fmt --all
cargo check --workspace
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

For performance-sensitive changes, also build and test the release binary.

The HTTP server's delivery credit in `extensions/http/src/credit.rs` has Loom models
that explore thread interleavings. Run them after changing that file:

```bash
LOOM_MAX_PREEMPTIONS=3 cargo test -p tuki-http --features loom --lib credit
```

The `loom` feature only replaces the credit's atomics and mutex with Loom's, so it does
not rebuild LibJS. Without a preemption bound, the models take much longer to run.

## Tooling and formatting

Use pnpm for JavaScript tooling and dependency management. Keep workspace configuration in
`pnpm-workspace.yaml`, even while the root tooling package is the only package.

Run `pnpm format` to apply Oxfmt and `cargo fmt --all`. Run `pnpm format:check` to check both.
Run `pnpm typecheck` when changing built-in TypeScript or native operation declarations.
The root `tsconfig.json` maps runtime module names to source files for editor checking.
Keep these mappings aligned with registered modules and aliases. Include native `.d.ts`
files in the project instead of adding untyped wildcard module declarations. Editor
configuration does not change runtime resolution or private module access.
Oxfmt configuration lives in `.oxfmtrc.json`. Do not introduce another formatting dependency
without authorization.

Use multiline formatting for JavaScript and TypeScript function bodies containing multiple statements. Use trailing commas in multiline structures.

JavaScript embedded in Rust test strings still needs manual formatting and logical spacing.
Oxfmt does not discover those snippets. Preserve intentionally malformed parser inputs.

`AGENTS.md`, Cargo manifests, and generated lockfiles are outside Oxfmt's scope.
Generated artifacts and intentionally malformed parser test inputs are exempt from source readability requirements.
