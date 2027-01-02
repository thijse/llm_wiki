---
description: 'Quality checks to run after editing code in this repository'
applyTo: 'src/**,src-tauri/**,scripts/**,mcp-server/**,quality/**'
---

This repository has automatic quality checks (see `scripts/quality/README.md`). Run them yourself; do not wait to be asked.

- After each edit: `npm run check` (quick: type check, plus linter, tests and Clippy for the changed files).
- Before you say a change is done, and before each commit: run the [review-change](../skills/review-change/SKILL.md) skill on the diff, and `npm run quality` (standard: all tests, Rust tests with the fast build profile when Rust code changed).
- Docs: when `docs-sync` lists a rule (`OPEN` or `to do`), read the docs it names and update what your change made wrong or incomplete. Only if nothing needs to change, add `Docs-checked: <rule> - <concrete reason>` to the commit message, and tell the user. Never write a reason without reading the docs.
- When the output says `full advised`, tell the user why and offer `npm run quality:full` (release tests and release build; run it in the background). `node scripts/quality/check.mjs --verify-full` tells whether it passed on the current commit.
- When the output says `deep advised`, tell the user: `npm run quality:deep` writes cleanup reports to `quality/reports/` and changes nothing.
- When a level says `SKIPPED`, nothing was checked because hardly anything changed since its last pass. Tell the user. Add `--force` only when the user asks for the run anyway.
- Read the first line (result) and the `next:` line, and do what `next:` says. Exit code 3 means a tool failed: the result is incomplete, so do not report the code as clean.
- A `silent-catch` finding: handle the error (with a test that makes the action fail), or, when the error truly does not matter, put a short comment inside the empty handler that says why. An `architecture` finding: move the code or import only a type; do not add a zone exception without asking. See "Checks for quickly written code" in `scripts/quality/README.md`.
- A `docs` finding: write a short description comment (what the file or function is for). A `ui-text` finding: move the text into all four bundles in `src/i18n` and use `t(...)`. A `wording` finding (REVIEW): read the sentence again and use plainer words if it reads as AI-written.
- Never update `quality/baseline.json` to make a run pass. Fix the problem, or accept it with a concrete `--reason` and tell the user.
- Never skip the git hooks (`--no-verify`). They are opt-in: `npm run hooks:install`.
- `node scripts/quality/check.mjs --plan --level=<level>` shows what a level would run. The report of runs and the baseline history is `quality/report.html`.
- Don't weaken a check to make it pass: no new lint suppressions, skipped tests or looser assertions. If a suppression is really right, say why in a comment and tell the user.
- To build and install the app locally on Windows: `scripts/deploy-local.ps1` (standard checks and a fast build by default; `-Release`, `-SkipChecks`, `-NoBuild`, `-Force`). Use `-SkipChecks` only when the user asks for it. When only plugins changed, `-PluginsOnly` runs the quick checks, rebuilds the plugins and copies them in without stopping the app; do the full deploy later, together with other changes.
