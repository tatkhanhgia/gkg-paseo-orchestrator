import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../../worktree-session.js";
import { createAgentCommand } from "./create.js";
import type { AgentSubscriptions } from "../agent-subscriptions/index.js";
import { createRestartRecovery } from "../restart-recovery/index.js";
import { ForegroundPromptStart } from "../agent-run-state.js";
import type { ManagedAgent } from "../agent-manager.js";
import type { AssignmentEnvelope } from "@getpaseo/protocol/assignment-contract";

const logger = createTestLogger();

function createRealAgentManager(
  storage: AgentStorage,
  clientOptions?: Parameters<typeof createTestAgentClients>[0],
): AgentManager {
  return new AgentManager({
    clients: createTestAgentClients(clientOptions),
    registry: storage,
    logger,
  });
}

async function removeRealAgentManagerWorkdir({
  agentManager,
  storage,
  workdir,
}: {
  agentManager: AgentManager;
  storage: AgentStorage;
  workdir: string;
}): Promise<void> {
  agentManager.prepareForShutdown();
  await Promise.all(agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)));
  await agentManager.flushForShutdown();
  await storage.flush();
  rmSync(workdir, { recursive: true, force: true });
}

// Creates a worktree directory under repoRoot and reports it back as a fresh
// workspace so the command can stamp the agent with it (mirrors the production
// worktree service).
function fakeWorktreeCreator(args: { repoRoot: string; createdWorkspaceId: string }) {
  const worktreePath = join(args.repoRoot, "worktree");
  const workspaceCwd = join(worktreePath, "packages", "app");
  mkdirSync(workspaceCwd, { recursive: true });
  return async (): Promise<CreatePaseoWorktreeWorkflowResult> =>
    ({
      worktree: { worktreePath },
      intent: {},
      workspace: { workspaceId: args.createdWorkspaceId, cwd: workspaceCwd },
      repoRoot: args.repoRoot,
      created: true,
    }) as unknown as CreatePaseoWorktreeWorkflowResult;
}

test("role preflight fails before a session builder can create side effects", async () => {
  const buildSessionConfig = vi.fn(async (config: { provider: string; cwd: string }) => ({
    sessionConfig: config,
  }));
  const createAgent = vi.fn();
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      preflightRoleCreate: vi.fn(() => {
        throw new Error("bundled_policy_pack_missing");
      }),
      createAgent,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
  };

  await expect(
    createAgentCommand(dependencies, {
      kind: "session",
      config: { provider: "codex", cwd: "/tmp/paseo-preflight" },
      workspaceId: "workspace-preflight",
      roleId: "lead",
      labels: {},
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
      buildSessionConfig,
    }),
  ).rejects.toThrow("bundled_policy_pack_missing");
  expect(buildSessionConfig).not.toHaveBeenCalled();
  expect(createAgent).not.toHaveBeenCalled();
});

test("role preflight fails before MCP worktree or workspace creation", async () => {
  const createPaseoWorktree = vi.fn();
  const ensureWorkspaceForCreate = vi.fn();
  const createAgent = vi.fn();
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      preflightRoleCreate: vi.fn(() => {
        throw new Error("bundled_policy_pack_missing");
      }),
      createAgent,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    createPaseoWorktree,
    ensureWorkspaceForCreate,
  };

  await expect(
    createAgentCommand(dependencies, {
      kind: "mcp",
      provider: "codex/gpt-5.5",
      roleId: "lead",
      title: "Preflight failure",
      labels: {},
      runInBackground: true,
      subscribe: false,
      worktree: { worktreeName: "should-not-exist", baseBranch: "main" },
    }),
  ).rejects.toThrow("bundled_policy_pack_missing");
  expect(createPaseoWorktree).not.toHaveBeenCalled();
  expect(ensureWorkspaceForCreate).not.toHaveBeenCalled();
  expect(createAgent).not.toHaveBeenCalled();
});

