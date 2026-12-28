---
description: 'Quality checks to run after editing code in this repository'
applyTo: 'src/**,src-tauri/**,scripts/**,mcp-server/**,quality/**'
---

This repository has automatic quality checks (see `scripts/quality/README.md`). Run them yourself; do not wait to be asked.

- After each edit: `npm run check` (quick: type check, plus linter, tests and Clippy for the changed files).
- Before you say a change is done, and before each commit: `npm run quality` (standard: all tests, Rust tests with the fast build profile when Rust code changed).
- When the output says `full advised`, tell the user why and offer `npm run quality:full` (release tests and release build; run it in the background). `node scripts/quality/check.mjs --verify-full` tells whether it passed on the current commit.
- When the output says `deep advised`, tell the user: `npm run quality:deep` writes cleanup reports to `quality/reports/` and changes nothing.
- When a level says `SKIPPED`, nothing was checked because hardly anything changed since its last pass. Tell the user. Add `--force` only when the user asks for the run anyway.
- Read the first line (result) and the `next:` line, and do what `next:` says. Exit code 3 means a tool failed: the result is incomplete, so do not report the code as clean.
- A `silent-catch` finding: handle the error (with a test that makes the action fail), or, when the error truly does not matter, put a short comment inside the empty handler that says why. An `architecture` finding: move the code or import only a type; do not add a zone exception without asking. See "Checks for quickly written code" in `scripts/quality/README.md`.
- Never update `quality/baseline.json` to make a run pass. Fix the problem, or accept it with a concrete `--reason` and tell the user.
- Never skip the git hooks (`--no-verify`).
- To build and install the app locally on Windows: `scripts/deploy-local.ps1` (standard checks and a fast build by default; `-Release`, `-SkipChecks`, `-NoBuild`, `-Force`). Use `-SkipChecks` only when the user asks for it.
