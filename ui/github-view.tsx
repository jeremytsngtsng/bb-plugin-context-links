import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useTabVisible as useTabVisible,
  Markdown,
} from "@get-bb/plugin-sdk/app";
import type { ReactNode } from "react";
import { safeMarkdown } from "../src/conversations";
import type { GitHubItem } from "../src/github";
import type { ParsedLink } from "../src/links";
import { imagesAsAlt } from "../src/slack-text";
import { GitHubIcon } from "./brand-icons";
import { clientContract as contract } from "./client-contract";
import { ago, Failure, ItemShell, Loading, Message, TEXT_BUTTON, useNow, useOpenUrl, useRefresh } from "./parts";

const render = (markdown: string) => safeMarkdown(imagesAsAlt(markdown));

const STATE ={ open: "Open", draft: "Draft", merged: "Merged", closed: "Closed" };
const DECISION: Record<string, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Review required",
};

/** Changes requested stands out; other verdicts stay muted. */
function Verdict({ text }: { text: string }) {
  const tone = text === "Changes requested" ? "text-destructive-text" : "text-muted-foreground";
  return <span className={`text-xs ${tone}`}>{text}</span>;
}

function Meta({ item }: { item: GitHubItem }) {
  const { passed, failed, pending } = item.checks;
  const checks: ReactNode[] = [
    passed > 0 ? <span key="passed">{passed} passed</span> : null,
    failed > 0 ? (
      <span key="failed" className="text-destructive-text">
        {failed} failed
      </span>
    ) : null,
    pending > 0 ? <span key="pending">{pending} pending</span> : null,
  ].filter((part) => part !== null);
  return (
    <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
      <span>{STATE[item.state]}</span>
      <span>{item.author}</span>
      {item.base && item.head ? (
        <span>
          {item.base} ← {item.head}
        </span>
      ) : null}
      {item.additions !== null && item.deletions !== null ? (
        <span className="tabular-nums">
          +{item.additions} -{item.deletions}
        </span>
      ) : null}
      {item.changedFiles !== null ? <span>{item.changedFiles === 1 ? "1 file" : `${item.changedFiles} files`}</span> : null}
      {item.reviewDecision ? <Verdict text={DECISION[item.reviewDecision] ?? item.reviewDecision} /> : null}
      {checks.length > 0 ? <span>{checks.flatMap((part, index) => (index === 0 ? [part] : [" · ", part]))}</span> : null}
    </p>
  );
}

function Item({ item }: { item: GitHubItem }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <p className="font-medium">
          {item.title} <span className="text-muted-foreground">#{item.number}</span>
        </p>
        <Meta item={item} />
        {item.labels.length > 0 ? <p className="text-xs text-muted-foreground">{item.labels.join(", ")}</p> : null}
      </div>
      {item.body ? <Markdown content={render(item.body)} /> : null}
      {item.comments.length > 0 ? (
        <div className="flex flex-col gap-3 border-t border-border pt-2">
          {item.comments.map((comment, index) => (
            <Message
              key={index}
              author={comment.author}
              time={comment.time}
              verdict={comment.review ? <Verdict text={comment.review} /> : null}
              markdown={render(comment.body)}
            />
          ))}
        </div>
      ) : null}
      {item.truncated ? <p className="text-xs text-muted-foreground">Cut off here. Open in GitHub for the rest.</p> : null}
    </div>
  );
}

export function GitHubView({ threadId, link, label }: { threadId: string; link: ParsedLink; label: string }) {
  const key = `${threadId}|${link.id}`;
  // Not watched while hidden, so it is only re-read while on screen.
  const visible = useTabVisible();
  const query = useRpcKeyedQuery({ contract, method: "githubItems", keys: [key], enabled: visible });
  const refresh = useRefresh(threadId, link.id);
  const open = useOpenUrl();
  const now = useNow();

  const data = query.data?.[key];
  const ready = data?.status === "ready" ? data : null;
  const failure = data?.status === "error" ? data.message : (query.error?.message ?? null);

  return (
    <ItemShell
      icon={<GitHubIcon className="size-3.5 shrink-0" />}
      title={label}
      status={ready ? `Updated ${ago(ready.readAt, now)}` : null}
      buttons={
        <>
          <button type="button" className={TEXT_BUTTON} onClick={() => open(link.url)}>
            Open in GitHub
          </button>
          <button type="button" className={TEXT_BUTTON} disabled={refresh.pending} onClick={refresh.read}>
            Refresh
          </button>
        </>
      }
      note={refresh.note}
      warning={ready?.warning ?? null}
    >
      {ready ? (
        <Item item={ready.item} />
      ) : failure ? (
        <Failure text={failure} />
      ) : data?.status === "none" ? (
        <p className="text-xs text-muted-foreground">That link is not on this thread's list.</p>
      ) : (
        <Loading />
      )}
    </ItemShell>
  );
}