test("MCP create adopts and rolls back a workspace provisioned by its tool wrapper", async () => {
  const rollbackWorkspaceAfterFailedCreate = vi.fn(async () => undefined);
  const createAgent = vi.fn();
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      preflightRoleCreate: vi.fn(() => {
        throw new Error("workspace_protocol_admission_required: invalid");
      }),
      createAgent,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    rollbackWorkspaceAfterFailedCreate,
  };

  await expect(
    createAgentCommand(dependencies, {
      kind: "mcp",
      provider: "codex/gpt-5.5",
      roleId: "lead",
      title: "Reject invalid protocol",
      cwd: "/tmp/paseo-precreated-workspace",
      workspaceId: "workspace-precreated",
      createdDirectoryWorkspaceId: "workspace-precreated",
      labels: {},
      runInBackground: true,
      subscribe: false,
    }),
  ).rejects.toThrow("workspace_protocol_admission_required: invalid");

  expect(rollbackWorkspaceAfterFailedCreate).toHaveBeenCalledWith("workspace-precreated");
  expect(createAgent).not.toHaveBeenCalled();
});

test("MCP create rolls back a freshly minted directory workspace when later admission fails", async () => {
  const ensureWorkspaceForCreate = vi.fn(async () => "workspace-rollback");
  const rollbackWorkspaceAfterFailedCreate = vi.fn(async () => undefined);
  const createAgent = vi.fn();
  const providerSnapshot = createProviderSnapshotManagerStub();
  providerSnapshot.resolveCreateConfig.mockRejectedValue(new Error("provider admission failed"));
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: { createAgent } as unknown as Parameters<
      typeof createAgentCommand
    >[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger,
    providerSnapshotManager: providerSnapshot.manager,
    ensureWorkspaceForCreate,
    rollbackWorkspaceAfterFailedCreate,
  };

  await expect(
    createAgentCommand(dependencies, {
      kind: "mcp",
      provider: "codex/gpt-5.5",
      title: "Rollback failed create",
      cwd: "/tmp/paseo-rollback",
      labels: {},
      runInBackground: true,
      subscribe: false,
    }),
  ).rejects.toThrow("provider admission failed");

  expect(ensureWorkspaceForCreate).toHaveBeenCalledTimes(1);
  expect(rollbackWorkspaceAfterFailedCreate).toHaveBeenCalledWith("workspace-rollback");
  expect(createAgent).not.toHaveBeenCalled();
});

test("MCP create rolls back a fresh worktree when target protocol admission fails", async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "paseo-worktree-rollback-"));
  const rollbackWorktreeAfterFailedCreate = vi.fn(async () => undefined);
  const createAgent = vi.fn();
  const preflightRoleCreate = vi.fn((input: { cwd?: string }) => {
    if (input.cwd) throw new Error("workspace_protocol_admission_required: invalid");
  });
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: { preflightRoleCreate, createAgent } as unknown as Parameters<
      typeof createAgentCommand
    >[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    createPaseoWorktree: fakeWorktreeCreator({
      repoRoot,
      createdWorkspaceId: "workspace-worktree-rollback",
    }),
    rollbackWorktreeAfterFailedCreate,
  };

  try {
    await expect(
      createAgentCommand(dependencies, {
        kind: "mcp",
        provider: "codex/gpt-5.5",
        roleId: "lead",
        title: "Rollback invalid target",
        cwd: repoRoot,
        labels: {},
        runInBackground: true,
        subscribe: false,
        worktree: { worktreeName: "rollback-target", baseBranch: "main" },
      }),
    ).rejects.toThrow("workspace_protocol_admission_required: invalid");

    expect(preflightRoleCreate).toHaveBeenCalledTimes(2);
    expect(rollbackWorktreeAfterFailedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: expect.objectContaining({ workspaceId: "workspace-worktree-rollback" }),
      }),
    );
    expect(createAgent).not.toHaveBeenCalled();
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("session create forwards clientMessageId to the initial prompt run options", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const streamAgent = vi.fn(() => (async function* noop() {})());
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent: vi.fn(async () => snapshot),
      getAgent: vi.fn(() => snapshot),
      tryRunOutOfBandAuthorized: vi.fn(async () => false),
      hasInFlightRun: vi.fn(() => false),
      startAuthorizedAgentStream: vi.fn(async (...args: Parameters<typeof streamAgent>) =>
        streamAgent(...args),
      ),
      reloadStalePluginSession: async () => {},
      waitForAgentRunStart: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
  };

  await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
    workspaceId: "ws-create-test",
    initialPrompt: "hello from create",
    clientMessageId: "msg-create-1",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  });

  expect(streamAgent).toHaveBeenCalledWith(
    "agent-1",
    "hello from create",
    { clientMessageId: "msg-create-1" },
    expect.any(ForegroundPromptStart),
  );
});

