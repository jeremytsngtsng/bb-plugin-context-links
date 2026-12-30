// Which other threads belong with this one. Pure: the server supplies titles and the thread tree.
import type { LinkRow, ThreadRecord } from "./thread-record.js";

const MAX_SUBTHREAD_LINKS = 50;

export interface RelatedThread {
  id: string;
  reason: string;
}

export interface SubthreadLink extends LinkRow {
  threadId: string;
  threadTitle: string;
}

/** A whole channel is too broad to mean two threads are about the same thing. */
const isChannel = (row: LinkRow) => row.kind === "slack" && row.id.endsWith(":channel");

/** Only the same ticket, PR or Slack conversation relates threads; documents are widely shared. */
const relates = (row: LinkRow) => row.kind !== "notion" && row.kind !== "figma" && !isChannel(row);

/**
 * Threads that list something this one lists, most shared first, then the threads
 * it mentions. `exclude` holds the thread itself, its parent and its children.
 */
export function relatedThreads(
  record: ThreadRecord,
  records: ReadonlyMap<string, ThreadRecord>,
  exclude: ReadonlySet<string>,
): RelatedThread[] {
  const own = new Map(record.links.filter(relates).map((row) => [row.id, row.label]));
  const shared = [...records]
    .flatMap(([id, other]) => {
      const labels = exclude.has(id) ? [] : other.links.flatMap((row) => own.get(row.id) ?? []);
      return labels.length > 0 ? [{ id, labels }] : [];
    })
    .sort((a, b) => b.labels.length - a.labels.length)
    .map(({ id, labels }) => ({
      id,
      reason: `Also on ${labels[0]}${labels.length > 1 ? ` and ${labels.length - 1} more` : ""}`,
    }));
  const seen = new Set([...exclude, ...shared.map((thread) => thread.id)]);
  const mentioned = record.mentions.filter((id) => !seen.has(id)).map((id) => ({ id, reason: "Mentioned here" }));
  return [...shared, ...mentioned];
}

/** Links the direct children have and this thread neither lists nor removed. */
export function subthreadLinks(
  record: ThreadRecord,
  children: readonly { id: string; title: string }[],
  records: ReadonlyMap<string, ThreadRecord>,
): SubthreadLink[] {
  const seen = new Set([...record.links.map((row) => row.id), ...record.removed]);
  const found: SubthreadLink[] = [];
  for (const child of children) {
    for (const row of records.get(child.id)?.links ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      found.push({ ...row, threadId: child.id, threadTitle: child.title });
    }
  }
  return found.slice(0, MAX_SUBTHREAD_LINKS);
}
