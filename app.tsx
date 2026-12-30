import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_InfoSection as InfoSection,
  experimental_THREAD_INFO_SECTION_GROUPS as SECTION_GROUPS,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadInfoProps,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import { parseLink } from "./src/links";
import type { ThreadLinks } from "./src/thread-record";
import { GitHubIcon, LinearIcon, SlackIcon } from "./ui/brand-icons";
import { clientContract as contract, type BadgeCounts, type Related } from "./ui/client-contract";
import { ItemTab } from "./ui/conversation-tab";
import { rowCount, useLinkActions, useRelated, useThreadLinks } from "./ui/data";
import { ITEM_TAB, LinkList, SECTION_LABEL, type Variant } from "./ui/parts";

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function useSection(threadId: string) {
  const data = useThreadLinks(threadId);
  const related = useRelated(threadId);
  return { data, related, count: data ? rowCount(data, related) : 0 };
}

function Section({ variant, threadId }: { variant: Variant; threadId: string }) {
  const { data, related, count } = useSection(threadId);
  const actions = useLinkActions(threadId);
  // The Info tab always offers search; elsewhere an empty section takes no room.
  if (!data || (variant === "card" && count === 0)) return null;
  return (
    <InfoSection label={SECTION_LABEL} count={count > 0 ? count : undefined}>
      {count === 0 ? <p className="px-1 py-0.5 text-xs text-muted-foreground">No related links yet.</p> : null}
      <LinkList variant={variant} data={data} related={related} actions={actions} />
    </InfoSection>
  );
}

function CardSection({ threadId }: ExperimentalThreadContextCardProps) {
  return <Section variant="card" threadId={threadId} />;
}

function InfoTabSection({ threadId }: ExperimentalThreadInfoProps) {
  return <Section variant="info" threadId={threadId} />;
}

// ---------- banner: narrow panes and threads shown in a panel ----------

function summarize({ links, suggested }: ThreadLinks, related: Related | undefined): string {
  const threads = related?.threads.length ?? 0;
  const fromSubthreads = related?.subthreadLinks.length ?? 0;
  return [
    links.length > 0 ? plural(links.length, "link") : null,
    suggested.length > 0 ? `${suggested.length} suggested` : null,
    threads > 0 ? plural(threads, "thread") : null,
    fromSubthreads > 0 ? `${fromSubthreads} from subthreads` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

function useBannerVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  return useSection(threadId).count > 0;
}

function BannerSummary({ threadId, isExpanded, onToggle, toggleRef }: ExperimentalThreadContextSegmentProps) {
  const { data, related, count } = useSection(threadId);
  if (!data || count === 0) return null;
  return (
    <button
      ref={toggleRef}
      type="button"
      aria-expanded={isExpanded}
      onClick={onToggle}
      className="flex min-w-0 items-center gap-1.5 rounded px-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <Icon name="Link" className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{summarize(data, related)}</span>
    </button>
  );
}

function BannerDetails({ threadId, isExpanded, onToggle, collapseRef }: ExperimentalThreadContextSegmentProps) {
  const { data, related, count } = useSection(threadId);
  const actions = useLinkActions(threadId);
  if (!isExpanded || !data || count === 0) return null;
  return (
    <div className="flex flex-col gap-0.5 px-1 pb-1 text-xs">
      <LinkList variant="card" data={data} related={related} actions={actions} />
      <button
        ref={collapseRef}
        type="button"
        onClick={onToggle}
        className="self-start rounded px-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        Hide links
      </button>
    </div>
  );
}

// ---------- sidebar badge ----------

type RowData = Record<string, BadgeCounts> | undefined;

function useRowData({ threads }: ExperimentalThreadRowMetadataDataInput): RowData {
  const keys = threads.map((thread) => thread.id);
  return useRpcKeyedQuery({ contract, method: "threadBadges", keys, enabled: keys.length > 0 }).data;
}

function RowBadge({ thread, data }: ExperimentalThreadRowMetadataProps<RowData>) {
  const count = data?.[thread.id]?.links ?? 0;
  if (count === 0) return null;
  return (
    <span
      className="inline-flex items-center gap-0.5 text-2xs tabular-nums text-muted-foreground"
      title={plural(count, "related link")}
    >
      <Icon name="Link" className="size-3" aria-hidden />
      {count}
    </span>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: "context-links-slack", component: SlackIcon });
  app.experimental_icons.register({ name: "context-links-linear", component: LinearIcon });
  app.experimental_icons.register({ name: "context-links-github", component: GitHubIcon });
  app.slots.experimental_tab({
    ...ITEM_TAB,
    title: SECTION_LABEL,
    icon: "Link",
    layout: "flush",
    usePresentation({ params }) {
      const url = typeof params === "object" && params !== null && !Array.isArray(params) ? params.url : null;
      const kind = typeof url === "string" ? parseLink(url)?.kind : undefined;
      return kind === "slack" || kind === "github" ? { icon: `context-links-${kind}` } : {};
    },
    // No useVisible: bb 0.52 refuses openTab for a tab whose launcher is hidden.
    component: ItemTab,
  });
  app.slots.experimental_threadContextItem({
    id: "context-links",
    title: SECTION_LABEL,
    group: SECTION_GROUPS.related,
    order: 35,
    banner: { summary: BannerSummary, details: BannerDetails, useVisible: useBannerVisible },
    card: { section: CardSection },
  });
  app.slots.experimental_threadInfoSection({
    id: "context-links",
    group: SECTION_GROUPS.related,
    order: 45,
    component: InfoTabSection,
  });
  app.slots.experimental_threadRowMetadata<RowData>({
    id: "context-links",
    order: 30,
    useData: useRowData,
    component: RowBadge,
  });
});