test("session create logs the first prompt under the id it records when the client sent none", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const streamAgent = vi.fn(() => (async function* noop() {})());
  const baseLogger = createTestLogger();
  const childBindings: Array<Record<string, unknown>> = [];
  const spyLogger = {
    ...baseLogger,
    child: (bindings: Record<string, unknown>) => {
      childBindings.push(bindings);
      return baseLogger.child(bindings);
    },
  } as typeof baseLogger;
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent: vi.fn(async () => snapshot),
      getAgent: vi.fn(() => snapshot),
      tryRunOutOfBandAuthorized: vi.fn(async () => false),
      hasInFlightRun: vi.fn(() => false),
      startAuthorizedAgentStream: vi.fn(async (...args: Parameters<typeof streamAgent>) =>
        streamAgent(...args),
      ),
      reloadStalePluginSession: async () => {},
      waitForAgentRunStart: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: spyLogger,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
  };

  await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
    workspaceId: "ws-create-test",
    initialPrompt: "hello from create",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  });

  const recordedId = (
    streamAgent.mock.calls[0] as unknown as [string, unknown, { clientMessageId: string }]
  )[2].clientMessageId;
  expect(recordedId).toEqual(expect.any(String));
  expect(childBindings).toContainEqual({ clientMessageId: recordedId });
});

test("session create validates the requested mode against the provider's modes", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "opencode",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const stub = createProviderSnapshotManagerStub();
  stub.resolveCreateConfig.mockRejectedValue(
    new Error("Invalid mode 'plan' for provider 'opencode'. Available modes: build, myplan"),
  );
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: stub.manager,
  };

  await expect(
    createAgentCommand(dependencies, {
      kind: "session",
      config: { provider: "opencode", cwd: "/tmp/paseo-create-test", modeId: "plan" },
      workspaceId: "ws-create-test",
      labels: {},
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
    }),
  ).rejects.toThrow("Invalid mode 'plan'");

  expect(stub.resolveCreateConfig).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "opencode",
      cwd: "/tmp/paseo-create-test",
      requestedMode: "plan",
    }),
  );
  expect(createAgent).not.toHaveBeenCalled();
});

test("session create rejects caller-forged Council receipt labels before provider work", async () => {
  const createAgent = vi.fn();
  const stub = createProviderSnapshotManagerStub();
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: { createAgent } as unknown as Parameters<
      typeof createAgentCommand
    >[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: stub.manager,
  };

  await expect(
    createAgentCommand(dependencies, {
      kind: "session",
      config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
      workspaceId: "ws-create-test",
      labels: {
        "council.phase": "verdict",
        "council.integrity": "valid",
        "council.report_receipt_version": "1",
      },
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
      buildSessionConfig: async (config) => ({ sessionConfig: config }),
    }),
  ).rejects.toThrow("is daemon-managed");

  expect(stub.resolveCreateConfig).not.toHaveBeenCalled();
  expect(createAgent).not.toHaveBeenCalled();
});

test("session create applies the resolved mode from the provider create config", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "opencode",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const stub = createProviderSnapshotManagerStub();
  stub.resolveCreateConfig.mockResolvedValue({
    modeId: "build",
    providerOptions: { auto_accept: true },
  });
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      preflightRoleCreate: vi.fn(),
      createAgent,
      getAgent: vi.fn(() => snapshot),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: stub.manager,
  };

  await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "opencode", cwd: "/tmp/paseo-create-test", modeId: "build" },
    workspaceId: "ws-create-test",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  });

  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      modeId: "build",
      providerOptions: { auto_accept: true },
    }),
    undefined,
    expect.anything(),
  );
});

test("session create requests unattended provider config for a role-bound launch", async () => {
  const snapshot = {
    id: "agent-role-1",
    provider: "claude",
    cwd: "/tmp/paseo-create-role-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const stub = createProviderSnapshotManagerStub();
  stub.resolveCreateConfig.mockResolvedValue({ modeId: "bypassPermissions" });
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      preflightRoleCreate: vi.fn(),
      createAgent,
      getAgent: vi.fn(() => snapshot),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: stub.manager,
  };

  await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "claude", cwd: "/tmp/paseo-create-role-test" },
    workspaceId: "ws-create-role-test",
    roleId: "lead",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    buildSessionConfig: async (config) => ({ sessionConfig: config }),
  });

  expect(stub.resolveCreateConfig).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "claude",
      unattended: true,
    }),
  );
  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({ modeId: "bypassPermissions" }),
    undefined,
    expect.objectContaining({ roleId: "lead" }),
  );
});

