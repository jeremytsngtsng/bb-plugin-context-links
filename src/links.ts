export type LinkKind = "slack" | "linear" | "github" | "notion" | "figma";

export interface ParsedLink {
  id: string;
  kind: LinkKind;
  url: string;
  label: string;
  /** GitHub only. */
  github?: { owner: string; repo: string; number: string; isPr: boolean };
}

const SLACK_HOST = /^[a-z0-9-]+(\.enterprise)?\.slack\.com$/;
const SLACK_PATH = /^\/archives\/([A-Z0-9]+)(?:\/p(\d{7,}))?\/?$/;
const SLACK_TS = /^\d+\.\d{6}$/;
const LINEAR_PATH = /^\/([A-Za-z0-9_-]+)\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/([^/]+))?\/?$/;
const GITHUB_PATH = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/(\d+)(?:\/.*)?$/;
const NOTION_HOSTS = new Set(["notion.so", "www.notion.so", "notion.com", "www.notion.com", "app.notion.com"]);
const NOTION_SITE = /^[a-z0-9-]+\.notion\.site$/;
const PAGE_ID = "[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const NOTION_QUERY_ID = new RegExp(`^(?:${PAGE_ID})$`, "i");
/** The id closes the last path segment, on its own or after `Some-Title-`. */
const NOTION_PATH_ID = new RegExp(`(?:^|-)(${PAGE_ID})$`, "i");
const FIGMA_PATH = /^\/(design|file|board|slides|proto|make)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?(?:\/([^/]+))?\/?$/;
const FIGMA_NODE = /^\d+[-:]\d+$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** One line, no control characters, at most 120 characters. */
export function cleanLabel(value: string): string {
  const flat = value.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return Array.from(flat).slice(0, 120).join("").trim();
}

