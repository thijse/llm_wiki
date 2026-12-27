# Outlook Meetings Connector (C# Plugin)

Connects to an already-running Classic Outlook desktop client on Windows over COM (`GetActiveObject`), groups recurring meeting series by quarter (`meetings/YYYY-qn/...`), writes agenda-bearing meetings to individual dated files, and bundles short agenda-less meetings into a single monthly file.

This plugin shares the `LlmWiki.Mail` and `LlmWiki.OutlookConnector` C# libraries with `outlook-mail-csharp`, running as `--mode meetings` with its own Activity card, settings, and sync checkpoint. By default it runs automatically after `Outlook Mail Connector` finishes, and both plugins share the `outlook-com` resource lock so COM calls never overlap.
