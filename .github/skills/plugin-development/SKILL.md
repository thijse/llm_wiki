---
name: plugin-development
description: 'Create or change an LLM Wiki plugin (importer, librarian or tool) in TypeScript, Python or C#. Use when adding a plugin to examples/plugins, choosing a plugin language, writing or changing a plugin.json manifest, calling host services from a plugin, testing a plugin, packaging it with the app, or changing one of the plugin SDKs.'
---

# Plugin development

A plugin is a separate program that the background worker starts for each run. It talks JSON-RPC over standard input and output, and reads and writes the wiki only through host services. The guides in `docs/plugins/` are the contract; this skill tells you which part to read and in what order.

## Route the task first

| Task | Read |
|---|---|
| New plugin, or a plugin in TypeScript (Node) | [references/typescript.md](references/typescript.md) |
| Plugin in Python, or the Python SDK | [references/python.md](references/python.md) |
| Plugin in C#, or the C# SDK and libraries | [references/csharp.md](references/csharp.md) |
| Changing an SDK call in any language | the reference for that language, then "Keeping the SDKs in step" below |

Load only the reference you need.

## Choosing a language

- **TypeScript (Node)** is the default. The app ships Node, so users install nothing.
- **Python** when the work needs a Python library. Users must have Python.
- **C#** when the work needs .NET or Windows APIs.

## Steps for a new plugin

1. Copy the starting example named in the language reference, and give the plugin a new, unique `id`.
2. Edit `plugin.json` (fields: `docs/plugins/manifest-and-hooks.md`). Ask only for the `capabilities` you use. Add a `resources` lock such as `<id>:{{project}}` if two runs must not overlap.
3. Describe the settings in `schemas/config.json`, with a `help` text for every field (`docs/plugins/settings-ui-and-tags.md`).
4. Write the code against the host services in `docs/plugins/host-apis.md`:
   - pages: `changes.submit` or `changes.propose`
   - sources: `sources.submit`
   - entries in `index.md`: `index.register`
   - the plugin's own data: `state.*`, and `files.*` for files listed in `managedFiles`
5. Follow the rules in `docs/plugins/architecture-and-robustness.md`: respect dry runs, stop on cancel, report progress, and throw the SDK's configuration error when settings are missing (the run then ends with `needsAttention` instead of failing).
6. Test it (see the language reference). Cover a run without settings, a dry run, a normal run and a cancelled run.
7. Add it to the build (see the language reference) and add a short `README.md` that says what the plugin does and which settings it has.

## Importers

- Decide between cursor mode (keep a cursor in `state`) and full-listing mode. In full-listing mode, pass `completeListing: true` only when the whole scan finished without errors or cancellation; only then may the host remove sources that disappeared.
- Use only made-up data in examples, tests and screenshots: invented names, placeholder IDs, `example.com` addresses.

## Keeping the SDKs in step

The TypeScript, Python and C# SDKs use the same names (camelCase, snake_case and PascalCase). When you add or change an SDK call:

1. Change all three SDKs.
2. Add a case to `src/plugin-sdk/shared-sdk-cases.json` if the call has logic (text helpers, versions, owned sections, commented JSON).
3. Update `docs/plugins/sdks-and-libraries.md`, and `host-apis.md` if the host side changed.
4. Run `npm run quality`. `src/plugin-sdk/sdk-parity.test.ts` runs the Python and C# test suites when Python and the .NET SDK are installed.
