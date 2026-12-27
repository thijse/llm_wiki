# Community governance (C4-inspired)
This is the governance of the thijse/llm_wiki fork, not a claim about upstream nashsu/llm_wiki. Preserve upstream attribution and license. The project is a local-first, cross-platform knowledge base; keep integrations modular and avoid unnecessary dependencies or regressions.

## Roles
- Anyone can submit a PR from a fork and discuss changes.
- A community reviewer is a human who has had one qualifying PR merged into main after policy activation. Eligibility is derived from GitHub merge history; no GitHub write access is granted. Reviewing is voluntary: issuing a vote opts in.
- A qualifying PR changes at least ten added/deleted lines in one non-test source file under src, src-tauri/src, mcp-server/src or extension, and does not touch critical files. This is a deliberately simple heuristic, not a proof of trust. Docs and tests remain valued.
- Core maintainers have repository write access and are recorded by stable GitHub user ID in .github/governance/config.json and in CODEOWNERS. Initial core: @thijse. Core members can vote without a prior contribution. Add new core members through public nomination, at least two independent eligible reviewers when available, and a core-approved governance PR; grant write access only after agreement. Remove abusive reviewers by updating excluded_user_ids through the same protected process. Record reasons publicly unless privacy/security requires otherwise.
- Administrators handle settings, integrations, secrets and succession; they are not routine reviewers.

## Review and merge
Every PR needs passing CI, current-commit CodeRabbit APPROVED review, and community approval after the AI review. A human reviewer comments on the PR with the exact full head commit SHA:
- `/approve <40-character SHA>`: vote to merge.
- `/hold <40-character SHA>`: block until resolved.
- `/unapprove <40-character SHA>`: withdraw your vote or hold.

Only eligible non-author human accounts count; only the last applicable command per account counts. Edits/deletions are reconciled. A new commit needs new votes and AI approval. The reviewer must inspect the change and AI feedback; a pass is not proof of correctness. A hold blocks merging. Do not rubber-stamp, trade approvals, or submit token changes to acquire privileges.

Normal PRs require one independent reviewer; high-risk PRs (over 20 files or 500 changed lines) need two. Critical changes (CI/governance, dependency manifests, scripts, Tauri capabilities/configuration, bundled binaries, extension manifest) need a core reviewer and native CODEOWNERS approval and are never automatically merged. See policy.cjs for exact paths. Security-sensitive changes not covered by the heuristic should be held for core review. Core maintainers should recuse themselves for conflicts. Founders use the same process, except initial bootstrap and documented emergency recovery.

A trusted default-branch workflow evaluates review state and may squash-merge noncritical PRs if enabled and all requirements pass. It never runs contributor code. Native branch protection must remain enabled. Do not use manual merge to bypass the policy. Releases remain deliberate core-maintainer actions. If disputed, seek consensus publicly; unresolved major changes stay unmerged. For a security incident, administrators may disable auto-merge and revoke access, and document the intervention after it is safe.

## Succession
Nominate additional core maintainers before stepping away. Transfer the repository to a community GitHub organization, appoint at least two owners, update CODEOWNERS and config IDs, reconfigure integrations and the repository identity guard in the workflow, and test the gates again. The founder need not approve routine changes. Administrative recovery cannot be fully decentralized.

Inspired by ZeroMQ C4: https://rfc.zeromq.org/spec/42/
