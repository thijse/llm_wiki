# Open-source repository boundary

- This repository is for public, open-source changes to LLM Wiki. Keep contributions general-purpose.
- Do not put company-specific, proprietary, confidential, or personal data in this repository, including source code, examples, test fixtures, documents, logs, configuration, identifiers, or credentials. Use synthetic, generic examples instead.
- Check changes and generated artifacts for sensitive information before committing, pushing, or sharing. If a change requires private context, keep that context outside this repository.

## Writing

- All text people read (UI strings, docs, plans, README, commit messages, messages to the user) uses plain wording, at high-school level. Write full sentences.
- Explain technical terms the first time, or use an everyday word instead. Don't assume the reader knows the code or the background.
- Avoid AI-style shorthand and filler: no arrows or symbols in place of words, no "leverage", "robust", "seamless", "comprehensive", no lists of three for rhythm, no bold on every other phrase.

## Getting started

- Setup, commands and checks for people: [CONTRIBUTING.md](CONTRIBUTING.md).
- Builds: `npm run build:fast` for local use (output in `src-tauri/target/fast/`) or `npm run build:release` (link-time optimisation, much slower).
- `scripts/deploy-local.ps1` builds and installs the app on Windows. It runs the standard checks first; use `-SkipChecks` only when the user asks for it. When only plugins changed, `-PluginsOnly` runs the quick checks and copies the rebuilt plugins in without stopping the app.
- Settings for one machine (install folders, local toolchain, local design documents) go in `.github/instructions/local.instructions.md`, which git ignores. Don't put them in this file.

## Architecture

The full description, with the design decisions and their history, is in [docs/architecture.md](docs/architecture.md). In short:

- LLM Wiki is a Tauri desktop app. The window (React and TypeScript in `src/`) talks to the Rust core (`src-tauri/`) through Tauri commands. Only `src/commands/` calls Tauri directly.
- Long-running work (ingest, imports, plugins) runs in a background worker (`src/worker/`, a Node process). Code that the window and the worker share uses the ports in `src/ports/` instead of Tauri. `src/ports/worker-boundary.test.ts` checks which modules are safe to run in the worker.
- Plugins run as separate processes and use the host APIs described in `docs/plugins/`. The MCP server (`mcp-server/`) and the local HTTP API give other tools access to the wiki.
- Every write to the wiki goes through the write gate in the Rust core, which records who changed what and why. Code that lets an AI write must read recent changes first and pass the version it based its edit on.
- `.fallowrc.json` lists which folders may import from which. Ask before adding an exception.

## Detailed instructions

The rules for specific parts of the code live in `.github/instructions/`. Editors and agents load them for the matching files.

- [quality.instructions.md](.github/instructions/quality.instructions.md): which checks to run and how to handle their findings.
- [typescript.instructions.md](.github/instructions/typescript.instructions.md): TypeScript code, tests and UI strings.
- [rust.instructions.md](.github/instructions/rust.instructions.md): the Rust code in `src-tauri/`, and how to add a Tauri command.
- [worker.instructions.md](.github/instructions/worker.instructions.md): how to add or move background work.
- [plugins.instructions.md](.github/instructions/plugins.instructions.md): the rules every plugin change must follow.
- The [plugin-development](.github/skills/plugin-development/SKILL.md) skill: how to create, test and package a plugin, with a reference per language (TypeScript, Python, C#).
- [mcp-server.instructions.md](.github/instructions/mcp-server.instructions.md): the MCP server.
- The [review-change](.github/skills/review-change/SKILL.md) skill: review a change against the design before committing or opening a pull request.

## Working with upstream

- When taking upstream pull requests: review first, cherry-pick with `--no-commit`, fix the findings, add tests, and list the review fixes in the commit message.

## Documentation conventions

- At the start of each file or class, describe its main purpose and responsibility in one or two short paragraphs.
- Give each function a one- or two-line description of what it does.
- Inside functions, add comments where the code is complex or not obvious, where it makes an important decision or loop, or where the logic was changed several times.
