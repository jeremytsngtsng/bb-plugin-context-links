import {
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useAppPanel as useAppPanel,
  experimental_useRpcMutation as useRpcMutation,
  Markdown,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useState, type ReactNode } from "react";
import { copyKey } from "../src/conversations";
import { parseLink, type LinkKind } from "../src/links";
import type { LinkSource, ThreadLinks } from "../src/thread-record";
import type { SubthreadLink } from "../src/related";
import { FigmaIcon, GitHubIcon, LinearIcon, NotionIcon, SlackIcon } from "./brand-icons";
import { clientContract as contract, type Related } from "./client-contract";
import type { LinkActions } from "./data";

export const SECTION_LABEL = "Context Links";

export const ITEM_TAB = {
  id: "item",
  context: { kind: "thread" },
  availability: "action",
} as const;

type ViewRow = ThreadLinks["links"][number] | ThreadLinks["suggested"][number] | SubthreadLink;

const BRAND = { slack: SlackIcon, linear: LinearIcon, github: GitHubIcon, notion: NotionIcon, figma: FigmaIcon };

const HOW: Record<LinkSource, string> = {
  captured: "Seen in this thread",
  added: "Added",
  found: "Found by search",
};

const FOCUS = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";
const ICON_BUTTON = `flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground ${FOCUS}`;
export const TEXT_BUTTON = `shrink-0 rounded px-1 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground ${FOCUS}`;

/** `card` rows serve the context card and the banner; `info` rows the Info tab. */
export type Variant = "card" | "info";

function kindName(row: ViewRow): string {
  switch (row.kind) {
    case "slack":
      return "Slack";
    case "linear":
      return "Linear issue";
    case "github":
      return parseLink(row.url)?.github?.isPr ? "GitHub pull request" : "GitHub issue";
    case "notion":
      return "Notion page";
    case "figma":
      return "Figma file";
  }
}

export function useOpenUrl(): (url: string) => void {
  const navigate = useBbNavigate();
  return (url) => {
    if (!navigate.openUrl(url)) window.open(url, "_blank", "noopener,noreferrer");
  };
}

interface LineProps {
  variant: Variant;
  leading: ReactNode;
  leadingLabel: string;
  label: string;
  title: string;
  /** A second line under the row. */
  reason?: string;
  /** A listed row's remove button. */
  action?: ReactNode;
  /** A suggestion's Add and Dismiss buttons. */
  choices?: ReactNode;
  onOpen: () => void;
}

function Line({ variant, leading, leadingLabel, label, title, reason, action, choices, onOpen }: LineProps) {
  const name = <span className="min-w-0 truncate">{label}</span>;
  // Host rows are one line high, so a reason sits under its row.
  const second = reason ? (
    <p className="truncate pl-7 text-xs text-muted-foreground" title={reason}>
      {reason}
    </p>
  ) : null;

  if (variant === "info") {
    return (
      <>
        <InfoListRow
          leading={leading}
          leadingLabel={leadingLabel}
          name={name}
          title={title}
          trailing={choices ?? action}
          onSelect={onOpen}
        />
        {second ? <li className="list-none">{second}</li> : null}
      </>
    );
  }
  // The card row draws `trailing` inside its own button, so a suggestion's
  // buttons sit beside the row. A link's remove button is the row's `action`.
  return (
    <li className="list-none">
      <div className="flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1">
          <ThreadContextCardRow leading={leading} label={name} title={title} action={action} onClick={onOpen} />
        </div>
        {choices}
      </div>
      {second}
    </li>
  );
}

