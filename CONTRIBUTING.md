# Contributing to LLM Wiki

This guide helps you get the code running, make a change and check it before you send it. Read [docs/architecture.md](docs/architecture.md) next: it explains how the app is built and why.

## What you need

| Tool | Version | Needed for |
|---|---|---|
| Node.js | 22 | the window code, the background worker, the MCP server, the checks |
| Rust | 1.94 or newer | the Rust core (`src-tauri/`) |
| Protocol Buffers compiler (`protoc`) | any recent | building the Rust core. macOS: `brew install protobuf`. Linux: `sudo apt install protobuf-compiler`. Windows: `choco install protoc` |
| Python | 3, optional | only to test the Python plugin SDK |
| .NET SDK | 10, optional | only to build and test the C# plugins |

Tauri also needs the usual platform libraries; see the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

## First run

```bash
git clone https://github.com/thijse/llm_wiki.git
cd llm_wiki
npm install
npm --prefix mcp-server ci && npm run mcp:build
npm run build:worker
npm run build:plugins
npm run tauri dev
```

`npm run tauri dev` starts the window with live reload and builds the Rust core in debug mode. The first Rust build takes a while.

The background worker is a separate bundle. While you work on it, run `npm run dev:worker` in a second terminal: it rebuilds `dist-worker/worker.mjs` on every save. Then restart the worker from the app, or restart the app.

## Where things are

The short version, with links to the details:

- `src/` is the TypeScript code: the window (`components/`, `stores/`), shared logic (`lib/`), the background worker (`worker/`), and the only code that calls Tauri (`commands/`). See "Code layout" in [docs/architecture.md](docs/architecture.md).
- `src-tauri/` is the Rust core.
- `mcp-server/` is the MCP server.
- `examples/plugins/`, `plugins-python/` and `plugins-dotnet/` are the plugins and their SDKs. See [docs/plugins/](docs/plugins/README.md).
- `scripts/quality/` is the check runner. See [scripts/quality/README.md](scripts/quality/README.md).
- `scripts/docs/draw-architecture.mjs` draws the method diagram in the READMEs (`assets/llm_wiki_arch*.png`) in all four languages. Change the text in the script, then run `npm run docs:diagram`. It needs Chrome, Edge or Chromium; set `CHROME_PATH` if the script cannot find it.

`.fallowrc.json` says which folders may import from which. The checks fail when a new import breaks these rules. Move the code instead of adding an exception.

## Checking your change

The checks run in levels. Each level runs only what is needed for the files you changed.

| Command | When | What it runs |
|---|---|---|
| `npm run check` | after each edit | type check, plus lint, tests and Clippy for the changed files |
| `npm run quality` | before each commit or pull request | all TypeScript tests and lint, and the Rust tests when Rust code changed |
| `npm run quality:full` | before a release, or when the output says `full advised` | release tests and a release build; this takes a long time |

Read the first line of the output (the result) and the `next:` line. Exit code 3 means a tool failed to run, not that the code is clean.

To run these automatically, install the git hooks once with `npm run hooks:install`. Then a commit runs the quick level and a push runs the standard level.

When you change code that has its own docs (listed in `quality/docs-map.json`, for example the plugin SDKs or the MCP server), update those docs in the same commit. If nothing in them needs to change, say why in the commit message with a line like `Docs-checked: plugin-api - only renamed a private helper`. The commit hook and CI check this.

GitHub Actions runs the same steps (the `ci` level in `quality/config.json`) on a clean checkout, on Windows and Linux for every push, and also on macOS for pull requests and every night. The release build stays local, because it takes hours without a build cache.

Some useful smaller commands:

- `npm run test:mocks -- src/lib/some-file.test.ts` runs one TypeScript test file.
- `npm run test:rust` runs the Rust tests with the fast build profile.
- `npm --prefix mcp-server test` runs the MCP server tests.
- `npm run build:fast` builds the app without an installer, in `src-tauri/target/fast/`.

The checks keep a list of problems that existed before (`quality/baseline.json`), so only new problems fail. Don't add to that list to make a check pass. Fix the problem, or explain in your pull request why it should be accepted.

## Debugging

- **Worker log.** The background worker writes to `logs/worker.log` in the app data folder (on Windows, `%APPDATA%\com.llmwiki.app\logs\worker.log`). Rust restarts the worker when it stops; the Activity page shows when it is down.
- **Using your own worker build.** Set `LLM_WIKI_WORKER` to the path of a `worker.mjs`, and `LLM_WIKI_NODE` to a Node executable, before you start the app. Without these, a development build uses `dist-worker/worker.mjs` from the repository and the Node on your `PATH`.
- **Window.** In a development build (`npm run tauri dev`), right-click in the window and choose Inspect to open the developer tools, with the window's console and network calls.
- **Tests.** Check `src/test-helpers/` before writing test setup. `fs-temp.ts` gives a real file system in a temporary folder, and the `install-test-*.ts` files set up the test host, queue and runs.

## Writing code

The detailed rules per area are in `.github/instructions/`. Editors and coding agents load them for the matching files, and they are short enough to read once:

- [typescript.instructions.md](.github/instructions/typescript.instructions.md): where code goes, TypeScript rules, tests and UI text.
- [rust.instructions.md](.github/instructions/rust.instructions.md): Rust rules, and how to add a Tauri command.
- [worker.instructions.md](.github/instructions/worker.instructions.md): how to add background work.
- [plugins.instructions.md](.github/instructions/plugins.instructions.md) and the [plugin-development](.github/skills/plugin-development/SKILL.md) skill: plugins and their SDKs.
- [quality.instructions.md](.github/instructions/quality.instructions.md): how to handle check findings.

A few rules matter everywhere:

- Every write to wiki pages goes through the write gate in the Rust core, with an author, a reason and the version the edit is based on. See "The write gate" in [docs/architecture.md](docs/architecture.md).
- New UI text goes into all four language files in `src/i18n/`.
- Start each file with a short description of what it is for, and give each function a one-line description.

## Data and privacy

This is a public repository. Use only made-up data in examples, tests, fixtures and screenshots: invented names, placeholder IDs, `example.com` addresses. Don't commit anything company-specific, personal or secret.

## Text and commit messages

Write text that people read (UI text, docs, commit messages) in plain, full sentences that someone new to the project can follow. Explain a technical term the first time you use it.

A commit message says what changed and, when it is not obvious, why. For example: "Build the bundled plugins in CI before the Rust build, because the Windows config lists dist-plugins as a resource."

## Pull requests

Keep a pull request to one topic. Run `npm run quality` before you open it, and fill in the checklist in the pull request template. If you use a coding agent, ask it to review the change with the [review-change](.github/skills/review-change/SKILL.md) skill first; it checks the design rules that the automatic checks cannot see. Update the docs in the same pull request when you change how something works.

## Changes from the original project

This project is a fork of [nashsu/llm_wiki](https://github.com/nashsu/llm_wiki). Pull requests from the original project are reviewed first, then applied with `git cherry-pick --no-commit`. The review findings are fixed and tests are added before the commit, and the commit message lists the review fixes.
