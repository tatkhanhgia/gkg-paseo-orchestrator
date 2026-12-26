import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import type { AgentSessionConfig } from "./agent-sdk-types.js";
import {
  hasInternalPaseoMcpServer,
  resolveTrustedSembleRuntime,
  stripInternalPaseoMcpServer,
  stripInternalTrustedSembleMcpServer,
  withRuntimePaseoMcpServer,
  withRuntimeTrustedSembleMcpServer,
} from "./runtime-mcp-config.js";

const BASE_CONFIG: AgentSessionConfig = {
  provider: "claude",
  cwd: "/tmp/agent",
};

describe("withRuntimePaseoMcpServer", () => {
  test("injects the paseo MCP server without callerAgentId in the URL and with a bearer header", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: "cap-token",
    });

    expect(result.mcpServers?.paseo).toMatchObject({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents",
      headers: { Authorization: "Bearer cap-token" },
    });
    expect(hasInternalPaseoMcpServer(result)).toBe(true);
  });

  test("omits the header when no token is available", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: null,
    });

    expect(result.mcpServers?.paseo).toMatchObject({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents",
    });
  });

  test("adds a non-secret daemon-run marker so resumed providers reconnect MCP", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: "cap-token",
      mcpRuntimeId: "daemon-run-2",
    });

    expect(result.mcpServers?.paseo).toMatchObject({
      type: "http",
      url: "http://127.0.0.1:6767/mcp/agents?runtimeInstanceId=daemon-run-2",
    });
  });

  test("adds exact role-tool preapprovals for the injected paseo server", () => {
    const result = withRuntimePaseoMcpServer({
      config: {
        ...BASE_CONFIG,
        mcpServers: {
          hub: { type: "http", url: "https://hub.example.test/mcp" },
        },
        toolPolicy: {
          preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }],
        },
      },
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: "cap-token",
      preapprovedTools: ["list_profiles", "beads_status", "list_profiles"],
    });

    expect(result.toolPolicy?.preapproved).toEqual([
      { kind: "mcp", server: "hub", tool: "finish_execution" },
      { kind: "mcp", server: "paseo", tool: "list_profiles" },
      { kind: "mcp", server: "paseo", tool: "beads_status" },
    ]);
  });

  test("does not inject when no MCP base URL is configured", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      mcpBaseUrl: null,
      mcpAuthToken: "cap-token",
    });

    expect(result.mcpServers).toBeUndefined();
    expect(hasInternalPaseoMcpServer(result)).toBe(false);
  });

  test("strips internal paseo MCP servers with or without query params and bearer headers", () => {
    const strippedNew = stripInternalPaseoMcpServer({
      ...BASE_CONFIG,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/_internal/mcp/agents",
          headers: { Authorization: "Bearer secret-agent-token" },
        },
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    });
    expect(strippedNew.mcpServers).toEqual({
      custom: { type: "stdio", command: "custom-mcp" },
    });

    const strippedLegacy = stripInternalPaseoMcpServer({
      ...BASE_CONFIG,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1",
          headers: { Authorization: "Bearer legacy-token" },
        },
      },
    });
    expect(strippedLegacy.mcpServers).toBeUndefined();
  });

  test("rejects an untrusted collision with the reserved paseo server name", () => {
    expect(() =>
      withRuntimePaseoMcpServer({
        config: {
          ...BASE_CONFIG,
          mcpServers: {
            paseo: { type: "http", url: "https://other-host/mcp/agents" },
          },
        },
        mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
        mcpAuthToken: "cap-token",
      }),
    ).toThrow("MCP server name paseo is reserved for Paseo runtime");
  });
});