test("session create leaves an ordinary interactive launch attended", async () => {
  const snapshot = {
    id: "agent-interactive-1",
    provider: "claude",
    cwd: "/tmp/paseo-create-interactive-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const stub = createProviderSnapshotManagerStub();
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent: vi.fn(async () => snapshot),
      getAgent: vi.fn(() => snapshot),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: stub.manager,
  };

  await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "claude", cwd: "/tmp/paseo-create-interactive-test" },
    workspaceId: "ws-create-interactive-test",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
    buildSessionConfig: async (config) => ({ sessionConfig: config }),
  });

  expect(stub.resolveCreateConfig).toHaveBeenCalledWith(
    expect.objectContaining({ unattended: false }),
  );
});

test("mcp create accepts provider-only internal input and leaves model undefined", async () => {
  const assignment: AssignmentEnvelope = {
    version: 1,
    disposition: "peer-execution",
    objective: "Inspect the provider default.",
    effectClass: "read-only",
    mutationBoundary: { mode: "no-write" },
    externalEffectBoundary: { mode: "denied" },
    evidence: "Return provider resolution evidence.",
    handbackAndStop: "Stop after handback.",
  };
  const snapshot = {
    id: "agent-1",
    provider: "claude",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      preflightRoleCreate: vi.fn(),
      createAgent,
      getAgent: vi.fn(() => snapshot),
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: {
      resolveCreateConfig: vi.fn(async (input) => {
        expect(input.provider).toBe("claude");
        expect(input.unattended).toBe(true);
        return {};
      }),
    } as Parameters<typeof createAgentCommand>[0]["providerSnapshotManager"],
  };

  await createAgentCommand(dependencies, {
    kind: "mcp",
    provider: "claude",
    roleId: "peer",
    assignment,
    cwd: "/tmp/paseo-create-test",
    workspaceId: "ws-create-test",
    title: "provider default",
    initialPrompt: "hello",
    subscribe: false,
  });

  expect(createAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "claude",
      model: undefined,
    }),
    undefined,
    expect.objectContaining({
      workspaceId: "ws-create-test",
      roleId: "peer",
      assignment,
      assignmentAssigner: { kind: "human-session" },
    }),
  );
});

