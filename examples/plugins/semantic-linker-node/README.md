# Semantic Linker (Node + TypeScript SDK)

Finds meaningful connections between changed wiki pages using BM25 search (`wiki.search`) and the `models.generate` host service, then either proposes connections in the Review queue (`propose`) or writes an owned `<!-- semantic-linker:related:start -->` section (`apply`).
