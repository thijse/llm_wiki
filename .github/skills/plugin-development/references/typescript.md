# TypeScript (Node) plugins

SDK reference: the TypeScript section of `docs/plugins/sdks-and-libraries.md`. The SDK is `src/plugin-sdk/index.ts`.

## Starting point

- Importer: `examples/plugins/folder-importer-node`. Importer with the optional triage step (rules, AI filter, AI rewrite): `examples/plugins/triage-template-node`. Librarian: `examples/plugins/tag-index-node`.
- Layout: `plugin.json`, `src/worker.ts` (the source), `worker.mjs` (the built bundle), `schemas/config.json`, optional `ui/panel.html`.
- Runtime in `plugin.json`: `{ "kind": "node", "entry": "worker.mjs", "nodeVersion": ">=22.0.0" }`.

## Code

- Import from `@/plugin-sdk`. Wrap the plugin in `definePlugin({ healthCheck, commands })` and pass it to `startPluginWorker(...)`.
- Throw `PluginConfigurationError` when settings are missing or wrong.
- In loops, stop when `ctx.signal.aborted` is true. Check `ctx.dryRun` before anything that changes data.
- Report with `ctx.progress(...)` and `ctx.log(...)`. Never write to standard output yourself; it carries the protocol.
- Helpers for connectors are in `examples/plugins/shared/`. Reuse them before writing new ones.

## Build

- Add the folder to `pluginFolders` in `scripts/build-example-plugins.mjs`.
- Run `npm run build:plugins`. It bundles `src/worker.ts` into `worker.mjs` with no runtime dependencies and stages shippable packages in `dist-plugins/`.
- The `worker.mjs` bundles are committed: rebuild and commit them after every change to the plugin or the SDK. `dist-plugins/` is generated and ignored by git.
- Plugin source outside `src/` is not type-checked by `tsc`. To check it, put a temporary `tsconfig` that extends `tsconfig.app.json` in the repository root and run `tsc -p` on it.

## Test

- Run the plugin through `PluginRegistry` and `PluginRunner` in Vitest, as `src/worker/multi-connectors.test.ts` and `src/worker/example-plugins-parity.test.ts` do.
- `multi-connectors.test.ts` also checks that every setting of every bundled plugin has a `help` text, and that bundled plugins ship their default trigger subscriptions.
