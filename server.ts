import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract } from "./contract.js";
import {
  CopyStore,
  copyKey,
  parseSearchResults,
  refreshDelayMs,
  resultText,
  notionTitleOf,
  slackReadOf,
  watchLoop,
} from "./src/conversations.js";
import { readGitHubItem, type GitHubItem } from "./src/github.js";
import { bbTokenSource, callSlack, searchArgs } from "./src/gateway.js";
import { parseLink, type ParsedLink } from "./src/links.js";
import { relatedThreads, subthreadLinks } from "./src/related.js";
import { channelName } from "./src/slack-text.js";
import {
  EMPTY_RECORD,
  SCAN_PAGE_SIZE,
  acceptSuggestion,
  addLink,
  itemTag,
  nameConversation,
  namePages,
  relatedTag,
  removeLink,
  scanEvents,
  suggestLink,
  threadTag,
  type LinkRow,
  type SuggestionRow,
  type ThreadRecord,
} from "./src/thread-record.js";

const SCAN_DEBOUNCE_MS = 2_000;
const FIRST_READ_BUDGET_MS = 8_000;
const BACKGROUND_THREADS = 200;
const BACKGROUND_GAP_MS = 50;
const THREAD_PAGE_SIZE = 200;
const HISTORY_MAX_PAGES = 100;
const MAX_ITEMS = 100;
const MAX_RELATED = 20;
const FIND_PROMPTS = {
  slack: "Find Slack conversations related to this thread and add them with `bb context-links`. Use the context-links skill, Slack part.",
  tickets: "Find Linear tickets and GitHub issues related to this thread and add them with `bb context-links`. Use the context-links skill, Tickets part.",
  docs: "Find Notion pages and Figma files related to this thread and add them with `bb context-links`. Use the context-links skill, Documents part.",
};
const readPrompt = (url: string) =>
  `Read this Slack conversation with your read-only Slack tool so the Context Links plugin can show it: ${url}. Do not post, react or reply in Slack.`;
const ACCEPTED_LINKS =
  "Accepted links: https Slack conversations or channels (<workspace>.slack.com/archives/...), Linear issues (linear.app/<workspace>/issue/KEY-123), GitHub pull requests and issues (github.com/<owner>/<repo>/pull/1), Notion pages (notion.so, notion.com or <site>.notion.site, with the page id), Figma files (figma.com/design/<key>/<name>).";

