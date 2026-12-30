import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import type { ThreadLinks } from "../src/thread-record";
import { clientContract as contract, type Related } from "./client-contract";

export function useThreadLinks(threadId: string): ThreadLinks | undefined {
  return useRpcKeyedQuery({ contract, method: "threadLinks", keys: [threadId] }).data?.[threadId];
}

export function useRelated(threadId: string): Related | undefined {
  return useRpcKeyedQuery({ contract, method: "related", keys: [threadId] }).data?.[threadId];
}

/** Every row the section shows. */
export function rowCount(data: ThreadLinks, related: Related | undefined): number {
  return data.links.length + data.suggested.length + (related?.threads.length ?? 0) + (related?.subthreadLinks.length ?? 0);
}

/** The section's writes, and the error and search-result lines they share. */
export function useLinkActions(threadId: string) {
  const accept = useRpcMutation({ contract, method: "accept" });
  const remove = useRpcMutation({ contract, method: "remove" });
  const find = useRpcMutation({ contract, method: "findRelated" });
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const run = (write: () => Promise<unknown>) => {
    setError(null);
    setNote(null);
    write().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  };
  return {
    threadId,
    error,
    note,
    finding: find.isPending,
    accept: (id: string) => run(() => accept.mutate({ threadId, id })),
    remove: (id: string) => run(() => remove.mutate({ threadId, id })),
    findRelated: (what: "slack" | "tickets" | "docs") =>
      run(async () => {
        const { via, suggested } = await find.mutate({ threadId, what });
        setNote(
          via === "agent"
            ? "Asked the agent to search."
            : suggested === 0
              ? "Nothing new found"
              : `${suggested} suggestion${suggested === 1 ? "" : "s"} added`,
        );
      }),
  };
}

export type LinkActions = ReturnType<typeof useLinkActions>;
