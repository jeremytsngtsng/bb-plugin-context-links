// Turns the text a Slack tool returned into messages and markdown. Pure.
import { safeMarkdown } from "./conversations.js";

export interface SlackMessage {
  author: string;
  /** ISO 8601; null when the text carries no time. */
  time: string | null;
  text: string;
  reactions: string | null;
}

export interface SlackConversation {
  channel: string | null;
  /** The parent message, then the replies. */
  messages: SlackMessage[];
}

const HEADER = /^Channel:\s*(.*?)\s*(?:\((?:ID:\s*)?[A-Z0-9]+\))?\s*$/i;
const PARENT = /^===\s*thread parent message\s*===$/i;
const REPLIES = /^===\s*thread replies\b.*===$/i;
const REPLY = /^---\s*reply \d+ of \d+\s*---$/i;
const COMPACT = /^thread:\s*(.*?)\s*\[(.*)\]\s*$/i;
const NO_MESSAGES = /^no thread mes/i;
/** `> Name <mail@host>:`, with or without a one-line body. */
const SPEAKER = /^> (?!>)(.{1,120}?):(?: (.*))?$/;

/** A sender without the email address and user id. */
function authorName(from: string): string {
  return from
    .replace(/\s*\((?:ID:\s*)?[UWB][A-Z0-9]+\)\s*$/, "")
    .replace(/\s*<[^<>]*>\s*$/, "")
    .trim();
}

/** The channel's display name from the first line, or null when there is none to show. */
export function channelName(raw: string): string | null {
  const name = HEADER.exec(raw.trimStart().split("\n", 1)[0]!.trim())?.[1] ?? "";
  if (name === "" || /^[CDGUW][A-Z0-9]{6,}$/.test(name)) return null;
  if (name.startsWith("mpdm-")) return "Group DM";
  return /^[a-z0-9_-]+$/.test(name) ? `#${name}` : name;
}

interface Draft {
  author: string;
  time: string | null;
  lines: string[];
}

function message({ author, time, lines }: Draft): SlackMessage {
  const body = [...lines];
  let reactions: string | null = null;
  // Thread and reaction metadata closes a body in the long format.
  for (let last = body.at(-1); last !== undefined; last = body.at(-1)) {
    const found = /^Reactions:\s*(.+)$/.exec(last)?.[1];
    if (found) reactions = found;
    else if (!/^Thread: \d+ repl(y|ies)\b/.test(last)) break;
    body.pop();
  }
  return { author, time, text: body.join("\n").trim(), reactions };
}

function parseLong(lines: string[]): SlackMessage[] | null {
  const drafts: Draft[] = [];
  let current: Draft | null = null;
  for (const line of lines) {
    const bare = line.trim();
    if (PARENT.test(bare) ? drafts.length === 0 : REPLY.test(bare)) {
      current = { author: "", time: null, lines: [] };
      drafts.push(current);
    } else if (REPLIES.test(bare)) current = null;
    else if (current && line.startsWith(">")) current.lines.push(line.replace(/^> ?/, ""));
    else if (bare === "" || NO_MESSAGES.test(bare)) continue;
    else if (current && current.lines.length === 0 && line.startsWith("From:")) current.author = authorName(line.slice(5).trim());
    else if (current && current.lines.length === 0 && line.startsWith("Time:")) continue;
    else if (current && current.lines.length === 0 && line.startsWith("Message TS:")) {
      const date = new Date(Number(line.slice(11).trim()) * 1000);
      current.time = Number.isNaN(date.getTime()) ? null : date.toISOString();
    } else return null;
  }
  return drafts.every((draft) => draft.author !== "") ? drafts.map(message) : null;
}

