// Read-only Slack calls through bb's MCP gateway. Server only.
// Nothing here logs or returns the token, the URL or command output.
import { execFile } from "node:child_process";
import {
  Client,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";

/** The only tools this plugin may ever call. */
const ALLOWED_TOOLS = ["slack_read_thread", "slack_search_public_and_private"] as const;
type SlackTool = (typeof ALLOWED_TOOLS)[number];

const TIMEOUT = { timeout: 15_000 };

const MESSAGES = {
  "not-on": "That Slack connection is not on for this thread.",
  "sign-in": "Slack needs sign-in. Sign in under Settings → MCP connections.",
  timeout: "Slack timed out.",
  tools: "That connection does not offer the read-only Slack tools.",
  other: "Could not reach Slack through the connection.",
};

export class GatewayError extends Error {
  constructor(readonly kind: keyof typeof MESSAGES) {
    super(MESSAGES[kind]);
    this.name = "GatewayError";
  }
}

export interface GatewayAccess {
  url: string;
  header: string;
  token: string;
}
export type TokenSource = (threadId: string) => Promise<GatewayAccess>;

type InputSchema = { properties?: Record<string, unknown> };
export type ArgsBuilder = (schema: InputSchema) => Record<string, unknown>;

/** Ask the bb command for a short-lived token scoped to the thread. */
export function bbTokenSource(cliPath: () => Promise<string>): TokenSource {
  return async (threadId) => {
    const args = ["mcp-gateway", "token", "--thread", threadId, "--ttl", "5m", "--name", "context-links", "--json"];
    const cli = await cliPath();
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(cli, args, TIMEOUT, (error, out) => {
        // The error carries argv and stderr, so only its kind leaves this function.
        if (error) reject(new GatewayError(error.killed ? "timeout" : "other"));
        else resolve(out);
      });
    });
    try {
      const { url, header, token } = JSON.parse(stdout) as Record<string, unknown>;
      if (typeof url === "string" && typeof header === "string" && typeof token === "string") {
        return { url, header, token };
      }
    } catch {
      // Fall through: a parse error would quote the output.
    }
    throw new GatewayError("other");
  };
}

function toGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof UnauthorizedError) return new GatewayError("sign-in");
  if (error instanceof SdkHttpError) {
    const { status } = error.data;
    if (status === 401) return new GatewayError("sign-in");
    if (status === 403 || status === 404) return new GatewayError("not-on");
  }
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) return new GatewayError("timeout");
  return new GatewayError("other");
}

async function withClient<T>(
  access: GatewayAccess,
  connection: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const url = new URL(access.url);
  url.searchParams.set("connection", connection);
  const client = new Client({ name: "context-links", version: "0.1.0" });
  try {
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { [access.header]: access.token } },
    });
    await client.connect(transport, TIMEOUT);
    return await work(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Run `work` on the first connection that is on for the thread. */
async function onFirstConnection<T>(
  tokens: TokenSource,
  threadId: string,
  connections: readonly string[],
  work: (client: Client) => Promise<T>,
): Promise<T> {
  try {
    const access = await tokens(threadId);
    for (const connection of connections) {
      try {
        return await withClient(access, connection, work);
      } catch (error) {
        const mapped = toGatewayError(error);
        if (mapped.kind !== "not-on") throw mapped;
      }
    }
    throw new GatewayError("not-on");
  } catch (error) {
    throw toGatewayError(error);
  }
}

async function listedTools(client: Client) {
  const { tools } = await client.listTools(undefined, TIMEOUT);
  if (tools.length === 0) throw new GatewayError("not-on");
  return tools;
}

/** Tool names a connection offers. */
export function listToolNames(tokens: TokenSource, threadId: string, connection: string): Promise<string[]> {
  return onFirstConnection(tokens, threadId, [connection], async (client) =>
    (await listedTools(client)).map((tool) => tool.name),
  );
}

/** Call one allowed Slack tool once per builder, in one session. */
export async function callSlack(
  tokens: TokenSource,
  threadId: string,
  connections: readonly string[],
  name: string,
  builders: readonly ArgsBuilder[],
): Promise<unknown[]> {
  if (!(ALLOWED_TOOLS as readonly string[]).includes(name)) {
    throw new Error(`The Context Links plugin may not call the tool ${name}.`);
  }
  return onFirstConnection(tokens, threadId, connections, async (client) => {
    const tools = await listedTools(client);
    if (!ALLOWED_TOOLS.every((allowed) => tools.some((tool) => tool.name === allowed))) {
      throw new GatewayError("tools");
    }
    const schema = tools.find((tool) => tool.name === (name as SlackTool))!.inputSchema;
    const results: unknown[] = [];
    for (const build of builders) {
      const result = await client.callTool({ name, arguments: build(schema) }, TIMEOUT);
      if (result.isError) throw new GatewayError("other");
      results.push(result);
    }
    return results;
  });
}

export function searchArgs(query: string): ArgsBuilder {
  return ({ properties = {} }) => {
    const key = ["keywords", "query", "natural_language_query"].find((name) => name in properties);
    if (!key) throw new GatewayError("tools");
    const property = properties[key];
    const isArray = typeof property === "object" && property !== null && "type" in property && property.type === "array";
    return {
      [key]: isArray ? [query] : query,
      ...("limit" in properties ? { limit: 10 } : {}),
      ...("include_context" in properties ? { include_context: false } : {}),
    };
  };
}
