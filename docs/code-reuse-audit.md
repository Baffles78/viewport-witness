# Code reuse audit

Before adding a helper, search by what it does, not just what you would name it. In the PR, point to the existing helper you reused or explain why the nearest candidate does not fit. Compare contracts, error paths, runtime boundaries, and callers before merging duplicates.

The advisory **New code duplication** PR check uses jscpd on `src/` and compares against the PR base commit. Existing duplicates do not fail the check and no reports are uploaded. Look at the step log for locations before deciding whether to share the code.

For a read-only unused-code pass on an npm-enabled machine, run `npx --yes knip@6.49.0 --config knip.audit.json` after `npm ci`. Do not use `--fix` for this audit. Check packaging, CLI and worker entry points, dynamic loading, framework hooks, and peer dependencies before treating a finding as safe to remove. For example, `@solana/kit` has test callers and is a peer of `@x402/svm`.

Measure removals separately from tooling and tests. Keep tests, public contracts, and intentional runtime boundaries even when a scanner flags repeated lines.
