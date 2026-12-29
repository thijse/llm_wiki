# Quality runner

These scripts run code-quality tools (linters, type checkers and custom checks) for any programming language. They convert what each tool reports into one shared format and compare the result with a **baseline**: a file in the repository that lists the problems that already existed and were accepted. Old problems are recorded once. Only **new** problems make a run fail.

The scripts were written for a project that already had hundreds of problems on the first day, and they are meant to be used by coding agents as much as by people. They are plain Node.js modules and need no packages, except `typescript` for the command check.

A few words used below:

| Word | Meaning |
|---|---|
| Linter | A program that reads code and points out likely mistakes, without running it. Oxlint (TypeScript) and Clippy (Rust) are linters. |
| Finding | One problem reported by a tool. |
| Baseline | `quality/baseline.json`: the accepted findings. |
| Build profile | A named set of compiler settings, such as "release" for the version you ship. |
| LTO | Link-time optimization: optimizing the whole program at the end of the build. It gives a smaller, faster program but a much slower build. |

## Quick start

```sh
npm run lint                     # the default tools (oxlint, ipc, silent-catch, architecture, docs, ui-text, wording); the same as: node scripts/quality/run.mjs
npm run lint:rust                # clippy (slow: it compiles the Rust code)
npm run report:duplicates        # copied code, only counted (see "Checks for quickly written code")
node scripts/quality/run.mjs --changed          # only the files you changed since the last commit
node scripts/quality/run.mjs --help
node scripts/quality/run.mjs --list-tools
```

Example output:

```text
quality: FAIL 2 blocking, 0 to review, 0 report-only, 569 accepted [oxlint, ipc] (changed files since HEAD)
BLOCK   src/lib/save.ts:4  oxlint:typescript(no-floating-promises)  Promises must be awaited, add await operator.
BLOCK   src/lib/save.ts:4  ipc:unknown-argument  invoke("file_exists") passes "filePath", which commands::fs::file_exists does not accept
next: fix the BLOCK findings and rerun. Only if one is intended, accept it with: node scripts/quality/run.mjs --tools=oxlint,ipc --update-baseline --reason="<why>" [--expires=YYYY-MM-DD]
```

The first line gives the result and the counts. Each finding starts with the file and line. The last line says what to do next.

## Check levels: what to run when

`check.mjs` runs tests, linters and builds in four levels. The levels are set up in the `checks` section of `quality/config.json`. The script stops at the first step that fails. It writes the output of each step to `.git/quality-logs/<step>.log` and shows only the last lines of a step that failed.

| Level | Command | When | What runs |
|---|---|---|---|
| quick | `npm run check` | After each edit | The type check, plus the linter, tests and Clippy for the changed files only |
| standard | `npm run quality` | Before each commit | The type check, the full linter and all mock tests. The MCP server checks, Clippy and the Rust tests (with the fast profile) only when their folder changed |
| full | `npm run quality:full` | Before pushing, before deploying a release, or when the tool advises it | Everything, with no path filters. The Rust tests and the app build use the release profile, with LTO |
| deep | `npm run quality:deep` | Every few weeks, or when the tool advises it, before a cleanup round | Reports on what to clean up: refactoring targets, copied code, files that keep changing together, and Rust import cycles. It changes nothing and never fails because of a finding |
| ci | `node scripts/quality/check.mjs --level=ci --all` | In GitHub Actions, on every push and pull request (see below) | The steps of the standard level, plus a debug build of the app. Rust uses the debug profile, which a CI machine without a build cache compiles faster |

The tool **advises** a full run (with a `full advised:` line, and in the `next:` line) when a file from the `fullWhen` list changed since the last full run that passed. Those files are the dependency lists, the build profiles, the build script, the Windows manifest, the Tauri settings and the permissions (`capabilities`). For those changes, the release build can behave differently from the fast build: LTO decides which code ends up in the program, and a manifest or permission change only shows in the real app. When a full run passes and there are no unsaved changes, the script stores the commit in `.git/quality-last-full`. Until that file exists, it compares with the point where the branch left `fullSince` (here `origin/main`).

Example output (the times are only an illustration):

