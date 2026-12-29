# Teams Chats Connector (Node Plugin)

Groups exported 1:1, group, and meeting conversations into bounded ISO-week source files (`teams/YYYY-MM/teams-YYYY-wNN-...`) and bundles brief exchanges into a weekly digest (`teams/teams-digest-YYYY-wNN.md`). Channel messages keep their replies, and your own messages are marked `(me)`.

Conversations are kept in the plugin's staging cache, and a week file is rebuilt from all cached messages of that week, so a late reply does not erase earlier ones. Files shared in chats are turned into text by the host when **Read shared files** is on: the plugin first looks in the **Synced files folder** (for example your OneDrive folder), then asks Teams for the file. With **Filter items with AI** on, each week goes through the host's triage step. The **Re-render from cache** command rebuilds the files without contacting Teams.

Shares `examples/plugins/shared/teams-base.ts` with `teams-people-node`, and chains automatically after `Teams People Directory` finishes via `afterActivities: ["plugin:teams-people"]`.
