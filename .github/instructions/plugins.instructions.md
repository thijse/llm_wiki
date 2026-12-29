---
description: 'Use when changing plugins, the plugin SDKs, the plugin host APIs or the plugin docs'
applyTo: 'examples/plugins/**,plugins-python/**,plugins-dotnet/**,src/plugin-sdk/**,src/lib/plugins/**,src/worker/plugin-*.ts,docs/plugins/**'
---

# Plugins

For how-to steps (new plugin, each language, tests, build), use the [plugin-development](../skills/plugin-development/SKILL.md) skill. It has a reference per language: [TypeScript](../skills/plugin-development/references/typescript.md), [Python](../skills/plugin-development/references/python.md) and [C#](../skills/plugin-development/references/csharp.md). The contract is `docs/plugins/`: update it in the same change when a host API or the manifest changes.

Rules that always apply:

- Plugins never write project files. They go through host services (`changes.*`, `sources.submit`, `wiki.writeMedia`, `index.register`), each behind a capability that the host checks.
- Standard output carries the protocol. Never print to it; log through the SDK.
- Respect dry runs and cancellation.
- Mark a command `"resumable": true` only when starting it again after a crash is safe (it continues from `ctx.state`, or rebuilds its output from scratch). Such a run is started again once with `ctx.trigger` set to `"resume"`.
- The TypeScript, Python and C# SDKs change together, with a case in `src/plugin-sdk/shared-sdk-cases.json`.
- Don't edit generated output: `dist-plugins/`, `examples/plugins/*-csharp/bin/`, and the SDK copies next to Python plugins. Rebuild instead; the Node `worker.mjs` bundles are rebuilt and committed.
- Only synthetic data in examples, fixtures and screenshots.