```text
check standard: PASS 5 steps, 2 skipped, 3.1 min (changes since last full pass 8233afd0)
  ok    typecheck 0.4 min
  ok    lint 0.8 min
  ok    tests 0.6 min
  skip  mcp-typecheck  no changes in mcp-server/
  skip  mcp-tests  no changes in mcp-server/
  ok    clippy 0.9 min
  ok    rust-tests 0.4 min
full advised: src-tauri/Cargo.lock changed (dependency versions changed)
next: run the full level before pushing or deploying: node scripts/quality/check.mjs --level=full
```

Options: `--plan` shows which steps would run and why, without running them. `--keep-going` continues with the next steps after a failure. `--since=REF` compares with another commit. `--verify-full` runs nothing: it exits with 0 only if the full level passed on exactly the current commit with no changes since, so deploy and release scripts can use it as a gate. `--force` runs a heavy level even when the tool thinks it is not needed (see below). `--all` runs every step of the level, whatever changed; CI uses it, because a fresh checkout has no record of earlier runs. Exit codes: 0 means passed or skipped, 1 means a step failed (or the gate is closed), 2 means wrong options or settings.

### Advice based on how much changed

The heavy levels take long, so it is easy to put them off, and also easy to run them when nothing changed. The `schedule` section of the settings helps with both. For each heavy level it lists two kinds of limits. Each limit counts the work since that level last passed: the number of commits, the number of code files changed, the number of lines changed, or the number of days. Test files, lockfiles and documents are not counted.

- **Advice.** When the work since the last pass of a heavier level reaches one of its `advise` limits, a lighter level says so, with the reason. For example, after a quick check:

  ```text
  full advised: since its last pass (77876f7a): 7967 lines changed (advice from 4000). Release tests and the release build catch what the fast profile misses
  deep advised: since its last pass (never): it never passed here. Refactoring reports: what to clean up before more features pile on
  next: run the full level before pushing or deploying: node scripts/quality/check.mjs --level=full
  ```

  A level that never passed is advised as soon as it has a schedule.
- **Skip.** When a heavy level is asked for, but the work since its last pass stays below *every* `skipBelow` limit, it does not run. It says why, and how to run it anyway:

  ```text
  check deep: SKIPPED deep last passed on bb025ba1; since then only 0 commits, 2 code files and 168 lines changed in 0 days. That is below every limit (20 code files changed, 2000 lines changed), so this run would mostly repeat the last one.
  next: this level was not run. To run it anyway: node scripts/quality/check.mjs --level=deep --force
  ```

  A skipped run ends with exit code 0, because nothing failed. The deploy gate `--verify-full` is not affected: it still needs a real full pass on the current commit.

The last pass of each scheduled level is kept in `.git/quality-last-<level>` (for the full level still `.git/quality-last-full`). Only a pass with no unsaved changes counts.

The limits here:

| Level | Advised from | Skipped below |
|---|---|---|
| full | 15 commits, 4,000 lines or 14 days | 3 files and 100 lines |
| deep | 40 commits, 15,000 lines or 30 days | 20 files and 2,000 lines |

### The deep level: what to clean up

The deep level runs tools that look at the whole program at once. Their output is not a list of errors but a list of suggestions, to read before a cleanup round. Each report is saved in `quality/reports/<step>.txt` (not part of git), and the run shows where.

| Step | What it shows | Tool |
|---|---|---|
| `refactor-targets` | The TypeScript files most worth cleaning up, ranked by complexity, size, how many files depend on them, and unused code. Each comes with an estimate of the effort | `fallow health --targets` |
| `duplicates` | Blocks of code that appear in more than one place | `fallow dupes` |
| `i18n-report` | Translation keys no code seems to use, and translations that are still the English text | `scripts/quality/i18n-report.mjs` |
| `change-coupling` | Pairs of files that nearly always change in the same commit, also across TypeScript and Rust. Such a pair often repeats a rule or a data shape that should live in one place | `scripts/quality/change-coupling.mjs` |
| `rust-cycles` | Rust files that import each other in a circle, also over three or more files | `code-ranker check` (only when installed) |
| `rust-structure` | Korsai's analysis across Rust functions | `korsai` (only when installed) |

A step whose program is not installed is skipped and says so (`requires` in the settings). To install the optional tools: `cargo binstall code-ranker`, and Korsai from its release page. Code Ranker needs `cargo metadata` to have run once with a network connection.

