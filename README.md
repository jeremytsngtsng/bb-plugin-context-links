# Context Links

See the Slack conversations, Linear issues, GitHub issues, pull requests, Notion
pages, Figma files and threads behind each bb thread. Read Slack and GitHub
beside the chat.

## Install

```
bb plugin install git:https://github.com/jeremytsngtsng/bb-plugin-context-links.git
```

Needs bb 0.52 or later. Searching and reading use the tools your agent already
has: Slack, Linear, Notion, or GitHub (`gh` works too). The GitHub view needs the GitHub
CLI (`gh`), signed in.

## How links get in

- **Captured**: links in your messages and in the agent's replies. Code blocks,
  inline code, and tool or command output are ignored.
- **Added**: by you or the agent, with `bb context-links add` or the
  `context_links_add` tool.
- **Suggested**: the agent files uncertain matches, and you press Add or Dismiss.

A removed link is not captured or suggested again. Adding it explicitly brings
it back.

## Where it shows

The thread context card, the Info tab, a banner in narrow panes, and a count in
the sidebar (turn on Organize, Rows, Metadata). The Info tab section always
shows. The card and banner show nothing for a thread with no rows. The sidebar
count covers the thread's own links only.

## Side tab

A Slack conversation row and a GitHub row open a side tab. Linear, Notion and
Figma rows and links to a whole channel open outside bb.

- **Slack:** messages with author, time and reactions. The plugin picks up what
  the agent already read from the thread's own history. If there is nothing, a
  button asks for a read. The row takes the channel's name, unless you or the
  agent gave it a label.
- **GitHub:** state, branches, diff size, reviews, checks, labels, description
  and comments, read with `gh`.

## Notion and Figma

- Accepted Notion links name a page id: notion.so, notion.com or a
  `*.notion.site` page, such as `https://www.notion.so/Sample-Page-<32 hex digits>`.
- A Figma file is one row, whichever frame the link points at, such as
  `https://www.figma.com/design/AbC123/Sample-File`. A branch is its own row.
- Many Notion links have no title in them. The row takes the title when the
  agent opens the page. A label you or the agent gave stays.

## Threads

- **Threads:** threads that list the same ticket, pull request or Slack
  conversation, then threads mentioned in this one. Parent and subthreads are
  left out, because bb shows them.
- **From subthreads:** links of direct subthreads that this thread does not list.

After a load, the plugin reads the 200 most recently updated threads in the
background to find these.

## Search and reading: two routes

The search buttons sit beside "Conversations" and "Tickets and PRs".
The ticket button looks for Linear tickets and GitHub issues. The button beside
"Documents and designs" looks for Notion pages and Figma files.

**Agent route (default).** The plugin sends the thread's agent a message, only
when you click. The agent searches and reads with its own read-only tools, using
the `context-links` skill. The plugin shows a Slack conversation from what the
agent read.

**Slack connection route.** Not yet tried against a live Slack workspace. Set
`slackConnection` to a server under Settings, MCP connections. The plugin then
searches Slack for the listed tickets and pull requests, and reads conversations
itself. It calls only `slack_search_public_and_private` and `slack_read_thread`,
with the access that bb gives the thread. Search results become suggestions. With
no listed ticket or pull request, the agent searches instead. A failed
connection shows an error and does not start an agent turn. Ticket and document
searches always use the agent.

## Cost

- Uses tokens: an agent search and an agent refresh.
- Uses no tokens: the GitHub view, related threads, picking up earlier Slack
  reads from history, and a search, read or timed refresh through a connection.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Slack connection | empty | Short name of a Slack server; separate several with commas. The first one that is on for the thread is used. |
| Refresh the open item every (seconds) | 60 | GitHub items, and Slack with a connection. Only while on screen. 0 turns it off. 1 to 14 counts as 15. Stops after 3 failures. |

## Commands

```
bb context-links list [--json]
bb context-links add <url> [--label <text>]
bb context-links suggest <url> --reason <text> [--label <text>]
bb context-links remove <url-or-id>
```

Each takes `--thread <id>`; the default is the calling thread.

## What is kept

- In bb's database: for each thread, link URLs, short labels (which can hold a
  channel name or a Notion page title),
  suggestion reasons, removed ids and mentioned thread ids.
  Deleting the thread deletes the record.
- In memory only, until bb restarts: GitHub and Slack text. The plugin never
  writes it to disk. It keeps at most 100 GitHub items, and Slack conversations
  up to 30 per thread and 200 in total. Slack text is picked up again from the
  thread's own history.
- The thread's own history still contains what the agent read.

## Develop

```
npm install
npm run typecheck
npm run build
bb plugin install .
```

## License

MIT. See THIRD_PARTY_NOTICES.md for adapted code and icons.
