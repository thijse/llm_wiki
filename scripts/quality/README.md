# Quality runner

A small, dependency-free runner that executes code-quality tools (linters, type checkers, custom checks) in any language, turns their output into one shared finding format, and compares the findings with a committed **baseline**. Old findings are recorded once; only **new** findings fail.

It was written for a codebase that already had hundreds of findings, and for use by coding agents as much as by people. Plain Node.js ESM, no packages needed except `typescript` for the IPC check.

## Quick start

```sh
npm run lint                     # default tools (oxlint, ipc); same as: node scripts/quality/run.mjs
npm run lint:rust                # clippy (slow: compiles the crate)
node scripts/quality/run.mjs --changed          # only files you changed since HEAD
node scripts/quality/run.mjs --help
node scripts/quality/run.mjs --list-tools
```

Typical output:

```text
quality: FAIL 2 blocking, 0 to review, 0 report-only, 569 accepted [oxlint, ipc] (changed files since HEAD)
BLOCK   src/lib/save.ts:4  oxlint:typescript(no-floating-promises)  Promises must be awaited, add await operator.
BLOCK   src/lib/save.ts:4  ipc:unknown-argument  invoke("file_exists") passes "filePath", which commands::fs::file_exists does not accept
next: fix the BLOCK findings and rerun. Only if one is intended, accept it with: node scripts/quality/run.mjs --tools=oxlint,ipc --update-baseline --reason="<why>" [--expires=YYYY-MM-DD]
```

## Concepts

| Term | Meaning |
|---|---|
| Tool | A command in `quality/config.json` plus the output format it prints. |
| Finding | `{ tool, rule, path, message, severity, line? }`. `path` is repository-relative with `/`. |
| Baseline | `quality/baseline.json`: accepted findings with a `count`, and optionally a `reason` and an `expires` date. |
| Match | Same tool, rule, path and **first line** of the message. Line numbers are ignored, so moving code keeps the match. `count` says how many such findings the file may have; one more is new. |
| Outcome | Every new finding gets one: **BLOCK** (fails the run), **REVIEW** (shown, does not fail) or **report-only** (counted only). |

How the outcome is chosen, per new finding:

1. The rule is in `policy.report` → report-only.
2. The rule is in `policy.block` → BLOCK.
3. Otherwise the tool's own severity decides: `error` → BLOCK, anything else → REVIEW.

Policy entries are a rule name (`clippy::todo`) or `tool:rule` (`oxlint:eslint(no-empty)`).

A tool that fails (cannot start, unexpected exit code, output that cannot be parsed, a compile error, a broken config such as an invalid tsconfig) is a **TOOL FAILURE**: the run fails with exit code 3 and the baseline is never written, because the findings are incomplete. "No output" is never treated as "clean".

## Command line

```text
node scripts/quality/run.mjs [--tools=a,b] [options]
```

| Option | Effect |
|---|---|
| `--tools=a,b` | Tools to run (default: `defaultTools` in the config). |
| `--changed[=REF]` | Report and fail only on findings in files changed since `REF` (default `HEAD`, includes uncommitted and untracked files). Tools still run on everything, so a change that breaks another file is not hidden in a full run; CI runs without this flag. |
| `--no-baseline` | Count every finding once, ignoring the baseline. |
| `--max=N` | List at most N findings in text output (default 30); the rest is summarized. |
| `--json` | Machine-readable report, schema `quality-report/1` (below). |
| `--github-annotations` | Also print GitHub Actions annotations, so new findings appear on the pull request diff. |
| `--verbose` | Also count accepted findings by rule. |
| `--update-baseline` | Accept all current findings of the selected tools. Entries of other tools are kept. |
| `--reason="..."` | With `--update-baseline`: reason stored on newly accepted entries. |
| `--expires=YYYY-MM-DD` | With `--update-baseline`: from this date the entries stop suppressing and the findings count again. |
| `--prune` | Remove entries that no longer occur. Never accepts new findings. |
| `--list-tools`, `--help` | Show the configured tools / usage. |

Exit codes:

| Code | Meaning | What to do |
|---|---|---|
| 0 | Pass | Nothing. |
| 1 | New blocking findings | Fix the code (or accept deliberately, with a reason). |
| 2 | Usage or config error | Fix the command line or `quality/config.json`. |
| 3 | A tool failed | Fix the environment or tool config; findings are incomplete. |

`--update-baseline` and `--prune` need a full run, so they cannot be combined with `--changed` or `--no-baseline`.

### JSON report

```json
{
  "schema": "quality-report/1",
  "status": "fail",                 // pass | fail | tool-failure
  "exitCode": 1,
  "tools": ["oxlint", "ipc"],
  "changedSince": "HEAD",           // or null
  "counts": { "failures": 0, "block": 2, "review": 0, "report": 0, "accepted": 569, "expired": 0, "resolved": 0 },
  "failures": [],
  "block": [{ "tool": "oxlint", "rule": "...", "path": "src/lib/save.ts", "message": "...", "severity": "error", "line": 4 }],
  "review": [],
  "reportByRule": {},
  "expired": [],
  "resolved": [],
  "durationsMs": { "oxlint": 41200, "ipc": 900 },
  "next": "fix the BLOCK findings and rerun. ..."
}
```