function parseCompact(first: RegExpExecArray, lines: string[]): SlackMessage[] | null {
  const title = first[1]!;
  let current: Draft = { author: authorName(first[2]!), time: null, lines: title ? [title] : [] };
  const drafts = [current];
  for (const line of lines) {
    const quoted = /^> >(?: (.*))?$/.exec(line);
    const speaker = quoted ? null : SPEAKER.exec(line);
    if (quoted) current.lines.push(quoted[1] ?? "");
    else if (speaker) {
      current = { author: authorName(speaker[1]!), time: null, lines: speaker[2] ? [speaker[2]] : [] };
      drafts.push(current);
    } else if (line.trim() !== "" && !NO_MESSAGES.test(line.trim())) return null;
  }
  // The compact format carries no metadata lines, so bodies stay whole.
  return drafts.map(({ author, lines: body }) => ({ author, time: null, text: body.join("\n").trim(), reactions: null }));
}

/** Null when the text is in neither known format; nothing is ever dropped to force a match. */
export function parseConversation(raw: string): SlackConversation | null {
  const [header, ...rest] = raw.replace(/\r\n?/g, "\n").trim().split("\n");
  if (!HEADER.test(header!.trim())) return null;
  if (rest[0]?.startsWith("Participants:")) rest.shift();
  while (rest[0]?.trim() === "") rest.shift();
  const first = rest[0]?.trim() ?? "";
  const compact = COMPACT.exec(first);
  const messages = PARENT.test(first) ? parseLong(rest) : compact ? parseCompact(compact, rest.slice(1)) : null;
  return messages && { channel: channelName(header!), messages };
}

export const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
/** Code, Slack `<...>` tokens and bare URLs: none of them take formatting. */
const LITERAL = new RegExp(`${CODE.source}|<[^<>\\n]*>|https?://[^\\s<>|]+`, "g");

/** Run `change` over the text around whatever `keep` matches; `render` rewrites each match. Never nest calls. */
function around(text: string, keep: RegExp, change: (rest: string) => string, render = (kept: string) => kept): string {
  const held: string[] = [];
  const marked = text.replace(keep, (match) => `\u0000${held.push(render(match)) - 1}\u0000`);
  return change(marked).replace(/\u0000(\d+)\u0000/g, (_, index) => held[Number(index)] ?? "");
}

const IMAGE_TAG = /<img\b(?:"[^"]*"|'[^']*'|[^<>"'])*>/gi;
const ALT = /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** Complete HTML image tags outside code, replaced by their alt text. */
export function imagesAsAlt(markdown: string): string {
  return around(markdown, CODE, (prose) =>
    prose.replace(IMAGE_TAG, (tag) => {
      const alt = ALT.exec(tag);
      return alt?.[1] ?? alt?.[2] ?? alt?.[3]?.replace(/\/$/, "") ?? "";
    }),
  );
}

/** Single newlines stay line breaks. */
export function keepBreaks(text: string): string {
  return around(text, CODE, (rest) => rest.replace(/\n/g, "  \n"));
}

/** One Slack `<...>` token as markdown; unknown ones stay as they are. */
function token(match: string): string {
  const [target = "", label] = match.slice(1, -1).split("|", 2);
  if (target.startsWith("@")) return `@${label ?? target.slice(1)}`;
  if (target.startsWith("#")) return `#${label ?? "channel"}`;
  if (target.startsWith("!subteam^")) return label ? `@${label.replace(/^@/, "")}` : "@team";
  if (/^!(here|channel|everyone)$/.test(target)) return `@${target.slice(1)}`;
  if (!/^(https?:\/\/|mailto:)/.test(target)) return match;
  return label ? `[${label}](${target})` : `<${target}>`;
}

/** Slack's markup as markdown that loads nothing remote. Code is left as written. */
export function toMarkdown(slackText: string): string {
  const markdown = around(
    slackText,
    LITERAL,
    (rest) =>
      rest
        .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, "$1**$2**")
        .replace(/(^|[^\w~])~(?!\s)([^~\n]+?)(?<!\s)~(?![\w~])/g, "$1~~$2~~")
        .replace(/^([ \t]*)•[ \t]*/gm, "$1- "),
    (kept) => (kept.startsWith("<") ? token(kept) : kept),
  );
  return safeMarkdown(keepBreaks(markdown));
}