Read these reports with care. They point at places to look, not at mistakes. Fallow, for example, lists the source files of the example plugins as unused, because the app loads them in a way Fallow cannot see. Before acting on a suggestion, write a test that pins down the current behaviour first. When an agent splits a large function, the new parts should each make sense on their own; many small helpers that each take half of the old function's variables are not an improvement.

### Steps side by side

Each step has a `lane`. Steps in the same lane run one after another; different lanes run at the same time. Here the TypeScript steps are in lane `ts` and the Rust steps in lane `rust`, so the TypeScript checks finish while Clippy and the Rust tests are still compiling. The time on the first line is the actual waiting time. Measured: a standard run took 4.7 minutes instead of 6.6. Keep steps that share a build folder (Clippy, the Rust tests, the release build) in one lane: two cargo commands on the same folder only wait for each other.

`"cargoJobs": "auto"` limits cargo to three quarters of the processor cores (21 of 28 here), so the computer stays usable during a long build. A number sets the limit directly; an existing `CARGO_BUILD_JOBS` environment variable always wins.

### Building and installing locally (Windows)

`scripts/deploy-local.ps1` builds the app from this repository and installs it in a separate folder (default `%LOCALAPPDATA%\LLM Wiki Source`), so an official install stays untouched. By default it runs the standard level, makes a fast build and installs it; it warns when a full check is advised. `-Release` installs the release build, but only after `--verify-full` passes. `-SkipChecks` skips the checks for an urgent fix, with a warning. `-NoBuild` installs the existing build. It refuses to stop the app while an ingest is running (override with `-Force`), keeps the previous exe as `llm-wiki.exe.bak`, and checks that the installed exe matches the build. It also copies the background worker's `node/` and `worker/` folders from next to the build. Run it without options to see the options.

### Running the checks automatically

`npm run hooks:install` turns on the git hooks in `.githooks/` for your copy of the repository (it sets `core.hooksPath`). After that, every commit runs the quick level and the docs check below, and every push runs the standard level. You can skip a hook once with `git commit --no-verify`; coding agents must not. The hooks are opt-in: nothing changes until you run the install command.

### Docs that follow the code (`docs-sync`)

Whether a doc needs an update is a judgement, so no script can decide it. A script can make sure the question is asked and answered every time. `quality/docs-map.json` lists rules: which code (`code`) is described by which docs (`docs`). When a commit changes code of a rule, it must do one of two things:

- change at least one of the rule's docs, or
- explain in the commit message why no doc change is needed, with a line such as `Docs-checked: plugin-api - only renamed a private helper`. The reason must be at least 15 characters, so "ok" does not count. `Docs-checked: all - <reason>` settles every rule of the commit.

Tests and Markdown files never count as code changes. The check runs in three places:

- The `commit-msg` git hook checks the commit being made, with its message. It fails before the commit exists, so you fix it in the same commit.
- The standard, full and ci levels run `check-docs-sync.mjs`, which checks the commits not yet pushed and lists rules that uncommitted changes will need (without failing).
- CI checks all new commits of the push or the pull request, so the rule holds even when someone did not install the hooks.

The written reason stays in the git history, so a reviewer can see what was checked and why. The check cannot tell whether a doc change is correct or complete; the review-change skill and the reviewer judge that. A new area that has docs of its own gets a new rule in `docs-map.json`.

### CI: the same steps on a clean machine

`.github/workflows/ci.yml` only installs the tools. It then runs `npm run build:desktop`, the command Tauri runs before every build, and the `ci` level of this runner. So a step added to `quality/config.json` runs in CI too; there is no second list to keep up to date.

What CI adds to the local checks is a clean checkout. Your own copy still has the folders that earlier builds made, such as `dist-plugins/`, so a missing build step does not show there. The `resources` linter catches the most common case locally: it fails when a file listed under `bundle.resources` in a `tauri*.conf.json` is neither in git nor made by a step of the build command. When you bundle a new generated file, add its build step to the list in `check-resources.mjs`.

Windows and Linux run on every push to `main`. macOS runs on pull requests, every night and by hand (`workflow_dispatch`), because GitHub's macOS machines are often busy. The release build and the release tests stay local (the full level): on a CI machine without a build cache they take hours.

