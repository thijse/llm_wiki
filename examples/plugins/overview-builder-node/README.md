# Overview Builder (Node + TypeScript SDK)

Keeps overview pages in `wiki/overviews/` up to date. You define each overview in `.llm-wiki/overviews.json` (editable in the plugin's settings): which pages it uses (by type, tag or folder) and which frontmatter fields its table shows.

- The table is computed from frontmatter, without AI. Every row links to its page.
- With `"summary": true`, a short AI summary sits above the table. It is sent with the strictest data class of the pages it reads, and the page gets that data class too.
- An overview is refreshed when a page it used changed, when a new page matches its rule, or when its definition changed. Otherwise a run writes nothing.
- If a page it used changed while the refresh was running, the overview is not marked current and refreshes again on the next run.
- The plugin owns two marked sections (`overview-builder:summary`, `overview-builder:table`). Text you add outside them is kept. If you edit inside them, your edit wins until you remove it.
- Each overview is registered for `index.md` and `overview.md` through `index.register`. Overviews with priority 50 or more are listed near the top of `index.md`, where ingest always sees them.
- Removing an overview from the definitions keeps its page; the run log says so.

Example definition:

```json
{
  "version": 1,
  "overviews": [
    {
      "id": "projects",
      "title": "All projects",
      "description": "Every project page with its status and owner.",
      "select": { "types": ["project"] },
      "columns": ["status", "owner", "updated"],
      "sortBy": "title",
      "summary": false
    }
  ]
}
```
