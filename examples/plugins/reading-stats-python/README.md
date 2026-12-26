# Reading Time & Word Stats (Python example without an SDK)

This example plugin counts words and estimates reading time across your wiki pages, writing `wiki/lists/reading-stats.md` inside an owned section (`<!-- reading-stats:summary:start -->`).

It uses only the Python 3 standard library (`sys`, `json`, `re`, `threading`) and speaks newline-delimited JSON-RPC 2.0 directly over standard input and output, showing that any language can implement the plugin protocol without an SDK.