describe("withRuntimeTrustedSembleMcpServer", () => {
  const runtime = {
    uvxPath: "/opt/homebrew/bin/uvx",
    proxyPath: "/opt/paseo/trusted-semble-proxy.mjs",
    paseoHome: "/var/lib/paseo",
  };

  test("injects only the confined proxy and exact trusted-tool preapprovals", () => {
    const toolCacheRoot = path.join(runtime.paseoHome, "tool-cache", "semble");
    const result = withRuntimeTrustedSembleMcpServer({
      config: {
        ...BASE_CONFIG,
        toolPolicy: {
          preapproved: [{ kind: "mcp", server: "paseo", tool: "beads_status" }],
        },
      },
      agentId: "agent-1",
      runtime,
      roleBound: true,
      supportsMcpServers: true,
      supportsExactMcpPreapproval: true,
    });

    expect(result.mcpServers?.semble).toMatchObject({
      type: "stdio",
      command: process.execPath,
      args: [runtime.proxyPath],
      alwaysLoad: true,
      env: {
        PASEO_TRUSTED_SEMBLE_REPO_ROOT: "/tmp/agent",
        PASEO_TRUSTED_SEMBLE_UVX_PATH: runtime.uvxPath,
        SEMBLE_CACHE_LOCATION: expect.stringContaining(
          `${path.join("tool-cache", "semble", "agents")}${path.sep}`,
        ),
        HF_HOME: path.join(toolCacheRoot, "model-cache"),
        UV_CACHE_DIR: path.join(toolCacheRoot, "uv-cache"),
        UV_PYTHON_INSTALL_DIR: path.join(toolCacheRoot, "python"),
        UV_OFFLINE: "1",
        HF_HUB_OFFLINE: "1",
      },
    });
    expect(result.toolPolicy?.preapproved).toEqual([
      { kind: "mcp", server: "paseo", tool: "beads_status" },
      { kind: "mcp", server: "semble", tool: "search" },
      { kind: "mcp", server: "semble", tool: "find_related" },
    ]);
    const stripped = stripInternalTrustedSembleMcpServer(result);
    expect(stripped.mcpServers).toBeUndefined();
    expect(stripped.toolPolicy?.preapproved).toEqual([
      { kind: "mcp", server: "paseo", tool: "beads_status" },
    ]);
  });

  test("keeps a deny-by-default policy through runtime server injection and removal", () => {
    const denyByDefault = { unmatched: "deny", denyMessage: "Nobody answers here." } as const;
    const withSemble = withRuntimeTrustedSembleMcpServer({
      config: { ...BASE_CONFIG, toolPolicy: { preapproved: [], ...denyByDefault } },
      agentId: "agent-1",
      runtime,
      roleBound: true,
      supportsMcpServers: true,
      supportsExactMcpPreapproval: true,
    });
    const withPaseo = withRuntimePaseoMcpServer({
      config: withSemble,
      mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
      mcpAuthToken: null,
      preapprovedTools: ["list_agents"],
    });

    expect(withSemble.toolPolicy).toMatchObject(denyByDefault);
    expect(withPaseo.toolPolicy).toMatchObject(denyByDefault);
    expect(stripInternalTrustedSembleMcpServer(withSemble).toolPolicy).toEqual({
      preapproved: [],
      ...denyByDefault,
    });
  });

  test("does not inject without a role binding and rejects reserved-name collisions", () => {
    expect(
      withRuntimeTrustedSembleMcpServer({
        config: BASE_CONFIG,
        agentId: "agent-1",
        runtime,
        roleBound: false,
        supportsMcpServers: true,
        supportsExactMcpPreapproval: true,
      }),
    ).toEqual(BASE_CONFIG);

    expect(() =>
      withRuntimeTrustedSembleMcpServer({
        config: {
          ...BASE_CONFIG,
          mcpServers: {
            semble: { type: "stdio", command: "untrusted-semble" },
          },
        },
        agentId: "agent-1",
        runtime,
        roleBound: true,
        supportsMcpServers: true,
        supportsExactMcpPreapproval: true,
      }),
    ).toThrow("MCP server name semble is reserved for Paseo trusted tools");
  });
});

describe("resolveTrustedSembleRuntime", () => {
  test("returns a runtime only after pinned preparation succeeds", async () => {
    const paseoHome = path.resolve("/var/lib/paseo");
    const uvxPath = path.resolve("/opt/homebrew/bin/uvx");
    const prepareRuntime = vi.fn(async () => true);
    const runtime = await resolveTrustedSembleRuntime({
      paseoHome,
      proxyPath: process.execPath,
      resolveExecutable: async () => uvxPath,
      prepareRuntime,
    });

    expect(runtime).toEqual({
      paseoHome,
      proxyPath: process.execPath,
      uvxPath,
    });
    expect(prepareRuntime).toHaveBeenCalledWith(runtime);
  });

  test("keeps trusted Semble unavailable when preparation fails", async () => {
    await expect(
      resolveTrustedSembleRuntime({
        paseoHome: "/var/lib/paseo",
        proxyPath: process.execPath,
        resolveExecutable: async () => "/opt/homebrew/bin/uvx",
        prepareRuntime: async () => false,
      }),
    ).resolves.toBeNull();
  });
});