A step with `"platforms": ["win32"]` runs only on those systems (the values of Node's `process.platform`: `win32`, `linux`, `darwin`). Clippy uses it, because its baseline was recorded on Windows and code for one system gives different findings on another. In GitHub Actions the runner prints the full log of a failed step and passes on the annotations the tools print, so findings show on the pull request.

### Only test what the change touched

Each step can have a `when` list: folders (ending in `/`) or exact file names. The step only runs if a file that changed matches the list. Otherwise it shows as `skip`, with the reason. In this repository:

- A change in TypeScript only skips Clippy and the Rust tests.
- A change in Rust only skips the TypeScript type check and tests.
- The linter still runs in both cases, because the IPC check compares the Rust commands with the frontend calls.
- The full level ignores `when` and runs everything.

Inside one language, the quick level narrows it down further:

- TypeScript: Vitest's `--changed` option runs only the test files that import a changed file, directly or through other files.
- Rust: `changedArgs` with the style `rust-module` turns each changed file under `src-tauri/src/` into a `cargo test` filter. `agent/session.rs` becomes `agent::session`, and `commands/mod.rs` becomes `commands`. A change to `lib.rs` or `main.rs`, or a change outside the Rust code such as `Cargo.toml`, runs all tests. These filters do not follow the code that uses a module: a change in `session.rs` can break a test in another module. The standard level runs all Rust tests and catches that before the commit.
- The style `path` passes the changed file names themselves, for tools that accept a list of files.

The Rust `fast` profile in `src-tauri/Cargo.toml` copies the release profile. It behaves the same when the program crashes (`panic = "unwind"`) and has no extra debug checks. But it skips LTO, splits the code into 256 parts that compile in parallel, and only recompiles what changed. So after an edit, only this project's own code is compiled again. `npm run build:fast` builds the app with it, into `src-tauri/target/fast/`, for use on your own machine. Only hand out release builds.

Measured on the developer's Windows machine:

| | Release profile | Fast profile |
|---|---|---|
| App build from scratch | about 110 min | 21.5 min |
| App build after a small change | most of the full time again (LTO) | 3 min |
| All Rust tests after a small change | about 18 min | 0.9 min |

## HTML report

Every run of `run.mjs` and `check.mjs` (except with `--plan`) adds one line to `.git/quality-logs/runs.jsonl` and then rewrites the page `quality/report.html`. The log stays on your machine, is never committed, and keeps the newest 200 runs. The page is not stored in git (it is in `.gitignore`), because every run rewrites it and it would show up in every diff. To rewrite it by hand, run `node scripts/quality/report.mjs`; `--out=FILE` writes it somewhere else.

CI writes the report after its checks, also when they failed, as `CI-code-quality-report.html`. It shows the runs of that CI job and the baseline history. CI uploads it as a download for each system, and the summary page of the CI run links to it. GitHub delivers it as a zip file; open the HTML page inside it in a browser.

| Section | Where the data comes from | Maximum length |
|---|---|---|
| Summary cards | The total of accepted findings per tool, and the last result per check level | one card each |
| Recent runs | The run log: result, counts, new BLOCK and REVIEW findings and tool failures (folded away) | newest 20 runs, 40 findings per run |
| Baseline changes | The git history of `quality/baseline.json`, plus changes not yet committed. Per commit: entries removed (problems fixed or cleaned up) and entries added (problems accepted, with their reason) | newest 25 commits, 15 entries per change |
| Accepted findings by rule | The current baseline: count, reasons, expiry dates and files | 25 files per rule (folded away) |

The list of fixes comes from git. So apart from the run log, the report stores nothing of its own, and anyone who clones the repository can rebuild it. All text that comes from tools is escaped, so it cannot add HTML to the page. The page stays about the same size (about 50 KB here) no matter how many runs pile up.

## How it works

| Word | Meaning |
|---|---|
| Tool | A command in `quality/config.json`, plus the format of the output it prints. |
| Finding | `{ tool, rule, path, message, severity, line? }`. The `path` is relative to the repository root and uses `/`. |
| Baseline | `quality/baseline.json`: accepted findings with a `count`, and optionally a `reason` and an `expires` date. |
| Match | A finding matches a baseline entry when the tool, rule, path and the **first line** of the message are the same. Line numbers are ignored, so moving code does not create new findings. The `count` says how many such findings the file may have; one more counts as new. |
| Outcome | Every new finding gets one: **BLOCK** (the run fails), **REVIEW** (shown, but the run does not fail) or **report-only** (only counted). |

How the outcome of a new finding is chosen:

1. If the rule is in the `policy.report` list, it is report-only.
2. If the rule is in the `policy.block` list, it is BLOCK.
3. Otherwise the tool's own severity decides: an `error` is BLOCK, anything else is REVIEW.

A policy entry is either a rule name (`clippy::todo`) or `tool:rule` (`oxlint:eslint(no-empty)`).

A tool that fails is a **TOOL FAILURE**. That happens when it cannot start, ends with an unexpected exit code, prints output that cannot be read, hits a compile error, or has a broken setting such as an invalid tsconfig. The run then fails with exit code 3, and the baseline is never written, because the list of findings is incomplete. Getting no output never counts as a clean result.

## Command line

```text
node scripts/quality/run.mjs [--tools=a,b] [options]
```

| Option | What it does |
|---|---|
| `--tools=a,b` | The tools to run. Without it, the `defaultTools` from the settings run. |
| `--changed[=REF]` | Only report and fail on findings in files changed since `REF`. Without a value, `REF` is `HEAD`, the last commit, and unsaved and new files count too. The tools still check everything, so a change that breaks another file is still caught in a normal run. CI runs without this option. |
| `--no-baseline` | Count every finding, as if the baseline were empty. |
| `--max=N` | Show at most N findings in the text output (default 30). The rest is summarized. |
| `--json` | Output for programs, in the format `quality-report/1` (see below). |
| `--github-annotations` | Also print GitHub Actions annotations, so new findings show up next to the code in a pull request. |
| `--verbose` | Also count the accepted findings per rule. |
| `--update-baseline` | Accept all current findings of the selected tools. Entries of other tools stay as they are. |
| `--reason="..."` | With `--update-baseline`: the reason stored with the newly accepted entries. |
| `--expires=YYYY-MM-DD` | With `--update-baseline`: from this date on, the entries no longer hide their findings, and the findings count again. |
| `--prune` | Remove entries whose findings no longer occur. It never accepts new findings. |
| `--list-tools`, `--help` | Show the configured tools, or the help text. |

Exit codes:

| Code | Meaning | What to do |
|---|---|---|
| 0 | Passed | Nothing. |
| 1 | New blocking findings | Fix the code, or accept the finding on purpose, with a reason. |
| 2 | Wrong options or settings | Fix the command or `quality/config.json`. |
| 3 | A tool failed | Fix the tool or its settings. The list of findings is incomplete. |

`--update-baseline` and `--prune` need a complete run, so they cannot be combined with `--changed` or `--no-baseline`.

### JSON output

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

New findings are listed in full; accepted ones only as a count. The format name changes when the meaning of a field changes.

## Working with the baseline

- **To start:** run `--update-baseline --reason="initial baseline"` with no unsaved changes in your working folder. Review the change to `quality/baseline.json` before you commit it.
- **To accept one deliberate finding:** run `--update-baseline` with a `--reason`, and with an `--expires` date if the decision is temporary. Existing entries keep their own reason; only new entries get the new one. An entry whose date has passed counts again until it is fixed or accepted again.
- **After fixing problems:** `--prune` removes the entries that no longer occur, so the fixed problems cannot quietly come back.
- The file has one finding per line, always in the same sorted order, without line numbers or full paths. So it shows changes and merges like normal source code.

## Settings: `quality/config.json`

```json
{
  "baseline": "quality/baseline.json",
  "defaultTools": ["oxlint", "ipc", "silent-catch", "architecture"],
  "tools": {
    "oxlint": { "description": "...", "command": ["npx", "--no-install", "oxlint", "--type-aware", "-f", "json", "src"], "format": "oxlint-json", "okExitCodes": [0, 1] },
    "clippy": { "description": "...", "command": ["cargo", "clippy", "--all-targets", "--message-format=json"], "cwd": "src-tauri", "format": "cargo-json" }
  },
  "policy": { "block": ["clippy::todo"], "report": ["clippy::too_many_lines"] }
}
```

| Field | Meaning |
|---|---|
| `command` | The program and its arguments, as a list. No shell syntax such as pipes. `node` means the Node.js that runs the runner. |
| `cwd` | The folder to run the tool in, relative to the repository root (default: the root itself). Paths the tool prints relative to that folder are converted to paths relative to the root. |
| `format` | One of the formats listed below. |
| `okExitCodes` | The exit codes that mean "the tool worked". Many linters end with exit code 1 when they find something. Any other code counts as a tool failure. Leave it out when the format can detect failures by itself, as `cargo-json` can. |

The tool's name is stored as `finding.tool`, so the baseline, the policy and the `--tools` option all use the same names.

### Supported formats

| Format | Use it for |
|---|---|
| `sarif` | Any tool that writes SARIF 2.1.0, a standard format for findings: Ruff (`--output-format sarif`), Semgrep (`--sarif`), golangci-lint, ESLint (with its SARIF formatter), Fallow, Korsai (`--format sarif`) and many more. **The first choice for a new language.** |
| `oxlint-json` | `oxlint -f json`. A tsconfig error inside the output counts as a tool failure, because it silently turns off all rules that use type information. |
| `cargo-json` | `cargo check` or `cargo clippy` with `--message-format=json`. It skips the second report of the same warning from the test build. A compile error (an error without a rule name, or one of the compiler's own codes such as `E0308` or `E0514`) counts as a tool failure. |
| `findings-json` | Your own scripts: print a JSON list of `{ rule, path, message, severity?, line? }`. |

### Adding a language or tool

1. Use the tool's SARIF output when it has one. Add an entry with `"format": "sarif"` and the right `okExitCodes`. An example for Python:

   ```json
   "ruff": { "description": "Python lint", "command": ["ruff", "check", "--output-format", "sarif", "."], "format": "sarif", "okExitCodes": [0, 1] }
   ```

2. Run it once with `--tools=ruff --no-baseline`, and check that the findings look right: the paths, the rules and the severities.
3. Put one known mistake in the code on purpose, and check that it shows up as BLOCK or REVIEW, as intended.
4. Record its baseline: `--tools=ruff --update-baseline --reason="initial baseline"`.
5. Add rules to `policy.block` or `policy.report` where the tool's own severity does not match what you want.

Only for a tool that has no SARIF or JSON output: add a converter function to `adapters.mjs` (it takes the text and returns `{ findings, failures }`), add it to `ADAPTERS`, and write tests for a normal run, an empty run and a broken run.

## Checks for quickly written code

Code that is written fast, by people or by AI tools, tends to have the same weak spots: errors that disappear without a trace, code that reaches into parts of the program where it does not belong, tests that pass without testing anything, and the same helper copied into several files. The checks below look for exactly those. Each one was tried out first, and each one caught a mistake that was planted on purpose before it was added here.

| Check | What it looks for | Outcome of a new finding | When it runs |
|---|---|---|---|
| `silent-catch` | Error handlers that do nothing, such as `.catch(() => {})` | BLOCK | Every lint run |
| `architecture` | Folders that import from folders they should not use, and import cycles | BLOCK | Every lint run |
| Test rules in Oxlint | Tests that test nothing, forgotten `.only`, a missing `await` before an `expect` | BLOCK, or REVIEW for the milder ones | Every lint run |
| `docs` | Files and functions without the description comment that AGENTS.md asks for | BLOCK | Every lint run |
| `ui-text` | Screen text written into the code instead of a translation key | BLOCK | Every lint run |
| `wording` | Words and signs that make text read as AI-written | REVIEW | Every lint run |
| `duplicates` | Blocks of code that were copied | Only counted | By hand: `npm run report:duplicates` |
| Mutation testing | Tests that do not notice when the code changes | Only read by a person | By hand, see below |

The old findings of each check are in the baseline, so only new ones fail.

### Errors that disappear (`silent-catch`)

When the program saves a file and the save fails, the error is passed to the error handler of that action. If the handler is empty, nobody hears about it: the screen shows the change, but it was never written to disk. `scripts/quality/check-silent-catch.mjs` finds these empty handlers in `src/` (tests are skipped).

What to do with a finding:

- If the error matters (a save, a write, a setting), handle it: show a message, log it, or pass it on. First write a test that makes the action fail, and check that the test notices the problem.
- If the error really does not matter, keep the empty handler and write a short comment inside it that says why. For example `.catch(() => { /* the folder may already exist */ })`. The check accepts a handler with a comment, because the comment tells the next reader that it was a choice.

### Folder rules (`architecture`)

The file `.fallowrc.json` divides `src/` into zones (groups of folders), such as `commands`, `lib`, `stores`, `worker` and `components`, and lists which zones each zone may import from. For example, the background worker (`src/worker`) may not use the screen's stores (`src/stores`), because the worker runs without a screen. An import of only a type (`import type ...`) is allowed in a few places, because it disappears when the program is built. Test files are in their own zone and may import anything.

The tool, Fallow, follows every kind of import, also relative paths like `../stores/...`. It also reports import cycles: two files that import each other, which can make one of them load before the other is ready. To add a folder to `src/`, add it to a zone in `.fallowrc.json`.

### Test rules

These rules from Oxlint's `vitest` plugin apply to test files only (`.oxlintrc.json`, in the section for tests):

| Rule | Why |
|---|---|
| `no-focused-tests` | `it.only` makes the test runner skip all other tests in the file. It is easy to forget. |
| `valid-expect` | An `expect(...).resolves` or `.rejects` without `await` never fails the test. |
| `no-identical-title`, `no-standalone-expect` | Two tests with the same name, or an `expect` outside a test. |
| `expect-expect` (REVIEW) | A test with no `expect` passes whatever the code does. |
| `no-disabled-tests` (REVIEW) | A skipped test (`it.skip`) is shown, so it is not forgotten. |

### Description comments (`docs`)

AGENTS.md asks for a short description at the top of each file and above each function. `check-conventions.mjs --check=docs` looks for them:

- TypeScript in `src/` (tests skipped): a comment at the top of the file, and a comment above every top-level function and every exported constant that holds a function. A line such as `// @ts-check` does not count as a description.
- Rust in `src-tauri/src/`: a comment at the top of the file, and a comment above every `pub fn` and every `#[tauri::command]`. A comment above the attributes counts. The `#[cfg(test)]` module is skipped.

The check only looks for a comment, not at what it says. When the check was added, about 1,900 older places had none; a documentation pass then wrote all of them, so the baseline holds no `docs` entries and every new file and function needs a description.

### Screen text (`ui-text`)

Every text the app shows goes through a translation key in `src/i18n` (see `.github/instructions/typescript.instructions.md`). `check-conventions.mjs --check=ui-text` finds words written straight into `.tsx` files: text between tags, and the attributes `title`, `placeholder`, `aria-label`, `alt` and `label`. Single technical tokens are left alone: addresses, paths, version numbers, command names and abbreviations such as `HTML`.

The test `src/i18n/i18n-parity.test.ts` checks the bundles themselves: every language has the same keys, no text is empty, placeholders such as `{{name}}` are kept, and every key the code names exists. The deep level adds `i18n-report`: keys no code seems to use, and translations that are still the English text.

Text in plugins is not translated. The names, descriptions and settings labels in `plugin.json` and `schemas/*.json`, and the messages a plugin sends while it runs, are shown as the plugin wrote them.

### Wording (`wording`)

AGENTS.md asks for plain wording. `check-conventions.mjs --check=wording` marks words and signs that often show up in AI-written text: filler words such as "leverage", "robust", "seamless" and "comprehensive", arrows used instead of words, and long dashes. It reads the English Markdown files (README, AGENTS.md, `docs/`, `.github/instructions/`, the plugin READMEs), the English translation bundle, and the text fields of the example plugin manifests and settings schemas. Code blocks, inline code, link targets and words in quotes are skipped.

The findings are REVIEW: they never fail a run. They are a hint to read the sentence again, not proof that something is wrong. Change the list of words in `plain-language.mjs`.

### Copied code (`duplicates`)

`npm run report:duplicates` runs `fallow dupes` through the runner and only counts the copied blocks. Built files and copied libraries are left out through `ignorePatterns` in `.fallowrc.json`. To see where the copies are, run `npx fallow dupes`. Not every copy has to be merged: a repeated piece of screen layout is often fine. Copies of the same calculation are worth merging, because a fix in one copy is easily missed in the other.

### Mutation testing

A mutation tool makes a small change to the code, for example it turns `>` into `>=` or `true` into `false`, and then runs the tests. If the tests still pass, that change "survived": the tests did not notice it. A surviving change shows a test that is missing or too weak. Fallow can do this for TypeScript files. It is slow, because the tests run again for every change, so use it on one or two small files with pure logic at a time:

```sh
npx fallow mutation --plan src/lib/source-watch-config.ts        # only lists the changes; runs nothing
npx fallow mutation src/lib/source-watch-config.ts --max-mutants 60 --concurrency 6
```

The second command took about 3 minutes for 60 changes. Do not add it to a check level, and do not aim for a fixed score. Read the surviving changes, and add a test where one shows a real gap.

## For coding agents

- Run `npm run check` (the quick level) after editing, and `npm run quality` (the standard level) before committing. When the output says `full advised`, tell the user, and run `npm run quality:full` before pushing or deploying. It takes much longer.
- When the output says `deep advised`, tell the user. The deep level only writes reports; run it when the user wants to plan a cleanup.
- When a level says `SKIPPED`, nothing was checked. Tell the user why it was skipped. Use `--force` only when the user asks for the run anyway.
- Run `node scripts/quality/run.mjs --changed` after editing; it only reports on what you touched. Run it without `--changed` before you finish.
- Read the first line (the result and the counts) and the `next:` line. Use `--json` when you need to process the findings in a program.
- Exit code 3 means a tool did not work. Do not conclude that the code is clean.
- Never run `--update-baseline` just to make a run pass. Fix the finding. Accept one only with a concrete `--reason`, and tell the user which entries you added.

## Files and tests

| File | What it does |
|---|---|
| `run.mjs` | The command-line program for linters: reads the settings, starts the tools, writes the baseline. The only linter file that reads and writes files. |
| `runner.mjs` | Logic only: reading the options, checking the settings, converting paths, the decisions, and the text, JSON and annotation output, and the help text. |
| `findings.mjs` | The core logic: matching, outcomes, expiry dates, building and cleaning up baselines. |
| `adapters.mjs` | Converts each tool format to findings, and detects tool failures. |
| `check-ipc.mjs`, `ipc-contract.mjs` | A custom check that compares Tauri command names and arguments with the frontend calls, in the `findings-json` format. |
| `check-docs-sync.mjs`, `docs-sync.mjs` | The docs check: code changes covered by `quality/docs-map.json` need a doc change or a `Docs-checked:` line. |
| `check-resources.mjs`, `bundled-resources.mjs` | A custom check that every file the Tauri configs bundle with the app is in git or made by the build command, in the `findings-json` format. |
| `check-silent-catch.mjs`, `silent-catch.mjs` | A custom check that finds error handlers that drop the error, in the `findings-json` format. |
| `check-conventions.mjs`, `doc-comments.mjs`, `ui-text.mjs`, `plain-language.mjs` | The checks for the AGENTS.md conventions: description comments, screen text and wording, in the `findings-json` format. |
| `i18n-report.mjs`, `i18n-usage.mjs` | The translation report of the deep level. |
| `change-coupling.mjs`, `coupling.mjs` | The change-coupling report of the deep level: pairs of files that keep changing in the same commits. |
| `check.mjs` | The command-line program for the check levels: chooses the steps, runs them with logs, remembers the last full run. |
| `checks.mjs` | Logic only for the check levels: options, checking the settings, choosing steps (`when`, `changedArgs`), advising a full run, the text output. |
| `report.mjs` | Writes `quality/report.html` and adds runs to the run log. `run.mjs` and `check.mjs` use it. |
| `html-report.mjs` | Logic only for the report: comparing baselines, trimming the run log, and building the HTML with escaping and maximum lengths. |
| `*.test.ts` | Vitest tests for every logic module (`npx vitest run scripts/quality`). |

## Relation to hk

[hk](https://hk.jdx.dev/) is a complete manager for git hooks (scripts that git runs before a commit or push), with a similar baseline (`hk check --update-baseline`). This runner copies hk's baseline rules: the same way of matching findings, a count per file, a failing tool never passes and never updates the baseline, and a run only rewrites the entries of the tools it ran. It adds two things hk's baseline file cannot store: a reason and an expiry date per entry, and the BLOCK, REVIEW and report-only policy. It leaves out what this repository does not need yet: git hooks, putting unsaved changes aside before a run, automatic fixing, caching, running steps in parallel, and hk's own settings language (Pkl). If those become necessary, hk can take over running the tools; the finding format and the baseline stay the same.
