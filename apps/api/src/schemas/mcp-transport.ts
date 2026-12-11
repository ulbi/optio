/**
 * The shared MCP transport rules for every place an MCP server is written:
 * the REST routes (`routes/mcp-servers.ts`) and config as code
 * (`schemas/config.ts`) both take them from here, so neither can drift into
 * accepting a server the other would refuse.
 *
 * A server is stdio (a `command` it runs) or http (a `url` it calls). The two
 * field groups never mix, and http needs a url: `headers` without a url is a
 * server with nowhere to call, and one whose transport says http but carries
 * no url is the same. A `url` is only an endpoint when it is a real one — a
 * URL with an http(s) or ws(s) scheme.
 */
import type { z } from "zod";

export const MCP_STDIO_FIELDS = ["command", "args", "installCommand"] as const;
export const MCP_HTTP_FIELDS = ["url", "headers"] as const;
export const MCP_TRANSPORT_FIELDS = [
  "transport",
  ...MCP_HTTP_FIELDS,
  ...MCP_STDIO_FIELDS,
] as const;

export type McpTransport = "stdio" | "http";

/** An MCP server's transport-relevant fields (create, patch and manifest shapes agree). */
export interface McpTransportFields {
  transport?: McpTransport | null;
  command?: string | null;
  args?: string[];
  installCommand?: string | null;
  url?: string | null;
  headers?: Record<string, string> | null;
}

const HTTP_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

/** Whether a value is an http(s) or ws(s) URL an MCP server can be called at. */
export function isValidHttpUrl(value: string): boolean {
  try {
    return HTTP_SCHEMES.has(new URL(value).protocol);
  } catch {
    return false;
  }
}

type Issue = { addIssue: (issue: Parameters<z.RefinementCtx["addIssue"]>[0]) => void };

/** The transport rules above; `partial` skips the "needs one of them" rule (a PATCH). */
export function refineMcpTransport(
  value: McpTransportFields,
  ctx: Issue,
  options?: { partial?: boolean },
): void {
  const transport = value.transport ?? undefined;
  const hasHttp =
    value.url !== undefined || value.headers !== undefined || transport === "http";
  const hasStdio = MCP_STDIO_FIELDS.some((f) => value[f] !== undefined && value[f] !== null);
  if (value.url !== undefined && value.url !== null && !isValidHttpUrl(value.url)) {
    ctx.addIssue({
      code: "custom",
      message: "an http MCP server needs a valid http(s) url",
      path: ["url"],
    });
  }
  if (hasHttp && hasStdio) {
    ctx.addIssue({
      code: "custom",
      message:
        "an http MCP server (url, headers) cannot also have stdio fields (command, args, installCommand)",
      path: ["command"],
    });
    ctx.addIssue({
      code: "custom",
      message:
        "a stdio MCP server (command, args, installCommand) cannot also have http fields (url, headers)",
      path: ["url"],
    });
  }
  if (transport === "stdio" && (value.url !== undefined || value.headers !== undefined)) {
    ctx.addIssue({
      code: "custom",
      message:
        "a stdio MCP server (command, args, installCommand) cannot also have http fields (url, headers)",
      path: ["url"],
    });
  }
  if (transport === "http" && !value.url) {
    ctx.addIssue({
      code: "custom",
      message: "an http MCP server needs a url",
      path: ["url"],
    });
  }
  if (hasHttp && !value.url && transport !== "http") {
    ctx.addIssue({
      code: "custom",
      message: "an http MCP server (url, headers) needs a url",
      path: ["url"],
    });
  }
  if (!options?.partial && !hasHttp && !hasStdio) {
    ctx.addIssue({
      code: "custom",
      message: "an MCP server needs either a command (stdio) or a url (http)",
      path: ["command"],
    });
  }
}