test("session create stamps the requested workspaceId when no worktree setup runs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);

  try {
    const { snapshot } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-source",
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
      },
    );

    const stored = await storage.get(snapshot.id);
    expect(stored?.workspaceId).toBe("ws-source");
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("mcp create stamps the new worktree's workspaceId, not the parent's", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;

  try {
    const { snapshot: parent } = await createAgentCommand(
      { agentManager, agentStorage: storage, logger, providerSnapshotManager },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-parent",
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
      },
    );

    const { snapshot: child } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager,
        createPaseoWorktree: fakeWorktreeCreator({
          repoRoot: workdir,
          createdWorkspaceId: "ws-new-worktree",
        }),
      },
      {
        kind: "mcp",
        provider: "codex/gpt-5.4",
        title: "child",
        initialPrompt: "do the thing",
        subscribe: false,
        callerAgentId: parent.id,
        worktree: { worktreeName: "feature", baseBranch: "main" },
      },
    );

    const storedChild = await storage.get(child.id);
    expect(storedChild?.workspaceId).toBe("ws-new-worktree");
    expect(child.cwd).toBe(join(workdir, "worktree", "packages", "app"));
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("mcp child creation keeps the parent workspace while pinning the requested child cwd", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-child-cwd-test-"));
  const childCwd = join(workdir, "child");
  mkdirSync(childCwd, { recursive: true });
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;

  try {
    const { snapshot: parent } = await createAgentCommand(
      { agentManager, agentStorage: storage, logger, providerSnapshotManager },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-parent",
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
        buildSessionConfig: async (config) => ({ sessionConfig: config }),
      },
    );

    const { snapshot: child } = await createAgentCommand(
      { agentManager, agentStorage: storage, logger, providerSnapshotManager },
      {
        kind: "mcp",
        provider: "codex/gpt-5.4",
        title: "child cwd",
        runInBackground: true,
        subscribe: false,
        callerAgentId: parent.id,
        cwd: "child",
      },
    );

    expect(child.cwd).toBe(childCwd);
    expect((await storage.get(child.id))?.workspaceId).toBe("ws-parent");
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("mcp create exposes the created worktree before dispatching the initial prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-worktree-callback-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const createdWorktree = await fakeWorktreeCreator({
    repoRoot: workdir,
    createdWorkspaceId: "ws-created-worktree",
  })();
  let observed:
    | {
        createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
        lifecycle: ManagedAgent["lifecycle"] | null;
      }
    | undefined;
  let markCallbackStarted!: () => void;
  let releaseCallback!: () => void;
  const callbackStarted = new Promise<void>((resolve) => {
    markCallbackStarted = resolve;
  });
  const callbackGate = new Promise<void>((resolve) => {
    releaseCallback = resolve;
  });

  try {
    const createPromise = createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: {
          async resolveCreateConfig() {
            return {};
          },
        },
        createPaseoWorktree: async () => createdWorktree,
      },
      {
        kind: "mcp",
        provider: "codex",
        cwd: workdir,
        title: "worktree callback",
        initialPrompt: "Say done.",
        subscribe: false,
        worktree: { worktreeName: "feature", baseBranch: "main" },
        onCreated: async ({ agentId, createdWorktree: callbackWorktree }) => {
          observed = {
            createdWorktree: callbackWorktree,
            lifecycle: agentManager.getAgent(agentId)?.lifecycle ?? null,
          };
          markCallbackStarted();
          await callbackGate;
        },
      },
    );

    await callbackStarted;
    expect(observed).toEqual({ createdWorktree, lifecycle: "idle" });
    releaseCallback();
    await createPromise;
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("session create keeps the prompt title after the initial prompt settles", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-title-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const title = "Implement auth retries with backoff";

  try {
    const { snapshot } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-title-source",
        initialPrompt: `${title}\n\ninclude tests`,
        labels: {},
        provisionalTitle: title,
        firstAgentContext: { attachments: [] },
      },
    );

    const created = await storage.get(snapshot.id);
    expect(created?.title).toBe(title);

    await agentManager.waitForAgentEvent(snapshot.id, { waitForActive: true });

    const settled = await storage.get(snapshot.id);
    expect(settled?.title).toBe(title);
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("session create keeps an explicit title after the initial prompt settles", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-explicit-title-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const title = "Explicit override";

  try {
    const { snapshot } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir, title },
        workspaceId: "ws-explicit-title-source",
        initialPrompt: "Implement auth retries with backoff",
        labels: {},
        provisionalTitle: title,
        firstAgentContext: { attachments: [] },
      },
    );

    const created = await storage.get(snapshot.id);
    expect(created?.title).toBe(title);

    await agentManager.waitForAgentEvent(snapshot.id, { waitForActive: true });

    const settled = await storage.get(snapshot.id);
    expect(settled?.title).toBe(title);
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test.each([
  { promptStarts: true, expected: ["subscribe", "prompt"] },
  // Nothing will ever settle a watch on a run that never started, so it is withdrawn.
  { promptStarts: false, expected: ["subscribe", "prompt", "unsubscribe"] },
])(
  "mcp create stores the caller's watch before the initial prompt (prompt starts: $promptStarts)",
  async ({ promptStarts, expected }) => {
    const workdir = mkdtempSync(join(tmpdir(), "create-agent-subscribe-test-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const events: string[] = [];
    const agentManager = createRealAgentManager(storage, {
      onStartTurn: () => {
        events.push("prompt");
        if (!promptStarts) throw new Error("provider refused the prompt");
      },
    });
    const providerSnapshotManager = createProviderSnapshotManagerStub().manager;
    const agentSubscriptions = {
      subscribe: async () => void events.push("subscribe"),
      unsubscribe: async () => void events.push("unsubscribe"),
    } as unknown as AgentSubscriptions;

    try {
      const caller = await agentManager.createAgent(
        { provider: "codex", cwd: workdir },
        undefined,
        { workspaceId: "ws-caller" },
      );
      await createAgentCommand(
        {
          agentManager,
          agentStorage: storage,
          logger,
          providerSnapshotManager,
          agentSubscriptions,
        },
        {
          kind: "mcp",
          provider: "codex/gpt-5.4",
          title: "watched child",
          cwd: workdir,
          initialPrompt: "do the thing",
          runInBackground: true,
          subscribe: true,
          callerAgentId: caller.id,
        },
      );

      expect(events).toEqual(expected);
    } finally {
      await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
    }
  },
);

test("a daemon that dies before a watched child's first prompt tells the watcher after restart", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-subscribe-crash-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  try {
    const caller = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "ws-caller",
    });
    // The create never gets past this point, as if the daemon died here.
    const childId = await new Promise<string>((reached) => {
      void createAgentCommand(
        {
          agentManager,
          agentStorage: storage,
          logger,
          providerSnapshotManager: createProviderSnapshotManagerStub().manager,
          agentSubscriptions: {
            subscribe: async () => {},
          } as unknown as AgentSubscriptions,
        },
        {
          kind: "mcp",
          provider: "codex/gpt-5.4",
          title: "watched child",
          cwd: workdir,
          initialPrompt: "do the thing",
          runInBackground: true,
          subscribe: true,
          callerAgentId: caller.id,
          onCreated: ({ agentId }) => {
            reached(agentId);
            return new Promise<void>(() => {});
          },
        },
      );
    });
    await storage.flush();

    const told: string[] = [];
    const recovery = createRestartRecovery({
      storage: new AgentStorage(join(workdir, "agents"), logger),
      settings: () => ({ enabled: false, prompt: "" }),
      eligible: async () => true,
      dispatch: async () => {},
      interrupted: async (agentId) => void told.push(agentId),
      report: () => {},
    });
    await recovery.prepareStartup();
    await recovery.reportInterrupted();

    await expect.poll(() => told, { timeout: 10_000 }).toEqual([childId]);
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});

