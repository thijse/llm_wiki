# Connector Template with Triage (Node Plugin)

A starting point for a new connector. It imports `.md` and `.txt` note files from a folder, and shows the optional triage step that decides which items are worth a page. Copy this folder, give the plugin a new `id`, and replace the fetch step with your own source.

Until a source folder is chosen, a run only reports that the folder is missing.

## The four steps

1. **Fetch.** Read the items and turn each into a source record with a stable `id`, so a second run with the same content costs nothing.
2. **Rules (no AI).** The rules file `.llm-wiki/triage-template-rules.json` (editable under Settings) can leave an item out (`skip`), cut text from every item such as a footer (`remove`), or tell the AI filter that the user wants an item kept (`keep`, with a note). Rules run first because they cost nothing and the user can always see why an item was left out. A connector can also propose rules after the AI filter judged the same kind of item low-value several times: write them to a second managed file declared with `suggestsFor`, and the user accepts or dismisses them on the Review page. The Outlook Mail connector does this (`mail-rule-suggestions`); see `suggestsFor` in [docs/plugins/manifest-and-hooks.md](../../../docs/plugins/manifest-and-hooks.md).
3. **AI filter (optional).** With **Filter items with AI** on, each remaining item goes to the host's `sources.triage` with this plugin's triage prompt, a short `triageText` (the title and the start of the note), the keep notes as `facts`, and a `digestLine`. The host judges each item as worth a page (`high`), a line in the weekly digest (`low`), nothing (`none`), or unclear (the user decides in Review, Triage). With the filter off, the host still hides secrets and keeps everything else.
4. **AI rewrite (optional).** With **Rewrite kept items with AI** on, each kept note is sent to the model with the Rewrite prompt, and the answer (a summary with main points and open questions) is placed above the original text. A failed call keeps the note as it is.

Both prompts are in `prompts/` and can be edited under Settings. The triage prompt can use the shared parts `{{owner}}`, `{{projects}}`, `{{hr-material}}` and `{{notes}}`, and must end with `{{json-only}}` and `{{verdict-format}}`. The full guide is in [docs/plugins/host-apis.md](../../../docs/plugins/host-apis.md#triage-in-a-connector).

## Settings

- **Source folder**: the folder with the note files.
- **Filter items with AI** and **AI model role**: the AI filter in step 3.
- **Rewrite kept items with AI**: the AI rewrite in step 4.
- **Data classification**: how sensitive the notes are; restricted notes only go to the models your data policy allows.
