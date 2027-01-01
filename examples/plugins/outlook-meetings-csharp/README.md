# Outlook Meetings Connector (C# Plugin)

Connects to an already-running Classic Outlook desktop client on Windows over COM (`GetActiveObject`), groups recurring meeting series by quarter (`meetings/YYYY-qn/...`), writes agenda-bearing meetings to individual dated files, and bundles short agenda-less meetings into a single monthly file.

Meetings are kept in the plugin's staging cache, and a changed file is rebuilt from all cached meetings that belong in it. Months that ended before last month are closed: they are written once and not rewritten by later calendar edits. The **Re-render from cache** command rebuilds the files without touching Outlook.

Rules leave some meetings out before anything is written: meetings you declined, titles matching **Skip subject patterns**, meetings marked private or confidential in Outlook (unless **Include private meetings** is on), and meetings with more invitees than the **Large meeting limit** (30 by default) that you did not organise or accept.

This plugin shares the `LlmWiki.Mail` and `LlmWiki.OutlookConnector` C# libraries with `outlook-mail-csharp`, running as `--mode meetings` with its own Activity card, settings, and sync checkpoint. By default it runs automatically after `Outlook Mail Connector` finishes, and both plugins share the `outlook-com` resource lock so COM calls never overlap.

With **Filter items with AI** on, each meeting file and each recurring series goes through the host's triage step with this plugin's prompt (editable under Settings). Meetings worth a page get a short "In short" block on top; routine ones become one line in the weekly digest; room bookings and reminders are left out. A series is judged again when it gets new occurrences. The monthly file of short meetings without an agenda skips triage.
