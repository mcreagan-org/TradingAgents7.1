// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Tauric's MCP server (https://mcp.tauric.ai/mcp): the same research the data API serves, as tools a
 * model calls over the Model Context Protocol. Each call opens its own session, does its work and closes
 * it, so no stream stays open after the answer and the process can end when the question does.
 *
 * The API key is sent only as a bearer header. Every failure leaves as a DataError that carries no key,
 * as the REST transport's do.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type CallToolResult, McpError, type Tool as McpTool } from "@modelcontextprotocol/sdk/types.js";
import { APP_NAME, message, USER_AGENT, VERSION } from "../../contracts/index.js";
import { ANSWER_BYTES, REQUEST_MS } from "../../contracts/limits.js";
import { DataError, type DataErrorKind } from "../errors.js";
import { type Call, SOURCE, within } from "./transport.js";

export type { McpTool };

/** Tauric's MCP endpoint. TAURIC_MCP_URL overrides it. */
export const TAURIC_MCP_URL = "https://mcp.tauric.ai/mcp";

export type TauricMcpOptions = {
  apiKey: string;
  url?: string;
  fetch?: typeof globalThis.fetch;
};

/** One tool's answer: its text, and whether the server marked it as an error. */
export type McpAnswer = { text: string; isError: boolean };

export class TauricMcpClient {
  private readonly apiKey: string;
  private readonly url: URL;
  private readonly fetch: typeof globalThis.fetch;

  constructor({ apiKey, url = TAURIC_MCP_URL, fetch = globalThis.fetch }: TauricMcpOptions) {
    if (!apiKey) throw new DataError("not_configured", "No Tauric API key is set.", { source: SOURCE });
    this.apiKey = apiKey;
    this.url = new URL(url);
    this.fetch = fetch;
  }

  /** Every tool the server offers, across its pages. */
  tools(call: Call = {}): Promise<McpTool[]> {
    return this.session(async (client) => {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, within(call.signal));
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    }, call.signal);
  }

  /** Runs one of the server's tools with its arguments, and returns what it answered as text. */
  call(name: string, args: Record<string, unknown>, call: Call = {}): Promise<McpAnswer> {
    return this.session(async (client) => {
      const result = (await client.callTool({ name, arguments: args }, undefined, {
        ...within(call.signal),
        timeout: REQUEST_MS.tauric,
      })) as CallToolResult;
      const text = textOf(result);
      if (Buffer.byteLength(text) > ANSWER_BYTES) {
        throw new DataError(
          "unavailable",
          message("data.answerTooLong", { source: SOURCE, bytes: ANSWER_BYTES }),
          {
            source: SOURCE,
          },
        );
      }
      return { text, isError: result.isError === true };
    }, call.signal);
  }

  /** Connects, runs one piece of work, and closes the session whatever happens. */
  private async session<T>(work: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const client = new Client({ name: APP_NAME, version: VERSION });
    const transport = new StreamableHTTPClientTransport(this.url, {
      requestInit: { headers: { Authorization: `Bearer ${this.apiKey}`, "User-Agent": USER_AGENT } },
      fetch: (input, init) => this.timed(input, init),
    });
    try {
      await client.connect(transport);
      return await work(client);
    } catch (cause) {
      throw this.failure(cause, signal);
    } finally {
      // Closing ends the session on the server and any stream it opened; a failed close changes nothing.
      await client.close().catch(() => undefined);
    }
  }

  /** The request budget applies to each POST; the long-lived stream a session may open is left alone. */
  private timed(input: string | URL, init?: RequestInit): Promise<Response> {
    if (init?.method !== "POST") return this.fetch(input, init);
    const signals = [init.signal ?? undefined, AbortSignal.timeout(REQUEST_MS.tauric)].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    return this.fetch(input, { ...init, signal: AbortSignal.any(signals) });
  }

  /** A failure as a DataError, with the key scrubbed from anything it says. */
  private failure(cause: unknown, signal?: AbortSignal): DataError {
    const error = cause instanceof DataError ? cause : this.kindOf(cause, signal);
    const scrub = (text: string) => text.replaceAll(this.apiKey, "***");
    const details = Object.fromEntries(
      Object.entries(error.details).map(([key, value]) => [
        key,
        typeof value === "string" ? scrub(value) : value,
      ]),
    ) as DataError["details"];
    return new DataError(error.kind, scrub(error.message), details);
  }

  private kindOf(cause: unknown, signal?: AbortSignal): DataError {
    const source = { source: SOURCE };
    if (signal?.aborted)
      return new DataError("unavailable", "The request to Tauric's MCP server was cancelled.", source);
    if (cause instanceof StreamableHTTPError) {
      const status = cause.code ?? 0;
      if (status === 401 || status === 403) {
        return new DataError("rejected", "Tauric's MCP server refused the API key.", { ...source, status });
      }
      if (status === 429)
        return new DataError("rate_limited", "Tauric's MCP server is rate limiting requests.", {
          ...source,
          status,
        });
      return new DataError("unavailable", `Tauric's MCP server answered HTTP ${status}.`, {
        ...source,
        status,
      });
    }
    if (cause instanceof McpError) {
      // A protocol error the server sent: a request it refuses (invalid arguments, an unknown tool) is the
      // caller's to change; anything else is the server's failure.
      const kind: DataErrorKind = cause.code === -32602 || cause.code === -32601 ? "invalid" : "unavailable";
      return new DataError(kind, `Tauric's MCP server: ${cause.message}`, {
        ...source,
        code: String(cause.code),
      });
    }
    const name = cause instanceof Error ? cause.name : "error";
    if (name === "TimeoutError")
      return new DataError("unavailable", "Tauric's MCP server did not answer in time.", source);
    if (name === "AbortError")
      return new DataError("unavailable", "The request to Tauric's MCP server was cancelled.", source);
    return new DataError("unavailable", `Tauric's MCP server could not be reached (${name}).`, source);
  }
}

/** The text an answer carries, one block after another; a block that is not text is named, not shown. */
function textOf(result: CallToolResult): string {
  const parts = result.content.map((block) =>
    block.type === "text" ? block.text : `[${block.type} content]`,
  );
  if (!parts.length && result.structuredContent !== undefined)
    return JSON.stringify(result.structuredContent);
  return parts.join("\n");
}
