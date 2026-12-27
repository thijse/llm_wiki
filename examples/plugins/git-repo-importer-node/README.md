# Git Repositories Connector (Node Plugin)

Scans a local Git repository or a parent directory of Git repositories, reads commit logs (`git log` via `execFile` without a shell), counts tracked file types, extracts the top section of `README.md`, and submits one structured `code/code-<repo>.md` source file per repository.
