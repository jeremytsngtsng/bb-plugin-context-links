import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { itemTag, relatedTag, threadTag } from "./src/thread-record.js";

const rowShape = {
  id: z.string(),
  kind: z.enum(["slack", "linear", "github", "notion", "figma"]),
  url: z.string(),
  label: z.string(),
  addedAt: z.number(),
};
const threadLinksSchema = z
  .object({
    links: z.array(z.object({ ...rowShape, source: z.enum(["captured", "added", "found"]) }).strict()),
    suggested: z.array(z.object({ ...rowShape, reason: z.string() }).strict()),
  })
  .strict();

const conversationSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ready"),
      text: z.string(),
      readAt: z.number(),
      via: z.enum(["agent", "connection"]),
      truncated: z.boolean(),
      warning: z.string().nullable(),
    })
    .strict(),
  z.object({ status: z.literal("none"), canRead: z.boolean() }).strict(),
  z.object({ status: z.literal("error"), message: z.string() }).strict(),
]);
const via = z.enum(["agent", "connection"]);

const commentSchema = z
  .object({ author: z.string(), time: z.string().nullable(), body: z.string(), review: z.string().nullable() })
  .strict();
const gitHubItemSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ready"),
      item: z
        .object({
          pr: z.boolean(),
          number: z.number(),
          title: z.string(),
          state: z.enum(["open", "draft", "merged", "closed"]),
          author: z.string(),
          createdAt: z.string().nullable(),
          updatedAt: z.string().nullable(),
          body: z.string(),
          labels: z.array(z.string()),
          assignees: z.array(z.string()),
          base: z.string().nullable(),
          head: z.string().nullable(),
          additions: z.number().nullable(),
          deletions: z.number().nullable(),
          changedFiles: z.number().nullable(),
          reviewDecision: z.string().nullable(),
          checks: z.object({ passed: z.number(), failed: z.number(), pending: z.number() }).strict(),
          comments: z.array(commentSchema),
          truncated: z.boolean(),
        })
        .strict(),
      readAt: z.number(),
      warning: z.string().nullable(),
    })
    .strict(),
  z.object({ status: z.literal("none") }).strict(),
  z.object({ status: z.literal("error"), message: z.string() }).strict(),
]);

const relatedSchema = z
  .object({
    threads: z.array(z.object({ id: z.string(), title: z.string(), reason: z.string() }).strict()),
    subthreadLinks: z.array(
      z
        .object({
          ...rowShape,
          source: z.enum(["captured", "added", "found"]),
          threadId: z.string(),
          threadTitle: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

const keysInput = z.object({ keys: z.array(z.string().min(1)).min(1).max(200) }).strict();
const linkInput = z.object({ threadId: z.string().min(1), id: z.string().min(1) }).strict();

export const rpcContract = defineRpcContract({
  threadLinks: {
    experimental_description: "Each thread's related links and suggestions, keyed by thread id.",
    input: keysInput,
    output: z.record(z.string(), threadLinksSchema),
    keyTags: (key) => [threadTag(key)],
  },
  threadBadges: {
    experimental_description: "Link counts from storage only, for sidebar badges. Never scans history.",
    input: keysInput,
    output: z.record(z.string(), z.object({ links: z.number(), suggested: z.number() }).strict()),
    keyTags: (key) => [threadTag(key)],
  },
  related: {
    experimental_description: "Related threads and subthread links, keyed by thread id.",
    input: keysInput,
    output: z.record(z.string(), relatedSchema),
    keyTags: () => [relatedTag],
  },
  accept: {
    experimental_description: "Move a suggestion into the thread's list.",
    input: linkInput,
    output: z.object({ accepted: z.boolean() }).strict(),
  },
  remove: {
    experimental_description: "Remove a link or dismiss a suggestion.",
    input: linkInput,
    output: z.object({ removed: z.boolean() }).strict(),
  },
  findRelated: {
    experimental_description: "Search for related Slack conversations, tickets or documents.",
    input: z.object({ threadId: z.string().min(1), what: z.enum(["slack", "tickets", "docs"]) }).strict(),
    output: z.object({ via, suggested: z.number() }).strict(),
  },
  conversations: {
    experimental_description: "Slack conversation text held in memory, keyed by `<threadId>|<linkId>`.",
    input: keysInput,
    output: z.record(z.string(), conversationSchema),
    keyTags: (key) => [itemTag(key)],
  },
  githubItems: {
    experimental_description: "Issues and pull requests held in memory, keyed by `<threadId>|<linkId>`.",
    input: keysInput,
    output: z.record(z.string(), gitHubItemSchema),
    keyTags: (key) => [itemTag(key)],
  },
  refreshItem: {
    experimental_description: "Read a listed Slack conversation, issue or pull request again.",
    input: linkInput,
    output: z.object({ via }).strict(),
  },
});
