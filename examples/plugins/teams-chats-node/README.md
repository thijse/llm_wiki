# Teams Chats Connector (Node Plugin)

Groups exported 1:1, group, and meeting conversations into bounded ISO-week source files (`teams/YYYY-MM/teams-YYYY-wNN-...`) and bundles brief exchanges into a weekly digest (`teams/teams-digest-YYYY-wNN.md`). Channel messages keep their replies, and your own messages are marked `(me)`.

Conversations are kept in the plugin's staging cache, and a week file is rebuilt from all cached messages of that week, so a late reply does not erase earlier ones. Files shared in chats are turned into text by the host when **Read shared files** is on: the plugin first looks in the **Synced files folder** (for example your OneDrive folder), then asks Teams for the file. The **Re-render from cache** command rebuilds the files without contacting Teams.

## Filtering chats

1. **Rules (no AI).** Teams system chats (ids starting `48:`) and call-log lines are always left out, and passwords, codes and keys shared in a message are replaced by `[REDACTED_SECRET]`. With **Leave out small-talk weeks** on (the default), a chat week in which every message is six words or fewer of greetings, thanks or OK, with no shared files, is left out too.
2. **Triage.** Each remaining chat week goes to the host's triage step with a short view (`Sender: text` lines, capped at 3,000 characters, with people's job titles when the export folder has a people file) and the chat id as a group key, so your earlier decisions on that chat guide the model. With **Filter items with AI** on, the model uses this plugin's triage prompt (editable under Settings). The plugin's own weekly digests skip triage.

Shares `examples/plugins/shared/teams-base.ts` with `teams-people-node`, and chains automatically after `Teams People Directory` finishes via `afterActivities: ["plugin:teams-people"]`.