function Row({ variant, row, actions }: { variant: Variant; row: ViewRow; actions: LinkActions }) {
  const openUrl = useOpenUrl();
  const panel = useAppPanel();
  const child = "threadId" in row ? row : null;
  const suggested = "reason" in row ? row : null;
  const open = () => {
    const threadId = child?.threadId ?? actions.threadId;
    const opened =
      (row.kind === "github" || copyKey(row.id) !== null) &&
      panel.openTab({
        tab: ITEM_TAB,
        key: child ? `${threadId}|${row.id}` : row.id,
        title: row.label,
        params: { threadId, linkId: row.id, url: row.url, label: row.label },
      });
    if (!opened) openUrl(row.url);
  };
  const Brand = BRAND[row.kind];
  const how = "reason" in row ? row.reason : HOW[row.source];
  return (
    <Line
      variant={variant}
      leading={<Brand className="size-3.5 shrink-0" />}
      leadingLabel={kindName(row)}
      label={row.label}
      title={[row.label, row.url, how, ...(child ? [`From ${child.threadTitle}`] : [])].join("\n")}
      reason={suggested?.reason}
      choices={
        suggested ? (
          // `relative z-10` lifts the buttons above the Info row's full-row click area.
          <span className="relative z-10 flex shrink-0 gap-1">
            <button type="button" className={TEXT_BUTTON} onClick={() => actions.accept(row.id)}>
              Add
            </button>
            <button type="button" className={TEXT_BUTTON} onClick={() => actions.remove(row.id)}>
              Dismiss
            </button>
          </span>
        ) : undefined
      }
      action={
        suggested || child ? undefined : (
          <button
            type="button"
            className={`relative z-10 ${ICON_BUTTON}`}
            title="Remove from this list"
            aria-label={`Remove ${row.label} from this list`}
            onClick={() => actions.remove(row.id)}
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </button>
        )
      }
      onOpen={open}
    />
  );
}

function ThreadRow({ variant, thread }: { variant: Variant; thread: Related["threads"][number] }) {
  const navigate = useBbNavigate();
  return (
    <Line
      variant={variant}
      leading={<Icon name="MessageSquare" className="size-3.5 shrink-0" aria-hidden />}
      leadingLabel="Thread"
      label={thread.title}
      title={`${thread.title}\n${thread.reason}`}
      reason={thread.reason}
      onOpen={() => navigate.toThread(thread.id)}
    />
  );
}

const SEARCH = { slack: "Find Slack conversations", tickets: "Find related tickets", docs: "Find related documents" };

interface LinkListProps {
  variant: Variant;
  data: ThreadLinks;
  related: Related | undefined;
  actions: LinkActions;
}

export function LinkList({ variant, data, related, actions }: LinkListProps) {
  const ofKind = (kind: LinkKind) => data.links.filter((row) => row.kind === kind);
  const rowList = (rows: ViewRow[]) => (
    <InfoList
      items={rows}
      getKey={(row) => row.id}
      renderItem={(row) => <Row variant={variant} row={row} actions={actions} />}
    />
  );
  const group = (heading: string, search: keyof typeof SEARCH | null, count: number, list: ReactNode) =>
    search || count > 0 ? (
      <div>
        <div className="flex items-center justify-between gap-1 px-1 py-0.5">
          <p className="text-2xs text-muted-foreground">{heading}</p>
          {search ? (
            <button
              type="button"
              className={ICON_BUTTON}
              title={SEARCH[search]}
              aria-label={SEARCH[search]}
              disabled={actions.finding}
              onClick={() => actions.findRelated(search)}
            >
              <Icon name="Search" className="size-3" aria-hidden />
            </button>
          ) : null}
        </div>
        {count > 0 ? list : null}
      </div>
    ) : null;
  const conversations = ofKind("slack");
  const tickets = [...ofKind("linear"), ...ofKind("github")];
  const documents = [...ofKind("notion"), ...ofKind("figma")];
  const threads = related?.threads ?? [];
  const fromSubthreads = related?.subthreadLinks ?? [];
  return (
    <>
      {group("Conversations", "slack", conversations.length, rowList(conversations))}
      {group("Tickets and PRs", "tickets", tickets.length, rowList(tickets))}
      {group("Documents and designs", "docs", documents.length, rowList(documents))}
      {group("Suggested", null, data.suggested.length, rowList(data.suggested))}
      {group(
        "Threads",
        null,
        threads.length,
        <InfoList
          items={threads}
          getKey={(thread) => thread.id}
          renderItem={(thread) => <ThreadRow variant={variant} thread={thread} />}
        />,
      )}
      {group("From subthreads", null, fromSubthreads.length, rowList(fromSubthreads))}
      {actions.note ? (
        <p role="status" className="px-1 py-1 text-xs text-muted-foreground">
          {actions.note}
        </p>
      ) : null}
      {actions.error ? (
        <p role="alert" className="truncate px-1 py-1 text-xs text-destructive-text" title={actions.error}>
          {actions.error}
        </p>
      ) : null}
    </>
  );
}

