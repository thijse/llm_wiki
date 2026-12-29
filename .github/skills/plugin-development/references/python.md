# Python plugins

SDK reference: the Python section of `docs/plugins/sdks-and-libraries.md`. The SDK is `plugins-python/llm_wiki_plugin_sdk/`.

## Starting point

- With the SDK: `examples/plugins/meeting-notes-python`. Without an SDK, speaking the protocol directly: `examples/plugins/reading-stats-python`.
- Layout: `plugin.json`, `worker.py`, `schemas/config.json`. The SDK folder next to `worker.py` is a copy made by the build.
- Runtime in `plugin.json`: `{ "kind": "python", "executable": "python", "args": ["-u", "-s", "worker.py"] }`. `-u` turns off output buffering; `-s` keeps packages from the user's own site folder out.

## Code

- Import from `llm_wiki_plugin_sdk` and call `start_plugin_worker(...)` at the end of `worker.py`.
- Raise `PluginConfigurationError` when settings are missing or wrong.
- In loops, stop when `ctx.signal.is_set()`. Check `ctx.dry_run` before anything that changes data.
- Report with `ctx.progress(...)` and `ctx.log(...)`. Never `print()`: standard output carries the protocol.
- The SDK uses only the standard library, so a plugin folder runs without installing anything. If a plugin needs other packages, say so in its README.

## SDK changes

- Edit the SDK only in `plugins-python/llm_wiki_plugin_sdk/`. `npm run build:plugins` copies it next to every `worker.py` that imports it; those copies are ignored by git.
- Names follow the TypeScript SDK in snake_case. See "Keeping the SDKs in step" in the skill.

## Test

- `FakePluginHost` (in the SDK) runs a plugin over the real protocol in memory.
- Tests live in `plugins-python/tests/`. Run them with `python -s -m unittest discover -s plugins-python/tests -v`.
- `npm run quality` also runs them through `src/plugin-sdk/sdk-parity.test.ts` when Python is installed.
