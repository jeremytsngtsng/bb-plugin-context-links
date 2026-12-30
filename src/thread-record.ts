import { cleanLabel, extractLinks, extractMentions, parseLink, type LinkKind, type ParsedLink } from "./links.js";
import { copyKey } from "./conversations.js";

export type LinkSource = "captured" | "added" | "found";

export interface LinkRow {
  id: string;
  kind: LinkKind;
  url: string;
  label: string;
  source: LinkSource;
  /** Epoch ms when the link joined the list. */
  addedAt: number;
}

export interface SuggestionRow {
  id: string;
  kind: LinkKind;
  url: string;
  label: string;
  reason: string;
  addedAt: number;
}

export interface ThreadLinks {
  links: LinkRow[];
  suggested: SuggestionRow[];
}

/** What the plugin keeps per thread, in `bb.storage.kv` under `thread:<id>`. */
export interface ThreadRecord extends ThreadLinks {
  /** The last event sequence scanned; null before the first scan. */
  cursor: number | null;
  /** Ids a person removed; capture and suggestions never bring them back. */
  removed: string[];
  /** Threads mentioned in messages, oldest first. */
  mentions: string[];
}

export const EMPTY_RECORD: ThreadRecord = { cursor: null, links: [], suggested: [], removed: [], mentions: [] };

export const relatedTag = "related";
export const threadTag = (threadId: string) => `thread:${threadId}`;
/** `key` is `<threadId>|<linkId>`. */
export const itemTag = (key: string) => `item:${key}`;

const MAX_LINKS = 100;
const MAX_SUGGESTED = 30;
const MAX_REMOVED = 300;
const MAX_MENTIONS = 100;

export function addLink(
  record: ThreadRecord,
  link: ParsedLink,
  source: "captured" | "added",
  now: number,
  label?: string,
): ThreadRecord {
  const suggestion = record.suggested.find((s) => s.id === link.id);
  // A captured mention of a suggested link must not skip the person's confirmation.
  if (source === "captured" && (suggestion || record.removed.includes(link.id))) return record;
  const explicit = cleanLabel(label ?? "");
  const existing = record.links.find((l) => l.id === link.id);
  if (existing) {
    if (explicit === "" || explicit === existing.label) return record;
    return { ...record, links: record.links.map((l) => (l === existing ? { ...l, label: explicit } : l)) };
  }
  const row: LinkRow = {
    id: link.id,
    kind: link.kind,
    url: link.url,
    label: explicit || suggestion?.label || link.label,
    source,
    addedAt: now,
  };
  return {
    ...record,
    links: [...record.links, row].slice(-MAX_LINKS),
    suggested: record.suggested.filter((s) => s.id !== link.id),
    removed: record.removed.filter((id) => id !== link.id),
  };
}

export function suggestLink(
  record: ThreadRecord,
  link: ParsedLink,
  reason: string,
  now: number,
  label?: string,
): ThreadRecord {
  const known =
    record.links.some((l) => l.id === link.id) ||
    record.suggested.some((s) => s.id === link.id) ||
    record.removed.includes(link.id);
  if (known) return record;
  const row: SuggestionRow = {
    id: link.id,
    kind: link.kind,
    url: link.url,
    label: cleanLabel(label ?? "") || link.label,
    reason: cleanLabel(reason),
    addedAt: now,
  };
  return { ...record, suggested: [...record.suggested, row].slice(-MAX_SUGGESTED) };
}

export function acceptSuggestion(record: ThreadRecord, id: string, now: number): ThreadRecord {
  const suggestion = record.suggested.find((s) => s.id === id);
  if (!suggestion) return record;
  const { kind, url, label } = suggestion;
  const row: LinkRow = { id, kind, url, label, source: "found", addedAt: now };
  return {
    ...record,
    links: [...record.links, row].slice(-MAX_LINKS),
    suggested: record.suggested.filter((s) => s.id !== id),
  };
}

