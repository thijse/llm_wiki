# AI Chat Exports Connector (Node Plugin)

Reads exported ChatGPT (`conversations.json` with `mapping` trees) or Claude (`chat_messages` arrays) JSON files from a folder and writes one dated `ai-chats/ai-chat-YYYY-MM-DD-<slug>-<hash>.md` source file per conversation.

With **Filter items with AI** on, each conversation goes through the host's triage step with this plugin's prompt (editable under Settings). Triage judges it by the title, the day and hour it started, and your questions only (at most 2,000 characters), not the assistant's answers. It only decides whether the conversation is about work or private life: work conversations are kept, private ones are left out, and unclear ones wait in Review, Triage for your choice.