New findings are listed in full; accepted ones only as a count. The schema name changes when a field changes meaning.

## Baseline workflow

- **Start:** `--update-baseline --reason="initial baseline"` on a clean working tree. Review the diff of `quality/baseline.json` before committing.
- **Accept one deliberate finding:** run `--update-baseline` with a `--reason` (and an `--expires` date if the decision is temporary). Existing entries keep their reason; only new entries get the new one. An entry whose date has passed counts again until it is fixed or accepted anew.
- **After fixing things:** `--prune` drops entries that no longer occur, so the fixed problems cannot quietly return.
- The file has one finding per line, sorted, with no line numbers or absolute paths, so it diffs and merges like source code.

## Configuration: `quality/config.json`

```json
{
  "baseline": "quality/baseline.json",
  "defaultTools": ["oxlint", "ipc"],
  "tools": {
    "oxlint": { "description": "...", "command": ["npx", "--no-install", "oxlint", "--type-aware", "-f", "json", "src"], "format": "oxlint-json", "okExitCodes": [0, 1] },
    "clippy": { "description": "...", "command": ["cargo", "clippy", "--all-targets", "--message-format=json"], "cwd": "src-tauri", "format": "cargo-json" }
  },
  "policy": { "block": ["clippy::todo"], "report": ["clippy::too_many_lines"] }
}
```

| Field | Meaning |
|---|---|
| `command` | Program and arguments (no shell syntax). `node` means the running Node. |
| `cwd` | Working directory relative to the repository root (default `.`). Paths the tool prints relative to it are rebased to the root. |
| `format` | One of the adapters below. |
| `okExitCodes` | Exit codes that mean "ran fine" (many linters exit 1 when they find something). Other codes are a tool failure. Omit it when the adapter can detect failures itself (as `cargo-json` does). |

The tool's name is recorded as `finding.tool`, so baseline entries and policy entries use the same names as `--tools`.

### Supported formats

| Format | Use for |
|---|---|
| `sarif` | Any tool that writes SARIF 2.1.0: Ruff (`--output-format sarif`), Semgrep (`--sarif`), golangci-lint, ESLint (SARIF formatter), Fallow, Korsai (`--format sarif`), and many more. **The default choice for new languages.** |
| `oxlint-json` | `oxlint -f json`. A tsconfig error inside the output is reported as a tool failure, because it silently disables all type-aware rules. |
| `cargo-json` | `cargo check/clippy --message-format=json`. Drops the duplicate report of the test build; a compile error is a tool failure. |
| `findings-json` | Your own scripts: print a JSON array of `{ rule, path, message, severity?, line? }`. |

### Adding a language or tool

1. Prefer the tool's SARIF output. Add an entry with `"format": "sarif"` and the right `okExitCodes`. Example for Python:

   ```json
   "ruff": { "description": "Python lint", "command": ["ruff", "check", "--output-format", "sarif", "."], "format": "sarif", "okExitCodes": [0, 1] }
   ```

2. Run it once with `--tools=ruff --no-baseline` and check the findings look right (paths, rules, severities).
3. Seed one known defect and confirm it is reported as BLOCK or REVIEW as intended.
4. Record its baseline: `--tools=ruff --update-baseline --reason="initial baseline"`.
5. Add rules to `policy.block` / `policy.report` where the tool's own severity does not match your intent.

Only when a tool has no SARIF or JSON output: add an adapter function in `adapters.mjs` (text in, `{ findings, failures }` out), register it in `ADAPTERS`, and add tests for a normal run, an empty run and a broken run.

## For coding agents

- Run `node scripts/quality/run.mjs --changed` after editing; it reports only what you touched. Run it without `--changed` before finishing.
- Read the first line (status and counts) and the `next:` line. Use `--json` when you need to process findings.
- Exit 3 means the tool did not work; do not conclude the code is clean.
- Never run `--update-baseline` to make a run pass. Fix the finding. Accept only with a concrete `--reason`, and tell the user which entries you added.

## Files and tests

| File | Role |
|---|---|
| `run.mjs` | CLI: reads the config, starts the tools, writes the baseline. The only file with I/O. |
| `runner.mjs` | Pure logic: arguments, config validation, path rebasing, decisions, text/JSON/annotation output, help. |
| `findings.mjs` | Pure core: matching, outcomes, expiry, building and pruning baselines. |
| `adapters.mjs` | Tool output → findings, per format; detects tool failures. |
| `check-ipc.mjs`, `ipc-contract.mjs` | A custom check (Tauri command names and arguments) in `findings-json` format. |
| `*.test.ts` | Vitest tests for every pure module (`npx vitest run scripts/quality`). |

## Relation to hk

[hk](https://hk.jdx.dev/) is a full git-hook manager with a similar baseline (`hk check --update-baseline`). This runner copies hk's baseline rules: the same matching key, counts per file, a failing tool never passes or updates the baseline, and runs only rewrite entries of the tools they ran. It adds what hk's baseline file cannot store: a reason and an expiry date per entry, and the BLOCK/REVIEW/report policy. It leaves out what this repository does not need yet: git hooks, stashing, auto-fixing, caching, parallel steps and the Pkl configuration language. If those become necessary, hk can take over running the tools; the finding format and baseline concepts stay the same.