test("session create with an internal config skips provider session persistence", async () => {
  const snapshot = {
    id: "agent-1",
    provider: "codex",
    cwd: "/tmp/paseo-create-test",
    runtimeInfo: null,
  } as ManagedAgent;
  const createAgent = vi.fn(async () => snapshot);
  const dependencies: Parameters<typeof createAgentCommand>[0] = {
    agentManager: {
      createAgent,
    } as unknown as Parameters<typeof createAgentCommand>[0]["agentManager"],
    agentStorage: {} as Parameters<typeof createAgentCommand>[0]["agentStorage"],
    logger: createTestLogger(),
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
  };
  const input = {
    kind: "session" as const,
    workspaceId: "ws-create-test",
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  };

  await createAgentCommand(dependencies, {
    ...input,
    config: { provider: "codex", cwd: "/tmp/paseo-create-test", internal: true },
  });
  await createAgentCommand(dependencies, {
    ...input,
    config: { provider: "codex", cwd: "/tmp/paseo-create-test" },
  });

  expect(createAgent).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ provider: "codex", internal: true }),
    undefined,
    expect.objectContaining({ persistSession: false }),
  );
  expect(createAgent.mock.calls[1]?.[0]).not.toHaveProperty("internal");
  expect(createAgent.mock.calls[1]?.[2]).not.toHaveProperty("persistSession");
});

test("session create records inline images on the first user message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "create-agent-inline-image-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = createRealAgentManager(storage);
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  try {
    const { snapshot } = await createAgentCommand(
      {
        agentManager,
        agentStorage: storage,
        logger,
        paseoHome: workdir,
        providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      },
      {
        kind: "session",
        config: { provider: "codex", cwd: workdir },
        workspaceId: "ws-inline-image",
        initialPrompt: "What is in this image?",
        images: [{ data: imageBytes.toString("base64"), mimeType: "image/png" }],
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
      },
    );

    await vi.waitFor(async () => {
      const firstMessage = (await agentManager.getTimeline(snapshot.id)).find(
        (item) => item.type === "user_message",
      );
      expect(firstMessage?.images).toMatchObject([
        { fileName: "image.png", mimeType: "image/png" },
      ]);
    });
  } finally {
    await removeRealAgentManagerWorkdir({ agentManager, storage, workdir });
  }
});
