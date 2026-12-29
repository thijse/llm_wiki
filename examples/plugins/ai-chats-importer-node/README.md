# AI Chat Exports Connector (Node Plugin)

Reads exported ChatGPT (`conversations.json` with `mapping` trees) or Claude (`chat_messages` arrays) JSON files from a folder and writes one dated `ai-chats/ai-chat-YYYY-MM-DD-<slug>-<hash>.md` source file per conversation.

With **Filter items with AI** on, each conversation goes through the host's triage step. Triage judges it by the title and your questions only, not the assistant's answers. Conversations rated low become one line in the weekly digest instead of a file of their own.
