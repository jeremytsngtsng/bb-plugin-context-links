See the Slack conversations, tickets, pull requests, Notion pages, Figma files
and threads behind each bb thread. Read Slack and GitHub beside the chat.

## What you get

- A **Context Links** section in the thread context card and Info tab:
  conversations, tickets and PRs, documents and designs, suggestions, threads and
  subthread links.
- Links captured from your messages and the agent's replies.
- A side tab for Slack conversations, GitHub issues and pull requests. Notion
  and Figma open outside bb.
- One row per Figma file. A Notion row takes the title of a page the agent
  opened.
- Related threads: the same ticket, pull request or conversation, or a mention.
- Search buttons for related Slack conversations and for related tickets
  (Linear tickets and GitHub issues) and documents (Notion pages and Figma
  files). The document search uses the agent, so it uses tokens.
- Suggestions from the agent that join the list only when you add them.
- A count on the thread's sidebar row.

The GitHub view needs `gh`, signed in. It uses no tokens. Related threads and
earlier Slack reads from the thread's history use no tokens either.

## For agents

The bundled skill uses `bb context-links` and read-only Slack, Linear, GitHub and Notion
tools (or `gh`), when the session has them. It never posts in Slack and never writes to
tickets, issues or pull requests.

## Two routes

- **Agent (default):** the thread's agent searches and reads. This uses tokens.
  Ticket and document searches always use the agent.
- **Slack connection (optional):** the plugin searches and reads through a Slack
  server from Settings, MCP connections. This uses no tokens, also for timed
  refresh. Not yet tried against a live Slack workspace.

Two settings: the Slack connection name, and the refresh interval (60 seconds; 0
turns it off). The interval covers the open GitHub item, and Slack with a
connection.

## What is kept

Links, labels (including Notion page titles) and mentioned thread ids are stored in bb's database. GitHub and
Slack text stay in memory until restart. Slack text is picked up again from the
thread's own history.
