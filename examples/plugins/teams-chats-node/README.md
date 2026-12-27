# Teams Chats Connector (Node Plugin)

Groups exported 1:1, group, and meeting conversations into bounded ISO-week source files (`teams/YYYY-MM/teams-YYYY-wNN-...`) and bundles brief exchanges into a weekly digest (`teams/teams-digest-YYYY-wNN.md`).

Shares `examples/plugins/shared/teams-base.ts` with `teams-people-node`, and chains automatically after `Teams People Directory` finishes via `afterActivities: ["plugin:teams-people"]`.