/** `work`'s result, or undefined if it takes longer than `ms`. `work` keeps running either way. */
async function withBudget<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One queue per key: each call waits for the one before it. */
function createLock() {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const next = (tails.get(key) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => undefined);
    tails.set(key, settled);
    void settled.then(() => {
      if (tails.get(key) === settled) tails.delete(key);
    });
    return next;
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export default async function plugin(bb: BbPluginApi) {
  // ---------- per-thread records ----------

  const recordKey = (threadId: string) => `thread:${threadId}`;
  // Every record, so related threads are found without reading storage again.
  const records = new Map<string, ThreadRecord>();
  await Promise.all(
    (await bb.storage.kv.list("thread:")).map(async (key) => {
      const stored = await bb.storage.kv.get<ThreadRecord>(key);
      if (stored) records.set(key.slice("thread:".length), { ...stored, mentions: stored.mentions ?? [] });
    }),
  );
  const loadRecord = (threadId: string): ThreadRecord => records.get(threadId) ?? EMPTY_RECORD;
  const invalidateRelated = () => bb.rpc.experimental_invalidate([relatedTag]);
  const deleted = new Set<string>();
  const saveRecord = async (threadId: string, record: ThreadRecord) => {
    if (deleted.has(threadId)) return;
    const before = loadRecord(threadId);
    await bb.storage.kv.set(recordKey(threadId), record);
    records.set(threadId, record);
    // Every scan moves the cursor; only these three change what is related.
    if (before.links !== record.links || before.removed !== record.removed || before.mentions !== record.mentions) {
      invalidateRelated();
    }
  };

  // One writer per thread: scans, CLI writes, removals and deletion queue behind each other.
  const withThread = createLock();
  // Gateway calls queue apart from writes, so a slow network never blocks a scan.
  const withGateway = createLock();

  const invalidate = (threadId: string) => bb.rpc.experimental_invalidate([threadTag(threadId)]);

  /** Apply a change under the thread's lock; true when the record changed. */
  async function change(threadId: string, apply: (record: ThreadRecord) => ThreadRecord): Promise<boolean> {
    const changed = await withThread(threadId, async () => {
      const record = loadRecord(threadId);
      const next = apply(record);
      if (next === record) return false;
      await saveRecord(threadId, next);
      return true;
    });
    if (changed) invalidate(threadId);
    return changed;
  }

  // ---------- settings ----------

  const settings = bb.settings.define({
    slackConnection: {
      type: "string",
      label: "Slack connection",
      description:
        "Optional. Short name of a Slack server under Settings → MCP connections; separate several with commas. The plugin uses the first one that is on for the thread. Leave empty to let the thread's agent search and read Slack.",
      default: "",
    },
    refreshSeconds: {
      type: "number",
      label: "Refresh the open item every (seconds)",
      description: "GitHub items, and Slack with a connection. Only while on screen. 0 turns it off.",
      default: 60,
    },
  });
  settings.onChange(() => {
    // A new connection name must be tried again, and old errors must not linger.
    liveWarnings.clear();
    bb.rpc.experimental_invalidateAll();
  });
  const connections = async (): Promise<string[]> =>
    (await settings.get()).slackConnection
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "");

  const tokens = bbTokenSource(async () => {
    if (process.env.BB_CLI) return process.env.BB_CLI;
    const status = await bb.sdk.system.experimental_cliCommand().catch(() => null);
    return status?.installedPath ?? "bb";
  });

  // ---------- conversation copies and GitHub items (memory only) ----------

  const copies = new CopyStore();
  /** By `<threadId>|<linkId>`, oldest first. */
  const items = new Map<string, { item: GitHubItem; readAt: number }>();
  /** By `<threadId>|<linkId>`: present once read live; the value is why that read failed. */
  const liveWarnings = new Map<string, string | null>();

  /** By Notion link id, from pages the agent fetched; a fetch often precedes the link's message. */
  const notionTitles = new Map<string, string>();
  function noteTitle(row: Parameters<typeof notionTitleOf>[0]): void {
    const page = notionTitleOf(row);
    if (page) notionTitles.set(page.id, page.title);
  }

  /** Tell the app which rows and open tabs have new text. */
  function copiesChanged(threadId: string, record: ThreadRecord, keys: ReadonlySet<string>): void {
    if (keys.size === 0) return;
    const ids = [...record.links, ...record.suggested].map((row) => row.id).filter((id) => keys.has(copyKey(id) ?? ""));
    for (const id of ids) liveWarnings.delete(`${threadId}|${id}`);
    bb.rpc.experimental_invalidate([threadTag(threadId), ...ids.map((id) => itemTag(`${threadId}|${id}`))]);
  }

  // ---------- capture from messages ----------

  function scan(threadId: string): Promise<ThreadRecord> {
    return withThread(threadId, async () => {
      if (deleted.has(threadId)) return EMPTY_RECORD;
      const record = loadRecord(threadId);
      const read = new Set<string>();
      const names = new Map<string, string>();
      const result = await scanEvents(
        threadId,
        record,
        (afterSeq) =>
          bb.sdk.threads.events.list({
            threadId,
            types: ["client/turn/requested", "item/completed"],
            ...(afterSeq === null ? {} : { afterSeq }),
            limit: SCAN_PAGE_SIZE,
          }),
        Date.now(),
        (row) => {
          noteTitle(row);
          const conversation = slackReadOf(row);
          if (!conversation) return;
          const key = `${conversation.channel}:${conversation.ts}`;
          if (copies.set(threadId, key, conversation.text, row.createdAt ?? Date.now(), "agent")) read.add(key);
          const name = channelName(conversation.text);
          if (name) names.set(key, name);
        },
      );
      if (deleted.has(threadId)) return EMPTY_RECORD;
      const next = namePages(
        [...names].reduce((named, [key, name]) => nameConversation(named, key, name), result.record),
        notionTitles,
      );
      if (next !== record) await saveRecord(threadId, next);
      if (result.added > 0 || next !== result.record) invalidate(threadId);
      copiesChanged(threadId, next, read);
      if (result.more) scheduleScan(threadId, 0);
      return next;
    });
  }

  let disposed = false;
  const disposal = new AbortController();
  const pendingScans = new Map<string, ReturnType<typeof setTimeout>>();
  function scheduleScan(threadId: string, delay = SCAN_DEBOUNCE_MS): void {
    if (disposed || deleted.has(threadId) || pendingScans.has(threadId)) return;
    pendingScans.set(
      threadId,
      setTimeout(() => {
        pendingScans.delete(threadId);
        scan(threadId).catch((error: unknown) => bb.log.warn(`scan of ${threadId} failed: ${errorMessage(error)}`));
      }, delay),
    );
  }
  bb.onDispose(() => {
    disposed = true;
    disposal.abort();
    for (const timer of pendingScans.values()) clearTimeout(timer);
    pendingScans.clear();
  });

  // Events that arrived while the plugin was not loaded are never replayed, so the
  // first read of each thread after a load catches up from its saved cursor.
  const caughtUp = new Set<string>();
  async function ensureScanned(threadId: string, budgetMs = FIRST_READ_BUDGET_MS): Promise<ThreadRecord> {
    if (deleted.has(threadId)) return EMPTY_RECORD;
    if (caughtUp.has(threadId)) return loadRecord(threadId);
    caughtUp.add(threadId);
    const scanned = scan(threadId).catch((error: unknown) => {
      caughtUp.delete(threadId);
      bb.log.warn(`scan of ${threadId} failed: ${errorMessage(error)}`);
      return loadRecord(threadId);
    });
    return (await withBudget(scanned, budgetMs)) ?? loadRecord(threadId);
  }

  // Threads nobody has opened since the load are read once, so they can show up as related.
  async function scanRecentThreads(): Promise<void> {
    const threads = [];
    // The list is ordered by project, so every page is needed to find the newest.
    for (let offset = 0; !disposed; offset += THREAD_PAGE_SIZE) {
      const page = await bb.sdk.threads.list({ archived: false, limit: THREAD_PAGE_SIZE, offset });
      threads.push(...page);
      if (page.length < THREAD_PAGE_SIZE) break;
    }
    for (const { id } of threads.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, BACKGROUND_THREADS)) {
      if (disposed) return;
      // Long enough that one scan ends before the next starts.
      await ensureScanned(id, 10 * 60_000);
      await sleep(BACKGROUND_GAP_MS, disposal.signal);
    }
  }
  const background = setTimeout(() => {
    scanRecentThreads().catch((error: unknown) => bb.log.warn(`background scan failed: ${errorMessage(error)}`));
  }, 0);
  bb.onDispose(() => clearTimeout(background));

  bb.events.on("experimental_thread.events", ({ thread }) => scheduleScan(thread.id));
  bb.events.on("experimental_thread.parentChanged", invalidateRelated);
  bb.events.on("thread.deleted", ({ thread }) => {
    deleted.add(thread.id);
    clearTimeout(pendingScans.get(thread.id));
    pendingScans.delete(thread.id);
    copies.dropThread(thread.id);
    recoveries.delete(thread.id);
    for (const map of [liveWarnings, items]) {
      for (const key of map.keys()) if (key.startsWith(`${thread.id}|`)) map.delete(key);
    }
    void withThread(thread.id, async () => {
      await bb.storage.kv.delete(recordKey(thread.id));
      records.delete(thread.id);
      invalidateRelated();
    }).catch((error: unknown) => bb.log.warn(`could not delete the record of ${thread.id}: ${errorMessage(error)}`));
  });

  // ---------- side tab items ----------

  /** The listed or suggested conversation, issue or pull request with this id, or undefined. */
  async function itemRow(
    threadId: string,
    linkId: string,
    kind?: "slack" | "github",
  ): Promise<LinkRow | SuggestionRow | undefined> {
    const { links, suggested } = await ensureScanned(threadId);
    return [...links, ...suggested].find(
      (row) => row.id === linkId && (kind ? row.kind === kind : row.kind === "slack" || row.kind === "github"),
    );
  }

  /** Read one Slack conversation through the connection; the value is why it failed. */
  async function readSlack(threadId: string, key: string): Promise<string | null> {
    const [channel, ts] = key.split(":");
    try {
      const [result] = await callSlack(tokens, threadId, await connections(), "slack_read_thread", [
        () => ({ channel_id: channel, message_ts: ts }),
      ]);
      const text = resultText(result, "messages");
      if (text === null) return "Slack returned nothing readable.";
      if (deleted.has(threadId)) return null;
      copies.set(threadId, key, text, Date.now(), "connection");
      const name = channelName(text);
      if (name) await change(threadId, (record) => nameConversation(record, key, name));
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  }

  async function readGitHub(threadId: string, row: LinkRow | SuggestionRow): Promise<string | null> {
    const github = parseLink(row.url)?.github;
    if (!github) return "That link cannot be read.";
    try {
      const item = await readGitHubItem(github);
      if (deleted.has(threadId)) return null;
      const watchKey = `${threadId}|${row.id}`;
      items.delete(watchKey);
      items.set(watchKey, { item, readAt: Date.now() });
      for (const key of items.keys()) {
        if (items.size <= MAX_ITEMS) break;
        items.delete(key);
      }
      return null;
    } catch (error) {
      // readGitHubItem only throws fixed sentences.
      return errorMessage(error);
    }
  }

  async function liveRead(threadId: string, row: LinkRow | SuggestionRow): Promise<void> {
    await withGateway(threadId, async () => {
      const key = copyKey(row.id);
      if (row.kind !== "github" && !key) return;
      const warning = key ? await readSlack(threadId, key) : await readGitHub(threadId, row);
      liveWarnings.set(`${threadId}|${row.id}`, warning);
    });
  }

  /** By thread id: the one pass over its history for Slack reads made before this load. */
  const recoveries = new Map<string, Promise<void>>();
  function recoverCopies(threadId: string): Promise<void> {
    const running = recoveries.get(threadId);
    if (running) return running;
    const recovery = (async () => {
      const names = new Map<string, string>();
      let afterSeq: number | undefined;
      for (let page = 0; page < HISTORY_MAX_PAGES && !deleted.has(threadId); page += 1) {
        const rows = await bb.sdk.threads.events.list({
          threadId,
          types: ["item/completed"],
          ...(afterSeq === undefined ? {} : { afterSeq }),
          limit: SCAN_PAGE_SIZE,
        });
        for (const row of rows) {
          noteTitle(row);
          const conversation = slackReadOf(row);
          if (!conversation) continue;
          const key = `${conversation.channel}:${conversation.ts}`;
          copies.set(threadId, key, conversation.text, row.createdAt ?? Date.now(), "agent");
          const name = channelName(conversation.text);
          if (name) names.set(key, name);
        }
        if (rows.length < SCAN_PAGE_SIZE) break;
        afterSeq = rows.at(-1)!.seq;
      }
      await change(threadId, (record) =>
        namePages(
          [...names].reduce((named, [key, name]) => nameConversation(named, key, name), record),
          notionTitles,
        ),
      );
    })().catch((error: unknown) => {
      recoveries.delete(threadId);
      bb.log.warn(`could not reread the history of ${threadId}: ${errorMessage(error)}`);
    });
    recoveries.set(threadId, recovery);
    return recovery;
  }

  function splitKey(watchKey: string): [threadId: string, linkId: string] {
    const at = watchKey.indexOf("|");
    return [watchKey.slice(0, at), watchKey.slice(at + 1)];
  }

  /** Read live once, and again if what was read has since been evicted. */
  async function readOnce(threadId: string, row: LinkRow | SuggestionRow, held: () => unknown): Promise<void> {
    const watchKey = `${threadId}|${row.id}`;
    if (!liveWarnings.has(watchKey) || (!held() && liveWarnings.get(watchKey) === null)) await liveRead(threadId, row);
  }

  async function conversation(watchKey: string) {
    const [threadId, linkId] = splitKey(watchKey);
    const key = copyKey(linkId);
    const row = key ? await itemRow(threadId, linkId, "slack") : undefined;
    if (!key || !row) return { status: "none" as const, canRead: false };
    const connected = (await connections()).length > 0;
    if (connected) await readOnce(threadId, row, () => copies.get(threadId, key));
    else if (!copies.get(threadId, key)) await recoverCopies(threadId);
    const copy = copies.get(threadId, key);
    const warning = liveWarnings.get(watchKey) ?? null;
    if (copy) return { status: "ready" as const, ...copy, warning };
    if (warning) return { status: "error" as const, message: warning };
    return { status: "none" as const, canRead: connected };
  }

  async function githubItem(watchKey: string) {
    const [threadId, linkId] = splitKey(watchKey);
    const row = await itemRow(threadId, linkId, "github");
    if (!row) return { status: "none" as const };
    await readOnce(threadId, row, () => items.get(watchKey));
    const held = items.get(watchKey);
    const warning = liveWarnings.get(watchKey) ?? null;
    if (held) return { status: "ready" as const, ...held, warning };
    return warning ? { status: "error" as const, message: warning } : { status: "none" as const };
  }

  // ---------- related threads ----------

  async function listThreads(filter: { parentThreadId: string } | { threadIds: string[] }) {
    const found = [];
    for (let offset = 0; ; offset += THREAD_PAGE_SIZE) {
      const page = await bb.sdk.threads.list({ ...filter, limit: THREAD_PAGE_SIZE, offset });
      found.push(...page);
      if (page.length < THREAD_PAGE_SIZE) return found;
    }
  }

  const titleOf = (thread: { title: string | null; titleFallback: string | null }) =>
    thread.title ?? thread.titleFallback ?? "Untitled thread";

  async function related(threadId: string) {
    const record = await ensureScanned(threadId);
    // Hidden threads are left out of both lists by default.
    const [self, children] = await Promise.all([
      bb.sdk.threads.get({ threadId }),
      listThreads({ parentThreadId: threadId }),
    ]);
    const exclude = new Set([threadId, ...children.map((child) => child.id)]);
    if (self.parentThreadId) exclude.add(self.parentThreadId);
    const candidates = relatedThreads(record, records, exclude);
    const titles = new Map<string, string>();
    for (let at = 0; at < candidates.length && titles.size < MAX_RELATED; at += THREAD_PAGE_SIZE) {
      const threadIds = candidates.slice(at, at + THREAD_PAGE_SIZE).map((candidate) => candidate.id);
      for (const thread of await listThreads({ threadIds })) titles.set(thread.id, titleOf(thread));
    }
    return {
      threads: candidates
        .flatMap((candidate) => {
          const title = titles.get(candidate.id);
          return title === undefined ? [] : [{ ...candidate, title }];
        })
        .slice(0, MAX_RELATED),
      subthreadLinks: subthreadLinks(
        record,
        children.map((child) => ({ id: child.id, title: titleOf(child) })),
        records,
      ),
    };
  }

  /** Suggest every conversation that mentions a listed ticket or PR; how many are new. */
  async function searchSlack(threadId: string, terms: string[], names: string[]): Promise<number> {
    const results = await withGateway(threadId, () =>
      callSlack(tokens, threadId, names, "slack_search_public_and_private", terms.map(searchArgs)),
    );
    const hits = results.flatMap((result, index) =>
      parseSearchResults(resultText(result, "results") ?? "").flatMap((hit) => {
        const link = parseLink(hit.url);
        return link?.kind === "slack" ? [{ link, channel: hit.channel, term: terms[index]! }] : [];
      }),
    );
    let added = 0;
    await change(threadId, (record) =>
      hits.reduce((next, { link, channel, term }) => {
        const updated = suggestLink(next, link, `Mentions ${term}`, Date.now(), channel);
        if (updated !== next) added += 1;
        return updated;
      }, record),
    );
    return added;
  }

  const send = (threadId: string, text: string) =>
    bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });

  // ---------- RPC ----------

  async function perKey<T>(keys: readonly string[], read: (key: string) => Promise<T>) {
    return Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await read(key)] as const)));
  }

  bb.rpc.register(rpcContract, {
    threadLinks: ({ keys }) =>
      perKey(keys, async (threadId) => {
        const { links, suggested } = await ensureScanned(threadId);
        return { links, suggested };
      }),
    threadBadges: ({ keys }) =>
      perKey(keys, async (threadId) => {
        const { links, suggested } = loadRecord(threadId);
        return { links: links.length, suggested: suggested.length };
      }),
    related: ({ keys }) => perKey(keys, related),
    accept: async ({ threadId, id }) => ({
      accepted: await change(threadId, (record) => acceptSuggestion(record, id, Date.now())),
    }),
    remove: async ({ threadId, id }) => ({ removed: await removeFromThread(threadId, id) }),
    async findRelated({ threadId, what }) {
      const names = what === "slack" ? await connections() : [];
      if (names.length > 0) {
        const { links } = await ensureScanned(threadId);
        const terms = links
          .flatMap((l) => (l.kind === "linear" ? [l.id.split(":")[2]!] : l.kind === "github" ? [l.url] : []))
          .slice(0, 5);
        if (terms.length > 0) {
          return { via: "connection" as const, suggested: await searchSlack(threadId, terms, names) };
        }
      }
      await send(threadId, FIND_PROMPTS[what]);
      return { via: "agent" as const, suggested: 0 };
    },
    conversations: ({ keys }) => perKey(keys, conversation),
    githubItems: ({ keys }) => perKey(keys, githubItem),
    async refreshItem({ threadId, id }) {
      const row = await itemRow(threadId, id);
      if (!row) throw new Error("That link is not on this thread's list.");
      if (row.kind === "github" || (copyKey(id) && (await connections()).length > 0)) {
        await liveRead(threadId, row);
        bb.rpc.experimental_invalidate([itemTag(`${threadId}|${id}`)]);
        return { via: "connection" as const };
      }
      await send(threadId, readPrompt(row.url));
      return { via: "agent" as const };
    },
  });

  // Timed re-reads go through gh or the connection; the agent is never prompted on a timer.
  for (const [method, kind] of [
    ["conversations", "slack"],
    ["githubItems", "github"],
  ] as const) {
    bb.rpc.experimental_whileWatched(method, async (read, signal) => {
      if (!("key" in read)) return;
      const watchKey = read.key;
      const [threadId, linkId] = splitKey(watchKey);
      const key = copyKey(linkId);
      if (kind === "slack" && !key) return;
      const snapshot = () =>
        JSON.stringify([key ? copies.get(threadId, key)?.text : items.get(watchKey)?.item, liveWarnings.get(watchKey)]);
      const readable = async () =>
        kind === "slack" && (await connections()).length === 0 ? undefined : itemRow(threadId, linkId, kind);
      await watchLoop(
        signal,
        async () => ((await readable()) ? refreshDelayMs((await settings.get()).refreshSeconds) : 0),
        sleep,
        async () => {
          const row = await readable();
          if (!row) return false;
          const before = snapshot();
          await liveRead(threadId, row);
          if (snapshot() !== before) bb.rpc.experimental_invalidate([itemTag(watchKey)]);
          return liveWarnings.get(watchKey) === null;
        },
      );
    });
  }

  // ---------- writes from people and agents ----------

  function requireLink(input: string): ParsedLink {
    const link = parseLink(input);
    if (!link) {
      throw new PluginCliError(`unsupported link: ${input}`, { code: "invalid_url", hint: ACCEPTED_LINKS });
    }
    return link;
  }

  async function addToThread(threadId: string, url: string, label?: string): Promise<string> {
    const link = requireLink(url);
    let listed = false;
    await change(threadId, (record) => {
      listed = record.links.some((l) => l.id === link.id);
      return addLink(record, link, "added", Date.now(), label);
    });
    await change(threadId, (record) => namePages(record, notionTitles));
    return `${listed ? "Already listed" : "Added"}: ${link.label}`;
  }

  async function suggestToThread(threadId: string, url: string, reason: string, label?: string): Promise<string> {
    const link = requireLink(url);
    const changed = await change(threadId, (record) => suggestLink(record, link, reason, Date.now(), label));
    await change(threadId, (record) => namePages(record, notionTitles));
    return changed ? `Suggested: ${link.label}` : `Not suggested, already listed, suggested or removed: ${link.label}`;
  }

  /** Accepts a URL or an id; true when something was on the list or among the suggestions. */
  async function removeFromThread(threadId: string, input: string): Promise<boolean> {
    const id = parseLink(input)?.id ?? input;
    let listed = false;
    await change(threadId, (record) => {
      listed = [...record.links, ...record.suggested].some((row) => row.id === id);
      return removeLink(record, id);
    });
    return listed;
  }

  // ---------- CLI ----------

  function requireThread(option: string | undefined, ctxThreadId: string | undefined): string {
    const threadId = option ?? ctxThreadId;
    if (!threadId) {
      throw new PluginCliError("no thread to act on", {
        code: "thread_required",
        hint: "Run this inside a bb thread, or pass --thread <thread-id>.",
      });
    }
    return threadId;
  }

  const thread = { type: "string", description: "Thread id. Defaults to the thread running the command." } as const;
  const label = { type: "string", description: "Short label, up to 120 characters." } as const;
  const url = { name: "url", description: "Slack, Linear, GitHub, Notion or Figma link", required: true } as const;

  bb.cli.register(
    defineCli({
      name: "context-links",
      summary: "This thread's related Slack conversations, tickets, pull requests, Notion pages and Figma files",
      commands: {
        list: cliCommand({
          summary: "List the thread's links and suggestions",
          options: { thread, json: { type: "boolean", description: "Print JSON" } },
          async run(input, ctx) {
            const { links, suggested } = await ensureScanned(requireThread(input.options.thread, ctx.threadId));
            if (input.options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify({ links, suggested }, null, 2)}\n` };
            }
            const lines = [
              ...links.map((l) => `${l.label}\n  ${l.url}`),
              ...suggested.map((s) => `Suggested: ${s.label} (${s.reason})\n  ${s.url}`),
            ];
            return { exitCode: 0, stdout: `${lines.join("\n") || "No links for this thread yet."}\n` };
          },
        }),
        add: cliCommand({
          summary: "Add a link to the thread",
          positionals: [url],
          options: { thread, label },
          async run(input, ctx) {
            const threadId = requireThread(input.options.thread, ctx.threadId);
            const message = await addToThread(threadId, input.positionals.url, input.options.label);
            return { exitCode: 0, stdout: `${message}\n` };
          },
        }),
        suggest: cliCommand({
          summary: "Suggest a link for the user to confirm",
          positionals: [url],
          options: {
            thread,
            label,
            reason: { type: "string", required: true, description: "Why it looks related." },
          },
          async run(input, ctx) {
            const threadId = requireThread(input.options.thread, ctx.threadId);
            const { url: link } = input.positionals;
            const message = await suggestToThread(threadId, link, input.options.reason, input.options.label);
            return { exitCode: 0, stdout: `${message}\n` };
          },
        }),
        remove: cliCommand({
          summary: "Remove a link or suggestion",
          positionals: [{ name: "url-or-id", description: "The link's URL or id", required: true }],
          options: { thread },
          async run(input, ctx) {
            const threadId = requireThread(input.options.thread, ctx.threadId);
            const removed = await removeFromThread(threadId, input.positionals["url-or-id"]);
            return { exitCode: 0, stdout: removed ? "Removed.\n" : "It was not listed; it will stay hidden.\n" };
          },
        }),
      },
    }),
  );

  bb.agents.registerTool({
    name: "context_links_add",
    description:
      "Add a Slack conversation, Linear issue, GitHub pull request or issue, Notion page or Figma file to this thread's Context Links section. Set suggest for an uncertain match, so the user confirms it.",
    presentation: { label: { pending: "Adding related link", completed: "Added related link" } },
    parameters: z.object({
      url: z.string().describe("The https link"),
      label: z.string().optional().describe("Short label. Never a message body."),
      suggest: z.boolean().optional().describe("File as a suggestion instead of adding it"),
      reason: z.string().optional().describe("Why it looks related; required with suggest"),
    }),
    async execute({ url, label, suggest, reason }, { threadId }) {
      const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
      if (!threadId) return fail("No thread to add the link to.");
      if (suggest && !reason?.trim()) return fail("A suggestion needs a reason.");
      try {
        return suggest
          ? await suggestToThread(threadId, url, reason ?? "", label)
          : await addToThread(threadId, url, label);
      } catch (error) {
        return fail(error instanceof PluginCliError ? `${error.message}. ${ACCEPTED_LINKS}` : errorMessage(error));
      }
    },
  });
}
