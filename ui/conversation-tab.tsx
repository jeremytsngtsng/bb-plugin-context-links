import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useTabVisible as useTabVisible,
  Markdown,
  useSettings,
  type ExperimentalThreadActionTabProps,
} from "@get-bb/plugin-sdk/app";
import { safeMarkdown } from "../src/conversations";
import { parseLink, type ParsedLink } from "../src/links";
import { keepBreaks, parseConversation, toMarkdown, type SlackMessage } from "../src/slack-text";
import { SlackIcon } from "./brand-icons";
import { clientContract as contract } from "./client-contract";
import { GitHubView } from "./github-view";
import { ago, Failure, ItemShell, Loading, Message, TEXT_BUTTON, useNow, useOpenUrl, useRefresh } from "./parts";

/** A label the link parser made up, which says less than the channel name. */
const GENERATED_LABEL = /^Slack (conversation|DM|channel)(, |$)/;

/** Params are persisted outside the plugin, so only the URL's own parse is taken on trust. */
function readParams(params: ExperimentalThreadActionTabProps["params"]) {
  if (typeof params !== "object" || params === null || Array.isArray(params)) return null;
  const link = typeof params.url === "string" ? parseLink(params.url) : null;
  if (link?.kind !== "slack" && link?.kind !== "github") return null;
  return {
    link,
    label: typeof params.label === "string" ? params.label : link.label,
    // A subthread's row is read on that subthread; the server checks the link is listed there.
    owner: typeof params.threadId === "string" && params.threadId ? params.threadId : null,
  };
}

export function ItemTab({ threadId, params }: ExperimentalThreadActionTabProps) {
  const target = readParams(params);
  if (!target) {
    return (
      <p className="p-3 text-xs text-muted-foreground">
        Pick a conversation, issue or pull request from Context Links in the Info tab.
      </p>
    );
  }
  const { link, label, owner } = target;
  const View = link.kind === "github" ? GitHubView : Conversation;
  return <View key={`${owner ?? threadId}|${link.id}`} threadId={owner ?? threadId} link={link} label={label} />;
}

function Messages({ messages }: { messages: SlackMessage[] }) {
  const [parent, ...replies] = messages;
  const block = ({ author, time, text, reactions }: SlackMessage, index: number) => (
    <Message key={index} author={author} time={time} markdown={toMarkdown(text)} footer={reactions} />
  );
  return (
    <div className="flex flex-col gap-3">
      {parent ? block(parent, 0) : null}
      {replies.length > 0 ? (
        <p className="border-t border-border pt-2 text-xs text-muted-foreground">
          {replies.length === 1 ? "1 reply" : `${replies.length} replies`}
        </p>
      ) : null}
      {replies.map((reply, index) => block(reply, index + 1))}
    </div>
  );
}

function Conversation({ threadId, link, label }: { threadId: string; link: ParsedLink; label: string }) {
  const key = `${threadId}|${link.id}`;
  // Not watched while hidden, so a connection is only re-read while on screen.
  const visible = useTabVisible();
  const query = useRpcKeyedQuery({ contract, method: "conversations", keys: [key], enabled: visible });
  const refresh = useRefresh(threadId, link.id);
  const connected = Boolean(String(useSettings().values?.slackConnection ?? "").trim());
  const open = useOpenUrl();
  const now = useNow();

  const data = query.data?.[key];
  const ready = data?.status === "ready" ? data : null;
  const parsed = ready ? parseConversation(ready.text) : null;
  const openSlack = (
    <button type="button" className={TEXT_BUTTON} onClick={() => open(link.url)}>
      Open in Slack
    </button>
  );
  const readButton = (text: string) => (
    <button type="button" className={TEXT_BUTTON} disabled={refresh.pending} onClick={refresh.read}>
      {text}
    </button>
  );
  const failure = data?.status === "error" ? data.message : (query.error?.message ?? null);

  return (
    <ItemShell
      icon={<SlackIcon className="size-3.5 shrink-0" />}
      title={GENERATED_LABEL.test(label) ? (parsed?.channel ?? label) : label}
      status={
        ready
          ? ready.via === "agent"
            ? `Read ${ago(ready.readAt, now)} by the agent`
            : `Updated ${ago(ready.readAt, now)}`
          : null
      }
      buttons={
        <>
          {openSlack}
          {readButton(connected ? "Refresh" : "Ask agent to refresh")}
        </>
      }
      note={refresh.note}
      warning={ready?.warning ?? null}
    >
      {ready ? (
        <>
          {parsed ? (
            <Messages messages={parsed.messages} />
          ) : (
            <Markdown content={safeMarkdown(keepBreaks(ready.text))} />
          )}
          {ready.truncated ? (
            <p className="pt-2 text-xs text-muted-foreground">Cut off here. Open in Slack for the rest.</p>
          ) : null}
        </>
      ) : failure ? (
        <Failure text={failure} />
      ) : data?.status === "none" ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-xs text-muted-foreground">This conversation has not been read yet.</p>
          <div className="flex gap-2">
            {readButton(data.canRead ? "Read it" : "Ask agent to read it")}
            {openSlack}
          </div>
        </div>
      ) : (
        <Loading />
      )}
    </ItemShell>
  );
}