/** Rename rows that still carry their generated label; a label someone gave stays. */
function renameGenerated(
  record: ThreadRecord,
  nameOf: (row: LinkRow | SuggestionRow) => string | undefined,
): ThreadRecord {
  let changed = false;
  const rename = <Row extends LinkRow | SuggestionRow>(row: Row): Row => {
    const name = nameOf(row);
    if (!name || row.label !== parseLink(row.url)?.label) return row;
    const label = cleanLabel(name);
    if (label === "" || label === row.label) return row;
    changed = true;
    return { ...row, label };
  };
  const links = record.links.map(rename);
  const suggested = record.suggested.map(rename);
  return changed ? { ...record, links, suggested } : record;
}

/** Put the channel's name on one conversation's rows, keeping their time. */
export function nameConversation(record: ThreadRecord, key: string, channel: string): ThreadRecord {
  return renameGenerated(record, (row) =>
    copyKey(row.id) === key ? `${channel}${row.label.slice(row.label.lastIndexOf(", "))}` : undefined,
  );
}

/** Put fetched page titles on Notion rows; `titles` is keyed by link id. */
export function namePages(record: ThreadRecord, titles: ReadonlyMap<string, string>): ThreadRecord {
  return renameGenerated(record, (row) => titles.get(row.id));
}

export function removeLink(record: ThreadRecord, id: string): ThreadRecord {
  return {
    ...record,
    links: record.links.filter((l) => l.id !== id),
    suggested: record.suggested.filter((s) => s.id !== id),
    removed: record.removed.includes(id) ? record.removed : [...record.removed, id].slice(-MAX_REMOVED),
  };
}

/** A thread event row as `bb.sdk.threads.events.list` returns it, narrowed to what the scan reads. */
export interface EventRow {
  seq: number;
  type: string;
  data?: unknown;
  /** Epoch ms. */
  createdAt?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Message text of a user turn or an agent reply. Tool and command output is never read. */
function messageTexts(row: EventRow): string[] {
  const { data } = row;
  if (!isRecord(data)) return [];
  if (row.type === "client/turn/requested") {
    if (data.initiator !== "user" || !Array.isArray(data.input)) return [];
    return data.input.flatMap((entry: unknown) =>
      isRecord(entry) && entry.type === "text" && typeof entry.text === "string" ? [entry.text] : [],
    );
  }
  if (row.type === "item/completed") {
    const { item } = data;
    if (isRecord(item) && item.type === "agentMessage" && typeof item.text === "string") return [item.text];
  }
  return [];
}

export const SCAN_PAGE_SIZE = 100;
/** Pages read per scan call; a longer backlog resumes from the saved cursor next time. */
const SCAN_MAX_PAGES = 40;

export interface ScanResult {
  record: ThreadRecord;
  /** True when the page budget ran out before the end of the history. */
  more: boolean;
  /** How many links the scan added. */
  added: number;
}

/** Capture links from messages after the record's cursor. Never rescans what it has read. */
export async function scanEvents(
  threadId: string,
  record: ThreadRecord,
  listPage: (afterSeq: number | null) => Promise<readonly EventRow[]>,
  now: number,
  onRow?: (row: EventRow) => void,
): Promise<ScanResult> {
  let next = record;
  let added = 0;
  for (let page = 0; page < SCAN_MAX_PAGES; page += 1) {
    const rows = await listPage(next.cursor);
    for (const row of rows) {
      onRow?.(row);
      const texts = messageTexts(row);
      const mentioned = texts
        .flatMap(extractMentions)
        .filter((id) => id !== threadId && !next.mentions.includes(id));
      if (mentioned.length > 0) {
        next = { ...next, mentions: [...next.mentions, ...new Set(mentioned)].slice(-MAX_MENTIONS) };
      }
      for (const link of texts.flatMap(extractLinks)) {
        const updated = addLink(next, link, "captured", now);
        if (updated !== next) added += 1;
        next = updated;
      }
      if (next.cursor === null || row.seq > next.cursor) next = { ...next, cursor: row.seq };
    }
    if (rows.length < SCAN_PAGE_SIZE) {
      // An empty history still counts as scanned.
      if (next.cursor === null) next = { ...next, cursor: 0 };
      return { record: next, more: false, added };
    }
  }
  return { record: next, more: true, added };
}
