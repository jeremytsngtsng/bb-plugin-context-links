// Reads one issue or pull request with the GitHub CLI. Server only. Errors are
// fixed sentences: stderr and argv never leave this file.
import { execFile } from "node:child_process";
import { z } from "zod";
import { MAX_TEXT } from "./conversations.js";
import type { ParsedLink } from "./links.js";

const TIMEOUT_MS = 15_000;
const MAX_BUFFER = 8 * 1024 * 1024;
const MAX_COMMENTS = 50;
const PR_FIELDS =
  "number,title,state,isDraft,author,body,baseRefName,headRefName,additions,deletions,changedFiles,reviewDecision,statusCheckRollup,labels,comments,latestReviews,createdAt,updatedAt";
const ISSUE_FIELDS = "number,title,state,stateReason,author,body,labels,assignees,comments,createdAt,updatedAt";

export interface GitHubComment {
  author: string;
  time: string | null;
  body: string;
  /** A review's verdict; null for a plain comment. */
  review: string | null;
}

export interface GitHubItem {
  pr: boolean;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  author: string;
  createdAt: string | null;
  updatedAt: string | null;
  body: string;
  labels: string[];
  assignees: string[];
  base: string | null;
  head: string | null;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  reviewDecision: string | null;
  checks: { passed: number; failed: number; pending: number };
  comments: GitHubComment[];
  truncated: boolean;
}

const text = z.string().nullish();
const count = z.number().nullish();
const actor = z.object({ login: text }).nullish();
const list = <T extends z.ZodType>(item: T) => z.array(item).nullish();

const itemSchema = z.object({
  number: z.number(),
  title: z.string(),
  state: z.string(),
  stateReason: text,
  isDraft: z.boolean().nullish(),
  author: actor,
  body: text,
  baseRefName: text,
  headRefName: text,
  additions: count,
  deletions: count,
  changedFiles: count,
  reviewDecision: text,
  statusCheckRollup: list(z.object({ status: text, conclusion: text, state: text })),
  labels: list(z.object({ name: text })),
  assignees: list(actor),
  comments: list(z.object({ author: actor, body: text, createdAt: text })),
  latestReviews: list(z.object({ author: actor, body: text, state: text, submittedAt: text })),
  createdAt: text,
  updatedAt: text,
});

type Raw = z.infer<typeof itemSchema>;

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const VERDICTS: Record<string, string> = { APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested" };

/** Check runs report `status` and `conclusion`; commit statuses report `state`. */
function countChecks(rollup: Raw["statusCheckRollup"]): GitHubItem["checks"] {
  const checks = { passed: 0, failed: 0, pending: 0 };
  for (const { status, conclusion, state } of rollup ?? []) {
    const pending = status ? status !== "COMPLETED" : state === "PENDING" || state === "EXPECTED";
    checks[pending ? "pending" : PASSED.has((status ? conclusion : state) ?? "") ? "passed" : "failed"] += 1;
  }
  return checks;
}

function toItem(raw: Raw, pr: boolean): GitHubItem {
  let budget = MAX_TEXT;
  let truncated = false;
  const take = (value: string) => {
    const kept = value.slice(0, budget);
    budget -= kept.length;
    truncated ||= kept.length < value.length;
    return kept;
  };
  const login = (value: z.infer<typeof actor>) => value?.login || "ghost";
  const body = take(raw.body ?? "");
  const all: GitHubComment[] = [
    ...(raw.comments ?? []).map((c) => ({
      author: login(c.author),
      time: c.createdAt ?? null,
      body: c.body ?? "",
      review: null,
    })),
    ...(raw.latestReviews ?? []).flatMap((r) => {
      const review = VERDICTS[r.state ?? ""] ?? null;
      return r.body || review ? [{ author: login(r.author), time: r.submittedAt ?? null, body: r.body ?? "", review }] : [];
    }),
  ].sort((a, b) => (a.time ?? "").localeCompare(b.time ?? ""));
  truncated ||= all.length > MAX_COMMENTS;
  // The newest comments get the text budget first.
  const comments = all
    .slice(-MAX_COMMENTS)
    .reverse()
    .map((c) => ({ ...c, body: take(c.body) }))
    .reverse();
  return {
    pr,
    number: raw.number,
    title: raw.title,
    state: raw.state === "MERGED" ? "merged" : raw.state === "CLOSED" ? "closed" : raw.isDraft ? "draft" : "open",
    author: login(raw.author),
    createdAt: raw.createdAt ?? null,
    updatedAt: raw.updatedAt ?? null,
    body,
    labels: (raw.labels ?? []).flatMap((l) => l.name || []),
    assignees: (raw.assignees ?? []).map(login),
    base: raw.baseRefName || null,
    head: raw.headRefName || null,
    additions: raw.additions ?? null,
    deletions: raw.deletions ?? null,
    changedFiles: raw.changedFiles ?? null,
    reviewDecision: raw.reviewDecision || null,
    checks: countChecks(raw.statusCheckRollup),
    comments,
    truncated,
  };
}

const FAILED = "GitHub could not show this. Check that `gh` can open it.";

function run(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "gh",
      args,
      { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: { ...process.env, GH_PROMPT_DISABLED: "1" } },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const code: unknown = error.code;
        const message =
          code === "ENOENT"
            ? "Install the GitHub CLI (gh) to show this here."
            : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              ? FAILED
              : error.killed
                ? "GitHub timed out."
                : // 4 is gh's "authentication required" exit code.
                  code === 4 || /gh auth login/.test(stderr)
                  ? "Sign in with `gh auth login` to show this here."
                  : FAILED;
        reject(new Error(message));
      },
    );
  });
}

export async function readGitHubItem(link: NonNullable<ParsedLink["github"]>): Promise<GitHubItem> {
  const { owner, repo, number, isPr } = link;
  const fields = isPr ? PR_FIELDS : ISSUE_FIELDS;
  const stdout = await run([isPr ? "pr" : "issue", "view", number, "--repo", `${owner}/${repo}`, "--json", fields]);
  try {
    return toItem(itemSchema.parse(JSON.parse(stdout)), isPr);
  } catch {
    throw new Error(FAILED);
  }
}