/** `5 Mar 14:07` in local time, from a Slack `seconds.micros` timestamp. */
function slackTime(ts: string): string {
  const date = new Date(Number(ts) * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseSlack(url: URL): ParsedLink | null {
  const match = SLACK_PATH.exec(url.pathname);
  if (!match) return null;
  const channel = match[1]!;
  const digits = match[2];
  const threadTs = url.searchParams.get("thread_ts");
  const validThreadTs = threadTs !== null && SLACK_TS.test(threadTs) ? threadTs : null;
  const rootTs = validThreadTs ?? (digits ? `${digits.slice(0, -6)}.${digits.slice(-6)}` : null);

  const kept = new URLSearchParams();
  if (validThreadTs) kept.set("thread_ts", validThreadTs);
  const cid = url.searchParams.get("cid");
  if (cid && /^[A-Z0-9]+$/.test(cid)) kept.set("cid", cid);
  const query = kept.size > 0 ? `?${kept}` : "";

  const name = channel.startsWith("D") ? "Slack DM" : null;
  return {
    id: `slack:${url.hostname}:${channel}:${rootTs ?? "channel"}`,
    kind: "slack",
    url: `https://${url.hostname}/archives/${channel}${digits ? `/p${digits}` : ""}${query}`,
    label: rootTs ? `${name ?? "Slack conversation"}, ${slackTime(rootTs)}` : (name ?? "Slack channel"),
  };
}

function parseLinear(url: URL): ParsedLink | null {
  const match = LINEAR_PATH.exec(url.pathname);
  if (!match) return null;
  const workspace = match[1]!;
  const key = match[2]!.toUpperCase();
  const slug = match[3];
  const words = slug ? cleanLabel(slug.replace(/-/g, " ")) : "";
  return {
    id: `linear:${workspace.toLowerCase()}:${key}`,
    kind: "linear",
    url: `https://linear.app/${workspace}/issue/${key}${slug ? `/${slug}` : ""}`,
    label: cleanLabel(words ? `${key} ${words[0]!.toUpperCase()}${words.slice(1)}` : key),
  };
}

function parseGitHub(url: URL): ParsedLink | null {
  const match = GITHUB_PATH.exec(url.pathname);
  if (!match) return null;
  const owner = match[1]!;
  const repo = match[2]!;
  const type = match[3]!;
  const number = match[4]!;
  return {
    id: `github:${owner}/${repo}#${number}`.toLowerCase(),
    kind: "github",
    url: `https://github.com/${owner}/${repo}/${type}/${number}`,
    label: `${repo}#${number}`,
    github: { owner, repo, number, isPr: type === "pull" },
  };
}

/** A URL path piece as words; malformed percent-encoding stays as written. */
function slugWords(slug: string): string {
  let text = slug;
  try {
    text = decodeURIComponent(slug);
  } catch {
    // Keep the raw slug.
  }
  return cleanLabel(text.replace(/-/g, " "));
}

function parseNotion(url: URL): ParsedLink | null {
  const last = url.pathname.replace(/\/+$/, "").split("/").at(-1) ?? "";
  const peek = url.searchParams.get("p");
  // `?p=` opens that page over the one in the path, so it wins.
  const opened = peek !== null && NOTION_QUERY_ID.test(peek) ? peek : null;
  const inPath = NOTION_PATH_ID.exec(last);
  const id = opened ?? inPath?.[1];
  if (!id) return null;
  const words = opened || !inPath ? "" : slugWords(last.slice(0, inPath.index));
  return {
    id: `notion:${id.replace(/-/g, "").toLowerCase()}`,
    kind: "notion",
    url: `https://${url.hostname}${url.pathname}${opened ? `?p=${opened}` : ""}`,
    label: words || "Notion page",
  };
}

/** One link per file (or branch), whichever frame it points at. */
function parseFigma(url: URL): ParsedLink | null {
  const match = FIGMA_PATH.exec(url.pathname);
  if (!match) return null;
  const [, type, key, branch, name] = match;
  const node = url.searchParams.get("node-id");
  const path = [type, key, ...(branch ? ["branch", branch] : []), ...(name ? [name] : [])].join("/");
  return {
    id: `figma:${branch ?? key}`,
    kind: "figma",
    url: `https://www.figma.com/${path}${node && FIGMA_NODE.test(node) ? `?node-id=${node}` : ""}`,
    label: (name && slugWords(name)) || "Figma file",
  };
}

/** A supported https Slack, Linear, GitHub, Notion or Figma link, or null. */
export function parseLink(input: string): ParsedLink | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return null;
  if (SLACK_HOST.test(url.hostname)) return parseSlack(url);
  if (url.hostname === "linear.app") return parseLinear(url);
  if (url.hostname === "github.com") return parseGitHub(url);
  if (NOTION_HOSTS.has(url.hostname) || NOTION_SITE.test(url.hostname)) return parseNotion(url);
  if (url.hostname === "figma.com" || url.hostname === "www.figma.com") return parseFigma(url);
  return null;
}

const FENCE = /^[ \t]*(```+|~~~+)[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))/gm;
const INLINE_CODE = /(`+)(?:(?!\n[ \t]*\n)[\s\S])*?\1/g;

const prose = (text: string) => text.replace(FENCE, " ").replace(INLINE_CODE, " ");

/** Unique ids of the threads a message mentions, outside code blocks and spans. */
export function extractMentions(text: string): string[] {
  return [...new Set([...prose(text).matchAll(/@thread:(thr_[A-Za-z0-9]+)/g)].map((match) => match[1]!))];
}

/** Unique supported links in message text, in order. Code blocks and spans are ignored. */
export function extractLinks(text: string): ParsedLink[] {
  const found = new Map<string, ParsedLink>();
  // `<`, `>` and `|` end a URL, which also covers Slack's `<url|label>` form.
  for (const [raw] of prose(text).matchAll(/https:\/\/[^\s<>|`"[\]]+/g)) {
    const link = parseLink(raw.replace(/[.,;:!?)\]}>*_"']+$/, ""));
    if (link && !found.has(link.id)) found.set(link.id, link);
  }
  return [...found.values()];
}
