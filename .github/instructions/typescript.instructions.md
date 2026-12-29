---
description: 'Rules for TypeScript and React code, tests and UI strings'
applyTo: 'src/**,mcp-server/**,examples/plugins/**,scripts/**/*.mjs'
---

# Where code goes

The folders and their import rules are listed in "Code layout" in `docs/architecture.md`. `.fallowrc.json` enforces them; when the check fails, move the code or import only a type. Don't add an exception without asking.

- Logic goes in `src/lib/`, as plain functions that can be tested without the window. Components in `src/components/` only show state and call into `lib/` or the stores.
- Only files in `src/commands/` may import `@tauri-apps/*`. Code that the worker also runs uses the ports in `src/ports/` instead. Background work: see `worker.instructions.md`. Plugins in `examples/plugins/` and the SDK in `src/plugin-sdk/`: see the [plugin-development](../skills/plugin-development/SKILL.md) skill.
- Writes to wiki pages pass an author and the version they are based on (`withWriteAuthor` and `basedOn` in `src/commands/write-context.ts`).
- Keep a helper next to its only user. Move it to `src/lib/` when a second user needs it; don't copy it.

# TypeScript code

- Don't use `Array.prototype.at`; the TypeScript lib target doesn't include it.
- Promises that are not awaited need a `.catch(...)`. The linter rejects `void promise`.
- A failed save that nobody awaits is reported with `reportSaveError` (`src/lib/save-errors.ts`), so it shows up in Activity.

# Tests

- Vitest runs in a Node environment without a DOM testing library. Put view logic in pure helper modules (for example `knowledge-tree-window.ts`) and test those.
- Markdown rendering can be tested with `renderToStaticMarkup` from `react-dom/server`. Zustand hooks return the initial state there, so test a component that gets its data through props.
- Check `src/test-helpers/` before writing test setup. `fs-temp.ts` is a real file system in a temporary folder that can stand in for `@/commands/fs`.
- When a test mocks a module with `vi.mock`, export every function the code under test uses from it.
- Only use synthetic data in tests and fixtures.
- `npm run test:mocks -- <paths>` runs a subset of the TypeScript tests.

# UI strings

- New UI strings go into all four bundles in `src/i18n/`. `i18n-parity.test.ts` checks that the keys match, and the `ui-text` lint check blocks new text written straight into `.tsx` files.
- Add new lines to the JSON bundles as text. Rewriting a bundle with `JSON.stringify` reformats hundreds of lines.
