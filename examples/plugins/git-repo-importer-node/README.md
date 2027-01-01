# Git Repositories Connector (Node Plugin)

Scans a local Git repository or a parent directory of Git repositories, reads commit logs (`git log` via `execFile` without a shell), counts tracked file types, extracts the top section of `README.md`, and submits one structured `code/code-<repo>.md` source file per repository.

Rules keep the summaries useful without any AI model: merge commits and commits by dependency bots (Dependabot, Renovate and other `[bot]` accounts) are left out of the commit list, and **Leave out repositories without recent commits** skips repositories with no real commits in the look-back period. A repository summary is one file that changes slowly, so this connector has no AI filter.
