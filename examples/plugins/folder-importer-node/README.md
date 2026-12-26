# Folder Source Importer (Node + TypeScript SDK)

An importer plugin following section 14 of the plugin architecture: scans an external folder, maps each relative file path to a stable source ID (`folder:<relPath>`), skips unchanged files without model work, saves checkpoints, and holds back bulk removals when more than 10% of files disappear.
