---
name: review-change
description: 'Review a change to LLM Wiki against the project design before committing or opening a pull request. Use when asked to review a diff, a branch, a pull request or your own work, to check that a change is ready, or to find design problems the automatic checks do not catch.'
---

# Reviewing a change

The automatic checks (`npm run quality`) catch type errors, lint findings, broken tests and forbidden imports. This review looks for what they cannot see: whether the change follows the design in `docs/architecture.md`.

## 1. Get the change

- Your own work: `git diff` and `git diff --staged`, or `git diff main...HEAD` for a branch.
- A pull request: its diff.

Read the whole diff before writing findings. Note which areas it touches: window, worker, Rust core, plugins, MCP server, docs.

## 2. Run the checks first

Run `npm run quality` (or check that it passed on this commit). Report a failure as the first finding. Don't repeat what the checks already report.

## 3. Go through the list

Check only the items that apply to the areas the change touches. For each problem, give the file and line, what is wrong, and what to do instead.

**Where code goes**
- New logic is in `src/lib/` as plain functions, not inside a component or a worker service.
- No new `@tauri-apps/*` imports outside `src/commands/`. Shared code uses ports.
- A failing folder rule (`.fallowrc.json`) was fixed by moving code, not by adding an exception.
- No helper was copied; a helper used in two places moved to `src/lib/`.

**Writes and data**
- Every write to project content goes through the write gate, with an author, a reason and a base version (`withWriteAuthor` and `basedOn` in TypeScript, `write_gate::write` in Rust).
- Code that lets an AI write gives it recent changes before it edits.
- Each `.llm-wiki/` file still has one owner. The window does not write a file the worker owns.

**Background work**
- New background work follows the steps in `.github/instructions/worker.instructions.md`, including the boundary test entry and the integration test's service list.
- A new Rust command the worker calls is on the `WORKER_COMMANDS` allowlist.

**Plugins**
- Plugins write only through host services, and respect dry runs and cancellation.
- A change to one plugin SDK is made in all three, with a case in `src/plugin-sdk/shared-sdk-cases.json`.
- Generated output (`dist-plugins/`, `examples/plugins/*-csharp/bin/`) was rebuilt, not edited.

**Tests**
- New behaviour has a test, including a test that makes the error path fail.
- No skipped tests, looser assertions, new lint suppressions or additions to `quality/baseline.json`.

**Text**
- New UI text is in all four files in `src/i18n/`.
- Docs that describe the changed behaviour were updated in the same change: `docs/architecture.md`, `docs/plugins/`, `mcp-server/README.md`, `CONTRIBUTING.md`. The `docs-sync` check only proves that a doc changed or a `Docs-checked:` reason was given; read the doc change and the reason and judge whether they are right.
- Text people read is plain and in full sentences. New files start with a short description of their purpose.

**Privacy**
- Examples, tests, fixtures and screenshots use only made-up data. No real names, company details, internal addresses, IDs or secrets.

## 4. Report

Start with a one-line verdict: ready, ready after small fixes, or needs changes. Then list the findings, most serious first, grouped as "must fix" and "worth considering". Say which list items you checked and found fine in one sentence; don't list them one by one.