// ---------- side tab ----------

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const clock = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function ago(time: number, now: number): string {
  const minutes = Math.round((time - now) / 60_000);
  if (Math.abs(minutes) < 60) return relative.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  return Math.abs(hours) < 24 ? relative.format(hours, "hour") : relative.format(Math.round(hours / 24), "day");
}

/** The current time, moving every half minute. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A read of the open item on demand, and the line that reports it. */
export function useRefresh(threadId: string, id: string) {
  const refresh = useRpcMutation({ contract, method: "refreshItem" });
  const [note, setNote] = useState<string | null>(null);
  const read = () => {
    setNote(null);
    refresh
      .mutate({ threadId, id })
      .then(({ via }) => setNote(via === "agent" ? "Asked the agent to read it." : null))
      .catch((cause: unknown) => setNote(cause instanceof Error ? cause.message : String(cause)));
  };
  return { read, note, pending: refresh.isPending };
}

interface ItemShellProps {
  icon: ReactNode;
  title: string;
  /** When the shown text was read. */
  status: string | null;
  buttons: ReactNode;
  note: string | null;
  warning: string | null;
  children: ReactNode;
}

export function ItemShell({ icon, title, status, buttons, note, warning, children }: ItemShellProps) {
  return (
    <div className="flex h-full min-h-0 flex-col text-sm">
      <header className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 border-b border-border px-3 py-2">
        {icon}
        <span className="truncate font-medium" title={title}>
          {title}
        </span>
        <div className="col-start-2 -ml-1 flex flex-wrap items-center gap-x-2 gap-y-1 whitespace-nowrap">
          {status ? <span className="px-1 text-xs text-muted-foreground">{status}</span> : null}
          {buttons}
        </div>
      </header>
      {note ? (
        <p role="status" className="px-3 pt-2 text-xs text-muted-foreground">
          {note}
        </p>
      ) : null}
      {warning ? (
        <p role="alert" className="px-3 pt-2 text-xs text-destructive-text">
          {warning} Showing the last copy.
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2 break-words">{children}</div>
    </div>
  );
}

export function Failure({ text }: { text: string }) {
  return (
    <p role="alert" className="text-xs text-destructive-text">
      <Icon name="X" className="mr-1 inline size-3.5" aria-hidden />
      {text}
    </p>
  );
}

export function Loading() {
  return (
    <p role="status" className="text-xs text-muted-foreground">
      Loading…
    </p>
  );
}

interface MessageProps {
  author: string;
  time: string | null;
  /** A review's verdict. */
  verdict?: ReactNode;
  /** Already safe to render. */
  markdown: string;
  footer?: string | null;
}

/** One Slack message, or one GitHub comment or review. */
export function Message({ author, time, verdict, markdown, footer }: MessageProps) {
  const date = time ? new Date(time) : null;
  return (
    <article className="flex flex-col gap-0.5">
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="font-medium">{author}</span>
        {date && !Number.isNaN(date.getTime()) ? (
          <span className="text-xs text-muted-foreground">{clock.format(date)}</span>
        ) : null}
        {verdict}
      </p>
      {markdown ? <Markdown content={markdown} /> : null}
      {footer ? <p className="text-xs text-muted-foreground">{footer}</p> : null}
    </article>
  );
}
