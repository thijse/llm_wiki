# Contributing to this fork
1. For a substantial feature or integration, open an issue first: describe the use case, affected interfaces and approach. Small bug fixes can go straight to a PR.
2. Fork the repo, create a focused branch, and preserve upstream credits. Prefer existing abstractions and small changes; include tests for behavioral changes.
3. Run `npm ci`, `npm run build`, `npm run test:mocks`, `npm --prefix mcp-server ci`, `npm run mcp:test`. For native changes also run `cargo test --locked --lib` in src-tauri after preparing desktop resources (`npm run build:desktop`). See existing CI for system packages. Real-LLM tests are optional, local, and require model configuration; never put credentials in PRs.
4. Open a PR against main. Describe what changed, why, risks, how you tested, and screenshots for UI changes. AI reviews first; fix or discuss findings, then ask for community review. Do not command the AI to approve your own PR.
5. After a substantive merged contribution you automatically become eligible to review; no invitation or elevated repository permissions needed. On someone else's PR, inspect the current change and AI feedback, copy the full head SHA from the PR commits view, and comment `/approve SHA`, `/hold SHA` or `/unapprove SHA`. Replace SHA with all 40 hex characters. New commits require new votes.
6. If checks pass and the policy permits, the bot merges. Critical PRs require core review and manual merge. See GOVERNANCE.md for details.

Be constructive. Report vulnerabilities privately to repository administrators rather than publishing exploit details in issues. Keep personal data, wiki content, API keys and logs containing credentials out of commits.
