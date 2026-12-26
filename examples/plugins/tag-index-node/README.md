# Tag Index Builder (Node + TypeScript SDK example)

This example plugin scans frontmatter tags across your wiki pages and maintains `wiki/lists/tags-index.md` inside an owned section (`<!-- tag-index:tags:start -->`).

It uses the TypeScript SDK (`src/plugin-sdk/index.ts`), bundled into a single `worker.mjs` file with `node scripts/build-example-plugins.mjs` so it needs no shared packages at run time.
