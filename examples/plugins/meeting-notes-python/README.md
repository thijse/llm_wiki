# Meeting Notes Importer (Python)

An example connector built with the Python plugin SDK in `plugins-python/llm_wiki_plugin_sdk`.

It reads meeting notes (`.md` and `.txt` files) from the folders you choose, imports each note into
`raw/sources/meeting-notes/`, and keeps a list of all notes on `wiki/lists/meeting-notes.md`. The
date comes from the file name (for example `2026-12-01 Planning.md`), and the people come from an
`Attendees:` line in the note.

You can skip private notes or add extra tags with the rule file `.llm-wiki/meeting-notes-rules.json`,
which you can edit in the plugin's settings.

## How the SDK gets into this folder

LLM Wiki copies a plugin folder as it is when it installs the plugin, so the SDK must sit next to
`worker.py`. `node scripts/build-example-plugins.mjs` copies `plugins-python/llm_wiki_plugin_sdk` into
this folder. The copy is not checked in, so it cannot drift from the original.

The plugin needs Python 3.9 or newer and uses only the Python standard library.
