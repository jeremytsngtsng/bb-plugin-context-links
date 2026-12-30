// The app's copy of the RPC contract. The server validates every call with
// zod (contract.ts); the browser trusts that and skips bundling zod.
import type { PluginRpcContract, StandardSchemaV1 } from "@get-bb/plugin-sdk/app";
import type { CopyVia } from "../src/conversations";
import type { GitHubItem } from "../src/github";
import type { RelatedThread, SubthreadLink } from "../src/related";
import { itemTag, relatedTag, threadTag, type ThreadLinks } from "../src/thread-record";

function trusted<T>(): StandardSchemaV1<T> {
  return { "~standard": { version: 1, vendor: "context-links", validate: (value) => ({ value: value as T }) } };
}

export type BadgeCounts = { links: number; suggested: number };
export type Found = { via: CopyVia; suggested: number };
export type Conversation =
  | { status: "ready"; text: string; readAt: number; via: CopyVia; truncated: boolean; warning: string | null }
  | { status: "none"; canRead: boolean }
  | { status: "error"; message: string };

export type GitHubEntry =
  | { status: "ready"; item: GitHubItem; readAt: number; warning: string | null }
  | { status: "none" }
  | { status: "error"; message: string };
export type Related = { threads: (RelatedThread & { title: string })[]; subthreadLinks: SubthreadLink[] };

export const clientContract = {
  threadLinks: {
    input: trusted<{ keys: string[] }>(),
    output: trusted<Record<string, ThreadLinks>>(),
    keyTags: (key) => [threadTag(key)],
  },
  threadBadges: {
    input: trusted<{ keys: string[] }>(),
    output: trusted<Record<string, BadgeCounts>>(),
    keyTags: (key) => [threadTag(key)],
  },
  related: {
    input: trusted<{ keys: string[] }>(),
    output: trusted<Record<string, Related>>(),
    keyTags: () => [relatedTag],
  },
  accept: { input: trusted<{ threadId: string; id: string }>(), output: trusted<{ accepted: boolean }>() },
  remove: { input: trusted<{ threadId: string; id: string }>(), output: trusted<{ removed: boolean }>() },
  findRelated: { input: trusted<{ threadId: string; what: "slack" | "tickets" | "docs" }>(), output: trusted<Found>() },
  conversations: {
    input: trusted<{ keys: string[] }>(),
    output: trusted<Record<string, Conversation>>(),
    keyTags: (key) => [itemTag(key)],
  },
  githubItems: {
    input: trusted<{ keys: string[] }>(),
    output: trusted<Record<string, GitHubEntry>>(),
    keyTags: (key) => [itemTag(key)],
  },
  refreshItem: { input: trusted<{ threadId: string; id: string }>(), output: trusted<{ via: CopyVia }>() },
} satisfies PluginRpcContract;
