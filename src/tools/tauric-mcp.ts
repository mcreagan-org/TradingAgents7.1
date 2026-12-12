// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Tauric's MCP server, as one tool: with no tool named, it lists the server's own tools and their
 * arguments; with one named, it runs that tool and returns the text it answered. The server's answers are
 * its data, sourced to it; a model's writing there is said so by the server's own text.
 */
import { z } from "zod";
import type { McpAnswer, McpTool, TauricMcpClient } from "../data/tauric/mcp.js";
import { referenceTo } from "./references.js";
import { defineTool, ToolRefusalError } from "./tool.js";
import { oneLine, roomIn, shownOf } from "./tool-text.js";

const SOURCE = "Tauric MCP";

const OUT = z.object({
  tool: z.string().nullable(),
  text: z.string(),
  is_error: z.boolean(),
});

/** The part of the client the tool uses; a test can pass a stand-in. */
type McpClient = Pick<TauricMcpClient, "tools" | "call">;

export function tauricMcpTool(client: McpClient) {
  return defineTool({
    name: "tauric_mcp",
    description:
      "Tauric's own tools, served over MCP. With no tool named, lists the tools the server offers, with " +
      "their arguments. With a tool named and its arguments, runs it and returns the text it answers. Call " +
      "the list first when unsure of a tool's name or arguments.",
    kind: "data",
    parallelSafe: true,
    input: z.object({
      tool: z.string().optional().describe("The server's tool to run; leave out to list them"),
      arguments: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("That tool's arguments, as its listing shows"),
    }),
    output: OUT,
    label: ({ tool }) => (tool ? `Tauric MCP ${tool}` : "Tauric MCP tools"),
    async run({ tool, arguments: args }, { signal }) {
      const call = { signal };
      if (!tool) {
        const tools = await client.tools(call);
        const text = tools.map(listingLine).join("\n");
        return {
          payload: { tool: null, text, is_error: false },
          provenance: { source: SOURCE, notes: [toolsNote] },
          summary: `${tools.length} tools`,
        };
      }
      if (!tool.trim()) throw new ToolRefusalError("tool needs a name");
      const answer: McpAnswer = await client.call(tool, args ?? {}, call);
      return {
        payload: { tool, text: answer.text, is_error: answer.isError },
        provenance: { source: SOURCE, notes: answer.isError ? [errorNote] : [] },
        summary: answer.isError ? `${tool} failed` : tool,
      };
    },
    render(answer, { id, room }) {
      const head = [
        answer.tool
          ? `Tauric MCP ${answer.tool}${answer.is_error ? " (the server reports an error)" : ""}:`
          : "Tauric MCP tools:",
      ];
      const lines = answer.text.split(/\r?\n/).filter((line) => line.trim());
      return [...head, ...shownOf(lines, roomIn(room, head), id ? referenceTo(id, "text") : undefined)];
    },
  });
}

const toolsNote = "The server's own list of tools; a tool is run by naming it with its arguments.";
const errorNote = "The server answered with an error; its text says what it refused.";

/** One tool as a line: its name, what it does, and the arguments it takes. */
function listingLine(tool: McpTool): string {
  const properties = Object.keys(tool.inputSchema.properties ?? {});
  const args = properties.length ? ` (arguments: ${properties.join(", ")})` : "";
  return `${tool.name}: ${oneLine(tool.description ?? "")}${args}`;
}
