// Slack conversation text. Copies live in memory only: never write them to kv,
// metadata, files or logs.
import { parseLink } from "./links.js";
import type { EventRow } from "./thread-record.js";

export const MAX_TEXT = 200_000;
const MAX_PER_THREAD = 30;
const MAX_TOTAL = 200;

export type CopyVia = "agent" | "connection";

export interface Copy {
  text: string;
  readAt: number;
  via: CopyVia;
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The markdown in a Slack tool result: a JSON string, a plain string, an object
 * or MCP content blocks. Null when there is none.
 */
export function resultText(
  result: unknown,
  field: "messages" | "results" | "title" | "url",
  depth = 0,
): string | null {
  if (depth > 3) return null;
  if (typeof result === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result);
    } catch {
      return result.trim() === "" ? null : result;
    }
    return typeof parsed === "string" ? parsed : resultText(parsed, field, depth + 1);
  }
  const blocks = Array.isArray(result) ? result : isRecord(result) ? result.content : undefined;
  if (isRecord(result) && typeof result[field] === "string") return result[field];
  if (!Array.isArray(blocks)) return null;
  const parts = blocks.flatMap((block: unknown) => {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return [];
    const text = resultText(block.text, field, depth + 1);
    return text === null ? [] : [text];
  });
  return parts.length > 0 ? parts.join("\n") : null;
}

/** The row's tool call, when it completed and the tool's name ends with `suffix`. */
function completedTool(row: EventRow, suffix: string): Record<string, unknown> | null {
  if (row.type !== "item/completed" || !isRecord(row.data)) return null;
  const { item } = row.data;
  if (!isRecord(item) || item.type !== "toolCall" || item.status !== "completed") return null;
  return typeof item.tool === "string" && item.tool.endsWith(suffix) ? item : null;
}

/** The page a completed `notion-fetch` tool call returned, by link id. Its text is never kept. */
export function notionTitleOf(row: EventRow): { id: string; title: string } | null {
  const item = completedTool(row, "notion-fetch");
  if (!item) return null;
  const link = parseLink(resultText(item.result, "url") ?? "");
  const title = resultText(item.result, "title")?.trim();
  return link?.kind === "notion" && title ? { id: link.id, title } : null;
}

/** The conversation a completed `slack_read_thread` tool call returned, or null. */
export function slackReadOf(row: EventRow): { channel: string; ts: string; text: string } | null {
  const item = completedTool(row, "slack_read_thread");
  if (!item) return null;
  const args = item.arguments;
  if (!isRecord(args) || typeof args.channel_id !== "string" || typeof args.message_ts !== "string") return null;
  const text = resultText(item.result, "messages");
  return text === null ? null : { channel: args.channel_id, ts: args.message_ts, text };
}

/** Permalink and channel name of each search hit. Only the header lines are read, never the message text. */
export function parseSearchResults(markdown: string): { url: string; channel: string }[] {
  return markdown.split(/^### Result \d+ of \d+[ \t]*$/m).flatMap((block) => {
    const header = block.split(/^Text:/m)[0]!;
    const url = /^Permalink:\s*\[[^\]]*\]\((https:\/\/[^\s)]+)\)/m.exec(header)?.[1];
    if (!url) return [];
    const channel = /^Channel:[ \t]*(.*?)[ \t]*(?:\(ID:[^)]*\))?[ \t]*$/m.exec(header)?.[1] ?? "";
    return [{ url, channel }];
  });
}

/** `<channel>:<ts>` of a Slack link id; null for other links and whole-channel links. */
export function copyKey(linkId: string): string | null {
  const [kind, , channel, ts] = linkId.split(":");
  return kind === "slack" && channel && ts && ts !== "channel" ? `${channel}:${ts}` : null;
}

/** Message text shown as markdown must not load remote content. */
export function safeMarkdown(text: string): string {
  return text
    .replace(/!+(?=\[)/g, "")
    .replace(/<(?=\/?(?:img|picture|source|video|audio|iframe|svg|image|object|embed|link|style)\b)/gi, "&lt;");
}

export class CopyStore {
  /** Oldest first. The key is `<threadId> <channel>:<ts>`. */
  private readonly copies = new Map<string, Copy>();

  get(threadId: string, key: string): Copy | undefined {
    return this.copies.get(`${threadId} ${key}`);
  }

  /** Keep a copy unless a newer one is held. True when the text changed. */
  set(threadId: string, key: string, text: string, readAt: number, via: CopyVia): boolean {
    const id = `${threadId} ${key}`;
    const previous = this.copies.get(id);
    if (previous && previous.readAt > readAt) return false;
    const copy = { text: text.slice(0, MAX_TEXT), readAt, via, truncated: text.length > MAX_TEXT };
    this.copies.delete(id);
    this.copies.set(id, copy);
    const own = [...this.copies.keys()].filter((k) => k.startsWith(`${threadId} `));
    for (const k of own.slice(0, -MAX_PER_THREAD)) this.copies.delete(k);
    for (const k of this.copies.keys()) {
      if (this.copies.size <= MAX_TOTAL) break;
      this.copies.delete(k);
    }
    return previous?.text !== copy.text;
  }

  dropThread(threadId: string): void {
    for (const key of this.copies.keys()) if (key.startsWith(`${threadId} `)) this.copies.delete(key);
  }
}

/** The refresh interval in ms; 0 is off, and anything under 15 s counts as 15 s. */
export function refreshDelayMs(seconds: number): number {
  // The cap keeps setTimeout from overflowing into a tight loop.
  return seconds > 0 ? Math.min(Math.max(15, seconds), 86_400) * 1000 : 0;
}

/** Re-read while watched, until turned off or three reads in a row fail. */
export async function watchLoop(
  signal: AbortSignal,
  delayMs: () => Promise<number>,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  read: () => Promise<boolean>,
): Promise<void> {
  let failures = 0;
  while (failures < 3 && !signal.aborted) {
    const delay = await delayMs();
    if (delay === 0) return;
    await sleep(delay, signal);
    if (signal.aborted) return;
    failures = (await read()) ? 0 : failures + 1;
  }
}
