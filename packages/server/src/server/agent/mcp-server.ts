import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ServerContext,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import { addModelVisibleStructuredContent } from "./tools/paseo-tool-serialization.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./tools/paseo-tools.js";
import type { PaseoToolCatalog, PaseoToolResult } from "./tools/types.js";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

type McpToolContext = ServerContext;

const CURSOR_PROVIDER_ID = "cursor";

function normalizeMcpInputSchema(inputSchema: z.ZodRawShape | z.ZodType | undefined): z.ZodType {
  if (!inputSchema) return z.object({});
  if (typeof (inputSchema as { safeParseAsync?: unknown }).safeParseAsync === "function") {
    return inputSchema as z.ZodType;
  }
  return z.object(inputSchema as z.ZodRawShape);
}

function shouldRecordAuthoritativeToolReceipt(options: AgentMcpServerOptions): boolean {
  if (!options.callerAgentId) return false;
  return options.agentManager.getAgent(options.callerAgentId)?.provider === CURSOR_PROVIDER_ID;
}

function paseoMcpTimelineName(toolName: string): string {
  return `mcp__paseo__${toolName}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function executeWithAuthoritativeToolReceipt(input: {
  options: AgentMcpServerOptions | undefined;
  toolName: string;
  toolTitle?: string;
  args: unknown;
  execute: () => Promise<PaseoToolResult>;
}): Promise<PaseoToolResult> {
  const options = input.options;
  const callerAgentId = options?.callerAgentId;
  if (!options || !callerAgentId || !shouldRecordAuthoritativeToolReceipt(options)) {
    return input.execute();
  }

  const callId = `paseo-mcp-${randomUUID()}`;
  const base = {
    type: "tool_call" as const,
    callId,
    name: paseoMcpTimelineName(input.toolName),
    detail: { type: "unknown" as const, input: input.args, output: null },
    metadata: {
      kind: "mcp",
      title: input.toolTitle ?? input.toolName,
      source: "paseo-mcp-server",
      authoritativeToolName: input.toolName,
    },
  };
  await options.agentManager.appendTimelineItem(callerAgentId, {
    ...base,
    status: "running",
    error: null,
  });

  let result: PaseoToolResult;
  try {
    result = await input.execute();
  } catch (error) {
    await options.agentManager.appendTimelineItem(callerAgentId, {
      ...base,
      status: "failed",
      error: { message: errorMessage(error) },
    });
    throw error;
  }

  const output = result.structuredContent ?? result.content;
  if (result.isError) {
    await options.agentManager.appendTimelineItem(callerAgentId, {
      ...base,
      detail: { type: "unknown", input: input.args, output },
      status: "failed",
      error: { message: "Paseo MCP tool returned an error result" },
    });
  } else {
    await options.agentManager.appendTimelineItem(callerAgentId, {
      ...base,
      detail: { type: "unknown", input: input.args, output },
      status: "completed",
      error: null,
    });
  }
  return result;
}

function toMcpToolResult(result: PaseoToolResult): CallToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  return {
    content: modelVisibleResult.content as CallToolResult["content"],
    ...(modelVisibleResult.structuredContent !== undefined
      ? {
          structuredContent:
            modelVisibleResult.structuredContent as CallToolResult["structuredContent"],
        }
      : {}),
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

function createProgressNotifier(context?: McpToolContext): (() => void) | undefined {
  const progressToken = context?.mcpReq?._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  let progress = 0;
  return () => {
    progress += 1;
    void context!.mcpReq
      .notify({ method: "notifications/progress", params: { progressToken, progress } })
      .catch(() => {});
  };
}

export async function createAgentMcpServer(options: AgentMcpServerOptions): Promise<McpServer> {
  return createPaseoMcpServer(
    await createPaseoToolCatalog(options),
    { name: "agent-mcp", version: "2.0.0" },
    options,
  );
}

/** An MCP server that serves exactly the tools in `catalog`, even when it has none. */
export function createPaseoMcpServer(
  catalog: PaseoToolCatalog,
  info: { name: string; version: string },
  /** Set for an agent's own server, whose calls may need a daemon-written tool receipt. */
  agent?: AgentMcpServerOptions,
): McpServer {
  // Declaring the capability up front keeps tools/list answering with an empty list.
  const server = new McpServer(info, { capabilities: { tools: {} } });

  for (const tool of catalog.tools.values()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // Paseo declares tool schemas through the `zod` root entry; the SDK types
        // its input schema through the `zod/v4` core entry. Both are the same zod
        // runtime, but the two entry points carry distinct type identities, so a
        // single narrowing cast is required at this boundary.
        inputSchema: normalizeMcpInputSchema(tool.inputSchema) as StandardSchemaWithJSON,
      },
      async (args: unknown, context?: McpToolContext) =>
        toMcpToolResult(
          await executeWithAuthoritativeToolReceipt({
            options: agent,
            toolName: tool.name,
            toolTitle: tool.title,
            args,
            execute: () =>
              catalog.executeTool(tool.name, args, {
                signal: context?.mcpReq?.signal,
                notifyProgress: createProgressNotifier(context),
              }),
          }),
        ),
    );
  }

  return server;
}
