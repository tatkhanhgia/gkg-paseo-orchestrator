import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { AgentRunState, ForegroundPromptStart } from "./agent-run-state.js";
import {
  createAgentSubscriptions,
  createMemoryAgentSubscriptionStore,
  createSubscriptionObservation,
  type AgentSubscriptionStore,
  type AgentSubscriptions,
} from "./agent-subscriptions/index.js";
import type { AgentMessageDelivery } from "./agent-messages/index.js";
import { createTestAgentMessages } from "../test-utils/agent-messages.js";
import { parseAgentMessage, parseAgentMessages } from "./agent-messages/index.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realpathSync } from "node:fs";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { homedir, tmpdir } from "node:os";
import { z } from "zod";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createAgentMcpServer as createAgentMcpServerWithDependencies } from "./mcp-server.js";
import { createPaseoToolCatalog } from "./tools/paseo-tools.js";
import { WorkspaceInspectPayloadSchema } from "./discovery-projections.js";
import { PaseoToolInputError } from "./tools/types.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { ensureAgentLoaded } from "./agent-loading.js";
import { prepareLeadHandoff, transitionLeadHandoff } from "./lead-handoffs.js";
import { AgentManager, type ManagedAgent } from "./agent-manager.js";
import { AgentStorage, type StoredAgentRecord } from "./agent-storage.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { OmpAgentClient } from "./providers/omp/agent.js";
import { FakeOmp } from "./providers/omp/test-utils/fake-omp.js";
import {
  AgentTurnStartCanceledError,
  type AgentClient,
  type AgentMode,
  type AgentPermissionRequest,
  type AgentPromptInput,
  type AgentProvider,
  type AgentRunResult,
  type AgentSession,
  type AgentStreamEvent,
  type ProviderSnapshotEntry,
} from "./agent-sdk-types.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";
import {
  AgentPermissionRequestPayloadSchema,
  AgentSnapshotPayloadSchema,
} from "@getpaseo/protocol/messages";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "../workspace-registry.js";
import type {
  CreateScheduleInput,
  StoredSchedule,
  UpdateScheduleInput,
} from "@getpaseo/protocol/schedule/types";
import type { ScheduleService } from "../schedule/service.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import {
  createPaseoWorktree as createPaseoWorktreeService,
  type CreatePaseoWorktreeInput,
} from "../paseo-worktree-service.js";
import {
  createPaseoWorktreeWorkflow,
  type CreatePaseoWorktreeWorkflowFn,
} from "../worktree-session.js";
import { createWorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { createTestRegistries } from "../test-fixtures/reconciliation-registries.js";
import { WorkspaceGitServiceImpl } from "../workspace-git-service.js";
import { createTestProjectConfigStore } from "../../test-utils/project-config-store.js";
import { WorkspaceAutoName } from "../workspace-auto-name.js";
import { createGitMutationService } from "../session/git-mutation/git-mutation-service.js";
import type { GeneratedWorkspaceName } from "../worktree-branch-name-generator.js";
import type { ForgeService } from "../../services/forge-service.js";
import { areEquivalentPaths } from "../../utils/path.js";
import { createTerminalManager, type TerminalManager } from "../../terminal/terminal-manager.js";
import { startWorkerTerminalManager } from "../../terminal/worker-terminal-manager.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { PaseoRoleId } from "@getpaseo/protocol/role-binding";
import { PASEO_TOOL_NAMES } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { MutableDaemonConfigSchema, type AgentProfile } from "@getpaseo/protocol/messages";
import type { DaemonConfigStore } from "../daemon-config-store.js";
import type { BrowserToolsBroker, BrowserToolsExecuteInput } from "../browser-tools/broker.js";
import type { BrowserToolsResponsePayload } from "../browser-tools/errors.js";
import { materializeAssignmentContract } from "./assignment-contract.js";
import {
  assignmentExternalEffectBoundaryFor,
  type AssignmentEffectClass,
} from "@getpaseo/protocol/assignment-contract";
import { createDefaultSlpBundledPolicyRegistry } from "../policy/bundled/slp.js";
import { ROLE_TOOL_CEILINGS } from "../policy/bundled/slp/role-profiles.js";
import { applyRolePaseoToolPolicy } from "./role-binding.js";
import { attentionQuestionCoalescingKey } from "../policy/bundled/slp/coordination-policy.js";

const REPO_CWD = resolvePath("/tmp/repo");
const TARGET_CWD = resolvePath("/tmp/target");
const BROWSER_WORKSPACE_ID = "wks_browser_tools";
const slpContribution = createDefaultSlpBundledPolicyRegistry().resolveActive("slp").contribution;

interface LooseSafeParseResult {
  success: boolean;
  data: unknown;
  error: {
    issues: Array<{ path: Array<string | number>; message: string; code: string }>;
  };
}

interface LooseInputSchema {
  safeParseAsync(input: unknown): Promise<LooseSafeParseResult>;
}

interface LooseStructuredContent {
  [key: string]: unknown;
}

interface LooseContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface RegisteredMcpTool {
  inputSchema: LooseInputSchema;
  description?: string;
  callback?: (
    input: unknown,
    extra?: unknown,
  ) => Promise<{
    structuredContent: LooseStructuredContent;
    content?: LooseContentBlock[];
  }>;
  handler?: (input: unknown) => Promise<{
    structuredContent: LooseStructuredContent;
    content?: LooseContentBlock[];
  }>;
}

interface RegisteredMcpToolWithHandler extends RegisteredMcpTool {
  handler: (input: unknown) => Promise<{
    structuredContent: LooseStructuredContent;
    content?: LooseContentBlock[];
  }>;
}

const subscriptionServices: AgentSubscriptions[] = [];
afterEach(async () => {
  for (const service of subscriptionServices.splice(0)) await service.close();
});
const serverSubscriptionStores = new WeakMap<object, AgentSubscriptionStore>();
const serverSubscriptions = new WeakMap<object, AgentSubscriptions>();
const serverDeliveries = new WeakMap<object, AgentMessageDelivery>();
const toolDeliveries = new WeakMap<object, AgentMessageDelivery>();

function lookupTool(
  server: Awaited<ReturnType<typeof createAgentMcpServer>>,
  name: string,
): RegisteredMcpTool | undefined {
  const tools: Record<string, RegisteredMcpTool> = Reflect.get(server, "_registeredTools");
  return tools[name];
}

function registeredTool(
  server: Awaited<ReturnType<typeof createAgentMcpServer>>,
  name: string,
): RegisteredMcpToolWithHandler {
  const tool = lookupTool(server, name);
  if (!tool) {
    throw new Error(`MCP tool not registered: ${name}`);
  }
  const handler = tool.handler ?? tool.callback;
  if (!handler) {
    throw new Error(`MCP tool has no callable handler: ${name}`);
  }
  const registered = { ...tool, handler };
  const delivery = serverDeliveries.get(server);
  if (delivery) toolDeliveries.set(registered, delivery);
  return registered;
}

async function invokeToolWithParsedInput(
  tool: RegisteredMcpToolWithHandler,
  input: Record<string, unknown>,
  awaitDispatch = true,
) {
  const parsed = await tool.inputSchema.safeParseAsync(input);
  expect(parsed.success).toBe(true);
  const response = await tool.handler(parsed.data);
  if (awaitDispatch && response.structuredContent.deliveryStatus === "queued") {
    await toolDeliveries
      .get(tool)!
      .waitForDispatch(input.agentId as string, new AbortController().signal);
  }
  return response;
}

async function sendMcpAndAwaitDispatch(
  client: Client,
  server: object,
  input: Record<string, unknown>,
) {
  const response = await client.callTool({ name: "send_agent_prompt", arguments: input });
  await serverDeliveries
    .get(server)!
    .waitForDispatch(input.agentId as string, new AbortController().signal);
  return response;
}

function agentsOf(response: {
  structuredContent: LooseStructuredContent;
}): Array<Record<string, unknown>> {
  return z.array(z.record(z.string(), z.unknown())).parse(response.structuredContent.agents);
}

function expectSingleTextContent(response: { content?: LooseContentBlock[] }): string {
  const content = response.content ?? [];
  expect(content).toHaveLength(1);
  const block = content[0];
  expect(block?.type).toBe("text");
  return z.string().min(1).parse(block?.text);
}

async function waitForWorkspaceTitle(
  workspaceRecords: Map<string, PersistedWorkspaceRecord>,
  workspaceId: string,
  title: string,
): Promise<void> {
  await vi.waitFor(() => expect(workspaceRecords.get(workspaceId)?.title).toBe(title), {
    timeout: 5_000,
  });
}

async function removeTempDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function removeAgentStateDir(
  agentManager: AgentManager,
  storage: AgentStorage,
  path: string,
): Promise<void> {
  await agentManager.flush();
  await storage.flush();
  await removeTempDir(path);
}

type AgentManagerSpies = ReturnType<typeof buildAgentManagerSpies>;
type AgentStorageSpies = ReturnType<typeof buildAgentStorageSpies>;

interface TestDeps {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  spies: {
    agentManager: AgentManagerSpies;
    agentStorage: AgentStorageSpies;
  };
}

function expectAgentMessageStreamed(
  streamAgent: { mock: { calls: unknown[][] } },
  input: { targetId: string; senderId: string; text: string },
): void {
  const call = streamAgent.mock.calls.find(([agentId]) => agentId === input.targetId);
  const message = typeof call?.[1] === "string" ? parseAgentMessage(call[1]) : null;
  expect(message).toMatchObject({
    source: { kind: "agent-message", agentId: input.senderId },
    text: input.text,
  });
  expect(call?.[2]).toEqual({ clientMessageId: message?.id });
}

function buildAgentManagerSpies() {
  const tryRunOutOfBand = vi.fn().mockReturnValue(false);
  const streamAgent = vi.fn(
    (agentId: string, _prompt: unknown, _options: unknown, start?: ForegroundPromptStart) => {
      const runs = new AgentRunState();
      const run = runs.createPendingRun(agentId);
      runs.settleForegroundStart(run, { status: "started", turnId: `${agentId}-turn` });
      start?.bind(run);
      return (async function* noop() {})();
    },
  );
  return {
    createAgent: vi.fn(),
    waitForAgentEvent: vi.fn().mockResolvedValue({
      status: "idle",
      permission: null,
      lastMessage: null,
    }),
    assertSettingsMutationAllowedDuringSwitch: vi.fn(),
    setAgentMode: vi.fn().mockResolvedValue(undefined),
    setAgentModel: vi.fn().mockResolvedValue(undefined),
    setAgentThinkingOption: vi.fn().mockResolvedValue(undefined),
    setAgentOptions: vi.fn().mockResolvedValue(undefined),
    setLabels: vi.fn().mockResolvedValue(undefined),
    setTitle: vi.fn().mockResolvedValue(undefined),
    updateAgentMetadata: vi.fn().mockResolvedValue(undefined),
    archiveAgent: vi.fn().mockResolvedValue({ archivedAt: new Date().toISOString() }),
    unarchiveSnapshot: vi.fn().mockResolvedValue(false),
    notifyAgentState: vi.fn(),
    getAgent: vi.fn(),
    getProviderRoleBindingSupport: vi.fn(),
    getAgentBackgroundWorkSummary: vi.fn().mockReturnValue(undefined),
    listAgentBackgroundWork: vi.fn().mockReturnValue([]),
    getAgentWaitingOn: vi.fn().mockReturnValue(0),
    getAgentLocalWaitingOn: vi.fn().mockReturnValue(0),
    getLastAssistantMessage: vi.fn().mockResolvedValue(null),
    listAgents: vi.fn().mockReturnValue([]),
    getTimeline: vi.fn().mockReturnValue([]),
    getContinuityTimeline: vi.fn().mockReturnValue([]),
    resumeAgentFromPersistence: vi.fn(),
    hasStoredHistory: vi.fn().mockResolvedValue(false),
    appendTimelineItem: vi.fn().mockResolvedValue(undefined),
    emitLiveTimelineItem: vi.fn().mockResolvedValue(undefined),
    getPluginTools: () => [],
    effectiveOptionsFor: (_provider: string, own?: Record<string, unknown>) => own ?? {},
    reloadStalePluginSession: async () => {},
    hasInFlightRun: vi.fn().mockReturnValue(false),
    hasPendingTurnWork: vi.fn().mockReturnValue(false),
    hasPendingWakeup: vi.fn().mockReturnValue(false),
    wasTurnNotificationOnly: vi.fn().mockReturnValue(false),
    isRunTriggeredOnlyByNotificationFrom: vi.fn().mockReturnValue(false),
    wasTurnTriggeredOnlyByNotificationFrom: vi.fn().mockReturnValue(false),
    canSteer: vi.fn().mockReturnValue(false),
    hasPendingPermissions: () => false,
    steerOrReplaceActiveTurn: async () => ({ status: "inactive" as const }),
    // Like AgentManager: the authorized entry point checks the write lease, then delegates.
    steerOrReplaceActiveTurnAuthorized(
      this: { steerOrReplaceActiveTurn: (...args: unknown[]) => unknown },
      ...args: unknown[]
    ) {
      return this.steerOrReplaceActiveTurn(...args);
    },
    tryRunOutOfBand,
    tryRunOutOfBandAuthorized: tryRunOutOfBand,
    subscribe: vi.fn().mockReturnValue(() => {}),
    onStop: () => () => {},
    streamAgent,
    startAuthorizedAgentStream: streamAgent,
    replaceAgentRun: vi.fn(() => (async function* noop() {})()),
    waitForAgentRunStart: vi.fn().mockResolvedValue(undefined),
    respondToPermission: vi.fn(),
    cancelAgentRun: vi.fn(),
    getPendingPermissions: vi.fn(),
    getRegisteredProviderIds: vi.fn().mockReturnValue(["claude"]),
    preflightRoleCreate: vi.fn(),
    resolveSlpPolicyForRoleBinding: vi.fn(() => slpContribution),
    resolveActiveSlpPolicy: vi.fn(() => slpContribution),
    assertAttentionQuestionTargetSupport: vi.fn(),
    listDraftControls: vi.fn(),
  };
}

function buildAgentStorageSpies() {
  return {
    get: vi.fn().mockResolvedValue(null),
    getCached: vi.fn().mockReturnValue(null),
    setTitle: vi.fn().mockResolvedValue(undefined),
    upsert: vi.fn().mockResolvedValue(undefined),
    setInterruptedTurn: vi.fn().mockResolvedValue(undefined),
    applySnapshot: vi.fn(),
    listActive: vi.fn().mockResolvedValue([]),
    listByWorkspaces: vi.fn().mockResolvedValue([]),
    lastUserMessageAtByWorkspace: async () => new Map<string, string>(),
    remove: vi.fn(),
  };
}

function createTestDeps(): TestDeps {
  const agentManagerSpies = buildAgentManagerSpies();
  const agentStorageSpies = buildAgentStorageSpies();

  return {
    agentManager: agentManagerSpies as unknown as AgentManager,
    agentStorage: agentStorageSpies as unknown as AgentStorage,
    spies: {
      agentManager: agentManagerSpies,
      agentStorage: agentStorageSpies,
    },
  };
}

function createTerminalManagerStub(overrides: Partial<TerminalManager> = {}): TerminalManager {
  return {
    getTerminals: vi.fn().mockResolvedValue([]),
    createTerminal: vi.fn(),
    registerCwdEnv: vi.fn(),
    getTerminal: vi.fn(),
    getTerminalState: vi.fn().mockResolvedValue(null),
    killTerminal: vi.fn(),
    killTerminalAndWait: vi.fn().mockResolvedValue(undefined),
    captureTerminal: vi.fn().mockResolvedValue({ lines: [], totalLines: 0 }),
    listDirectories: vi.fn().mockReturnValue([]),
    killAll: vi.fn(),
    subscribeTerminalsChanged: vi.fn().mockReturnValue(() => {}),
    subscribeTerminalWorkspaceContributionChanged: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  } as unknown as TerminalManager;
}

type ProviderSnapshotManagerStub = ReturnType<typeof createProviderSnapshotManagerStub>;

interface ConfigureProviderEntry {
  provider: AgentProvider;
  label?: string;
  description?: string;
  enabled?: boolean;
  defaultModeId?: string;
  modes?: AgentMode[];
}

// Builds a ProviderSnapshotEntry for tests that need to configure listProviders /
// getProvider directly. Mirrors the shape MCP server reads from the manager:
// status: "ready" for enabled+available, "unavailable" for disabled.
function buildSnapshotEntry(entry: ConfigureProviderEntry): ProviderSnapshotEntry {
  const enabled = entry.enabled ?? true;
  if (!enabled) {
    return {
      provider: entry.provider,
      status: "unavailable",
      enabled: false,
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.defaultModeId !== undefined ? { defaultModeId: entry.defaultModeId } : {}),
      modes: [],
    };
  }
  return {
    provider: entry.provider,
    status: "ready",
    enabled: true,
    ...(entry.label !== undefined ? { label: entry.label } : {}),
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    ...(entry.defaultModeId !== undefined ? { defaultModeId: entry.defaultModeId } : {}),
    modes: entry.modes ?? [],
  };
}

// Shared helper used by ~60 create_agent / update_agent / list_agents tests that
// only need a "normal" provider catalog (claude, codex, opencode). OpenCode
// create-config behavior delegates to the production provider client.
//
// NOTE: This is NOT a registry. It directly configures the public stub surface.
// Per-test customization is done by overriding individual stub methods after
// calling this helper.
interface ConfigureOpenCodeProviderStubOptions {
  customOpenCodeProvider?: AgentProvider;
}

function configureOpenCodeProviderStub(
  stub: ProviderSnapshotManagerStub,
  options: ConfigureOpenCodeProviderStubOptions = {},
): void {
  const claudeModes: AgentMode[] = [
    { id: "default", label: "Default", description: "Ask first" },
    { id: "plan", label: "Plan", description: "Read only" },
    { id: "bypassPermissions", label: "Bypass", description: "No prompts", isUnattended: true },
  ];
  const codexModes: AgentMode[] = [
    { id: "default", label: "Default", description: "Default" },
    { id: "read-only", label: "Read only", description: "No writes" },
    { id: "auto", label: "Auto", description: "Auto" },
    { id: "full-access", label: "Full Access", description: "No prompts", isUnattended: true },
  ];
  const opencodeModes: AgentMode[] = [
    { id: "build", label: "Build", description: "Can edit" },
    { id: "plan", label: "Plan", description: "Read-only" },
    { id: "paseo-custom", label: "Paseo Custom", description: "Custom OpenCode agent" },
  ];
  const entries: ProviderSnapshotEntry[] = [
    buildSnapshotEntry({
      provider: "claude",
      label: "Claude",
      description: "Anthropic Claude",
      defaultModeId: "default",
      modes: claudeModes,
    }),
    buildSnapshotEntry({
      provider: "codex",
      label: "Codex",
      description: "OpenAI Codex",
      defaultModeId: "default",
      modes: codexModes,
    }),
    buildSnapshotEntry({
      provider: "opencode",
      label: "OpenCode",
      description: "OpenCode agent",
      defaultModeId: "build",
      modes: opencodeModes,
    }),
  ];
  const customOpenCodeModes: AgentMode[] = [
    ...opencodeModes,
    { id: "paseo-custom", label: "Paseo Custom" },
  ];
  if (options.customOpenCodeProvider) {
    entries.push(
      buildSnapshotEntry({
        provider: options.customOpenCodeProvider,
        label: "OpenCode Custom",
        description: "Custom OpenCode agent",
        defaultModeId: "build",
        modes: customOpenCodeModes,
      }),
    );
  }
  const modesByProvider: Record<string, AgentMode[]> = {
    claude: claudeModes,
    codex: codexModes,
    opencode: opencodeModes,
  };
  if (options.customOpenCodeProvider) {
    modesByProvider[options.customOpenCodeProvider] = customOpenCodeModes;
  }

  stub.listRegisteredProviderIds.mockReturnValue(entries.map((entry) => entry.provider));
  stub.hasProvider.mockImplementation((provider) =>
    Object.prototype.hasOwnProperty.call(modesByProvider, provider),
  );
  stub.getProviderLabel.mockImplementation((provider) => {
    const entry = entries.find((e) => e.provider === provider);
    return entry?.label ?? provider;
  });
  stub.listProviders.mockImplementation(async (input) => {
    const opts = (input ?? {}) as { providers?: AgentProvider[] };
    if (!opts.providers) return entries;
    const filter = new Set(opts.providers);
    return entries.filter((e) => filter.has(e.provider));
  });
  stub.getProvider.mockImplementation(async (input) => {
    const opts = input as { provider: AgentProvider };
    const entry = entries.find((e) => e.provider === opts.provider);
    if (!entry) throw new Error(`Provider ${opts.provider} is not configured`);
    return entry;
  });
  stub.listModels.mockResolvedValue([]);
  stub.listModes.mockImplementation(async (input) => {
    const opts = input as { provider: AgentProvider };
    return modesByProvider[opts.provider] ?? [];
  });
  stub.resolveCreateConfig.mockImplementation(async (input) => {
    const opts = input as {
      provider: AgentProvider;
      requestedMode: string | undefined;
      providerOptions: Record<string, unknown> | undefined;
    };
    return { modeId: opts.requestedMode, providerOptions: opts.providerOptions };
  });
}

// Quick helper: returns a manager configured with the standard OpenCode catalog.
function createOpenCodeManager(options?: ConfigureOpenCodeProviderStubOptions): {
  manager: ProviderSnapshotManagerStub["manager"];
  stub: ProviderSnapshotManagerStub;
} {
  const stub = createProviderSnapshotManagerStub();
  configureOpenCodeProviderStub(stub, options);
  return { manager: stub.manager, stub };
}

// Quick helper: returns a bare stub manager seam. Use when the test does not
// care about provider behavior at all (terminal tests, schema-only tests,
// stored-agent listing tests where the stored agent's provider just needs to
// be in listRegisteredProviderIds).
function createClaudeOnlyManager(): ProviderSnapshotManagerStub["manager"] {
  const stub = createProviderSnapshotManagerStub();
  stub.listRegisteredProviderIds.mockReturnValue(["claude"]);
  stub.hasProvider.mockImplementation((provider) => provider === "claude");
  return stub.manager;
}

function createStoredRecord(overrides: Partial<StoredAgentRecord> = {}): StoredAgentRecord {
  const now = "2026-04-11T00:00:00.000Z";
  return {
    id: "stored-agent",
    provider: "claude",
    cwd: "/tmp/stored-project",
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    lastUserMessageAt: null,
    title: "Stored agent",
    labels: {},
    lastStatus: "closed",
    lastModeId: "default",
    config: {
      modeId: "default",
      model: "claude-sonnet-4-20250514",
    },
    runtimeInfo: {
      provider: "claude",
      sessionId: "session-123",
      model: "claude-sonnet-4-20250514",
    },
    features: [],
    persistence: {
      provider: "claude",
      sessionId: "session-123",
    },
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    internal: false,
    archivedAt: "2026-04-12T00:00:00.000Z",
    ...overrides,
  };
}

function createActiveStoredRecord(overrides: Partial<StoredAgentRecord> = {}): StoredAgentRecord {
  return createStoredRecord({ archivedAt: null, ...overrides });
}

function createTestRoleBinding(
  roleId: PaseoRoleId,
  requestedEffectClass?: AssignmentEffectClass,
): NonNullable<StoredAgentRecord["roleBinding"]> {
  let readership: "full" | "assignment-only" | "governance-only";
  if (roleId === "lead") {
    readership = "full";
  } else if (roleId === "peer") {
    readership = "assignment-only";
  } else {
    readership = "governance-only";
  }
  let disposition: "lead-direct" | "peer-execution" | "supervision" = "lead-direct";
  if (roleId === "peer") disposition = "peer-execution";
  if (roleId === "supervisor") disposition = "supervision";
  const effectClass = requestedEffectClass ?? (roleId === "lead" ? "mutating" : undefined);
  const assignmentContract = effectClass
    ? materializeAssignmentContract({
        roleId,
        assigner: { kind: "human-session" },
        workspaceId: "wks_bound",
        cwd: "/tmp/test",
        envelope: {
          version: 1,
          disposition,
          objective: "Coordinate the exact Human-authorized child topology",
          effectClass,
          mutationBoundary:
            effectClass === "mutating"
              ? { mode: "bounded-write", scope: "/tmp/test" }
              : { mode: "no-write" },
          externalEffectBoundary: assignmentExternalEffectBoundaryFor(roleId, effectClass),
          evidence: "Return exact child launch receipts.",
          handbackAndStop: "Stop when the bounded topology is established.",
        },
        createdAt: new Date("2026-08-09T00:00:00.000Z"),
      })
    : undefined;
  return {
    roleId,
    definitionVersion: "test-role-contract",
    definitionDigest: "a".repeat(64),
    bindingDigest: "b".repeat(64),
    provider: "codex",
    injectionMethod: "codex-developer-instructions",
    qualification: "implementation-supported",
    workspaceProtocol: {
      status: "missing",
      readership,
      path: "/tmp/test/WORKSPACE_PROTOCOL.md",
    },
    createdAt: "2026-08-09T00:00:00.000Z",
    instructions: `Test ${roleId} instructions`,
    ...(assignmentContract ? { assignmentContract } : {}),
  };
}

/** Returns the cached-record lookup for tests that also need `getCached`. */
function mockStoredAgentRecords(get: AgentStorageSpies["get"], records: StoredAgentRecord[]) {
  const recordsById = new Map(records.map((record) => [record.id, record]));
  get.mockImplementation(async (agentId: string) => recordsById.get(agentId) ?? null);
  return (agentId: string) => recordsById.get(agentId) ?? null;
}

// The real AgentManager persists a record for every agent it creates, and create_agent
// subscribes the caller to that record. The createAgent spy does
// not persist, so resolve the agents it returned as stored records too.
function mockStoredAgentRecordsWithCreatedChildren(
  spies: TestDeps["spies"],
  records: StoredAgentRecord[],
): void {
  const recordsById = new Map(records.map((record) => [record.id, record]));
  spies.agentStorage.get.mockImplementation(async (agentId: string) => {
    const stored = recordsById.get(agentId);
    if (stored) return stored;
    for (const result of spies.agentManager.createAgent.mock.results) {
      if (result.type !== "return") continue;
      const created = (await result.value) as ManagedAgent | undefined;
      if (created?.id === agentId) {
        return createActiveStoredRecord({ id: created.id, cwd: created.cwd });
      }
    }
    return null;
  });
}

function expectedCreateTopologyError(roleId: PaseoRoleId): string {
  if (roleId === "lead") return "A role-bound Lead may create only a role-bound Peer";
  if (roleId === "supervisor") {
    return "A role-bound Supervisor may create only a role-bound Lead under a Human-issued delegation assignment";
  }
  return `Role-bound ${roleId} agents cannot use create_agent`;
}

function expectedPromptTopologyError(roleId: PaseoRoleId): string {
  if (roleId === "lead") return "A role-bound Lead may prompt only its own direct Peer child";
  if (roleId === "supervisor") {
    return "A role-bound Supervisor may prompt only its own direct Lead child under a Human-issued delegation assignment";
  }
  return `Role-bound ${roleId} agents cannot use send_agent_prompt`;
}

function createManagedAgent(overrides: Partial<ManagedAgent> = {}): ManagedAgent {
  const now = new Date();
  return {
    id: "live-agent",
    provider: "claude",
    cwd: "/tmp/live-project",
    config: {},
    runtimeInfo: undefined,
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lifecycle: "idle",
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    features: [],
    pendingPermissions: new Map(),
    persistence: null,
    labels: {},
    metadata: {},
    attention: { requiresAttention: false },
    ...overrides,
  } as ManagedAgent;
}

function createGitHubServiceStub(): ForgeService {
  return {
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    }),
    getPullRequest: async ({ number }) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/repo/pull/${number}`,
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      labels: [],
    }),
    getPullRequestHeadRef: async ({ number }) => `pr-${number}`,
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headTrust: { trusted: true },
    }),
    getCurrentPullRequestStatus: async () => null,
    createPullRequest: async () => ({
      number: 1,
      url: "https://github.com/acme/repo/pull/1",
    }),
    mergePullRequest: async () => ({ success: true }),
    isAuthenticated: async () => true,
    invalidate: () => {},
  };
}

class FakeBrowserToolsBroker {
  public readonly calls: BrowserToolsExecuteInput[] = [];

  public constructor(private readonly response: BrowserToolsResponsePayload) {}

  public async execute(input: BrowserToolsExecuteInput): Promise<BrowserToolsResponsePayload> {
    this.calls.push(input);
    return this.response;
  }
}

class BoundaryAgentManagerFake {
  subscribe() {
    return () => {};
  }
  onStop() {
    return () => {};
  }
  hasPendingPermissions() {
    return false;
  }
  hasPendingTurnWork() {
    return false;
  }
  wasTurnNotificationOnly() {
    return false;
  }
  public getPluginTools(): [] {
    return [];
  }

  private readonly agent = createManagedAgent({
    id: "agent-1",
    cwd: REPO_CWD,
    workspaceId: BROWSER_WORKSPACE_ID,
  });

  public getAgent(agentId: string): ManagedAgent | null {
    return agentId === this.agent.id ? this.agent : null;
  }

  public listAgents(): ManagedAgent[] {
    return [];
  }
}

class BoundaryAgentStorageFake {
  public async listActive(): Promise<StoredAgentRecord[]> {
    return [];
  }
  async listByWorkspaces() {
    return [];
  }
  async lastUserMessageAtByWorkspace() {
    return new Map<string, string>();
  }
  async listAll() {
    return [];
  }
}

class BoundaryProviderSnapshotManagerFake {
  public listRegisteredProviderIds(): AgentProvider[] {
    return [];
  }

  public hasProvider(): boolean {
    return false;
  }

  public getProviderLabel(provider: AgentProvider): string {
    return provider;
  }

  public async listProviders(): Promise<ProviderSnapshotEntry[]> {
    return [];
  }

  public async getProvider(): Promise<ProviderSnapshotEntry> {
    throw new Error("Provider catalog is not used by this boundary test");
  }

  public async listModels(): Promise<[]> {
    return [];
  }

  public async listModes(): Promise<[]> {
    return [];
  }
}

async function connectInMemoryMcpClient(server: Awaited<ReturnType<typeof createAgentMcpServer>>) {
  const client = new Client({ name: "paseo-test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

function createStoredSchedule(input: CreateScheduleInput): StoredSchedule {
  const now = "2026-04-11T00:00:00.000Z";
  return {
    id: "schedule-1",
    name: input.name ?? null,
    prompt: input.prompt,
    cadence: input.cadence,
    target: input.target,
    status: "active",
    createdAt: now,
    updatedAt: now,
    nextRunAt: now,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: input.expiresAt ?? null,
    maxRuns: input.maxRuns ?? null,
    runs: [],
  };
}

function createArchiveWorkspaceRecordMutator(
  activeWorkspaces: Array<{
    workspaceId: string;
    cwd: string;
    kind: "worktree" | "local_checkout" | "directory";
  }>,
  archivedWorkspaceIds: string[],
) {
  return async (workspaceId: string) => {
    archivedWorkspaceIds.push(workspaceId);
    const index = activeWorkspaces.findIndex((workspace) => workspace.workspaceId === workspaceId);
    if (index !== -1) {
      activeWorkspaces.splice(index, 1);
    }
  };
}

function createPaseoWorktreeForMcpTest(options: {
  paseoHome: string;
  broadcasts: string[];
  createdWorkspaceIds?: string[];
  workspaceRecords?: Map<string, PersistedWorkspaceRecord>;
  generateWorkspaceName?: () => Promise<GeneratedWorkspaceName | null>;
  startedAgentSetupIds?: string[];
}): CreatePaseoWorktreeWorkflowFn {
  const projects = new Map<string, PersistedProjectRecord>();
  const workspaces = options.workspaceRecords ?? new Map<string, PersistedWorkspaceRecord>();
  const github = createGitHubServiceStub();
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger: createTestLogger(),
    paseoHome: options.paseoHome,
    deps: { forgeOverrides: { github } },
  });
  const projectRegistry: ProjectRegistry = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => Array.from(projects.values()),
    get: async (projectId) => projects.get(projectId) ?? null,
    getOrCreateActiveByRoot: async (allocation) => {
      const existing = Array.from(projects.values()).find(
        (project) =>
          areEquivalentPaths(project.rootPath, allocation.rootPath) && !project.archivedAt,
      );
      if (existing) return existing;
      const project = createPersistedProjectRecord({
        projectId: `prj_test_${projects.size + 1}`,
        rootPath: allocation.rootPath,
        kind: allocation.kind,
        displayName: allocation.displayName,
        createdAt: allocation.timestamp,
        updatedAt: allocation.timestamp,
      });
      projects.set(project.projectId, project);
      return project;
    },
    upsert: async (record) => {
      projects.set(record.projectId, record);
    },
    archive: async (projectId, archivedAt) => {
      const project = projects.get(projectId);
      if (project) projects.set(projectId, { ...project, archivedAt });
    },
    remove: async (projectId) => {
      projects.delete(projectId);
    },
  };
  const workspaceRegistry: WorkspaceRegistry = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    get: async (workspaceId: string) => workspaces.get(workspaceId) ?? null,
    listAll: async () => Array.from(workspaces.values()),
    listActive: async () => Array.from(workspaces.values()).filter((w) => !w.archivedAt),
    update: async (workspaceId, updater) => {
      const workspace = workspaces.get(workspaceId);
      if (!workspace) return null;
      const updated = updater(workspace);
      workspaces.set(workspaceId, updated);
      return updated;
    },
    upsert: async (record: PersistedWorkspaceRecord) => {
      workspaces.set(record.workspaceId, record);
    },
    archive: async (workspaceId, archivedAt) => {
      const workspace = workspaces.get(workspaceId);
      if (workspace) workspaces.set(workspaceId, { ...workspace, archivedAt });
    },
    remove: async (workspaceId) => {
      workspaces.delete(workspaceId);
    },
  };
  const workspaceProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async () => true,
    logger: createTestLogger(),
  });
  const projectConfigStore = createTestProjectConfigStore();
  const workspaceAutoName = new WorkspaceAutoName({
    agentManager: buildAgentManagerSpies() as unknown as AgentManager,
    workspaceRegistry,
    workspaceGitService,
    projectConfigStore,
    providerSnapshotManager: createOpenCodeManager().manager,
    readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
    gitMutation: createGitMutationService({
      workspaceGitService,
      github,
      logger: createTestLogger(),
    }),
    emitWorkspaceUpdateForCwd: async (cwd) => {
      const workspace = Array.from(workspaces.values()).find((record) => record.cwd === cwd);
      options.broadcasts.push(z.string().parse(workspace?.workspaceId));
    },
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      options.broadcasts.push(workspaceId);
    },
    logger: createTestLogger(),
    generateWorkspaceName: options.generateWorkspaceName ?? (async () => null),
  });

  return async (input) => {
    const result = await createPaseoWorktreeWorkflow(
      {
        paseoHome: options.paseoHome,
        createPaseoWorktree: (workflowInput) =>
          createPaseoWorktreeService(workflowInput, {
            github,
            workspaceGitService,
            workspaceProvisioning,
          }),
        warmWorkspaceGitData: async () => {},
        autoNameWorkspaceBranchForFirstAgent: (autoNameInput) =>
          workspaceAutoName.scheduleForWorktree(autoNameInput),
        emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
          options.broadcasts.push(workspaceId);
        },
        cacheWorkspaceSetupSnapshot: () => {},
        emit: () => {},
        sessionLogger: createTestLogger(),
        terminalManager: null,
        scriptRuntimeStore: null,
        projectConfigStore,
        getDaemonTcpPort: null,
        getDaemonTcpHost: null,
        onScriptsChanged: null,
      },
      input,
    );
    options.broadcasts.push(result.workspace.workspaceId);
    options.createdWorkspaceIds?.push(result.workspace.workspaceId);
    return result;
  };
}

// Typed in-memory workspace port for catalogue tests without workspace setup.
async function createAgentMcpServer(
  options: Omit<
    Parameters<typeof createAgentMcpServerWithDependencies>[0],
    "projectConfigStore"
  > & {
    projectConfigStore?: Parameters<
      typeof createAgentMcpServerWithDependencies
    >[0]["projectConfigStore"];
  },
  subscriptionStore?: AgentSubscriptionStore,
  schedule?: (delayMs: number, callback: () => void) => () => void,
  /** Another caller's server on the same daemon: shares its message delivery and subscriptions. */
  daemonOf?: object,
) {
  const messages =
    (daemonOf && serverDeliveries.get(daemonOf)) ||
    createTestAgentMessages({ ...options, schedule });
  const store =
    (daemonOf && serverSubscriptionStores.get(daemonOf)) ||
    subscriptionStore ||
    createMemoryAgentSubscriptionStore();
  const existingSubscriptions = daemonOf && serverSubscriptions.get(daemonOf);
  const subscriptions =
    existingSubscriptions ||
    createAgentSubscriptions({
      store,
      messages: () => messages,
      callerIsActive: async (id) => !(await options.agentStorage.get(id))?.archivedAt,
      serverId: options.serverId ?? "self",
      logger: options.logger,
      ...createSubscriptionObservation({
        ...options,
        waitForResume: async () => {},
        messages: () => messages,
        serverId: options.serverId ?? "self",
        hosts: () => {
          if (!options.hosts) throw new Error("No hosts");
          return options.hosts();
        },
      }),
    });
  if (!existingSubscriptions) {
    subscriptionServices.push(subscriptions);
    await subscriptions.start();
    if (typeof options.agentManager.setAwaitedAgents === "function") {
      options.agentManager.setAwaitedAgents(subscriptions);
    }
    if (typeof options.agentManager.setAgentDetachedCallback === "function") {
      options.agentManager.setAgentDetachedCallback((agentId) =>
        subscriptions.onAgentDetached(agentId),
      );
    }
  }
  const server = await createAgentMcpServerWithDependencies({
    agentMessages: () => messages,
    agentSubscriptions: () => subscriptions,
    projectConfigStore: createTestProjectConfigStore(),
    workspaceRegistry: {
      get: async () => null,
      listActive: async () => [],
      upsert: async () => {},
    },
    ...options,
  });
  serverSubscriptionStores.set(server, store);
  serverSubscriptions.set(server, subscriptions);
  serverDeliveries.set(server, messages);
  return server;
}

describe("bundled Paseo skill", () => {
  it("documents only advertised create_workspace input names", async () => {
    const server = await createAgentMcpServer({
      agentManager: new BoundaryAgentManagerFake() as AgentManager,
      agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      logger: createTestLogger(),
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const skill = await readFile(
        new URL("../../../../../skills/paseo/SKILL.md", import.meta.url),
        "utf8",
      );
      const paragraph = skill.split("\n").find((line) => line.startsWith("**`create_workspace`**"));
      expect(paragraph).toBeTypeOf("string");
      // The final sentence describes output, rather than tool inputs.
      const inputGuidance = paragraph!.split("Returns ")[0]!;
      const documentedInputs = [...inputGuidance.matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`/g)].map(
        (match) => match[1]!,
      );
      expect(documentedInputs.length).toBeGreaterThan(0);
      const { tools } = await client.listTools();
      const tool = tools.find((entry) => entry.name === "create_workspace")!;
      const properties = tool.inputSchema.properties!;
      const advertisedNamesAndValues = new Set([
        ...Object.keys(properties),
        ...Object.values(properties).flatMap((property) =>
          typeof property === "object" && property !== null && Array.isArray(property.enum)
            ? property.enum
            : [],
        ),
      ]);
      expect(documentedInputs.filter((name) => !advertisedNamesAndValues.has(name))).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("materializes the same profile fields that list_profiles advertises", async () => {
    const server = await createAgentMcpServer({
      agentManager: new BoundaryAgentManagerFake() as AgentManager,
      agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      logger: createTestLogger(),
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const skill = await readFile(
        new URL("../../../../../skills/paseo/SKILL.md", import.meta.url),
        "utf8",
      );
      const section = skill.split("Materialize the selected profile into the call:")[1]!;
      const bullets = section.split(/\r?\n\r?\n/)[1]!;
      const { tools } = await client.listTools();
      const tool = tools.find((entry) => entry.name === "list_profiles")!;
      const expected = [
        ["provider", "model", "provider/model", "provider"],
        ["modeId", "settings.modeId"],
        ["thinkingOptionId", "settings.thinkingOptionId"],
        ["systemPrompt", "settings.systemPrompt"],
        ["options", "settings.features"],
      ];
      const instructions = tool.description!.split("create_agent")[1]!.split(/\.\s/)[0]!;
      const mappingFields = (clause: string) =>
        [...clause.matchAll(/`([^`]+)`/g)]
          .map((match) => match[1]!.replace(/^create_agent\./, ""))
          .filter((field) => field !== "profile");
      for (const clauses of [instructions.split(","), bullets.split(/\r?\n/)]) {
        const mappings = clauses.map(mappingFields);
        expect(mappings).toHaveLength(expected.length);
        expect(mappings).toEqual(expect.arrayContaining(expected));
      }
      // Every `settings.X` destination must be a setting create_agent accepts.
      const createAgent = tools.find((entry) => entry.name === "create_agent")!;
      const settingsSchema = (
        createAgent.inputSchema.properties as Record<
          string,
          { properties?: Record<string, unknown> }
        >
      ).settings;
      const accepted = Object.keys(settingsSchema?.properties ?? {});
      const destinations = [...bullets.matchAll(/`settings\.([a-zA-Z]+)`/g)].map((m) => m[1]!);
      for (const destination of destinations) expect(accepted).toContain(destination);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([
    [
      "create_agent",
      "Hide the agent from the UI. Inherits your visibility when omitted. Omit unless the user asks for a specific value.",
    ],
    [
      "create_workspace",
      "Hide the workspace from the UI. Inherits your visibility when omitted. Omit unless the user asks for a specific value.",
    ],
  ])("describes %s background without suggesting when to set it", async (name, description) => {
    const server = await createAgentMcpServer({
      agentManager: new BoundaryAgentManagerFake() as AgentManager,
      agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      // Only an agent caller has this field: top-level create_agent `background` is run blocking.
      callerAgentId: "agent-1",
      logger: createTestLogger(),
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const { tools } = await client.listTools();
      const tool = tools.find((entry) => entry.name === name)!;
      expect(tool.inputSchema.properties!.background).toMatchObject({ description });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Paseo tool timeline presentation", () => {
  it("catalogs a timeline label for every advertised tool", async () => {
    const server = await createAgentMcpServer({
      agentManager: new BoundaryAgentManagerFake() as AgentManager,
      agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: new FakeBrowserToolsBroker({
        requestId: "req-catalog",
        ok: true,
        result: { command: "list_tabs", tabs: [] },
      }) as BrowserToolsBroker,
      callerAgentId: "agent-1",
      logger: createTestLogger(),
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const { tools } = await client.listTools();
      const cataloged = new Set<string>(PASEO_TOOL_NAMES);
      // speak renders as a voice message, not a tool call row.
      const uncataloged = tools
        .map((tool) => tool.name)
        .filter((name) => name !== "speak" && !cataloged.has(name));
      expect(tools.length).toBeGreaterThan(40);
      expect(uncataloged).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("browser MCP tools", () => {
  const logger = createTestLogger();

  it("omits output schemas from tools/list and keeps tool call content model-visible", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-tabs",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const serverOptions = {
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      logger,
    };
    const server = await createAgentMcpServer(serverOptions);
    const client = await connectInMemoryMcpClient(server);

    try {
      const browserResult = await client.callTool({
        name: "browser_list_tabs",
        arguments: {},
      });
      const listAgentsResult = await client.callTool({
        name: "list_agents",
        arguments: {},
      });

      expect(broker.calls).toEqual([
        {
          agentId: "agent-1",
          cwd: REPO_CWD,
          workspaceId: BROWSER_WORKSPACE_ID,
          command: { command: "list_tabs", args: {} },
        },
      ]);
      expect(browserResult.isError).not.toBe(true);
      expect(browserResult.structuredContent).toEqual({
        ok: true,
        result: { command: "list_tabs", tabs: [] },
        context: { agentId: "agent-1", cwd: REPO_CWD, workspaceId: BROWSER_WORKSPACE_ID },
      });
      expect(listAgentsResult.isError).not.toBe(true);
      expect(listAgentsResult.structuredContent).toEqual({
        agents: [],
        totalCount: 0,
        hasMore: false,
      });
      expectSingleTextContent(browserResult);
      expect(expectSingleTextContent(listAgentsResult)).toContain('"agents":[]');

      const listedTools = await client.listTools();
      expect(listedTools.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["browser_list_tabs", "list_agents"]),
      );
      for (const tool of listedTools.tools) {
        expect(tool, `${tool.name} outputSchema`).not.toHaveProperty("outputSchema");
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("returns screenshot pixels as image content and keeps structured content metadata-only", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-screenshot",
      ok: true,
      result: {
        command: "screenshot",
        browserId: "11111111-1111-4111-8111-111111111111",
        mimeType: "image/png",
        dataBase64: "iVBORw0KGgo=",
        width: 800,
        height: 600,
      },
    });
    const server = await createAgentMcpServer({
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      logger,
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const response = await client.callTool({
        name: "browser_screenshot",
        arguments: { browserId: "11111111-1111-4111-8111-111111111111" },
      });

      expect(broker.calls).toEqual([
        {
          agentId: "agent-1",
          cwd: REPO_CWD,
          workspaceId: BROWSER_WORKSPACE_ID,
          command: {
            command: "screenshot",
            args: {
              browserId: "11111111-1111-4111-8111-111111111111",
              fullPage: false,
            },
          },
        },
      ]);
      expect(response.content).toEqual([
        { type: "text", text: "Captured browser screenshot (800x600)." },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ]);
      expect(response.structuredContent).toEqual({
        ok: true,
        result: {
          command: "screenshot",
          browserId: "11111111-1111-4111-8111-111111111111",
          mimeType: "image/png",
          width: 800,
          height: 600,
        },
        context: {
          agentId: "agent-1",
          cwd: REPO_CWD,
          workspaceId: BROWSER_WORKSPACE_ID,
          browserId: "11111111-1111-4111-8111-111111111111",
        },
      });
      expect(JSON.stringify(response.structuredContent)).not.toContain("iVBORw0KGgo=");
      expect(JSON.stringify(response.structuredContent)).not.toContain("dataBase64");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("does not register browser tools when browser tools are disabled", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "agent-1",
      cwd: REPO_CWD,
      workspaceId: BROWSER_WORKSPACE_ID,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      browserToolsEnabled: false,
      callerAgentId: "agent-1",
      logger,
    });

    const client = await connectInMemoryMcpClient(server);
    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((tool) => tool.name);

      expect(toolNames).not.toContain("browser_list_tabs");
      expect(toolNames).not.toContain("browser_snapshot");
      expect(toolNames).toEqual(expect.arrayContaining(["create_agent", "list_agents"]));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("applies provider policy after the browser-tools host gate", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-policy",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      paseoToolPolicy: { disabledTools: ["browser_list_tabs"] },
      logger,
    });

    expect(lookupTool(server, "browser_list_tabs")).toBeUndefined();
    expect(lookupTool(server, "browser_snapshot")).toBeDefined();
  });

  it("filters policy-disabled tools from MCP listing and calls", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const broker = new FakeBrowserToolsBroker({
      requestId: "req-browser-policy-call",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: broker as BrowserToolsBroker,
      callerAgentId: "agent-1",
      paseoToolPolicy: { disabledTools: ["list_agents", "browser_list_tabs"] },
      logger,
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((tool) => tool.name);

      expect(toolNames).not.toContain("list_agents");
      expect(toolNames).not.toContain("browser_list_tabs");
      expect(toolNames).toEqual(expect.arrayContaining(["create_agent", "browser_snapshot"]));
      // Calling a tool that is not registered is a JSON-RPC error (-32602) on the
      // wire, not a tool result. The v1 SDK server folded it into an `isError`
      // result; the v2 server surfaces it as the protocol error it is, so assert
      // the rejection here.
      await expect(client.callTool({ name: "list_agents", arguments: {} })).rejects.toThrow(
        /Tool list_agents not found/,
      );
      await expect(client.callTool({ name: "browser_list_tabs", arguments: {} })).rejects.toThrow(
        /Tool browser_list_tabs not found/,
      );
      expect(broker.calls).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("registers only explicitly allowed MCP tools", async () => {
    const agentManager = new BoundaryAgentManagerFake();
    const agentStorage = new BoundaryAgentStorageFake();
    const server = await createAgentMcpServer({
      agentManager: agentManager as AgentManager,
      agentStorage: agentStorage as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      browserToolsEnabled: true,
      browserToolsBroker: new FakeBrowserToolsBroker({
        requestId: "req-browser-allowlist",
        ok: true,
        result: { command: "list_tabs", tabs: [] },
      }) as BrowserToolsBroker,
      callerAgentId: "agent-1",
      paseoToolPolicy: { allowedTools: ["list_agents"] },
      logger,
    });
    const client = await connectInMemoryMcpClient(server);

    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((tool) => tool.name);

      expect(toolNames).toContain("list_agents");
      expect(toolNames).not.toContain("create_agent");
      expect(toolNames).not.toContain("browser_snapshot");
      await expect(client.callTool({ name: "create_agent", arguments: {} })).rejects.toThrow(
        "Tool create_agent not found",
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(["lead", "peer", "supervisor"] as const)(
    "serves a %s nothing outside its role ceiling, so no managed workspace",
    async (roleId) => {
      const createManagedDirectoryWorkspace = vi.fn();
      // A plugin tool nobody listed stands in for any tool added after the role ceilings.
      const agentManager = Object.assign(new BoundaryAgentManagerFake(), {
        getPluginTools: () => [
          {
            pluginId: "late-plugin",
            name: "late_plugin_tool",
            title: "Late plugin tool",
            description: "A tool no role ceiling names.",
            inputSchema: { type: "object" },
          },
        ],
      });
      const server = await createAgentMcpServer({
        agentManager: agentManager as unknown as AgentManager,
        agentStorage: new BoundaryAgentStorageFake() as AgentStorage,
        providerSnapshotManager:
          new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
        createManagedDirectoryWorkspace,
        callerAgentId: "agent-1",
        // The widest grant the role can reach: every tool in its ceiling.
        paseoToolPolicy: applyRolePaseoToolPolicy(roleId, undefined, ROLE_TOOL_CEILINGS[roleId]),
        logger,
      });
      const client = await connectInMemoryMcpClient(server);

      try {
        const ceiling = new Set<string>(ROLE_TOOL_CEILINGS[roleId]);
        const served = (await client.listTools()).tools.map((tool) => tool.name);
        expect(served).toContain("get_agent_checkpoint");
        expect(served.filter((name) => !ceiling.has(name) && name !== "speak")).toEqual([]);

        await expect(
          client.callTool({ name: "create_workspace", arguments: { isolation: "managed" } }),
        ).rejects.toThrow("Tool create_workspace not found");
        expect(createManagedDirectoryWorkspace).not.toHaveBeenCalled();
      } finally {
        await client.close();
        await server.close();
      }
    },
  );

  it("wires browser tools through the browser tools broker", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "agent-1",
      cwd: REPO_CWD,
      workspaceId: BROWSER_WORKSPACE_ID,
    });
    const execute = vi.fn().mockResolvedValue({
      requestId: "req-browser-tabs",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      browserToolsEnabled: true,
      browserToolsBroker: { execute } as never,
      callerAgentId: "agent-1",
      logger,
    });
    const tool = registeredTool(server, "browser_list_tabs");

    const response = await tool.handler({});

    expect(execute).toHaveBeenCalledWith({
      agentId: "agent-1",
      cwd: REPO_CWD,
      workspaceId: BROWSER_WORKSPACE_ID,
      command: { command: "list_tabs", args: {} },
    });
    expect(response.content).toEqual([
      {
        type: "text",
        text: "No Paseo browser tabs are open. Call browser_new_tab to create one.",
      },
    ]);
    expect(response.structuredContent).toEqual({
      ok: true,
      result: { command: "list_tabs", tabs: [] },
      context: { agentId: "agent-1", cwd: REPO_CWD, workspaceId: BROWSER_WORKSPACE_ID },
    });
  });

  it("tells browser callers without a workspace how to proceed before broker execution", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({ id: "agent-1", cwd: REPO_CWD });
    const execute = vi.fn().mockResolvedValue({
      requestId: "req-browser-tabs",
      ok: true,
      result: { command: "list_tabs", tabs: [] },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      browserToolsEnabled: true,
      browserToolsBroker: { execute } as never,
      callerAgentId: "agent-1",
      logger,
    });
    const tool = registeredTool(server, "browser_list_tabs");

    const response = await tool.handler({});

    expect(execute).not.toHaveBeenCalled();
    expect(response.content).toEqual([
      {
        type: "text",
        text: "This browser tool needs a workspace. Start the agent from a Paseo workspace before calling browser_new_tab or browser_list_tabs.",
      },
    ]);
    expect(response.structuredContent).toEqual({
      ok: false,
      error: {
        code: "browser_denied",
        message:
          "This browser tool needs a workspace. Start the agent from a Paseo workspace before calling browser_new_tab or browser_list_tabs.",
        retryable: false,
      },
      context: { agentId: "agent-1", cwd: REPO_CWD },
    });
  });
});

describe("terminal MCP tools", () => {
  const logger = createTestLogger();

  it.each<[string, string, string, boolean]>([
    ["Down", "\x1b[B", "", false],
    ["Up", "\x1b[A", "", false],
    ["Left", "\x1b[D", "", false],
    ["Right", "\x1b[C", "", false],
    ["PageUp", "\x1b[5~", "", false],
    ["PageDown", "\x1b[6~", "", false],
    ["Home", "\x1b[H", "", false],
    ["End", "\x1b[F", "", false],
    ["Insert", "\x1b[2~", "", false],
    ["Delete", "\x1b[3~", "", false],
    ["F1", "\x1bOP", "", false],
    ["F5", "\x1b[15~", "", false],
    ["F12", "\x1b[24~", "", false],
    ["S-Tab", "\x1b[Z", "", false],
    ["C-r", "\x12", "", false],
    ["M-b", "\x1bb", "", false],
    ["C-M-Left", "\x1b[1;7D", "", false],
    ["C-S-Up", "\x1b[1;6A", "", false],
    ["C-Space", "\x00", "", false],
    ["Enter", "\r", "", false],
    ["Tab", "\t", "", false],
    ["Escape", "\x1b", "", false],
    ["Space", " ", "", false],
    ["BSpace", "\x7f", "", false],
    ["C-c", "\x03", "", false],
    ["C-d", "\x04", "", false],
    ["C-z", "\x1a", "", false],
    ["C-l", "\x0c", "", false],
    ["C-a", "\x01", "", false],
    ["C-e", "\x05", "", false],
    ["Down", "\x1bOB", "\x1b[?1h", false],
    ["S-Enter", "\x1b[13;2u", "\x1b[=1;1u", false],
    ["C-Enter", "\x1b[13;28;13;1;8;1_", "\x1b[?9001h", false],
    ["echo hello\r", "echo hello\r", "", false],
    ["\x1b[B", "\x1b[B", "", false],
    ["UnknownKey", "UnknownKey", "", false],
    ["constructor", "constructor", "", false],
    ["__proto__", "__proto__", "", false],
    ["", "", "", false],
    ["Down", "Down", "\x1b[?1h", true],
    ["C-r", "C-r", "", true],
    ["S-Tab", "S-Tab", "", true],
  ])(
    "sends terminal token %j as %j (preamble=%j, literal=%s)",
    async (keys, data, preamble, literal) => {
      const { agentManager, agentStorage } = createTestDeps();
      const send = vi.fn();
      const terminalManager = createTerminalManagerStub({
        getTerminal: vi.fn().mockReturnValue({
          send,
          getReplayPreamble: () => preamble,
        }),
      });
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createClaudeOnlyManager(),
        terminalManager,
        logger,
      });

      try {
        const response = await registeredTool(server, "send_terminal_keys").handler({
          terminalId: "term-1",
          keys,
          literal,
        });
        expect(response.structuredContent).toEqual({ success: true });
        expect(send).toHaveBeenCalledExactlyOnceWith({ type: "input", data });
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    ["in-process", async () => ({ manager: createTerminalManager(), home: null })],
    [
      "worker",
      async () => {
        const home = await mkdtemp(join(tmpdir(), "mcp-terminal-keys-home-"));
        const manager = await startWorkerTerminalManager({
          paseoHome: home,
          paseoVersion: "0.0.0-test",
          logger,
        });
        return { manager, home };
      },
    ],
  ] as const)(
    "delivers MCP key tokens through %s after terminal input modes change",
    async (_name, createManager) => {
      const { agentManager, agentStorage } = createTestDeps();
      const { manager: terminalManager, home } = await createManager();
      const terminal = await terminalManager.createTerminal({
        cwd: process.cwd(),
        workspaceId: "ws-terminal-keys",
        command: process.execPath,
        args: [
          "-e",
          `process.stdin.setRawMode(true);
         process.stdout.write("READY\\r\\n");
         process.stdin.on("data", data => {
           if (data.toString() === "application") {
             process.stdout.write("\\x1b[?1hAPPLICATION_READY\\r\\n");
             return;
           }
           if (data.toString() === "normal") {
             process.stdout.write("\\x1b[?1lNORMAL_READY\\r\\n");
             return;
           }
           process.stdout.write("HEX:" + data.toString("hex") + "\\r\\n");
         });`,
        ],
      });
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createClaudeOnlyManager(),
        terminalManager,
        logger,
      });

      // Every step is a round trip through a real PTY. A loaded Windows runner (ConPTY) has
      // taken over 3 s to reach READY, so each step gets the same window rather than 1 s.
      const roundTrip = { timeout: 5000 };
      let output = "";
      const unsubscribe = terminal.subscribe((message) => {
        if (message.type === "output") {
          output += message.data;
        }
      });
      try {
        await vi.waitFor(async () => {
          const capture = await terminalManager.captureTerminal(terminal.id);
          expect(capture.lines).toContain("READY");
        }, roundTrip);
        const tool = registeredTool(server, "send_terminal_keys");
        await tool.handler({ terminalId: terminal.id, keys: "application", literal: true });
        await vi.waitFor(() => expect(output).toContain("APPLICATION_READY"), roundTrip);
        for (const [keys, hex] of [
          ["Down", "1b4f42"],
          ["Up", "1b4f41"],
          ["Left", "1b4f44"],
          ["Right", "1b4f43"],
          ["PageDown", "1b5b367e"],
          ["S-Tab", "1b5b5a"],
          ["C-r", "12"],
          ["M-b", "1b62"],
        ]) {
          await tool.handler({ terminalId: terminal.id, keys });
          await vi.waitFor(async () => {
            const capture = await terminalManager.captureTerminal(terminal.id);
            expect(capture.lines.join("\n")).toContain(`HEX:${hex}`);
          }, roundTrip);
        }
        await tool.handler({ terminalId: terminal.id, keys: "normal", literal: true });
        await vi.waitFor(() => expect(output).toContain("NORMAL_READY"), roundTrip);
        await tool.handler({ terminalId: terminal.id, keys: "Down" });
        await vi.waitFor(async () => {
          const capture = await terminalManager.captureTerminal(terminal.id);
          expect(capture.lines).toContain("HEX:1b5b42");
        }, roundTrip);
      } finally {
        unsubscribe();
        await server.close();
        await terminalManager.killTerminalAndWait(terminal.id);
        terminalManager.killAll();
        if (home) await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("captures terminal output through the terminal manager authority", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const captureTerminal = vi.fn().mockResolvedValue({
      lines: ["from worker scrollback"],
      totalLines: 42,
    });
    const terminalManager = createTerminalManagerStub({
      getTerminal: vi.fn().mockReturnValue({
        id: "term-1",
        name: "daemon",
        cwd: process.cwd(),
      }),
      captureTerminal,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      terminalManager,
      logger,
    });
    const tool = registeredTool(server, "capture_terminal");

    const response = await tool.handler({
      terminalId: "term-1",
      scrollback: true,
      stripAnsi: false,
      start: -10,
      end: -1,
    });

    expect(captureTerminal).toHaveBeenCalledWith("term-1", {
      start: 0,
      end: -1,
      stripAnsi: false,
    });
    expect(response.structuredContent).toEqual({
      terminalId: "term-1",
      lines: ["from worker scrollback"],
      totalLines: 42,
    });
  });
});

describe("ask_attention_question MCP tool", () => {
  const logger = createTestLogger();
  const question = {
    observation: "The evidence conflicts with the current conclusion.",
    question: "What evidence supports the current conclusion?",
    evidenceRefs: ["timeline:q1"],
  };

  function setupAttentionQuestionScenario(targetPolicyOwner: unknown, running = true) {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const registry = createDefaultSlpBundledPolicyRegistry();
    const caller = createManagedAgent({
      id: "supervisor-46",
      cwd: REPO_CWD,
      workspaceId: "wks_attention",
      roleBinding: createTestRoleBinding("supervisor"),
    });
    let target = createActiveStoredRecord({
      id: "target-agent",
      cwd: REPO_CWD,
      workspaceId: "wks_attention",
      roleBinding: {
        ...createTestRoleBinding("lead"),
        policyOwner: (targetPolicyOwner === null ? undefined : targetPolicyOwner) as never,
      },
      coordinationSignals: [],
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    spies.agentManager.hasInFlightRun.mockReturnValue(running);
    spies.agentStorage.get.mockImplementation(async (agentId: string) => {
      if (agentId === caller.id) {
        return createActiveStoredRecord({
          id: caller.id,
          cwd: caller.cwd,
          workspaceId: caller.workspaceId,
          roleBinding: caller.roleBinding,
        });
      }
      return agentId === target.id ? target : null;
    });
    spies.agentStorage.upsert.mockImplementation(async (record: StoredAgentRecord) => {
      if (record.id === target.id) target = record;
    });
    spies.agentManager.assertAttentionQuestionTargetSupport.mockImplementation((binding) =>
      AgentManager.prototype.assertAttentionQuestionTargetSupport.call(
        { bundledPolicyPacks: registry } as unknown as AgentManager,
        binding,
      ),
    );
    return {
      agentManager,
      agentStorage,
      spies,
      registry,
      caller,
      getTarget: () => target,
    };
  }

  it("keeps Q1/Q2 distinct and merges only exact normalized recurrence for a .46 target", async () => {
    const registry = createDefaultSlpBundledPolicyRegistry();
    const scenario = setupAttentionQuestionScenario(registry.resolveActive("slp").owner);
    const server = await createAgentMcpServer({
      agentManager: scenario.agentManager,
      agentStorage: scenario.agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: scenario.caller.id,
      sendAgentMessageAtSafeBoundary: vi.fn(async () => undefined),
      logger,
    });
    const tool = registeredTool(server, "ask_attention_question");

    const first = await invokeToolWithParsedInput(tool, {
      agentId: "target-agent",
      ...question,
    });
    const distinct = await invokeToolWithParsedInput(tool, {
      agentId: "target-agent",
      observation: "The current status omits the reviewed constraint.",
      question: "Which constraint explains the observed delay?",
      evidenceRefs: ["timeline:q2"],
    });
    const recurrence = await invokeToolWithParsedInput(tool, {
      agentId: "target-agent",
      observation: "  the EVIDENCE conflicts with the current conclusion. ",
      question: " WHAT evidence supports the current conclusion? ",
      evidenceRefs: ["timeline:q1:repeat"],
    });

    expect(distinct.structuredContent.signal).not.toMatchObject({
      id: (first.structuredContent.signal as { id: string }).id,
    });
    expect(recurrence.structuredContent.signal).toMatchObject({
      id: (first.structuredContent.signal as { id: string }).id,
      occurrenceCount: 2,
      evidenceRefs: ["timeline:q1", "timeline:q1:repeat"],
    });
    expect(scenario.getTarget().coordinationSignals).toHaveLength(2);
    expect(scenario.getTarget().coordinationSignals?.[0]).toMatchObject({
      requestedByAgentId: "supervisor-46",
      source: { kind: "agent", agentId: "supervisor-46" },
      coalescingKey: attentionQuestionCoalescingKey({
        ...question,
        requester: { kind: "agent", agentId: "supervisor-46" },
        targetAgentId: "target-agent",
      }),
    });
  });

  it("delivers agent Q2 after a distinct Q1 was already delivered", async () => {
    const registry = createDefaultSlpBundledPolicyRegistry();
    const scenario = setupAttentionQuestionScenario(registry.resolveActive("slp").owner, false);
    const delivered: string[] = [];
    const server = await createAgentMcpServer({
      agentManager: scenario.agentManager,
      agentStorage: scenario.agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: scenario.caller.id,
      sendAgentMessageAtSafeBoundary: vi.fn(async (_agentId, message) => {
        delivered.push(message);
      }),
      logger,
    });
    const tool = registeredTool(server, "ask_attention_question");

    await invokeToolWithParsedInput(tool, { agentId: "target-agent", ...question });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await invokeToolWithParsedInput(tool, {
      agentId: "target-agent",
      observation: "The current status omits the reviewed constraint.",
      question: "Which constraint explains the observed delay?",
      evidenceRefs: ["timeline:q2"],
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));

    expect(delivered[0]).toContain(question.question);
    expect(delivered[1]).toContain("Which constraint explains the observed delay?");
    expect(scenario.getTarget().coordinationSignals).toHaveLength(2);
  });

  it.each([
    {
      name: "removed-historical",
      owner: {
        kind: "plugin",
        pluginId: "slp",
        policyVersion: "1.0.0",
        generationDigest: "569c7f4633b7ffacb2e63c0ee3dda1ea882bc050bc456fdc8ac0c466f4f483f0",
      },
      error: "target_generation_unavailable",
    },
    { name: "legacy", owner: { kind: "legacy-core" }, error: "legacy-or-non-slp" },
    { name: "missing", owner: null, error: "owner_missing" },
    { name: "corrupt", owner: { kind: "plugin", pluginId: "slp" }, error: "owner_invalid" },
    {
      name: "unknown",
      owner: {
        kind: "plugin",
        pluginId: "slp",
        policyVersion: "1.1.0",
        generationDigest: "f".repeat(64),
      },
      error: "target_generation_unavailable",
    },
  ])("rejects a $name target generation before persistence", async ({ owner, error }) => {
    const scenario = setupAttentionQuestionScenario(owner);
    const server = await createAgentMcpServer({
      agentManager: scenario.agentManager,
      agentStorage: scenario.agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: scenario.caller.id,
      sendAgentMessageAtSafeBoundary: vi.fn(async () => undefined),
      logger,
    });

    await expect(
      invokeToolWithParsedInput(registeredTool(server, "ask_attention_question"), {
        agentId: "target-agent",
        ...question,
      }),
    ).rejects.toThrow(error);
    expect(scenario.getTarget().coordinationSignals).toEqual([]);
    expect(scenario.spies.agentStorage.upsert).not.toHaveBeenCalled();
  });
});

describe("create_agent MCP tool", () => {
  const logger = createTestLogger();
  const existingCwd = process.cwd();
  const detachedDirectoryWorkspace = (path = existingCwd) => ({
    relationship: { kind: "detached" as const },
    workspace: { kind: "create" as const, source: { kind: "directory" as const, path } },
  });
  const subagentCurrentWorkspace = (cwd?: string) => ({
    relationship: { kind: "subagent" as const },
    workspace: { kind: "current" as const, ...(cwd ? { cwd } : {}) },
  });
  const detachedCurrentWorkspace = (cwd?: string) => ({
    relationship: { kind: "detached" as const },
    workspace: { kind: "current" as const, ...(cwd ? { cwd } : {}) },
  });
  const detachedExistingWorkspace = (workspaceId: string, cwd?: string) => ({
    relationship: { kind: "detached" as const },
    workspace: { kind: "existing" as const, workspaceId, ...(cwd ? { cwd } : {}) },
  });
  const ensureWorkspaceForCreate = async () => "workspace-created";

  it("allows a role-bound Lead to create a role-bound Peer", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({
        id: "peer-agent",
        cwd: existingCwd,
        workspaceId: "wks_lead",
        roleBinding: createTestRoleBinding("peer"),
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      logger,
    });

    await registeredTool(server, "create_agent").handler({
      title: "Peer child",
      provider: "opencode/gpt-5.4",
      role: "peer",
      initialPrompt: "Do bounded work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "opencode", model: "gpt-5.4" }),
      undefined,
      expect.objectContaining({
        labels: expect.objectContaining({ [PARENT_AGENT_ID_LABEL]: caller.id }),
        workspaceId: "wks_lead",
        roleId: "peer",
      }),
    );
  });

  // A role watches only its own direct children, on this host.
  it.each([
    ["detached", { detached: true, subscribe: true }, /detached/],
    [
      "legacy detached",
      { relationship: { kind: "detached" }, workspace: { kind: "current" }, subscribe: true },
      /detached/,
    ],
    ["another host", { serverId: "other-host", subscribe: true }, /serverId/],
  ])(
    "refuses a role-bound Lead's %s create that cannot notify it",
    async (_name, extra, reason) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const caller = createManagedAgent({
        id: "lead-agent",
        cwd: existingCwd,
        workspaceId: "wks_lead",
        roleBinding: createTestRoleBinding("lead"),
      });
      spies.agentManager.getAgent.mockImplementation((agentId: string) =>
        agentId === caller.id ? caller : null,
      );
      mockStoredAgentRecords(spies.agentStorage.get, [
        createActiveStoredRecord({
          id: caller.id,
          cwd: caller.cwd,
          workspaceId: caller.workspaceId,
          roleBinding: caller.roleBinding,
        }),
      ]);
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: caller.id,
        logger,
      });

      await expect(
        registeredTool(server, "create_agent").handler({
          title: "Peer child",
          provider: "opencode/gpt-5.4",
          role: "peer",
          initialPrompt: "Do bounded work",
          ...extra,
        }),
      ).rejects.toThrow(reason);
      expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
    },
  );

  it("rejects a Lead Peer route outside the Human-configured model policy before creation", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: {
        get: () =>
          ({
            peerDelegation: {
              enabled: true,
              runMode: "unattended",
              allowedModels: [{ provider: "codex", model: "gpt-5.4" }],
            },
          }) as never,
      },
      callerAgentId: caller.id,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Disallowed Peer",
        provider: "opencode/gpt-4",
        role: "peer",
        initialPrompt: "Do bounded work",
      }),
    ).rejects.toThrow("is not allowed by the Human-configured policy");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("blocks Lead-to-Peer creation when Human delegation is switched off", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: {
        get: () =>
          ({
            providers: {},
            peerDelegation: {
              enabled: false,
              runMode: "unattended",
              allowedModels: [{ provider: "codex", model: "gpt-5.4" }],
            },
          }) as never,
      },
      callerAgentId: caller.id,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Blocked Peer",
        provider: "codex/gpt-5.4",
        role: "peer",
        initialPrompt: "Do bounded work",
      }),
    ).rejects.toThrow("Lead-to-Peer creation is disabled");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("selects the only Human-approved Peer route when a Lead omits provider", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      provider: "claude",
      config: { model: "claude-haiku-4-5" },
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({ id: "peer-agent", roleBinding: createTestRoleBinding("peer") }),
    );
    const manager = createOpenCodeManager();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: manager.manager,
      daemonConfigStore: {
        get: () =>
          ({
            peerDelegation: {
              enabled: true,
              runMode: "guarded",
              allowedModels: [{ provider: "codex", model: "gpt-5.4" }],
            },
          }) as never,
      },
      callerAgentId: caller.id,
      logger,
    });

    await registeredTool(server, "create_agent").handler({
      title: "Approved Peer",
      role: "peer",
      initialPrompt: "Do bounded work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "codex", model: "gpt-5.4", modeId: "default" }),
      undefined,
      expect.objectContaining({ roleId: "peer" }),
    );
  });

  it("materializes an allowed Peer Agent Profile and blocks raw or disallowed overrides", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      provider: "claude",
      config: { model: "claude-haiku-4-5" },
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({ id: "peer-agent", roleBinding: createTestRoleBinding("peer") }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: {
        get: () =>
          MutableDaemonConfigSchema.parse({
            mcp: { injectIntoAgents: true },
            peerDelegation: {
              enabled: true,
              runMode: "unattended",
              allowedModels: [{ provider: "codex", model: "gpt-5.4" }],
            },
            peerDelegationProfileIds: ["peer-scout"],
            agentProfiles: [
              {
                id: "peer-scout",
                name: "Peer Scout",
                provider: "codex",
                model: "gpt-5.4",
                modeId: "full-access",
                thinkingOptionId: "high",
                featureValues: { fast_mode: true },
                notes: "Use for bounded codebase reconnaissance.",
              },
              {
                id: "peer-reviewer",
                name: "Peer Reviewer",
                provider: "codex",
                model: "gpt-5.4",
              },
            ],
          }),
      },
      callerAgentId: caller.id,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        title: "Raw Peer",
        provider: "codex/gpt-5.4",
        role: "peer",
        initialPrompt: "Do bounded work",
      }),
    ).rejects.toThrow("omit provider and settings");
    await expect(
      tool.handler({
        title: "Disallowed Peer",
        launchProfileId: "peer-reviewer",
        role: "peer",
        initialPrompt: "Do bounded work",
      }),
    ).rejects.toThrow("is not allowed by the Human-configured policy");

    const response = await tool.handler({
      title: "Scout Peer",
      launchProfileId: "peer-scout",
      role: "peer",
      initialPrompt: "Map the bounded implementation path",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledTimes(1);
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-5.4",
        modeId: "full-access",
        thinkingOptionId: "high",
        providerOptions: { fast_mode: true },
      }),
      undefined,
      expect.objectContaining({ roleId: "peer", workspaceId: "wks_lead" }),
    );
    expect(response.structuredContent).toEqual(
      expect.objectContaining({
        launchProfile: { id: "peer-scout", name: "Peer Scout" },
      }),
    );
  });

  it("rejects public internal helpers", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-public-helper-removal-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    try {
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      const input = { title: "Helper", provider: "codex/gpt-5.4", initialPrompt: "Summarize" };
      await expect(tool.handler({ ...input, internal: true })).rejects.toThrow(/Unrecognized key/);
      // GKG keeps the top-level execution `background` option (run blocking, not visibility).
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("rejects an exact Peer profile whose subrole conflicts with the assignment and rolls back its workspace", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      provider: "codex",
      config: { model: "gpt-5.4" },
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const ensureWorkspace = vi.fn(async () => "wks_rejected_reviewer");
    const rollbackWorkspace = vi.fn(async () => undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: {
        get: () =>
          MutableDaemonConfigSchema.parse({
            mcp: { injectIntoAgents: true },
            peerDelegation: {
              enabled: true,
              runMode: "unattended",
              allowedModels: [{ provider: "codex", model: "gpt-5.4" }],
            },
            peerDelegationProfileIds: ["peer-engineer"],
            agentProfiles: [
              {
                id: "peer-engineer",
                name: "Peer Engineer",
                provider: "codex",
                model: "gpt-5.4",
                modeId: "full-access",
                peerSubrole: "engineer",
              },
            ],
          }),
      },
      callerAgentId: caller.id,
      ensureWorkspaceForCreate: ensureWorkspace,
      rollbackWorkspaceAfterFailedCreate: rollbackWorkspace,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Reviewer Peer",
        launchProfileId: "peer-engineer",
        role: "peer",
        cwd: existingCwd,
        assignment: {
          version: 1,
          disposition: "independent-review",
          objective: "Review the bounded candidate.",
          effectClass: "read-only",
          mutationBoundary: { mode: "no-write" },
          externalEffectBoundary: { mode: "denied" },
          evidence: "Return exact findings.",
          handbackAndStop: "Stop after the review handback.",
        },
        initialPrompt: "Review the bounded candidate",
      }),
    ).rejects.toThrow("cannot satisfy requested subrole 'reviewer'");

    expect(ensureWorkspace).toHaveBeenCalledTimes(1);
    expect(ensureWorkspace).toHaveBeenCalledWith(
      existingCwd,
      { title: "Reviewer Peer", prompt: "Review the bounded candidate" },
      { callerWorkspaceId: "wks_lead" },
    );
    expect(rollbackWorkspace).toHaveBeenCalledWith("wks_rejected_reviewer");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("reports an incompatible stored profile mode and rolls back its workspace", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      provider: "claude",
      config: { model: "claude-fable-5" },
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const ensureWorkspace = vi.fn(async () => "wks_incompatible_mode");
    const rollbackWorkspace = vi.fn(async () => undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: {
        get: () =>
          MutableDaemonConfigSchema.parse({
            mcp: { injectIntoAgents: true },
            peerDelegation: {
              enabled: true,
              runMode: "unattended",
              allowedModels: [{ provider: "claude", model: "claude-fable-5" }],
            },
            peerDelegationProfileIds: ["peer-reviewer"],
            agentProfiles: [
              {
                id: "peer-reviewer",
                name: "Peer Reviewer",
                provider: "claude",
                model: "claude-fable-5",
                modeId: "default",
                peerSubrole: "reviewer",
              },
            ],
          }),
      },
      callerAgentId: caller.id,
      ensureWorkspaceForCreate: ensureWorkspace,
      rollbackWorkspaceAfterFailedCreate: rollbackWorkspace,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Reviewer Peer",
        launchProfileId: "peer-reviewer",
        role: "peer",
        cwd: existingCwd,
        initialPrompt: "Review the bounded candidate",
      }),
    ).rejects.toThrow("Peer Agent Profile 'Peer Reviewer' (peer-reviewer) uses mode 'default'");

    expect(ensureWorkspace).toHaveBeenCalledTimes(1);
    expect(rollbackWorkspace).toHaveBeenCalledWith("wks_incompatible_mode");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("lets a no-write Peer assignment override an unattended Agent Profile mode", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      provider: "claude",
      config: { model: "claude-fable-5" },
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({ id: "peer-agent", roleBinding: createTestRoleBinding("peer") }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: {
        get: () =>
          MutableDaemonConfigSchema.parse({
            mcp: { injectIntoAgents: true },
            peerDelegation: {
              enabled: true,
              runMode: "unattended",
              allowedModels: [{ provider: "claude", model: "claude-fable-5" }],
            },
            peerDelegationProfileIds: ["peer-reviewer-claude"],
            agentProfiles: [
              {
                id: "peer-reviewer-claude",
                name: "Peer Reviewer Claude",
                provider: "claude",
                model: "claude-fable-5",
                modeId: "bypassPermissions",
                peerSubrole: "reviewer",
              },
            ],
          }),
      },
      callerAgentId: caller.id,
      logger,
    });
    const assignment = {
      version: 1,
      disposition: "independent-review",
      objective: "Review the bounded implementation without changing files.",
      effectClass: "read-only",
      mutationBoundary: { mode: "no-write" },
      externalEffectBoundary: { mode: "denied" },
      evidence: "Return exact review evidence.",
      handbackAndStop: "Stop after the review handback.",
    } as const;

    await registeredTool(server, "create_agent").handler({
      title: "Reviewer Peer",
      launchProfileId: "peer-reviewer-claude",
      role: "peer",
      assignment,
      initialPrompt: "Review this bounded change and do not write anything",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "claude",
        model: "claude-fable-5",
        modeId: "default",
      }),
      undefined,
      expect.objectContaining({
        roleId: "peer",
        assignment,
        launchProfile: {
          id: "peer-reviewer-claude",
          name: "Peer Reviewer Claude",
          peerSubrole: "reviewer",
        },
      }),
    );
  });

  it("resolves a generic Peer through default subrole and provider priority", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      provider: "codex",
      config: { model: "gpt-5.4" },
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({ id: "peer-agent", roleBinding: createTestRoleBinding("peer") }),
    );
    const profiles: AgentProfile[] = [
      {
        id: "codex-engineer",
        name: "Peer Engineer — Codex",
        provider: "codex",
        model: "gpt-5.4",
        modeId: "full-access",
        peerSubrole: "engineer",
      },
      {
        id: "claude-scout",
        name: "Peer Scout — Claude",
        provider: "claude",
        model: "claude-sonnet-5",
        modeId: "bypassPermissions",
        peerSubrole: "scout",
      },
      {
        id: "claude-engineer",
        name: "Peer Engineer — Claude",
        provider: "claude",
        model: "claude-sonnet-5",
        modeId: "bypassPermissions",
        peerSubrole: "engineer",
      },
    ];
    const config = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: true },
      peerDelegation: {
        enabled: true,
        runMode: "unattended",
        allowedModels: profiles.map((profile) => ({
          provider: profile.provider,
          model: profile.model,
        })),
      },
      peerDelegationProfileIds: profiles.map((profile) => profile.id),
      peerDelegationProviderPriority: ["claude", "codex"],
      peerDelegationDefaultSubrole: "engineer",
      agentProfiles: profiles,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: { get: () => config },
      callerAgentId: caller.id,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const genericResponse = await tool.handler({
      title: "Generic implementation Peer",
      role: "peer",
      initialPrompt: "Implement the bounded fix",
    });

    expect(spies.agentManager.createAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: "claude",
        model: "claude-sonnet-5",
        modeId: "bypassPermissions",
      }),
      undefined,
      expect.objectContaining({
        roleId: "peer",
        launchProfile: {
          id: "claude-engineer",
          name: "Peer Engineer — Claude",
          peerSubrole: "engineer",
        },
      }),
    );
    expect(genericResponse.structuredContent).toEqual(
      expect.objectContaining({
        launchProfile: {
          id: "claude-engineer",
          name: "Peer Engineer — Claude",
          peerSubrole: "engineer",
        },
      }),
    );

    await tool.handler({
      title: "Exact implementation Peer",
      launchProfileId: "codex-engineer",
      role: "peer",
      initialPrompt: "Implement with the exact requested route",
    });

    expect(spies.agentManager.createAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "codex", model: "gpt-5.4", modeId: "full-access" }),
      undefined,
      expect.objectContaining({
        roleId: "peer",
        launchProfile: {
          id: "codex-engineer",
          name: "Peer Engineer — Codex",
          peerSubrole: "engineer",
        },
      }),
    );
  });

  it("allows a delegation-bound Supervisor to create a role-bound Lead", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const projectCwd = join(existingCwd, "project-a");
    const caller = createManagedAgent({
      id: "supervisor-agent",
      provider: "claude",
      config: { model: "claude-haiku-4-5" },
      cwd: existingCwd,
      workspaceId: "wks_control",
      roleBinding: createTestRoleBinding("supervisor", "delegation"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({
        id: "lead-agent",
        provider: "claude",
        config: { model: "claude-haiku-4-5" },
        cwd: projectCwd,
        workspaceId: "wks_project_a",
        roleBinding: createTestRoleBinding("lead"),
      }),
    );
    const ensureWorkspace = vi.fn(async () => "wks_project_a");
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      ensureWorkspaceForCreate: ensureWorkspace,
      logger,
    });

    await registeredTool(server, "create_agent").handler({
      title: "Project Lead",
      role: "lead",
      cwd: projectCwd,
      initialPrompt: "Own the bounded project",
    });

    expect(ensureWorkspace).toHaveBeenCalledWith(
      projectCwd,
      { title: "Project Lead", prompt: "Own the bounded project" },
      { callerWorkspaceId: "wks_control" },
    );
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "claude", model: "claude-haiku-4-5" }),
      undefined,
      expect.objectContaining({
        labels: expect.objectContaining({ [PARENT_AGENT_ID_LABEL]: caller.id }),
        workspaceId: "wks_project_a",
        roleId: "lead",
      }),
    );
  });

  it("rejects an unavailable explicit role-child model before creating an agent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "supervisor-agent",
      provider: "claude",
      config: { model: "claude-haiku-4-5" },
      cwd: existingCwd,
      workspaceId: "wks_control",
      roleBinding: createTestRoleBinding("supervisor", "delegation"),
    });
    spies.agentManager.getAgent.mockReturnValue(caller);
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.listModels.mockResolvedValue([
      { provider: "codex", id: "gpt-5.4", label: "GPT-5.4" },
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerSnapshot.manager,
      callerAgentId: caller.id,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Invalid route",
        provider: "codex/claude-haiku-4-5",
        role: "lead",
        initialPrompt: "Must not create a ghost agent",
      }),
    ).rejects.toThrow("is not available for provider 'codex'");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("limits Peer external access grants to the role-bound Lead's exact grant set", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const leadExternalEffects = ["read/write dev database"];
    const leadRoleBinding = {
      ...createTestRoleBinding("lead"),
      assignmentContract: materializeAssignmentContract({
        roleId: "lead",
        assigner: { kind: "human-session" },
        workspaceId: "wks_external_effect_lead",
        cwd: existingCwd,
        createdAt: new Date("2026-08-09T00:00:00.000Z"),
        envelope: {
          version: 1,
          disposition: "lead-direct",
          objective: "Route bounded work.",
          effectClass: "delegation",
          mutationBoundary: { mode: "no-write" },
          externalEffectBoundary: assignmentExternalEffectBoundaryFor(
            "lead",
            "delegation",
            leadExternalEffects,
          ),
          resourceGrants: { externalEffects: leadExternalEffects },
          evidence: "Return exact observed evidence.",
          handbackAndStop: "Stop after the evidence handback.",
        },
      }),
    };
    const caller = createManagedAgent({
      id: "external-effect-lead-agent",
      cwd: existingCwd,
      workspaceId: "wks_external_effect_lead",
      roleBinding: leadRoleBinding,
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: leadRoleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({
        id: "external-effect-peer-agent",
        cwd: existingCwd,
        workspaceId: "wks_external_effect_lead",
        roleBinding: createTestRoleBinding("peer"),
      }),
    );
    const providerSnapshot = createOpenCodeManager();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerSnapshot.manager,
      callerAgentId: caller.id,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const peerAssignment = (externalEffects: readonly string[]) => ({
      version: 1 as const,
      disposition: "peer-execution" as const,
      objective: "Perform bounded mutation.",
      effectClass: "mutating" as const,
      mutationBoundary: { mode: "bounded-write" as const, scope: existingCwd },
      externalEffectBoundary: assignmentExternalEffectBoundaryFor(
        "peer",
        "mutating",
        externalEffects,
      ),
      resourceGrants: { beadsIssueIds: ["ps-test-external"], externalEffects },
      evidence: "Return exact observed evidence.",
      handbackAndStop: "Stop after the evidence handback.",
    });

    await expect(
      tool.handler({
        title: "Denied Peer",
        provider: "opencode/gpt-5.4",
        role: "peer",
        assignment: peerAssignment(["read/write dev database", "write sandbox API"]),
        initialPrompt: "Must not run",
      }),
    ).rejects.toThrow(
      "A role-bound Lead may grant a Peer only its own external access grants; denied: write sandbox API",
    );
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();

    const allowedAssignment = peerAssignment([" read/write dev database "]);
    await tool.handler({
      title: "Allowed Peer",
      provider: "opencode/gpt-5.4",
      role: "peer",
      assignment: allowedAssignment,
      initialPrompt: "Perform bounded mutation",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.objectContaining({
        assignment: expect.objectContaining({
          resourceGrants: {
            beadsIssueIds: ["ps-test-external"],
            externalEffects: ["read/write dev database"],
          },
        }),
        roleId: "peer",
      }),
    );
  });

  it("lets only a role-bound Lead select a Council execution specialization", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const lead = createManagedAgent({
      id: "lead-agent",
      cwd: existingCwd,
      workspaceId: "wks_parent",
      roleBinding: createTestRoleBinding("lead"),
    });
    const child = createManagedAgent({
      id: "architect-agent",
      provider: "codex",
      cwd: existingCwd,
      workspaceId: "wks_parent",
      lifecycle: "idle",
      currentModeId: "full-access",
      availableModes: [],
      config: { title: "Council architect" },
    });
    spies.agentManager.getAgent.mockImplementation((id: string) => {
      if (id === lead.id) return lead;
      if (id === child.id) return child;
      return null;
    });
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: lead.id,
        cwd: lead.cwd,
        workspaceId: lead.workspaceId,
        roleBinding: lead.roleBinding,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(child);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: lead.id,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    expect((tool.inputSchema as z.ZodObject<z.ZodRawShape>).shape.executionProfile).toBeDefined();

    await tool.handler({
      title: "Council architect",
      provider: "codex/gpt-5.4",
      role: "peer",
      executionProfile: "solution-architect",
      settings: { modeId: "auto", thinkingOptionId: "medium" },
      initialPrompt: "Inspect the bounded architecture question",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-5.4",
        modeId: "auto",
        thinkingOptionId: "medium",
      }),
      undefined,
      expect.objectContaining({
        roleId: "peer",
        executionProfileId: "solution-architect",
        workspaceId: "wks_parent",
      }),
    );
  });

  it.each(["peer", "supervisor"] as const)(
    "does not project the execution-specialization field to an ordinary %s",
    async (callerRole) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const caller = createManagedAgent({
        id: `${callerRole}-agent`,
        cwd: existingCwd,
        workspaceId: "wks_parent",
        roleBinding: createTestRoleBinding(callerRole),
      });
      spies.agentManager.getAgent.mockReturnValue(caller);
      mockStoredAgentRecordsWithCreatedChildren(spies, [
        createActiveStoredRecord({
          id: caller.id,
          cwd: caller.cwd,
          workspaceId: caller.workspaceId,
          roleBinding: caller.roleBinding,
        }),
      ]);

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: caller.id,
        logger,
      });
      const tool = registeredTool(server, "create_agent");

      expect(
        (tool.inputSchema as z.ZodObject<z.ZodRawShape>).shape.executionProfile,
      ).toBeUndefined();
      await expect(
        tool.handler({
          title: "Council reviewer",
          provider: "codex/gpt-5.4",
          role: "peer",
          executionProfile: "reviewer",
          initialPrompt: "Review the bounded proposition",
        }),
      ).rejects.toThrow(/Unrecognized key/);
      expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
    },
  );

  it.each([
    { callerRole: "lead" as const, requestedRole: "lead" as const },
    { callerRole: "lead" as const, requestedRole: "supervisor" as const },
    { callerRole: "lead" as const, requestedRole: undefined },
    { callerRole: "peer" as const, requestedRole: "peer" as const },
    { callerRole: "supervisor" as const, requestedRole: "peer" as const },
    { callerRole: "supervisor" as const, requestedRole: "lead" as const },
  ])(
    "rejects role-bound $callerRole create_agent role=$requestedRole before partial mutation",
    async ({ callerRole, requestedRole }) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const caller = createManagedAgent({
        id: `${callerRole}-agent`,
        cwd: existingCwd,
        workspaceId: "wks_bound",
        roleBinding: createTestRoleBinding(callerRole),
      });
      spies.agentManager.getAgent.mockImplementation((agentId: string) =>
        agentId === caller.id ? caller : null,
      );
      mockStoredAgentRecordsWithCreatedChildren(spies, [
        createActiveStoredRecord({
          id: caller.id,
          cwd: caller.cwd,
          workspaceId: caller.workspaceId,
          roleBinding: caller.roleBinding,
        }),
      ]);
      const ensureWorkspace = vi.fn(async () => "unexpected-workspace");
      const listActiveWorkspaces = vi.fn(async () => []);
      const providerSnapshot = createOpenCodeManager();
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: providerSnapshot.manager,
        callerAgentId: caller.id,
        ensureWorkspaceForCreate: ensureWorkspace,
        listActiveWorkspaces,
        logger,
      });
      spies.agentManager.subscribe.mockClear();
      const request = {
        title: "Denied child",
        provider: "opencode/gpt-5.4",
        initialPrompt: "Must not run",
        ...(requestedRole ? { role: requestedRole } : {}),
      };

      await expect(registeredTool(server, "create_agent").handler(request)).rejects.toThrow(
        expectedCreateTopologyError(callerRole),
      );

      expect(ensureWorkspace).not.toHaveBeenCalled();
      expect(listActiveWorkspaces).not.toHaveBeenCalled();
      expect(providerSnapshot.stub.resolveCreateConfig).not.toHaveBeenCalled();
      expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
      expect(spies.agentStorage.setTitle).not.toHaveBeenCalled();
      expect(spies.agentStorage.upsert).not.toHaveBeenCalled();
      expect(spies.agentStorage.applySnapshot).not.toHaveBeenCalled();
      expect(spies.agentStorage.remove).not.toHaveBeenCalled();
      expect(spies.agentManager.streamAgent).not.toHaveBeenCalled();
      expect(spies.agentManager.subscribe).not.toHaveBeenCalled();
    },
  );

  it("rejects Peer creation when a Lead has Inspect only authority", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "read-only-lead",
      cwd: existingCwd,
      workspaceId: "wks_bound",
      roleBinding: createTestRoleBinding("lead", "read-only"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Denied Peer",
        provider: "codex/gpt-5.4",
        role: "peer",
        initialPrompt: "Must not launch",
      }),
    ).rejects.toThrow(
      "A role-bound Lead needs Work & coordinate or Coordinate only authority to create a Peer",
    );
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("preserves legacy unbound agent-scoped create_agent behavior", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "legacy-agent",
      cwd: existingCwd,
      workspaceId: "wks_legacy",
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue(
      createManagedAgent({ id: "legacy-child", cwd: existingCwd, workspaceId: "wks_legacy" }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      logger,
    });

    await registeredTool(server, "create_agent").handler({
      title: "Legacy child",
      provider: "opencode/gpt-5.4",
      initialPrompt: "Keep legacy behavior",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledTimes(1);
  });

  it("rejects create_agent when durable caller data is unavailable", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({ id: "missing-caller", cwd: existingCwd, workspaceId: "wks_missing" }),
    );
    const ensureWorkspace = vi.fn(async () => "unexpected-workspace");
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "missing-caller",
      ensureWorkspaceForCreate: ensureWorkspace,
      logger,
    });

    await expect(
      registeredTool(server, "create_agent").handler({
        title: "Unknown caller",
        provider: "opencode/gpt-5.4",
        role: "peer",
        initialPrompt: "Must not run",
      }),
    ).rejects.toThrow("Caller agent missing-caller is unavailable in durable storage");

    expect(ensureWorkspace).not.toHaveBeenCalled();
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
    expect(spies.agentStorage.setTitle).not.toHaveBeenCalled();
    expect(spies.agentStorage.upsert).not.toHaveBeenCalled();
    expect(spies.agentStorage.applySnapshot).not.toHaveBeenCalled();
    expect(spies.agentStorage.remove).not.toHaveBeenCalled();
    expect(spies.agentManager.streamAgent).not.toHaveBeenCalled();
  });

  it("requires a concise title no longer than 60 characters", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    expect(tool).toBeDefined();

    const missingTitle = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      initialPrompt: "test",
    });
    expect(missingTitle.success).toBe(false);
    expect(missingTitle.error.issues[0].path).toEqual(["title"]);

    const tooLong = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      title: "x".repeat(61),
      initialPrompt: "test",
    });
    expect(tooLong.success).toBe(false);
    expect(tooLong.error.issues[0].path).toEqual(["title"]);

    const ok = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      title: "Short title",
      initialPrompt: "test",
    });
    expect(ok.success).toBe(true);
  });

  it("requires initialPrompt", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const parsed = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      provider: "codex/gpt-5.4",
      title: "Short title",
    });
    expect(parsed.success).toBe(false);
    expect(
      parsed.error.issues.some(
        (issue: { path: Array<string | number> }) => issue.path[0] === "initialPrompt",
      ),
    ).toBe(true);
  });

  it("creates a fresh local workspace for canonical top-level creation", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "top-level-agent",
      provider: "codex",
      cwd: existingCwd,
      workspaceId: "workspace-created",
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Top-level agent" },
    } as ManagedAgent);
    const ensureWorkspace = vi.fn(async () => "workspace-created");
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate: ensureWorkspace,
      logger,
    });
    const assignment = {
      version: 1,
      disposition: "peer-execution",
      objective: "Complete the bounded test task.",
      effectClass: "read-only",
      mutationBoundary: { mode: "no-write" },
      externalEffectBoundary: { mode: "denied" },
      evidence: "Return exact observed evidence.",
      handbackAndStop: "Stop after the evidence handback.",
    } as const;

    await registeredTool(server, "create_agent").handler({
      title: "Top-level agent",
      provider: "codex/gpt-5.4",
      role: "peer",
      assignment,
      initialPrompt: "Do work",
      background: true,
    });

    expect(ensureWorkspace).toHaveBeenCalledWith(
      existingCwd,
      { title: "Top-level agent", prompt: "Do work" },
      { callerWorkspaceId: undefined },
    );
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: existingCwd }),
      undefined,
      expect.objectContaining({
        workspaceId: "workspace-created",
        roleId: "peer",
        assignment,
        assignmentAssigner: { kind: "human-session" },
      }),
    );
  });

  it("rejects partial explicit workspace shape", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const parsed = await tool.inputSchema.safeParseAsync({
      relationship: { kind: "detached" },
      title: "Short title",
      provider: "codex/gpt-5.4",
      initialPrompt: "test",
    });

    expect(parsed.success).toBe(true);
    await expect(tool.handler(parsed.data)).rejects.toThrow(
      "relationship and workspace must be provided together",
    );
  });

  it("rejects caller-only relationship and workspace intents without a caller agent", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...subagentCurrentWorkspace(),
        title: "Short title",
        provider: "codex/gpt-5.4",
        initialPrompt: "test",
      }),
    ).rejects.toThrow("relationship subagent requires an agent-scoped tool session");

    await expect(
      tool.handler({
        ...detachedCurrentWorkspace(),
        title: "Short title",
        provider: "codex/gpt-5.4",
        initialPrompt: "test",
      }),
    ).rejects.toThrow("workspace current requires an agent-scoped tool session");
  });

  it("requires a caller workspace for current workspace intent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({ id: "parent-agent", cwd: existingCwd }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...subagentCurrentWorkspace(),
        title: "Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow("Caller agent parent-agent has no current workspace");
  });

  it("attaches create_agent to an existing workspace id", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "existing-workspace-agent",
      cwd: existingCwd,
      workspaceId: "wks_existing",
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Existing workspace" },
    } as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      listActiveWorkspaces: async () => [
        { workspaceId: "wks_existing", cwd: existingCwd, kind: "worktree" },
      ],
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const response = await tool.handler({
      ...detachedExistingWorkspace("wks_existing"),
      title: "Existing workspace",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(response.structuredContent.workspaceId).toBe("wks_existing");
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
      }),
      undefined,
      { workspaceId: "wks_existing", background: false },
    );
  });

  it("accepts provider features and passes them through createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "feature-agent",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Feature test", providerOptions: { fast_mode: true } },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const input = {
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Feature test",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",

      settings: { features: { fast_mode: true } },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    await tool.handler(input);

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-5.4",
        providerOptions: { fast_mode: true },
      }),
      undefined,
      { workspaceId: "workspace-created", background: false },
    );
  });

  it("returns create_agent structured content with full provider modes", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "mode-agent",
      provider: "codex",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [
        {
          id: "build",
          label: "Build",
          description: null,
          icon: "hammer",
          colorTier: "dangerous",
        },
      ],
      config: { title: "Mode test" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const response = await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Mode test",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(response.structuredContent).toEqual(
      expect.objectContaining({
        agentId: "mode-agent",
        type: "codex",
        status: "idle",
        cwd: REPO_CWD,
        currentModeId: "build",
        availableModes: [
          {
            id: "build",
            label: "Build",
            description: null,
            icon: "hammer",
            colorTier: "dangerous",
          },
        ],
      }),
    );
  });

  it("requires provider as provider/model and rejects the old model field", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const missingProvider = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      initialPrompt: "test",
    });
    expect(missingProvider.success).toBe(false);
    expect(
      missingProvider.error.issues.some(
        (issue: { path: Array<string | number> }) => issue.path[0] === "provider",
      ),
    ).toBe(true);

    const providerWithoutModel = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      provider: "codex",
      initialPrompt: "test",
    });
    expect(providerWithoutModel.success).toBe(false);

    const providerWithEmptyModel = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      provider: "codex/",
      initialPrompt: "test",
    });
    expect(providerWithEmptyModel.success).toBe(false);

    const providerWithEmptyProvider = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      settings: { modeId: "default" },
      title: "Short title",
      provider: "/gpt-5.4",
      initialPrompt: "test",
    });
    expect(providerWithEmptyProvider.success).toBe(false);

    await expect(
      tool.handler({
        ...detachedDirectoryWorkspace(existingCwd),
        settings: { modeId: "default" },
        title: "Short title",
        provider: "codex/gpt-5.4",
        model: "gpt-5.4",
        initialPrompt: "test",
      }),
    ).rejects.toThrow("Unrecognized key");
  });

  it("exposes workspace tools instead of worktree tools", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    expect(lookupTool(server, "create_workspace")).toBeDefined();
    expect(lookupTool(server, "list_workspaces")).toBeDefined();
    expect(lookupTool(server, "archive_workspace")).toBeDefined();
    expect(lookupTool(server, "create_worktree")).toBeUndefined();
    expect(lookupTool(server, "list_worktrees")).toBeUndefined();
    expect(lookupTool(server, "archive_worktree")).toBeUndefined();
    expect(lookupTool(server, "detach_agent")).toBeUndefined();
    expect(lookupTool(server, "update_heartbeat")).toBeUndefined();
  });

  it("surfaces createAgent validation failures", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockRejectedValue(
      new Error("Working directory does not exist: /path/that/does/not/exist"),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...detachedDirectoryWorkspace("/path/that/does/not/exist"),
        title: "Short title",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow("Working directory does not exist");
  });

  it("passes caller-provided titles directly into createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-123",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Fix auth bug" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "  Fix auth bug  ",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
        title: "Fix auth bug",
      }),
      undefined,
      { workspaceId: "workspace-created", background: false },
    );
  });

  it("trims caller-provided titles before createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-456",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Fix auth" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "  Fix auth  ",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Fix auth",
      }),
      undefined,
      { workspaceId: "workspace-created", background: false },
    );
  });

  it("requires provider/model and passes thinking and labels through createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-789",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Config test", model: "claude-sonnet-4-20250514" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Config test",
      initialPrompt: "Do work",
      provider: "codex/gpt-5.4",
      settings: { modeId: "auto", thinkingOptionId: "think-hard" },
      labels: { source: "mcp" },
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
        title: "Config test",
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "think-hard",
      }),
      undefined,
      {
        labels: { source: "mcp" },
        workspaceId: "workspace-created",
        background: false,
      },
    );
  });

  it("auto-titles an agent-created directory workspace from the initial prompt", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-agent-directory-auto-title-"));
    const workspaceDir = join(tempDir, "workspace");
    const workspaceRecords = new Map<string, PersistedWorkspaceRecord>();
    const broadcasts: string[] = [];
    const workspaceGitService = new WorkspaceGitServiceImpl({
      logger: createTestLogger(),
      paseoHome: join(tempDir, ".paseo"),
      deps: { github: createGitHubServiceStub() },
    });
    const workspaceAutoName = new WorkspaceAutoName({
      agentManager,
      workspaceRegistry: {
        update: async (workspaceId, updater) => {
          const current = workspaceRecords.get(workspaceId);
          if (!current) return null;
          const updated = updater(current);
          workspaceRecords.set(workspaceId, updated);
          return updated;
        },
      },
      workspaceGitService,
      projectConfigStore: createTestProjectConfigStore(),
      providerSnapshotManager: createOpenCodeManager().manager,
      readDaemonConfig: () => ({ metadataGeneration: { providers: [] } }),
      gitMutation: createGitMutationService({
        workspaceGitService,
        github: createGitHubServiceStub(),
        logger: createTestLogger(),
      }),
      emitWorkspaceUpdateForCwd: async () => {},
      emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
        broadcasts.push(workspaceId);
      },
      logger: createTestLogger(),
      generateWorkspaceName: async () => ({
        title: "Directory Workspace Title",
        branch: "directory-workspace-title",
      }),
    });

    try {
      await mkdir(workspaceDir, { recursive: true });
      spies.agentManager.createAgent.mockImplementation(async (config: { cwd: string }) => ({
        id: "agent-directory-auto-title",
        cwd: config.cwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Directory agent" },
      }));

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        ensureWorkspaceForCreate: async (cwd, firstAgentContext) => {
          const workspace = createPersistedWorkspaceRecord({
            workspaceId: "workspace-directory-auto-title",
            projectId: "project-directory-auto-title",
            cwd,
            kind: "directory",
            displayName: "workspace",
            title: firstAgentContext?.prompt ?? null,
            createdAt: "2026-07-03T00:00:00.000Z",
            updatedAt: "2026-07-03T00:00:00.000Z",
          });
          workspaceRecords.set(workspace.workspaceId, workspace);
          if (firstAgentContext) {
            workspaceAutoName.scheduleForDirectory({
              workspaceId: workspace.workspaceId,
              cwd: workspace.cwd,
              firstAgentContext,
            });
          }
          return workspace.workspaceId;
        },
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      await tool.handler({
        ...detachedDirectoryWorkspace(workspaceDir),
        title: "Directory agent",
        provider: "codex/gpt-5.4",
        initialPrompt: "Name a directory workspace from the prompt",
      });
      await waitForWorkspaceTitle(
        workspaceRecords,
        "workspace-directory-auto-title",
        "Directory Workspace Title",
      );

      expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: workspaceDir,
          title: "Directory agent",
        }),
        undefined,
        { workspaceId: "workspace-directory-auto-title", background: false },
      );
      expect(workspaceRecords.get("workspace-directory-auto-title")).toMatchObject({
        title: "Directory Workspace Title",
        branch: null,
      });
      expect(broadcasts).toEqual(["workspace-directory-auto-title"]);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("creates a worktree-isolated workspace", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-mcp-create-worktree-"));
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const broadcasts: string[] = [];

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["branch", "-M", "main"], { cwd: repoDir, stdio: "pipe" });
      const workspaceGitService = {
        getSnapshot: vi.fn(async () => null),
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
        invalidateWorktrees: vi.fn(),
        scheduleRefreshForCwd: vi.fn(),
      };

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({
          paseoHome,
          broadcasts,
        }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees" | "scheduleRefreshForCwd"
        >,
        logger,
      });
      const tool = registeredTool(server, "create_workspace");
      const response = await tool.handler({
        isolation: "worktree",
        path: repoDir,
        worktreeSlug: "tool-worktree",
        branchName: "feature/tool-worktree",
        baseBranch: "main",
      });

      expect(response.structuredContent.isolation).toBe("worktree");
      expect(response.structuredContent.cwd).toContain("tool-worktree");
      expect(response.structuredContent.workspaceId).toBe(broadcasts[0]);
      expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]).toMatch(/^wks_[0-9a-f]{16}$/);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("creates a worktree workspace from a project root without a path", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const project = createPersistedProjectRecord({
      projectId: "project-source",
      rootPath: REPO_CWD,
      kind: "git",
      displayName: "source",
      createdAt: "2026-07-18T00:00:00.000Z",
      updatedAt: "2026-07-18T00:00:00.000Z",
    });
    const receivedInputs: CreatePaseoWorktreeInput[] = [];
    const createPaseoWorktree: CreatePaseoWorktreeWorkflowFn = async (input) => {
      receivedInputs.push(input);
      return {
        worktree: { branchName: "project-worktree", worktreePath: TARGET_CWD },
        intent: { kind: "branch-off", branchName: "project-worktree", baseBranch: "main" },
        workspace: createPersistedWorkspaceRecord({
          workspaceId: "ws-project-source",
          projectId: project.projectId,
          cwd: TARGET_CWD,
          kind: "worktree",
          displayName: "project-worktree",
          title: input.title ?? null,
          createdAt: "2026-07-18T00:00:00.000Z",
          updatedAt: "2026-07-18T00:00:00.000Z",
        }),
        repoRoot: REPO_CWD,
        created: true,
      };
    };
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      projectRegistry: {
        get: async (projectId) => (projectId === project.projectId ? project : null),
        list: async () => [project],
      },
      createPaseoWorktree,
      logger,
    });

    const response = await invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
      isolation: "worktree",
      projectId: project.projectId,
      worktreeSlug: "project-worktree",
      title: "Project workspace",
    });

    expect(response.structuredContent.workspaceId).toBe("ws-project-source");
    expect(receivedInputs).toEqual([
      expect.objectContaining({
        cwd: REPO_CWD,
        projectId: project.projectId,
        title: "Project workspace",
      }),
    ]);
  });

  it("preserves branch checkout and pull request checkout workspace modes", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createPaseoWorktree = vi.fn(async (input: CreatePaseoWorktreeInput) => ({
      worktree: {
        branchName: input.refName ?? "pr-42",
        worktreePath: "/tmp/worktrees/selected",
      },
      intent: {
        kind: "checkout-branch" as const,
        branchName: input.refName ?? "pr-42",
      },
      workspace: createPersistedWorkspaceRecord({
        workspaceId: "ws-selected",
        projectId: "project-1",
        cwd: "/tmp/worktrees/selected",
        kind: "worktree",
        displayName: "selected",
        createdAt: "2026-07-18T00:00:00.000Z",
        updatedAt: "2026-07-18T00:00:00.000Z",
      }),
      repoRoot: REPO_CWD,
      created: true,
    }));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      createPaseoWorktree,
      logger,
    });
    const tool = registeredTool(server, "create_workspace");

    await invokeToolWithParsedInput(tool, {
      isolation: "worktree",
      path: REPO_CWD,
      mode: "checkout-branch",
      branch: "existing-work",
      worktreeSlug: "existing-work-copy",
    });
    await invokeToolWithParsedInput(tool, {
      isolation: "worktree",
      path: REPO_CWD,
      mode: "checkout-pr",
      prNumber: 42,
      forge: "gitlab",
    });
    await invokeToolWithParsedInput(tool, {
      isolation: "worktree",
      path: REPO_CWD,
      mode: "checkout-pr",
      prNumber: 43,
    });

    expect(createPaseoWorktree).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: "checkout",
        refName: "existing-work",
        worktreeSlug: "existing-work-copy",
      }),
    );
    expect(createPaseoWorktree).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        action: "checkout",
        checkoutSource: {
          kind: "change_request",
          forge: "gitlab",
          number: 42,
        },
      }),
    );
    expect(createPaseoWorktree).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        action: "checkout",
        checkoutSource: {
          kind: "change_request",
          number: 43,
        },
      }),
    );
  });

  it("archives a worktree-isolated workspace by workspace id", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = realpathSync.native(
      await mkdtemp(join(tmpdir(), "paseo-mcp-archive-worktree-")),
    );
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["branch", "-M", "main"], { cwd: repoDir, stdio: "pipe" });

      const workspaceGitService = {
        getSnapshot: vi.fn(async () => null),
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
        invalidateWorktrees: vi.fn(),
        scheduleRefreshForCwd: vi.fn(),
      };
      const archiveWorkspaceRecord = vi.fn(async () => undefined);
      const emitWorkspaceUpdatesForWorkspaceIds = vi.fn(async () => undefined);
      const markWorkspaceArchiving = vi.fn();
      const clearWorkspaceArchiving = vi.fn();
      const listActiveWorkspaces = vi.fn(async () => []);
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({ paseoHome, broadcasts: [] }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees" | "scheduleRefreshForCwd"
        >,
        projectConfigStore: createTestProjectConfigStore(),
        findWorkspaceIdForCwd: vi.fn(async () => "ws-archive-tool-worktree"),
        listActiveWorkspaces,
        archiveWorkspaceRecord,
        emitWorkspaceUpdatesForWorkspaceIds,
        markWorkspaceArchiving,
        clearWorkspaceArchiving,
        assertWorkspaceAutomationAllowed: async () => {},
        isCheckoutUntrusted: async () => false,
        github: createGitHubServiceStub(),
        logger,
      });
      const createTool = registeredTool(server, "create_workspace");
      const archiveTool = registeredTool(server, "archive_workspace");
      const created = await createTool.handler({
        isolation: "worktree",
        path: repoDir,
        worktreeSlug: "archive-tool-worktree",
        baseBranch: "main",
      });
      const createdWorktreePath = z.string().parse(created.structuredContent.cwd);
      listActiveWorkspaces.mockImplementation(async () => [
        { workspaceId: "ws-archive-tool-worktree", cwd: createdWorktreePath, kind: "worktree" },
      ]);
      archiveWorkspaceRecord.mockImplementation(async () => {
        listActiveWorkspaces.mockResolvedValueOnce([]);
      });
      workspaceGitService.getSnapshot.mockClear();
      workspaceGitService.invalidateWorktrees.mockClear();
      workspaceGitService.scheduleRefreshForCwd.mockClear();

      await archiveTool.handler({
        workspaceId: "ws-archive-tool-worktree",
      });

      expect(workspaceGitService.getSnapshot).not.toHaveBeenCalled();
      expect(workspaceGitService.invalidateWorktrees).toHaveBeenCalledTimes(1);
      expect(workspaceGitService.scheduleRefreshForCwd).toHaveBeenCalledWith(repoDir);
      expect(archiveWorkspaceRecord).toHaveBeenCalledWith(
        "ws-archive-tool-worktree",
        expect.any(String),
      );
      expect(markWorkspaceArchiving).toHaveBeenCalledWith(
        ["ws-archive-tool-worktree"],
        expect.any(String),
      );
      expect(clearWorkspaceArchiving).toHaveBeenCalledWith(["ws-archive-tool-worktree"]);
      expect(Array.from(emitWorkspaceUpdatesForWorkspaceIds.mock.calls[0]?.[0] ?? [])).toEqual([
        "ws-archive-tool-worktree",
      ]);
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("rejects archiving a missing workspace", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      listActiveWorkspaces: async () => [],
      logger,
    });

    await expect(
      registeredTool(server, "archive_workspace").handler({ workspaceId: "missing-workspace" }),
    ).rejects.toThrow("Workspace not found: missing-workspace");
  });

  it("keeps an owned worktree while another workspace still references it", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = realpathSync.native(
      await mkdtemp(join(tmpdir(), "paseo-mcp-archive-worktree-multi-")),
    );
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["branch", "-M", "main"], { cwd: repoDir, stdio: "pipe" });

      const workspaceGitService = {
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
        invalidateWorktrees: vi.fn(),
        scheduleRefreshForCwd: vi.fn(),
      };
      const archivedWorkspaceIds: string[] = [];
      let activeWorkspaces: Array<{
        workspaceId: string;
        cwd: string;
        kind: "worktree" | "local_checkout" | "directory";
      }> = [];
      const listActiveWorkspaces = vi.fn(async () => activeWorkspaces);
      const archiveWorkspaceRecord = createArchiveWorkspaceRecordMutator(
        activeWorkspaces,
        archivedWorkspaceIds,
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({ paseoHome, broadcasts: [] }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees" | "scheduleRefreshForCwd"
        >,
        projectConfigStore: createTestProjectConfigStore(),
        findWorkspaceIdForCwd: vi.fn(async () => "ws-mcp-A"),
        listActiveWorkspaces,
        archiveWorkspaceRecord,
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        assertWorkspaceAutomationAllowed: async () => {},
        isCheckoutUntrusted: async () => false,
        github: createGitHubServiceStub(),
        logger,
      });
      const createTool = registeredTool(server, "create_workspace");
      const archiveTool = registeredTool(server, "archive_workspace");
      const created = await createTool.handler({
        isolation: "worktree",
        path: repoDir,
        worktreeSlug: "archive-multi-worktree",
        baseBranch: "main",
      });
      const worktreePath = z.string().parse(created.structuredContent.cwd);

      // Populate the active workspaces with the real created path so archiveByScope
      // matches it against the worktree directory.
      activeWorkspaces = [
        { workspaceId: "ws-mcp-A", cwd: worktreePath, kind: "worktree" as const },
        { workspaceId: "ws-mcp-B", cwd: worktreePath, kind: "worktree" as const },
      ];

      await archiveTool.handler({
        workspaceId: "ws-mcp-A",
      });

      expect(archivedWorkspaceIds).toContain("ws-mcp-A");
      expect(archivedWorkspaceIds).not.toContain("ws-mcp-B");
      await expect(access(worktreePath)).resolves.toBeUndefined();
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("skips teardown commands when archiving a worktree with blocked repository automation", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = realpathSync.native(
      await mkdtemp(join(tmpdir(), "paseo-mcp-archive-worktree-blocked-")),
    );
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");
    const markerName = "mcp-blocked-teardown.log";
    const markerPath = join(repoDir, markerName);

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(
        join(repoDir, "paseo.json"),
        JSON.stringify({
          worktree: {
            teardown: [
              `node -e "require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH + '/${markerName}', 'ran')"`,
            ],
          },
        }),
      );
      execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["branch", "-M", "main"], { cwd: repoDir, stdio: "pipe" });

      const workspaceGitService = {
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
        invalidateWorktrees: vi.fn(),
        scheduleRefreshForCwd: vi.fn(),
      };
      const archivedWorkspaceIds: string[] = [];
      const activeWorkspaces: Array<{
        workspaceId: string;
        cwd: string;
        kind: "worktree" | "local_checkout" | "directory";
      }> = [];
      const listActiveWorkspaces = vi.fn(async () => activeWorkspaces);
      const archiveWorkspaceRecord = createArchiveWorkspaceRecordMutator(
        activeWorkspaces,
        archivedWorkspaceIds,
      );
      const { WorkspaceAutomationBlockedError } = await import("../workspace-automation-gate.js");
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({ paseoHome, broadcasts: [] }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees" | "scheduleRefreshForCwd"
        >,
        projectConfigStore: createTestProjectConfigStore(),
        findWorkspaceIdForCwd: vi.fn(async () => "ws-mcp-blocked"),
        listActiveWorkspaces,
        archiveWorkspaceRecord,
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        assertWorkspaceAutomationAllowed: async () => {
          throw new WorkspaceAutomationBlockedError({
            kind: "change_request",
            forge: "github",
            number: 77,
            headRepository: "contributor/repo",
          });
        },
        isCheckoutUntrusted: async () => false,
        github: createGitHubServiceStub(),
        logger,
      });
      const createTool = registeredTool(server, "create_workspace");
      const archiveTool = registeredTool(server, "archive_workspace");
      const created = await createTool.handler({
        isolation: "worktree",
        path: repoDir,
        worktreeSlug: "archive-blocked-worktree",
        baseBranch: "main",
      });
      const worktreePath = z.string().parse(created.structuredContent.cwd);
      activeWorkspaces.push({
        workspaceId: "ws-mcp-blocked",
        cwd: worktreePath,
        kind: "worktree",
      });

      const archived = await archiveTool.handler({
        workspaceId: "ws-mcp-blocked",
      });

      expect(archived.structuredContent).toMatchObject({
        workspaceId: "ws-mcp-blocked",
        removedDirectory: true,
      });
      await expect(access(worktreePath)).rejects.toThrow();
      await expect(access(markerPath)).rejects.toThrow();
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("does not expose worktree path or slug operations", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const tempDir = realpathSync.native(
      await mkdtemp(join(tmpdir(), "paseo-mcp-archive-worktree-slug-")),
    );
    const repoDir = join(tempDir, "repo");
    const paseoHome = join(tempDir, ".paseo");

    try {
      execFileSync("git", ["init", repoDir], { stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["config", "commit.gpgsign", "false"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      await writeFile(join(repoDir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["branch", "-M", "main"], { cwd: repoDir, stdio: "pipe" });

      const workspaceGitService = {
        listWorktrees: vi.fn(async () => []),
        resolveRepoRoot: vi.fn(async () => repoDir),
        invalidateWorktrees: vi.fn(),
        scheduleRefreshForCwd: vi.fn(),
      };
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForMcpTest({ paseoHome, broadcasts: [] }),
        workspaceGitService: workspaceGitService as unknown as Pick<
          WorkspaceGitService,
          "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees" | "scheduleRefreshForCwd"
        >,
        projectConfigStore: createTestProjectConfigStore(),
        findWorkspaceIdForCwd: vi.fn(async () => "ws-archive-mcp"),
        listActiveWorkspaces: vi.fn(async () => []),
        archiveWorkspaceRecord: vi.fn(async () => undefined),
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        github: createGitHubServiceStub(),
        logger,
      });
      expect(lookupTool(server, "create_worktree")).toBeUndefined();
      expect(lookupTool(server, "archive_worktree")).toBeUndefined();
    } finally {
      await removeTempDir(tempDir);
    }
  });

  it("lists compact workspace rows without inline metadata and bounds unfiltered results to 20", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const workspaces = Array.from({ length: 25 }, (_, index) =>
      createPersistedWorkspaceRecord({
        workspaceId: `ws-${String(index).padStart(2, "0")}`,
        projectId: index === 3 ? "project-target" : "project-1",
        cwd:
          index === 3
            ? "/tmp/paseo/worktrees/repo/target"
            : `/tmp/paseo/worktrees/repo/ws-${index}`,
        kind: index === 3 ? "worktree" : "directory",
        displayName: index === 3 ? "feat/needle" : `ws-${index}`,
        branch: index === 3 ? "feat/needle" : undefined,
        metadata:
          index === 3
            ? {
                issues: ["https://github.com/getpaseo/paseo/issues/42"],
                body: "Track issue context",
              }
            : undefined,
        createdAt: "2026-07-17T00:00:00.000Z",
        updatedAt: new Date(Date.UTC(2026, 6, 17, 0, index)).toISOString(),
      }),
    );
    const findWorkspaceById = (id: string) =>
      workspaces.find((entry) => entry.workspaceId === id) ?? null;
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: vi.fn(async (id) => findWorkspaceById(id)),
        listActive: vi.fn(async () => workspaces),
        upsert: vi.fn(async () => undefined),
        update: vi.fn(async () => workspaces[0]!),
      },
      projectRegistry: {
        get: vi.fn(async () => null),
        list: vi.fn(async () => [
          {
            projectId: "project-target",
            rootPath: "/tmp/paseo/worktrees/repo",
            kind: "git" as const,
            displayName: "Repo Target",
            customName: null,
            createdAt: "2026-07-17T00:00:00.000Z",
            updatedAt: "2026-07-17T00:00:00.000Z",
            archivedAt: null,
          },
        ]),
      },
      logger,
    });
    const tool = registeredTool(server, "list_workspaces");

    const unfiltered = await invokeToolWithParsedInput(tool, {});
    expect(unfiltered.structuredContent).toMatchObject({
      totalCount: 25,
      hasMore: true,
    });
    const unfilteredRows = z
      .array(z.record(z.string(), z.unknown()))
      .parse(unfiltered.structuredContent.workspaces);
    expect(unfilteredRows).toHaveLength(20);
    for (const row of unfilteredRows) {
      expect(row).not.toHaveProperty("metadata");
    }

    const queried = await invokeToolWithParsedInput(tool, { query: "issues/42" });
    expect(queried.structuredContent).toEqual({
      workspaces: [
        {
          workspaceId: "ws-03",
          projectId: "project-target",
          project: "Repo Target",
          name: "feat/needle",
          branch: "feat/needle",
          cwd: "/tmp/paseo/worktrees/repo/target",
          isolation: "worktree",
          updatedAt: "2026-07-17T00:03:00.000Z",
          hasMetadata: true,
        },
      ],
      totalCount: 1,
      hasMore: false,
    });

    const filtered = await invokeToolWithParsedInput(tool, {
      projectId: "project-target",
      cwd: "/tmp/paseo/worktrees/repo/target",
    });
    expect(filtered.structuredContent).toMatchObject({
      totalCount: 1,
      hasMore: false,
      workspaces: [expect.objectContaining({ workspaceId: "ws-03" })],
    });
  });

  it("reports a waiting workspace through inspect_workspace within its declared output", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-waiting",
      projectId: "project-1",
      cwd: REPO_CWD,
      kind: "worktree",
      displayName: "feat/waiting",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T01:00:00.000Z",
    });
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({ id: "lead", cwd: REPO_CWD, workspaceId: "ws-waiting" }),
    ]);
    spies.agentManager.getAgentWaitingOn.mockReturnValue(2);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: vi.fn(async () => workspace),
        listActive: vi.fn(async () => [workspace]),
        upsert: vi.fn(async () => undefined),
      },
      logger,
    });
    const tool = registeredTool(server, "inspect_workspace");

    const result = await invokeToolWithParsedInput(tool, { workspaceId: "ws-waiting" });

    expect(result.structuredContent).toMatchObject({ status: "waiting" });
    expect(WorkspaceInspectPayloadSchema.safeParse(result.structuredContent).success).toBe(true);
  });

  it("inspects a workspace by explicit id or caller workspace and enforces policy", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-inspect-1",
      projectId: "project-1",
      cwd: REPO_CWD,
      kind: "worktree",
      displayName: "feat/inspect",
      title: "Inspectable Workspace",
      branch: "feat/inspect",
      baseBranch: "origin/main",
      parentWorkspaceId: "ws-parent",
      labels: ["review"],
      metadata: { issues: ["#10"], notes: "Important context" },
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T01:00:00.000Z",
    });
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({ id: "caller-inspect", cwd: REPO_CWD, workspaceId: "ws-inspect-1" }),
    );
    const workspaceRegistry = {
      get: vi.fn(async (id: string) => (id === "ws-inspect-1" ? workspace : null)),
      listActive: vi.fn(async () => [workspace]),
      upsert: vi.fn(async () => undefined),
    };
    const topLevel = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry,
      logger,
    });

    const explicit = await invokeToolWithParsedInput(
      registeredTool(topLevel, "inspect_workspace"),
      {
        workspaceId: "ws-inspect-1",
      },
    );
    expect(explicit.structuredContent).toMatchObject({
      workspaceId: "ws-inspect-1",
      projectId: "project-1",
      name: "Inspectable Workspace",
      title: "Inspectable Workspace",
      cwd: REPO_CWD,
      isolation: "worktree",
      kind: "worktree",
      branch: "feat/inspect",
      baseBranch: "origin/main",
      background: false,
      parentWorkspaceId: "ws-parent",
      labels: ["review"],
      metadata: { issues: ["#10"], notes: "Important context" },
      status: "done",
    });

    await expect(
      invokeToolWithParsedInput(registeredTool(topLevel, "inspect_workspace"), {}),
    ).rejects.toThrow("workspaceId is required");

    const scoped = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry,
      callerAgentId: "caller-inspect",
      logger,
    });
    const implicit = await invokeToolWithParsedInput(
      registeredTool(scoped, "inspect_workspace"),
      {},
    );
    expect(implicit.structuredContent).toMatchObject({
      workspaceId: "ws-inspect-1",
      metadata: { issues: ["#10"], notes: "Important context" },
    });

    const restricted = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry,
      paseoToolPolicy: { disabledTools: ["inspect_workspace"] },
      logger,
    });
    expect(lookupTool(restricted, "inspect_workspace")).toBeUndefined();
  });

  it("inspect_workspace reflects live workspace status statelessly without stateful statusEnteredAt", async () => {
    let lifecycle: ManagedAgent["lifecycle"] = "running";
    const { agentManager, agentStorage, spies } = createTestDeps();
    const agent = createManagedAgent({
      id: "agent-running-1",
      cwd: REPO_CWD,
      workspaceId: "ws-inspect-1",
      lifecycle: "running",
      updatedAt: new Date("2026-07-17T00:05:00.000Z"),
    });
    spies.agentManager.listAgents.mockImplementation(() => {
      agent.lifecycle = lifecycle;
      return [agent];
    });
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-inspect-1",
      projectId: "project-1",
      cwd: REPO_CWD,
      kind: "directory",
      displayName: "Running Workspace",
      title: "Running Workspace",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: vi.fn(async (id) => (id === workspace.workspaceId ? workspace : null)),
        listActive: vi.fn(async () => [workspace]),
        upsert: vi.fn(async () => undefined),
      },
      logger,
    });

    const first = await invokeToolWithParsedInput(registeredTool(server, "inspect_workspace"), {
      workspaceId: "ws-inspect-1",
    });
    expect(first.structuredContent).toMatchObject({
      workspaceId: "ws-inspect-1",
      status: "running",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
    });
    expect(first.structuredContent).not.toHaveProperty("statusEnteredAt");

    lifecycle = "idle";
    const second = await invokeToolWithParsedInput(registeredTool(server, "inspect_workspace"), {
      workspaceId: "ws-inspect-1",
    });
    expect(second.structuredContent).toMatchObject({
      workspaceId: "ws-inspect-1",
      status: "done",
    });
  });

  it("passes initial metadata through create_workspace for local and worktree isolation", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const directoryCalls: Array<{
      cwd: string;
      context?: {
        background?: boolean;
        callerWorkspaceId?: string;
        metadata?: Record<string, unknown>;
      };
    }> = [];
    const worktreeInputs: CreatePaseoWorktreeInput[] = [];
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      createDirectoryWorkspace: async (cwd, title, _projectId, context) => {
        directoryCalls.push({ cwd, context });
        return createPersistedWorkspaceRecord({
          workspaceId: "ws-local-meta",
          projectId: "project-1",
          cwd,
          kind: "directory",
          displayName: "local",
          title: title ?? null,
          metadata: context?.metadata,
          createdAt: "2026-07-17T00:00:00.000Z",
          updatedAt: "2026-07-17T00:00:00.000Z",
        });
      },
      createPaseoWorktree: async (input) => {
        worktreeInputs.push(input);
        return {
          worktree: { branchName: "feat/meta", worktreePath: TARGET_CWD },
          intent: { kind: "branch-off", branchName: "feat/meta", baseBranch: "main" },
          workspace: createPersistedWorkspaceRecord({
            workspaceId: "ws-worktree-meta",
            projectId: "project-1",
            cwd: TARGET_CWD,
            kind: "worktree",
            displayName: "feat/meta",
            title: input.title ?? null,
            metadata: input.metadata,
            createdAt: "2026-07-17T00:00:00.000Z",
            updatedAt: "2026-07-17T00:00:00.000Z",
          }),
          repoRoot: REPO_CWD,
          created: true,
        };
      },
      logger,
    });

    const localCreated = await invokeToolWithParsedInput(
      registeredTool(server, "create_workspace"),
      {
        isolation: "local",
        path: process.cwd(),
        title: "Issue triage",
        metadata: {
          issues: ["https://github.com/getpaseo/paseo/issues/10"],
          body: "Initial notes",
          cleared: null,
        },
      },
    );
    expect(directoryCalls).toEqual([
      {
        cwd: process.cwd(),
        context: expect.objectContaining({
          metadata: {
            issues: ["https://github.com/getpaseo/paseo/issues/10"],
            body: "Initial notes",
          },
        }),
      },
    ]);
    expect(localCreated.structuredContent).toMatchObject({
      workspaceId: "ws-local-meta",
      title: "Issue triage",
      metadata: {
        issues: ["https://github.com/getpaseo/paseo/issues/10"],
        body: "Initial notes",
      },
    });

    const worktreeCreated = await invokeToolWithParsedInput(
      registeredTool(server, "create_workspace"),
      {
        isolation: "worktree",
        path: REPO_CWD,
        branchName: "feat/meta",
        metadata: {
          issues: ["https://github.com/getpaseo/paseo/issues/11"],
          notes: "Worktree notes",
        },
      },
    );
    expect(worktreeInputs).toEqual([
      expect.objectContaining({
        metadata: {
          issues: ["https://github.com/getpaseo/paseo/issues/11"],
          notes: "Worktree notes",
        },
      }),
    ]);
    expect(worktreeCreated.structuredContent).toMatchObject({
      workspaceId: "ws-worktree-meta",
      metadata: {
        issues: ["https://github.com/getpaseo/paseo/issues/11"],
        notes: "Worktree notes",
      },
    });
  });

  it("creates an background local workspace and leaves it out of list_workspaces", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createCalls: Array<{ cwd: string; context: { background?: boolean } | undefined }> = [];
    const backgroundWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "ws-background",
      projectId: "project-1",
      cwd: process.cwd(),
      kind: "directory",
      displayName: "helper",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
      background: true,
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: vi.fn(async () => backgroundWorkspace),
        listActive: vi.fn(async () => [backgroundWorkspace]),
        upsert: vi.fn(async () => undefined),
      },
      createDirectoryWorkspace: async (cwd, _title, _projectId, context) => {
        createCalls.push({ cwd, context });
        return backgroundWorkspace;
      },
      logger,
    });

    const created = await invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
      isolation: "local",
      path: process.cwd(),
      background: true,
    });
    expect(created.structuredContent.workspaceId).toBe("ws-background");
    expect(createCalls).toEqual([{ cwd: process.cwd(), context: { background: true } }]);

    const listed = await registeredTool(server, "list_workspaces").handler({});
    expect(listed.structuredContent.workspaces).toEqual([]);
  });

  it("creates a projectless managed workspace with isolation managed and validates forbidden flags", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const managedCalls: Array<{ title?: string | null; metadata?: Record<string, unknown> }> = [];
    const managedWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_managed12345678",
      projectId: null,
      cwd: "/tmp/paseo-home/workspaces/wks_managed12345678",
      kind: "directory",
      isPaseoOwnedDirectory: true,
      displayName: "Standalone task",
      title: "Standalone task",
      createdAt: "2026-07-17T00:00:00.000Z",
      updatedAt: "2026-07-17T00:00:00.000Z",
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: vi.fn(async () => managedWorkspace),
        listActive: vi.fn(async () => [managedWorkspace]),
        upsert: vi.fn(async () => undefined),
      },
      createManagedDirectoryWorkspace: async (input) => {
        managedCalls.push({ title: input.title, metadata: input.metadata });
        return {
          ...managedWorkspace,
          metadata: input.metadata ?? {},
        };
      },
      logger,
    });

    await expect(
      invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
        isolation: "managed",
        path: process.cwd(),
      }),
    ).rejects.toThrow("path cannot be set when isolation is managed");

    await expect(
      invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
        isolation: "managed",
        projectId: "proj-1",
      }),
    ).rejects.toThrow("projectId cannot be set when isolation is managed");

    await expect(
      invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
        isolation: "managed",
        mode: "branch-off",
      }),
    ).rejects.toThrow("Worktree options require isolation worktree");

    const created = await invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
      isolation: "managed",
      title: "Standalone work",
      metadata: { notes: "kept" },
    });
    expect(managedCalls).toEqual([{ title: "Standalone work", metadata: { notes: "kept" } }]);
    expect(created.structuredContent).toMatchObject({
      workspaceId: "wks_managed12345678",
      projectId: null,
      cwd: "/tmp/paseo-home/workspaces/wks_managed12345678",
      isolation: "managed",
      kind: "directory",
      metadata: { notes: "kept" },
    });
  });

  it("does not fabricate a PersistedProjectRecord when create_workspace isolation local runs inside a projectless managed directory", async () => {
    const tempHome = realpathSync(await mkdtemp(join(tmpdir(), "mcp-projectless-local-")));
    try {
      const { agentManager, agentStorage } = createTestDeps();
      const { projects, projectRegistry, workspaceRegistry } = createTestRegistries();
      const provisioning = createWorkspaceProvisioningService({
        paseoHome: tempHome,
        unarchiveWorkspaceAgents: async () => {},
        workspaceRegistry,
        projectRegistry,
        workspaceGitService: {
          getCheckout: async (cwd) => ({
            cwd,
            isGit: false,
            currentBranch: null,
            remoteUrl: null,
            worktreeRoot: null,
            isPaseoOwnedWorktree: false,
            mainRepoRoot: null,
          }),
          getSnapshot: vi.fn(),
        } as unknown as Pick<WorkspaceGitService, "getCheckout" | "getSnapshot">,
        isDirectory: async () => true,
        logger,
      });
      const managed = await provisioning.createWorkspaceForManagedDirectory({
        title: "Projectless caller",
      });
      const baseGetAgent = agentManager.getAgent.bind(agentManager);
      vi.spyOn(agentManager, "getAgent").mockImplementation((id) =>
        id === "agent-caller"
          ? ({
              id: "agent-caller",
              cwd: managed.cwd,
              workspaceId: managed.workspaceId,
            } as ManagedAgent)
          : baseGetAgent(id),
      );

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        workspaceRegistry,
        projectRegistry,
        callerAgentId: "agent-caller",
        createDirectoryWorkspace: (cwd, title, projectId, context) =>
          provisioning.createWorkspaceForDirectory(cwd, title, projectId, context),
        logger,
      });

      const created = await invokeToolWithParsedInput(registeredTool(server, "create_workspace"), {
        isolation: "local",
        title: "Sibling inside managed dir",
      });
      expect(created.structuredContent).toMatchObject({
        projectId: null,
        cwd: managed.cwd,
        isolation: "managed",
        kind: "directory",
      });
      expect(projects.size).toBe(0);
      expect(await projectRegistry.list()).toEqual([]);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it("accepts custom provider IDs in create_agent input validation", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    const parsed = await tool.inputSchema.safeParseAsync({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Custom provider agent",
      settings: { modeId: "default" },
      provider: "zai/custom-model",
      initialPrompt: "Do work",
    });

    expect(parsed.success).toBe(true);
  });

  it("allows caller agents to override cwd and applies caller context labels", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const baseDir = await mkdtemp(join(tmpdir(), "paseo-mcp-test-"));
    const subdir = join(baseDir, "subdir");
    await mkdir(subdir, { recursive: true });
    spies.agentManager.getAgent.mockReturnValue({
      id: "voice-agent",
      config: { title: "Voice" },
      cwd: baseDir,
      workspaceId: "wks_voice",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: subdir,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({ id: "voice-agent", cwd: baseDir, workspaceId: "wks_voice" }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "voice-agent",
      resolveCallerContext: () => ({
        childAgentDefaultLabels: { source: "voice" },
        allowCustomCwd: true,
      }),
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...subagentCurrentWorkspace("subdir"),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: subdir,
      }),
      undefined,
      {
        labels: {
          [PARENT_AGENT_ID_LABEL]: "voice-agent",
          source: "voice",
        },
        workspaceId: "wks_voice",
        background: false,
      },
    );
    await rm(baseDir, { recursive: true, force: true });
  });

  it.each([false, true])(
    "takes a caller agent's background=%s as visibility and never blocks on it",
    async (background) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const parent = {
        id: "parent-agent",
        config: {},
        cwd: existingCwd,
        workspaceId: "wks_parent",
        provider: "codex",
        currentModeId: "full-access",
      } as ManagedAgent;
      const child = {
        id: "child-agent",
        cwd: existingCwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Child" },
      } as unknown as ManagedAgent;
      spies.agentManager.getAgent.mockImplementation((agentId: string) =>
        agentId === child.id ? child : parent,
      );
      mockStoredAgentRecordsWithCreatedChildren(spies, [
        createActiveStoredRecord({
          id: "parent-agent",
          cwd: existingCwd,
          workspaceId: "wks_parent",
        }),
      ]);
      spies.agentManager.createAgent.mockResolvedValue(child);

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: "parent-agent",
        logger,
      });

      const response = await registeredTool(server, "create_agent").handler({
        ...subagentCurrentWorkspace(),
        title: "Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
        background,
      });

      expect(response.structuredContent).toMatchObject({ agentId: "child-agent" });
      expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        expect.objectContaining({ background }),
      );
      expect(spies.agentManager.waitForAgentEvent).not.toHaveBeenCalled();
    },
  );

  it("defaults notify-on-finish on for caller agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: "parent-agent",
        cwd: existingCwd,
        workspaceId: "wks_parent",
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    const parsed = await tool.inputSchema.safeParseAsync({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("Expected caller create_agent input to parse");
    }
    expect(parsed.data).toMatchObject({
      relationship: { kind: "subagent" },
      workspace: { kind: "current" },
    });
    expect(parsed.data).not.toHaveProperty("notifyOnFinish");
  });

  it("returns durable subscription guidance for caller-created attached agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent;
    const childAgent = {
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === "parent-agent") return parentAgent;
      if (agentId === "child-agent") return childAgent;
      return null;
    });
    spies.agentManager.createAgent.mockResolvedValue(childAgent);
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: "parent-agent",
        cwd: existingCwd,
        workspaceId: "wks_parent",
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    const response = await tool.handler({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    expect(response.structuredContent).toMatchObject({
      detached: false,
      subscribed: true,
      guidance: expect.stringContaining("durable subscription"),
    });
  });

  // A notice waits for the caller's turn to end whatever its provider can do.
  const subscribedCallerCases = [true, false].map((callerCanSteer) => ({
    callerCanSteer,
    expected: "Updates reach you when your current turn ends",
    forbidden: "until updates arrive",
  }));

  async function createSubscribedCallerServer(callerCanSteer: boolean) {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.canSteer.mockReturnValue(callerCanSteer);
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent;
    const childAgent = {
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "running",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === "parent-agent") return parentAgent;
      if (agentId === "child-agent") return childAgent;
      return null;
    });
    spies.agentManager.createAgent.mockResolvedValue(childAgent);
    // The fork authorizes an agent-scoped call against the caller's stored record.
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({ id: "parent-agent", cwd: existingCwd }),
      createActiveStoredRecord({ id: "child-agent", cwd: existingCwd }),
    ]);
    return createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });
  }

  it.each(subscribedCallerCases)(
    "create_agent tells a subscribed caller who can steer: $callerCanSteer how to wait",
    async ({ callerCanSteer, expected, forbidden }) => {
      const server = await createSubscribedCallerServer(callerCanSteer);

      const response = await registeredTool(server, "create_agent").handler({
        ...subagentCurrentWorkspace(),
        title: "Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      });

      const guidance = (response.structuredContent as { guidance: string }).guidance;
      expect(guidance).toContain(expected);
      expect(guidance).not.toContain(forbidden);
    },
  );

  it.each(subscribedCallerCases)(
    "send_agent_prompt tells a subscribed caller who can steer: $callerCanSteer how to wait",
    async ({ callerCanSteer, expected, forbidden }) => {
      const server = await createSubscribedCallerServer(callerCanSteer);
      await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
        agentId: "child-agent",
      });

      const response = await invokeToolWithParsedInput(
        registeredTool(server, "send_agent_prompt"),
        { agentId: "child-agent", prompt: "Follow up" },
      );

      const guidance = (response.structuredContent as { guidance: string }).guidance;
      expect(guidance).toContain(expected);
      expect(guidance).not.toContain(forbidden);
    },
  );

  it.each(subscribedCallerCases)(
    "send_agent_prompt to a connected host tells a subscribed caller who can steer: $callerCanSteer how to wait",
    async ({ callerCanSteer, expected, forbidden }) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      spies.agentManager.canSteer.mockReturnValue(callerCanSteer);
      spies.agentManager.getAgent.mockImplementation((agentId: string) =>
        agentId === "parent-agent"
          ? ({
              id: "parent-agent",
              config: {},
              cwd: existingCwd,
              workspaceId: "wks_parent",
              provider: "codex",
              currentModeId: "full-access",
            } as ManagedAgent)
          : null,
      );
      const hostClient = {
        fetchAgent: async () => ({ agent: { id: "remote-agent", status: "running" } }),
        sendMessage: async () => ({ deliveryStatus: "queued", guidance: "Queued." }),
      } as unknown as DaemonClient;
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: "parent-agent",
        serverId: "self",
        hosts: () => ({
          directory: async () => ({ self: { serverId: "self", label: "Self" }, hosts: [] }),
          use: (_serverId, action) => action(hostClient),
        }),
        logger,
      });
      await serverSubscriptions.get(server)!.subscribe({
        subscriberAgentId: "parent-agent",
        targetAgentId: "remote-agent",
        targetServerId: "srv_remote",
        boundToParent: false,
        initiallyActive: false,
        awaitingInitialRun: false,
      });

      const response = await invokeToolWithParsedInput(
        registeredTool(server, "send_agent_prompt"),
        { agentId: "remote-agent", prompt: "Follow up", serverId: "srv_remote" },
      );

      const guidance = (response.structuredContent as { guidance: string }).guidance;
      expect(guidance).toContain(expected);
      expect(guidance).not.toContain(forbidden);
    },
  );

  it("notifies the caller when a created child finishes its initial turn before the turn start returns", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-create-fast-child-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", false, { finishTurnsDuringStart: true });
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });

      const response = await invokeToolWithParsedInput(registeredTool(server, "create_agent"), {
        ...subagentCurrentWorkspace(),
        title: "Fast Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Finish immediately",
      });
      const childId = z.object({ agentId: z.string() }).parse(response.structuredContent).agentId;

      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(childId);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("creates detached caller agents without a parent label", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "detached-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Detached" },
    } as ManagedAgent);
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: "parent-agent",
        cwd: existingCwd,
        workspaceId: "wks_parent",
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "create_agent");
    await expect(
      tool.handler({
        ...detachedCurrentWorkspace(),
        title: "Detached",
        provider: "codex/gpt-5.4",
        initialPrompt: "Take over",
        labels: {
          [PARENT_AGENT_ID_LABEL]: "spoofed-parent",
          source: "handoff",
        },
      }),
    ).rejects.toThrow(/reserved Paseo labels/);

    await tool.handler({
      ...detachedCurrentWorkspace(),
      title: "Detached",
      provider: "codex/gpt-5.4",
      initialPrompt: "Take over",
      labels: {
        source: "handoff",
      },
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: existingCwd,
      }),
      undefined,
      {
        labels: {
          source: "handoff",
        },
        workspaceId: "wks_parent",
        background: false,
      },
    );
  });

  it("accepts provider features from caller agents and passes them through createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "claude",
      currentModeId: "bypassPermissions",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child", providerOptions: { fast_mode: true } },
    } as ManagedAgent);
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: "parent-agent",
        cwd: existingCwd,
        workspaceId: "wks_parent",
      }),
    ]);
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockImplementation(async (input) => {
      const opts = input as { providerOptions: Record<string, unknown> | undefined };
      return { modeId: undefined, providerOptions: opts.providerOptions };
    });

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      callerAgentId: "parent-agent",
      providerSnapshotManager: providerSnapshot.manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    const input = {
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
      settings: { features: { fast_mode: true } },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    await tool.handler(input);

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "codex",
        model: "gpt-5.4",
        providerOptions: { fast_mode: true },
      }),
      undefined,
      {
        labels: {
          [PARENT_AGENT_ID_LABEL]: "parent-agent",
        },
        workspaceId: "wks_parent",
        background: false,
      },
    );
  });

  it("inherits provider options only when the child uses the caller provider", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: null,
      config: {
        providerOptions: {
          sandbox_mode: "workspace-write",
          sandbox_workspace_write: { writable_roots: ["/tmp/shared"] },
        },
      },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockReturnValue(parentAgent);
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: parentAgent.id,
        cwd: parentAgent.cwd,
        workspaceId: parentAgent.workspaceId,
      }),
    ]);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    await registeredTool(server, "create_agent").handler({
      ...subagentCurrentWorkspace(),
      title: "Codex child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });
    expect(spies.agentManager.createAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerOptions: parentAgent.config.providerOptions }),
      undefined,
      expect.any(Object),
    );

    await registeredTool(server, "create_agent").handler({
      ...subagentCurrentWorkspace(),
      title: "Claude child",
      provider: "claude/sonnet",
      initialPrompt: "Do work",
      settings: { modeId: "default" },
    });
    expect(spies.agentManager.createAgent).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ providerOptions: expect.anything() }),
      undefined,
      expect.any(Object),
    );
  });

  it("inherits the parent's workspaceId when an MCP child is created in the parent's working tree", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-workspace-inherit-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "create_agent");
      const result = await tool.handler({
        ...subagentCurrentWorkspace(),
        title: "Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Do work",
      });

      const childId = z.object({ agentId: z.string() }).parse(result.structuredContent).agentId;
      const storedChild = await storage.get(childId);
      expect(storedChild?.workspaceId).toBe("wks_parent");
      expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBe(parent.id);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("delivers a subscribed local child's finish to its parent once", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-local-finish-route-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    const runs = vi.spyOn(agentManager, "startAuthorizedAgentStream");

    try {
      const parent = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });

      await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
        agentId: child.id,
      });
      await registeredTool(server, "send_agent_prompt").handler({
        agentId: child.id,
        prompt: "Do the bounded task",
      });

      const parentRuns = () => runs.mock.calls.filter((call) => call[0] === parent.id);
      const expectOneParentRun = () => expect(parentRuns()).toHaveLength(1);
      const expectParentIdle = () =>
        expect(agentManager.getAgent(parent.id)?.lifecycle).toBe("idle");
      await vi.waitFor(expectOneParentRun, { timeout: 10_000 });
      await vi.waitFor(expectParentIdle, { timeout: 10_000 });
      expect(parentRuns()).toHaveLength(1);
      expect(JSON.stringify(parentRuns()[0]?.[1])).toContain(child.id);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("sends to a remote child without running or subscribing the same-id local agent", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-remote-finish-route-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const agentManager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });
    // A remote host that accepts the prompt; the real host operation drives it.
    const remoteClient = {
      fetchAgent: async (id: string) => ({ agent: { id, status: "running" } }),
      sendMessage: async () => ({ deliveryStatus: "sent" }),
    };
    const remoteUse = vi.fn(
      async (_serverId: string, run: (client: typeof remoteClient) => Promise<unknown>) =>
        run(remoteClient),
    );
    const runs = vi.spyOn(agentManager, "startAuthorizedAgentStream");

    try {
      const parent = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      // The same id exists locally, so a misrouted send or subscription would be observable.
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        serverId: "srv_local",
        hosts: () => ({ directory: vi.fn(), use: remoteUse }) as never,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });

      await registeredTool(server, "send_agent_prompt").handler({
        serverId: "srv_remote",
        agentId: child.id,
        prompt: "Do the remote task",
      });

      expect(remoteUse).toHaveBeenCalledTimes(1);
      expect(runs.mock.calls.filter((call) => call[0] === child.id)).toHaveLength(0);
      await expect(serverSubscriptionStores.get(server)!.list()).resolves.toEqual([]);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("delegates MCP injection to AgentManager and passes through an undefined agent ID", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "agent-injected-123",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Injected config test" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Injected config test",
      settings: { modeId: "auto" },
      provider: "codex/gpt-5.4",
      initialPrompt: "Do work",
    });

    const [configArg, agentIdArg, optionsArg] = spies.agentManager.createAgent.mock.calls[0];
    expect(configArg).toMatchObject({
      cwd: existingCwd,
      title: "Injected config test",
    });
    expect(configArg.mcpServers).toBeUndefined();
    expect(agentIdArg).toBeUndefined();
    expect(optionsArg).toEqual({
      workspaceId: "workspace-created",
      background: false,
    });
  });

  it("rejects an explicit mode that is not valid for the target provider", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockImplementation(async () => {
      throw new Error("resolver rejected mode");
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerSnapshot.manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await expect(
      tool.handler({
        ...detachedDirectoryWorkspace(existingCwd),
        title: "Bad mode",
        provider: "opencode/gpt-5.4",
        settings: { modeId: "bypassPermissions" },
        initialPrompt: "Do work",
      }),
    ).rejects.toThrow("resolver rejected mode");
    expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
  });

  it("validates create_agent modes against the shared provider snapshot", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "dynamic",
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: "parent-agent",
        cwd: existingCwd,
        workspaceId: "wks_parent",
      }),
    ]);
    const dynamicModes: AgentMode[] = [
      { id: "dynamic", label: "Dynamic", description: "Runtime mode" },
    ];
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({ provider: "codex", label: "Codex", modes: dynamicModes }),
    ]);
    provStub.getProvider.mockImplementation(async ({ provider }: { provider: AgentProvider }) =>
      buildSnapshotEntry({ provider, label: "Codex", modes: dynamicModes }),
    );
    provStub.listModes.mockResolvedValue(dynamicModes);
    provStub.resolveCreateConfig.mockImplementation(async (input) => {
      const opts = input as { requestedMode: string | undefined };
      expect(opts.requestedMode).toBe("dynamic");
      return { modeId: "dynamic", providerOptions: undefined };
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Dynamic mode",
      provider: "codex/gpt-5.4",
      settings: { modeId: "dynamic" },
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ modeId: "dynamic" }),
      undefined,
      { workspaceId: "workspace-created", background: false },
    );
  });

  it("passes resolver-returned mode and features into createAgent", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: { title: "Child", providerOptions: { auto_accept: true } },
    } as ManagedAgent);
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockResolvedValue({
      modeId: "build",
      providerOptions: { auto_accept: true },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerSnapshot.manager,
      ensureWorkspaceForCreate,
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await tool.handler({
      ...detachedDirectoryWorkspace(existingCwd),
      title: "Legacy mode",
      provider: "opencode/gpt-5.4",
      settings: { modeId: "full-access" },
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ modeId: "build", providerOptions: { auto_accept: true } }),
      undefined,
      { workspaceId: "workspace-created", background: false },
    );
  });

  it("passes the real parent agent and explicit unattended intent to the resolver", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "claude",
      currentModeId: "bypassPermissions",
    } as ManagedAgent;
    spies.agentManager.getAgent.mockReturnValue(parentAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "resolver-mode",
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: "parent-agent",
        cwd: existingCwd,
        workspaceId: "wks_parent",
      }),
    ]);
    const providerSnapshot = createOpenCodeManager();
    providerSnapshot.stub.resolveCreateConfig.mockResolvedValue({
      modeId: "resolver-mode",
      providerOptions: { resolver_feature: true },
    });

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      callerAgentId: "parent-agent",
      providerSnapshotManager: providerSnapshot.manager,
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "claude/claude-sonnet-4-20250514",
      initialPrompt: "Do work",
    });

    expect(providerSnapshot.stub.resolveCreateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ parent: parentAgent, unattended: false }),
    );
    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        modeId: "resolver-mode",
        providerOptions: { resolver_feature: true },
      }),
      undefined,
      expect.any(Object),
    );
  });

  it("accepts an explicit valid mode across providers", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "claude",
      currentModeId: "bypassPermissions",
    } as ManagedAgent);
    spies.agentManager.createAgent.mockResolvedValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);
    mockStoredAgentRecordsWithCreatedChildren(spies, [
      createActiveStoredRecord({
        id: "parent-agent",
        cwd: existingCwd,
        workspaceId: "wks_parent",
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_agent");
    await tool.handler({
      ...subagentCurrentWorkspace(),
      title: "Child",
      provider: "opencode/gpt-5.4",
      settings: { modeId: "build" },
      initialPrompt: "Do work",
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({ modeId: "build" }),
      undefined,
      expect.any(Object),
    );
  });
});

const HELD_TURN_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

interface HeldTurnOptions {
  finishDuringSteer?: boolean;
  rejectSteer?: boolean;
  steerResult?: "accepted" | "unavailable";
  /** The session offers no steering at all, as a provider without steering support. */
  noSteering?: boolean;
  /** Run the whole turn before the turn-start request returns. */
  finishTurnsDuringStart?: boolean;
}

/**
 * Provider session that records every prompt it receives. With `holdTurns`, a started
 * turn stays running until `finishTurn()` so a caller's bounded wait can run out first.
 */
class HeldTurnAgentSession implements AgentSession {
  readonly capabilities = HELD_TURN_CAPABILITIES;
  readonly id = randomUUID();
  readonly prompts: string[] = [];
  readonly steeredPrompts: AgentPromptInput[] = [];
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly permissions = new Map<string, AgentPermissionRequest>();
  private activeTurnId: string | null = null;
  private turnStartGate: Promise<void> | null = null;
  private cancelHeldStart: (() => void) | null = null;
  private interruptGate: Promise<void> | null = null;
  private closeGate?: { signalStart: () => void; waitForRelease: Promise<void> };
  private nextStartError: Error | null = null;
  /** Work this session started will start a turn by itself, as a Claude background task does. */
  pendingWakeup = false;

  constructor(
    readonly provider: AgentProvider,
    private readonly holdTurns: boolean,
    private readonly options: HeldTurnOptions = {},
  ) {
    if (options.noSteering) Object.defineProperty(this, "steerActiveTurn", { value: undefined });
  }

  /** Hold the next turn's acknowledgment, as a provider awaiting its turn-start request does. */
  holdTurnStart(): () => void {
    let release!: () => void;
    this.turnStartGate = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  /** Hold the next interrupt, as a provider that takes a moment to stop does. */
  holdInterrupt(): () => void {
    let release!: () => void;
    this.interruptGate = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  rejectNextTurnStart(error: Error): void {
    this.nextStartError = error;
  }

  hasPendingWakeup(): boolean {
    return this.pendingWakeup;
  }

  publishBackgroundWork(items: Array<{ id: string; description: string }>): void {
    this.pushEvent({
      type: "background_work",
      provider: this.provider,
      items: items.map((item) => ({ ...item, kind: "shell" })),
    });
  }

  /** The provider wakes the session without a prompt, the way a background task completion does. */
  startAutonomousTurn(): void {
    if (this.activeTurnId) throw new Error("A turn is already running");
    const turnId = `autonomous-${randomUUID()}`;
    this.activeTurnId = turnId;
    this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
  }

  tryHandleOutOfBand(prompt: AgentPromptInput) {
    return prompt === "/side-command" ? { run: async () => {} } : null;
  }

  async steerActiveTurn(prompt: AgentPromptInput) {
    const status = this.options.steerResult ?? "unavailable";
    if (status === "accepted") this.steeredPrompts.push(prompt);
    if (status === "accepted" && this.options.finishDuringSteer) this.finishTurn();
    if (this.options.rejectSteer) throw new Error("Steer rejected");
    return { status };
  }

  async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    this.prompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
    if (this.turnStartGate) {
      // An interrupt that arrives before the acknowledgment cancels the start.
      const canceled = new Promise<"canceled">((resolve) => {
        this.cancelHeldStart = () => resolve("canceled");
      });
      const outcome = await Promise.race([this.turnStartGate, canceled]);
      this.cancelHeldStart = null;
      if (outcome === "canceled") {
        // The hold belonged to the start that was canceled.
        this.turnStartGate = null;
        throw new AgentTurnStartCanceledError();
      }
    }
    if (this.nextStartError) {
      const error = this.nextStartError;
      this.nextStartError = null;
      throw error;
    }
    const turnId = randomUUID();
    if (this.options.finishTurnsDuringStart) {
      // The whole turn runs before the turn-start request returns, as a provider whose
      // start acknowledgment arrives together with the turn's completion does.
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      return { turnId };
    }
    this.activeTurnId = turnId;
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: {
        type: "user_message",
        text: typeof prompt === "string" ? prompt : JSON.stringify(prompt),
        messageId: randomUUID(),
      },
    });
    setTimeout(() => {
      if (this.activeTurnId !== turnId) return;
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      if (!this.holdTurns && this.activeTurnId === turnId) {
        this.finishTurn();
      }
    }, 0);
    return { turnId };
  }

  finishTurn(finalText?: string): void {
    const turnId = this.activeTurnId;
    if (!turnId) {
      throw new Error("No held turn to finish");
    }
    this.activeTurnId = null;
    if (finalText)
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: finalText },
      });
    this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
  }

  failTurn(error: string): void {
    const turnId = this.activeTurnId;
    if (!turnId) throw new Error("No held turn to fail");
    this.activeTurnId = null;
    this.pushEvent({ type: "turn_failed", provider: this.provider, error, turnId });
  }

  emitToolCall(
    callId: string,
    name: string,
    status: "running" | "completed" | "failed" = "running",
  ): void {
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
      item: {
        type: "tool_call",
        callId,
        name,
        status,
        error: null,
        detail: { type: "unknown", input: null, output: null },
      },
    });
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  requestPermission(id: string): void {
    const request: AgentPermissionRequest = {
      id,
      name: "Write",
      kind: "tool",
      input: { path: id },
    };
    this.permissions.set(id, request);
    this.pushEvent({ type: "permission_requested", provider: this.provider, request });
  }

  getPendingPermissions() {
    return [...this.permissions.values()];
  }

  async respondToPermission(requestId: string): Promise<void> {
    this.permissions.delete(requestId);
    this.pushEvent({ type: "permission_resolved", provider: this.provider, requestId });
  }

  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {
    const gate = this.interruptGate;
    this.interruptGate = null;
    await gate;
    this.cancelHeldStart?.();
    const turnId = this.activeTurnId;
    if (!turnId) {
      return;
    }
    this.activeTurnId = null;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      reason: "interrupted",
      turnId,
    });
  }

  holdClose(): { started: Promise<void>; release: () => void } {
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.closeGate = { signalStart: started.resolve, waitForRelease: released.promise };
    return { started: started.promise, release: released.resolve };
  }

  async close(): Promise<void> {
    if (this.closeGate) {
      this.closeGate.signalStart();
      await this.closeGate.waitForRelease;
    }
  }
}

class HeldTurnAgentClient implements AgentClient {
  readonly capabilities = HELD_TURN_CAPABILITIES;
  readonly sessions: HeldTurnAgentSession[] = [];

  constructor(
    readonly provider: AgentProvider,
    private readonly holdTurns: boolean,
    private readonly options: HeldTurnOptions = {},
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    const session = new HeldTurnAgentSession(this.provider, this.holdTurns, this.options);
    this.sessions.push(session);
    return session;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async resumeSession(): Promise<AgentSession> {
    return await this.createSession();
  }
}

describe("send_agent_prompt MCP tool", () => {
  it.each([
    {
      agentScoped: true,
      behavior: undefined,
      steering: "accepted",
      applied: "steer",
      outcome: "steered",
      guidance: "Steering the running turn.",
    },
    {
      agentScoped: true,
      behavior: undefined,
      steering: "none",
      applied: "queue",
      outcome: "queued",
      guidance: 'provider cannot steer, so "steer" also waits until the current turn ends',
    },
    {
      agentScoped: true,
      behavior: "queue",
      steering: "accepted",
      applied: "queue",
      outcome: "queued",
      guidance: 'or "interrupt" (it stops the turn and starts a new one). The follow-up carries',
    },
    {
      agentScoped: true,
      behavior: "queue",
      steering: "none",
      applied: "queue",
      outcome: "queued",
      guidance: 'provider cannot steer, so "steer" also waits until the current turn ends',
    },
    {
      agentScoped: true,
      behavior: "steer",
      steering: "accepted",
      applied: "steer",
      outcome: "steered",
      guidance: "Steering the running turn.",
    },
    {
      agentScoped: true,
      behavior: "steer",
      steering: "none",
      applied: "queue",
      outcome: "queued",
      guidance: 'provider cannot steer, so "steer" also waits until the current turn ends',
    },
    // A provider that can steer may refuse one steer mid-turn; keep the message queued instead of
    // replacing the running turn.
    {
      agentScoped: true,
      behavior: "steer",
      steering: "unavailable",
      applied: "steer",
      outcome: "queued",
      guidance: "Steering the running turn.",
    },
    {
      agentScoped: true,
      behavior: "interrupt",
      steering: "accepted",
      applied: "interrupt",
      outcome: "replaced",
      guidance: "Interrupting the running turn.",
    },
    { agentScoped: false, behavior: undefined, steering: "accepted", outcome: "replaced" },
    { agentScoped: false, behavior: "steer", steering: "accepted", outcome: "steered" },
    {
      agentScoped: false,
      behavior: "queue",
      steering: "accepted",
      applied: "queue",
      outcome: "queued",
      guidance: "A separate steer or interrupt sends its own prompt and leaves this prompt queued.",
    },
  ] as const)(
    "$behavior from agent-scoped=$agentScoped to a working agent (steering: $steering) is $outcome",
    async (scenario) => {
      const { agentScoped, behavior, steering, outcome } = scenario;
      const workdir = await mkdtemp(join(tmpdir(), "mcp-send-behavior-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const client = new HeldTurnAgentClient("codex", true, {
        steerResult: steering === "none" ? undefined : steering,
        noSteering: steering === "none",
      });
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      try {
        const parent = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: agentScoped ? parent.id : undefined,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        const tool = registeredTool(server, "send_agent_prompt");
        await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Original work",
        });
        const session = client.sessions[1]!;
        const originalTurn = manager.getAgent(child.id)!.activeTurnId;
        const response = await invokeToolWithParsedInput(
          tool,
          {
            agentId: child.id,
            prompt: "New message",
            ...(behavior ? { activeTurnBehavior: behavior } : {}),
          },
          outcome !== "queued",
        );
        if ("applied" in scenario) {
          expect(response.structuredContent).toMatchObject({
            success: true,
            deliveryStatus: "queued",
            activeTurnBehavior: scenario.applied,
          });
          expect(response.structuredContent.guidance).toContain(scenario.guidance);
        }
        if (outcome === "queued") {
          expect(session.prompts).toHaveLength(1);
          expect(manager.getAgent(child.id)!.activeTurnId).toBe(originalTurn);
          session.finishTurn();
          await serverDeliveries
            .get(server)!
            .waitForDispatch(child.id, new AbortController().signal);
        }
        expect(session.prompts).toHaveLength(outcome === "steered" ? 1 : 2);
        expect(session.steeredPrompts).toHaveLength(outcome === "steered" ? 1 : 0);
        expect(manager.getAgent(child.id)!.activeTurnId === originalTurn).toBe(
          outcome === "steered",
        );
      } finally {
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it("keeps the subscription when a queued message fails after the provider got it", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-send-failed-start-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", true);
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    try {
      const config = { provider: "codex", cwd: existingCwd } as const;
      const parent = await manager.createAgent(config, undefined, { workspaceId: "wks_parent" });
      const child = await manager.createAgent(config, undefined, {
        workspaceId: "wks_parent",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      });
      const server = await createAgentMcpServer({
        agentManager: manager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
        agentId: child.id,
      });
      const parentSession = client.sessions[0]!;
      const session = client.sessions[1]!;
      session.rejectNextTurnStart(new Error("Connection lost"));
      const send = (prompt: string) =>
        invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
          agentId: child.id,
          prompt,
          background: true,
        });
      const noticeEvents = () =>
        parentSession.prompts.map((prompt) => parseAgentMessage(prompt)?.source);

      // A refused turn start holds the message for the next prompt instead of failing the send.
      await send("New message");
      await vi.waitFor(() => expect(parentSession.prompts).toHaveLength(1), { timeout: 5000 });
      parentSession.finishTurn();

      // The provider got the prompt, so the subscription stays and reports the next run.
      await send("Carry on");
      session.finishTurn();
      expect(session.prompts).toHaveLength(2);
      expect(session.prompts[1]).toContain("New message");
      await vi.waitFor(() => expect(parentSession.prompts).toHaveLength(2), { timeout: 5000 });
      expect(noticeEvents()).toMatchObject([
        { kind: "agent-notification", agentId: child.id, event: "errored" },
        { kind: "agent-notification", agentId: child.id, event: "finished" },
      ]);
    } finally {
      await removeAgentStateDir(manager, storage, workdir);
    }
  });

  it.each([
    { released: true, delivered: ["From the bystander"] },
    { released: false, delivered: ["From the old Lead", "From the bystander"] },
  ])(
    "delivers a Lead's queued message only while it holds its write lease (released: $released)",
    async ({ released, delivered }) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-send-released-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const client = new HeldTurnAgentClient("codex", true);
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      try {
        const config = { provider: "codex", cwd: existingCwd } as const;
        // A live role binding, so every snapshot the manager persists keeps it.
        const createBound = async (roleId: PaseoRoleId, labels: Record<string, string> = {}) => {
          const { id } = await manager.createAgent(config, undefined, {
            workspaceId: "wks_parent",
            labels,
          });
          const live = (Reflect.get(manager, "agents") as Map<string, ManagedAgent>).get(id)!;
          live.roleBinding = createTestRoleBinding(roleId);
          await storage.applySnapshot(live);
          return id;
        };
        const oldLead = await createBound("lead");
        const newLead = await createBound("lead");
        const peer = await createBound("peer", { [PARENT_AGENT_ID_LABEL]: oldLead });
        const bystander = await manager.createAgent(config, undefined, {
          workspaceId: "wks_parent",
        });
        const options = {
          agentManager: manager,
          agentStorage: storage,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        };
        const leadServer = await createAgentMcpServer({ ...options, callerAgentId: oldLead });
        const bystanderServer = await createAgentMcpServer(
          { ...options, callerAgentId: bystander.id },
          undefined,
          undefined,
          leadServer,
        );
        const send = (server: typeof leadServer, prompt: string, awaitDispatch = false) =>
          invokeToolWithParsedInput(
            registeredTool(server, "send_agent_prompt"),
            { agentId: peer, prompt, background: true },
            awaitDispatch,
          );
        await send(bystanderServer, "Original work", true);
        const session = client.sessions[2]!;
        await send(leadServer, "From the old Lead");
        await send(bystanderServer, "From the bystander");

        const dependencies = {
          agentStorage: storage,
          hasInFlightRun: () => false,
          closePredecessorRuntime: (id: string) => manager.closeAgent(id),
        };
        const packet = await prepareLeadHandoff(dependencies, {
          predecessorAgentId: oldLead,
          proposedSuccessorAgentId: newLead,
          currentWriteOwnerAgentId: oldLead,
          objective: "Transfer bounded ownership",
          scope: ["src/**"],
          currentState: "Ready",
          decisions: [],
          failedApproaches: [],
          successfulPatterns: [],
          evidenceIndex: [],
          activeRisksAndBlockers: [],
          exactResumePoint: "Resume",
          stopCondition: "Stop",
        });
        const transitions = [
          ["successor_authorized", null],
          ["successor_acknowledged", newLead],
          ["predecessor_released", null],
        ] as const;
        for (const [transition, actorAgentId] of transitions.slice(0, released ? 3 : 2)) {
          await transitionLeadHandoff(dependencies, {
            predecessorAgentId: oldLead,
            successorAgentId: newLead,
            handoffId: packet.id,
            transition,
            actorAgentId,
            note: transition,
          });
        }
        session.finishTurn();

        await vi.waitFor(() => expect(session.prompts).toHaveLength(2));
        const next = JSON.stringify(session.prompts[1]);
        expect(next.match(/From the (old Lead|bystander)/g)).toEqual(delivered);
      } finally {
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it.each([
    { activeTurnBehavior: "interrupt", history: "closed" },
    { activeTurnBehavior: "steer", history: "closed" },
    { activeTurnBehavior: "queue", history: "closed" },
    { activeTurnBehavior: "interrupt", history: "open" },
    { activeTurnBehavior: "interrupt", history: "restoring" },
  ] as const)(
    "an agent-scoped $activeTurnBehavior send starts a turn on an archived agent (history: $history)",
    async ({ activeTurnBehavior, history }) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-send-archived-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const client = new HeldTurnAgentClient("codex", true);
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      let mcpClient: Client | undefined;
      let restore: Promise<boolean> | undefined;
      let releaseHistoryClose: (() => void) | undefined;
      try {
        const sender = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const recipient = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        await manager.archiveAgent(recipient.id);
        if (history !== "closed") {
          await ensureAgentLoaded(recipient.id, {
            agentManager: manager,
            agentStorage: storage,
            logger,
          });
        }
        const openedSessions = client.sessions.length;

        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: sender.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        mcpClient = await connectInMemoryMcpClient(server);
        if (history === "restoring") {
          const closing = client.sessions.at(-1)!.holdClose();
          releaseHistoryClose = closing.release;
          restore = manager.unarchiveSnapshot(recipient.id);
          await closing.started;
        }
        const response = await mcpClient.callTool({
          name: "send_agent_prompt",
          arguments: {
            agentId: recipient.id,
            prompt: "Start work",
            activeTurnBehavior,
          },
        });
        expect(response.structuredContent).toMatchObject({
          success: true,
          deliveryStatus: "queued",
          activeTurnBehavior,
        });
        const dispatch = serverDeliveries
          .get(server)!
          .waitForDispatch(recipient.id, AbortSignal.timeout(5_000));
        releaseHistoryClose?.();
        await Promise.all([restore, dispatch]);
        expect((await storage.get(recipient.id))?.archivedAt).toBeNull();
        expect(manager.getAgent(recipient.id)?.lifecycle).toBe("running");
        expect(client.sessions).toHaveLength(openedSessions + 1);
        expect(client.sessions.at(-1)?.prompts.map(parseAgentMessage)).toEqual([
          expect.objectContaining({ text: "Start work" }),
        ]);
      } finally {
        releaseHistoryClose?.();
        await restore?.catch(() => undefined);
        await mcpClient?.close();
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it("tells an agent caller that an idle recipient starts a turn with its queued message", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-send-idle-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", false, { steerResult: "accepted" });
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    try {
      const parent = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      const child = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      const server = await createAgentMcpServer({
        agentManager: manager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const response = await invokeToolWithParsedInput(
        registeredTool(server, "send_agent_prompt"),
        {
          agentId: child.id,
          prompt: "Start work",
        },
      );
      expect(response.structuredContent).toMatchObject({
        deliveryStatus: "queued",
        activeTurnBehavior: "steer",
      });
      expect(response.structuredContent.guidance).toContain(
        "The agent is idle, so your message starts a turn now.",
      );
      expect(client.sessions[1]!.prompts).toHaveLength(1);
    } finally {
      await removeAgentStateDir(manager, storage, workdir);
    }
  });

  it.each([{ rejected: false }, { rejected: true }])(
    "keeps subscribed completion tied to queued dispatch acknowledgement (rejected: $rejected)",
    async ({ rejected }) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-queued-ack-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const options: HeldTurnOptions = {};
      const client = new HeldTurnAgentClient("codex", true, options);
      const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
      let mcpClient: Client | undefined;
      try {
        const parent = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        mcpClient = await connectInMemoryMcpClient(server);
        await sendMcpAndAwaitDispatch(mcpClient, server, {
          agentId: child.id,
          prompt: "Original work",
        });
        await mcpClient.callTool({
          name: "subscribe_agent",
          arguments: { agentId: child.id },
        });
        const session = client.sessions[1]!;
        const release = session.holdTurnStart();
        options.finishTurnsDuringStart = true;
        if (rejected) session.rejectNextTurnStart(new Error("Start rejected"));
        const response = await mcpClient.callTool({
          name: "send_agent_prompt",
          arguments: {
            agentId: child.id,
            prompt: "New message",
            activeTurnBehavior: "queue",
          },
        });
        expect(response.structuredContent).toMatchObject({
          success: true,
          deliveryStatus: "queued",
          subscribed: true,
        });
        const dispatch = serverDeliveries
          .get(server)!
          .waitForDispatch(child.id, new AbortController().signal);
        expect(client.sessions[0]!.prompts).toHaveLength(0);
        session.finishTurn();
        await vi.waitFor(() => expect(session.prompts).toHaveLength(2));
        expect(client.sessions[0]!.prompts).toHaveLength(0);
        release();
        // A refused turn start keeps the message and holds it, which ends the wait.
        await dispatch;
        await expect(serverDeliveries.get(server)!.list(child.id)).resolves.toMatchObject(
          rejected
            ? { held: true, items: [{ text: "New message", state: "queued" }] }
            : { items: [] },
        );
        if (rejected) {
          // A durable subscriber receives the start error once while the message stays held,
          // and receives finished once the recovery turn completes.
          await vi.waitFor(() => expect(client.sessions[0]!.prompts).toHaveLength(1), {
            timeout: 5000,
          });
          expect(parseAgentMessage(client.sessions[0]!.prompts[0])).toMatchObject({
            source: { kind: "agent-notification", agentId: child.id, event: "errored" },
          });
          expect(client.sessions[0]!.prompts[0]).toContain("Error: Start rejected");
          await sendMcpAndAwaitDispatch(mcpClient, server, {
            agentId: child.id,
            prompt: "Recovery",
          });
          await vi.waitFor(() => expect(client.sessions[0]!.prompts).toHaveLength(2), {
            timeout: 5000,
          });
          expect(parseAgentMessage(client.sessions[0]!.prompts[1])).toMatchObject({
            source: { kind: "agent-notification", agentId: child.id, event: "finished" },
          });
        } else {
          await vi.waitFor(() => expect(client.sessions[0]!.prompts).toHaveLength(1), {
            timeout: 5000,
          });
          expect(parseAgentMessage(client.sessions[0]!.prompts[0])).toMatchObject({
            source: { kind: "agent-notification", agentId: child.id, event: "finished" },
          });
        }
      } finally {
        await mcpClient?.close();
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it("overlapping subscribe_agent calls and follow-up prompts notify once", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-send-behavior-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", true, {
      steerResult: "accepted",
      finishDuringSteer: false,
      rejectSteer: true,
    });
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    let mcpClient: Client | undefined;
    try {
      const parent = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      const child = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      const server = await createAgentMcpServer({
        agentManager: manager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      mcpClient = await connectInMemoryMcpClient(server);
      const send = (input: Record<string, unknown>) =>
        sendMcpAndAwaitDispatch(mcpClient!, server, input);
      await send({
        agentId: child.id,
        prompt: "Original work",
      });
      await Promise.all([
        mcpClient.callTool({ name: "subscribe_agent", arguments: { agentId: child.id } }),
        mcpClient.callTool({ name: "subscribe_agent", arguments: { agentId: child.id } }),
      ]);
      client.sessions[1]!.finishTurn();
      await vi.waitFor(() => expect(client.sessions[0]!.prompts).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.sessions[0]!.prompts).toHaveLength(1);
      expect(parseAgentMessage(client.sessions[0]!.prompts[0])).toMatchObject({
        source: { kind: "agent-notification", agentId: child.id, event: "finished" },
      });
    } finally {
      await mcpClient?.close();
      await removeAgentStateDir(manager, storage, workdir);
    }
  });

  const logger = createTestLogger();
  const existingCwd = process.cwd();

  it("allows a role-bound Lead to prompt its own direct child", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    const child = createManagedAgent({
      id: "peer-child",
      cwd: existingCwd,
      workspaceId: "wks_lead",
      labels: { [PARENT_AGENT_ID_LABEL]: caller.id },
      roleBinding: createTestRoleBinding("peer"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === caller.id) return caller;
      if (agentId === child.id) return child;
      return null;
    });
    const cached = mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
      createActiveStoredRecord({
        id: child.id,
        cwd: child.cwd,
        workspaceId: child.workspaceId,
        labels: child.labels,
        roleBinding: child.roleBinding,
      }),
    ]);
    spies.agentStorage.getCached.mockImplementation(cached);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      logger,
    });

    await invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
      agentId: child.id,
      prompt: "Continue bounded work",
    });

    expectAgentMessageStreamed(spies.agentManager.streamAgent, {
      targetId: child.id,
      senderId: caller.id,
      text: "Continue bounded work",
    });
    expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(0);
  });

  it("allows a delegation-bound Supervisor to prompt its own direct Lead", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "supervisor-agent",
      cwd: existingCwd,
      workspaceId: "wks_control",
      roleBinding: createTestRoleBinding("supervisor", "delegation"),
    });
    const child = createManagedAgent({
      id: "lead-child",
      cwd: existingCwd,
      workspaceId: "wks_project",
      labels: { [PARENT_AGENT_ID_LABEL]: caller.id },
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === caller.id) return caller;
      if (agentId === child.id) return child;
      return null;
    });
    const cached = mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
      createActiveStoredRecord({
        id: child.id,
        cwd: child.cwd,
        workspaceId: child.workspaceId,
        labels: child.labels,
        roleBinding: child.roleBinding,
      }),
    ]);
    spies.agentStorage.getCached.mockImplementation(cached);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      logger,
    });

    await invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
      agentId: child.id,
      prompt: "Report project status and blockers",
    });

    expectAgentMessageStreamed(spies.agentManager.streamAgent, {
      targetId: child.id,
      senderId: caller.id,
      text: "Report project status and blockers",
    });
  });

  it.each([
    { callerRole: "peer" as const, targetParentId: "peer-agent" },
    { callerRole: "supervisor" as const, targetParentId: "supervisor-agent" },
    { callerRole: "lead" as const, targetParentId: "different-lead" },
  ])(
    "rejects role-bound $callerRole send_agent_prompt before partial mutation",
    async ({ callerRole, targetParentId }) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const caller = createManagedAgent({
        id: `${callerRole}-agent`,
        cwd: existingCwd,
        workspaceId: "wks_bound",
        roleBinding: createTestRoleBinding(callerRole),
      });
      const target = createManagedAgent({
        id: "target-agent",
        cwd: existingCwd,
        workspaceId: "wks_bound",
        labels: { [PARENT_AGENT_ID_LABEL]: targetParentId },
      });
      spies.agentManager.getAgent.mockImplementation((agentId: string) => {
        if (agentId === caller.id) return caller;
        if (agentId === target.id) return target;
        return null;
      });
      mockStoredAgentRecords(spies.agentStorage.get, [
        createActiveStoredRecord({
          id: caller.id,
          cwd: caller.cwd,
          workspaceId: caller.workspaceId,
          roleBinding: caller.roleBinding,
        }),
        createStoredRecord({
          id: target.id,
          cwd: target.cwd,
          workspaceId: target.workspaceId,
          labels: target.labels,
          archivedAt: "2026-08-09T00:00:00.000Z",
        }),
      ]);
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: caller.id,
        logger,
      });
      spies.agentManager.subscribe.mockClear();

      await expect(
        invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
          agentId: target.id,
          prompt: "Must not be delivered",
          sessionMode: "full-access",
        }),
      ).rejects.toThrow(expectedPromptTopologyError(callerRole));

      expect(spies.agentManager.unarchiveSnapshot).not.toHaveBeenCalled();
      expect(spies.agentManager.notifyAgentState).not.toHaveBeenCalled();
      expect(spies.agentManager.resumeAgentFromPersistence).not.toHaveBeenCalled();
      expect(spies.agentManager.setAgentMode).not.toHaveBeenCalled();
      expect(spies.agentManager.tryRunOutOfBand).not.toHaveBeenCalled();
      expect(spies.agentManager.replaceAgentRun).not.toHaveBeenCalled();
      expect(spies.agentManager.streamAgent).not.toHaveBeenCalled();
      expect(spies.agentManager.subscribe).not.toHaveBeenCalled();
      expect(spies.agentStorage.setTitle).not.toHaveBeenCalled();
      expect(spies.agentStorage.upsert).not.toHaveBeenCalled();
      expect(spies.agentStorage.applySnapshot).not.toHaveBeenCalled();
      expect(spies.agentStorage.remove).not.toHaveBeenCalled();
    },
  );

  it("preserves legacy unbound agent-scoped prompt behavior", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "legacy-agent",
      cwd: existingCwd,
      workspaceId: "wks_legacy",
    });
    const target = createManagedAgent({
      id: "unrelated-agent",
      cwd: existingCwd,
      workspaceId: "wks_other",
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === caller.id) return caller;
      if (agentId === target.id) return target;
      return null;
    });
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({ id: caller.id, cwd: caller.cwd }),
      createActiveStoredRecord({ id: target.id, cwd: target.cwd }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      logger,
    });

    await invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
      agentId: target.id,
      prompt: "Legacy follow-up",
    });

    expectAgentMessageStreamed(spies.agentManager.streamAgent, {
      targetId: target.id,
      senderId: caller.id,
      text: "Legacy follow-up",
    });
  });

  it("rejects a role-bound Lead prompt when durable target data is unavailable", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      cwd: existingCwd,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    const target = createManagedAgent({ id: "missing-target", cwd: existingCwd });
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === caller.id) return caller;
      if (agentId === target.id) return target;
      return null;
    });
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: caller.id,
      logger,
    });
    spies.agentManager.subscribe.mockClear();

    await expect(
      invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
        agentId: target.id,
        prompt: "Must not be delivered",
        sessionMode: "full-access",
      }),
    ).rejects.toThrow("Target agent missing-target is unavailable in durable storage");

    expect(spies.agentManager.unarchiveSnapshot).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentMode).not.toHaveBeenCalled();
    expect(spies.agentManager.resumeAgentFromPersistence).not.toHaveBeenCalled();
    expect(spies.agentManager.streamAgent).not.toHaveBeenCalled();
    expect(spies.agentManager.subscribe).not.toHaveBeenCalled();
    expect(spies.agentStorage.setTitle).not.toHaveBeenCalled();
    expect(spies.agentStorage.upsert).not.toHaveBeenCalled();
    expect(spies.agentStorage.applySnapshot).not.toHaveBeenCalled();
    expect(spies.agentStorage.remove).not.toHaveBeenCalled();
  });

  it("leaves subscriptions untouched on send_agent_prompt and reports accurate subscribed status", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentAgent = {
      id: "parent-agent",
      config: {},
      cwd: existingCwd,
      workspaceId: "wks_parent",
      provider: "codex",
      currentModeId: "full-access",
    } as ManagedAgent;
    const childAgent = {
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "running",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent;
    spies.agentManager.getAgent.mockImplementation((agentId: string) => {
      if (agentId === "parent-agent") return parentAgent;
      if (agentId === "child-agent") return childAgent;
      return null;
    });
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: parentAgent.id,
        cwd: parentAgent.cwd,
        workspaceId: parentAgent.workspaceId,
      }),
      createActiveStoredRecord({ id: childAgent.id, cwd: childAgent.cwd }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "parent-agent",
      logger,
    });

    const tool = registeredTool(server, "send_agent_prompt");
    const parsed = await tool.inputSchema.safeParseAsync({
      agentId: "child-agent",
      prompt: "Follow up",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("Expected caller send_agent_prompt input to parse");
    }
    expect(parsed.data).not.toHaveProperty("notifyOnFinish");
    expect(parsed.data).not.toHaveProperty("subscribe");

    const unsubscribedResponse = await tool.handler(parsed.data as Record<string, unknown>);
    expect(unsubscribedResponse.structuredContent).toMatchObject({
      deliveryStatus: "queued",
      subscribed: false,
    });
    expect(unsubscribedResponse.structuredContent.guidance).toContain("subscribe_agent");
    expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(0);

    await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
      agentId: "child-agent",
    });
    const subscribedResponse = await tool.handler(parsed.data as Record<string, unknown>);
    expect(subscribedResponse.structuredContent).toMatchObject({
      deliveryStatus: "queued",
      subscribed: true,
    });
    expect(subscribedResponse.structuredContent.guidance).toContain(
      "You are subscribed to this agent",
    );
    expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(1);
  });

  it("acknowledges top-level prompts without creating a subscription", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "child-agent",
      cwd: existingCwd,
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "Child" },
    } as ManagedAgent);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    spies.agentManager.subscribe.mockClear();

    const tool = registeredTool(server, "send_agent_prompt");
    const parsed = await tool.inputSchema.safeParseAsync({
      agentId: "child-agent",
      prompt: "Follow up",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      throw new Error("Expected top-level send_agent_prompt input to parse");
    }
    expect(parsed.data).not.toHaveProperty("notifyOnFinish");

    await tool.handler(parsed.data as Record<string, unknown>);

    expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(0);
    expect(spies.agentManager.waitForAgentEvent).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "refuses notifyOnFinish: %s on create_agent before an agent exists",
    async (notifyOnFinish) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: "parent-agent",
        logger,
      });

      await expect(
        invokeToolWithParsedInput(registeredTool(server, "create_agent"), {
          title: "Child",
          provider: "codex/gpt-5.4",
          initialPrompt: "Do bounded work",
          notifyOnFinish,
        }),
      ).rejects.toThrow("use `subscribe` to choose whether you are notified");

      expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
      expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(0);
    },
  );

  it.each([
    { retired: { background: false }, message: "background: false was removed" },
    { retired: { notifyOnFinish: false }, message: "use `subscribe_agent`" },
    { retired: { notifyOnFinish: true }, message: "use `subscribe_agent`" },
  ])(
    "refuses a retired send_agent_prompt argument before anything is sent: $retired",
    async ({ retired, message }) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      spies.agentManager.getAgent.mockReturnValue({
        id: "child-agent",
        cwd: existingCwd,
        lifecycle: "idle",
        currentModeId: null,
        availableModes: [],
        config: { title: "Child" },
      } as ManagedAgent);
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: "parent-agent",
        logger,
      });

      await expect(
        invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
          agentId: "child-agent",
          prompt: "Follow up",
          ...retired,
        }),
      ).rejects.toThrow(message);

      expect(spies.agentManager.streamAgent).not.toHaveBeenCalled();
      await expect(serverDeliveries.get(server)!.list("child-agent")).resolves.toMatchObject({
        items: [],
      });
      expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(0);
    },
  );

  const retiredCreate = {
    tool: "create_agent",
    args: {
      relationship: { kind: "detached" },
      workspace: { kind: "current" },
      title: "Child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Do bounded work",
      notifyOnFinish: true,
    },
    message: "notifyOnFinish was removed from create_agent",
  };
  const retiredSend = {
    tool: "send_agent_prompt",
    args: { agentId: "child-agent", prompt: "Follow up", background: false },
    message: "background: false was removed",
  };

  // The refusal only fires for keys that survive the input schema, and every route parses the
  // arguments itself: an MCP client (HTTP, Claude's SDK server, the external MCP Server) through
  // the SDK, native bridges such as Pi's through the catalog.
  it.each([
    { route: "an agent's MCP client", callerAgentId: "parent-agent", ...retiredCreate },
    { route: "an agent's MCP client", callerAgentId: "parent-agent", ...retiredSend },
    { route: "a top-level MCP client", callerAgentId: undefined, ...retiredCreate },
    { route: "a top-level MCP client", callerAgentId: undefined, ...retiredSend },
    { route: "the tool catalog", callerAgentId: "parent-agent", ...retiredCreate },
    { route: "the tool catalog", callerAgentId: "parent-agent", ...retiredSend },
  ])(
    "refuses the retired argument of $tool sent through $route",
    async ({ route, callerAgentId, tool, args, message }) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const options = {
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId,
        logger,
      };

      if (route === "the tool catalog") {
        const catalog = await createPaseoToolCatalog(options);
        await expect(catalog.executeTool(tool, args)).rejects.toThrow(message);
      } else {
        const client = await connectInMemoryMcpClient(await createAgentMcpServer(options));
        await expect(client.callTool({ name: tool, arguments: args })).resolves.toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining(message) }],
        });
        await client.close();
      }

      expect(spies.agentManager.createAgent).not.toHaveBeenCalled();
      expect(spies.agentManager.streamAgent).not.toHaveBeenCalled();
    },
  );

  it.each([
    { immediateFinish: false, failure: false },
    { immediateFinish: true, failure: false },
    { immediateFinish: false, failure: true },
  ])(
    "notifies the retry outcome rather than the prior failed turn (immediate: $immediateFinish, failure: $failure)",
    async ({ immediateFinish, failure }) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-retry-notification-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const parentClient = new HeldTurnAgentClient("claude", false);
      const childClient = new HeldTurnAgentClient("codex", true);
      const agentManager = new AgentManager({
        clients: { claude: parentClient, codex: childClient },
        registry: storage,
        logger,
      });
      try {
        const parent = await agentManager.createAgent(
          { provider: "claude", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await agentManager.createAgent(
          { provider: "codex", cwd: existingCwd, title: "Retry child" },
          undefined,
          {
            workspaceId: "wks_parent",
            labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
          },
        );
        const server = await createAgentMcpServer({
          agentManager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        const tool = registeredTool(server, "send_agent_prompt");
        await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Old task",
        });
        childClient.sessions[0]!.failTurn("Old task failed");
        await vi.waitFor(() => expect(agentManager.getAgent(child.id)?.lifecycle).toBe("error"));
        await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
          agentId: child.id,
        });
        const unsubscribe = agentManager.subscribe(
          (event) => {
            if (
              immediateFinish &&
              event.type === "agent_state" &&
              event.agent.lifecycle === "running"
            ) {
              childClient.sessions[0]!.finishTurn("Retry done");
            }
          },
          { agentId: child.id, replayState: false },
        );
        const response = await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Retry now",
        });
        unsubscribe();
        expect(response.structuredContent).toMatchObject({
          success: true,
          deliveryStatus: "queued",
        });
        if (!immediateFinish) {
          expect(response.structuredContent.deliveryStatus).toBe("queued");
          if (failure) childClient.sessions[0]!.failTurn("Retry failed");
          else childClient.sessions[0]!.finishTurn("Retry done");
        }
        await vi.waitFor(() => {
          expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
          expect(parentClient.sessions[0]!.prompts[0]).toContain(
            `Agent ${child.id} (Retry child) ${failure ? "errored" : "finished"}.`,
          );
          expect(parentClient.sessions[0]!.prompts[0]).not.toContain("Old task failed");
        });
        await vi.waitFor(() => expect(agentManager.getAgent(parent.id)?.lifecycle).toBe("idle"));
        expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it.each(["out_of_band", "out_of_band_interrupt", "startup_failure"] as const)(
    "preserves %s dispatch notification semantics",
    async (scenario) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-dispatch-notification-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const parentClient = new HeldTurnAgentClient("claude", false);
      const childClient = new HeldTurnAgentClient("codex", true);
      const agentManager = new AgentManager({
        clients: { claude: parentClient, codex: childClient },
        registry: storage,
        logger,
      });
      try {
        const parent = await agentManager.createAgent(
          { provider: "claude", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await agentManager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const server = await createAgentMcpServer({
          agentManager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        const tool = registeredTool(server, "send_agent_prompt");
        await invokeToolWithParsedInput(tool, {
          agentId: child.id,
          prompt: "Ongoing task",
        });
        await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
          agentId: child.id,
        });
        if (scenario !== "startup_failure") {
          const response = await invokeToolWithParsedInput(
            tool,
            {
              agentId: child.id,
              prompt: "/side-command",
              activeTurnBehavior: scenario === "out_of_band_interrupt" ? "interrupt" : "queue",
            },
            scenario !== "out_of_band",
          );
          expect(response.structuredContent).toMatchObject({
            success: true,
            deliveryStatus: "queued",
          });
          expect(childClient.sessions[0]!.prompts).toHaveLength(1);
          expect(parseAgentMessage(childClient.sessions[0]!.prompts[0])).toMatchObject({
            source: { kind: "agent-message", agentId: parent.id },
            text: "Ongoing task",
          });
          expect(parentClient.sessions[0]!.prompts).toHaveLength(0);
          childClient.sessions[0]!.finishTurn("Ongoing task done");
          await serverDeliveries
            .get(server)!
            .waitForDispatch(child.id, new AbortController().signal);
          await vi.waitFor(() => {
            expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
            expect(parentClient.sessions[0]!.prompts[0]).toContain("finished.");
          });
        } else {
          childClient.sessions[0]!.rejectNextTurnStart(new Error("Requested turn could not start"));
          await invokeToolWithParsedInput(tool, {
            agentId: child.id,
            prompt: "Replacement task",
            activeTurnBehavior: "interrupt",
          });
          await expect(serverDeliveries.get(server)!.list(child.id)).resolves.toMatchObject({
            held: true,
            items: [{ text: "Replacement task", state: "queued" }],
          });
          // Durable subscriber is notified of the start failure without losing the subscription.
          await vi.waitFor(() => {
            expect(parentClient.sessions[0]!.prompts.join("\n")).toContain(
              "Error: Requested turn could not start",
            );
          });
          // The next message carries the held one, and the durable subscription reports its completion.
          await invokeToolWithParsedInput(tool, {
            agentId: child.id,
            prompt: "Recovery",
          });
          expect(String(childClient.sessions[0]!.prompts.at(-1))).toContain("Replacement task");
          expect(String(childClient.sessions[0]!.prompts.at(-1))).toContain("Recovery");
          childClient.sessions[0]!.finishTurn("Recovered");
          await vi.waitFor(() => {
            const combined = parentClient.sessions[0]!.prompts.join("\n");
            expect(combined).toContain("finished.");
            expect(combined).toContain("Recovered");
          });
        }
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it("acknowledges a pending agent-scoped turn and notifies its completion", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-blocking-send-timeout-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        {
          workspaceId: "wks_parent",
          labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "send_agent_prompt");
      await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
        agentId: child.id,
      });

      const pending = invokeToolWithParsedInput(tool, {
        agentId: child.id,
        prompt: "Follow up",
      });
      const response = await pending;
      expect(response.structuredContent).toMatchObject({
        deliveryStatus: "queued",
        subscribed: true,
        guidance: expect.stringContaining("You are subscribed to this agent"),
      });
      expect(response.structuredContent).not.toHaveProperty("lastMessage");

      childClient.sessions[0]!.finishTurn();

      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(child.id);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      vi.useRealTimers();
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });
  it("notifies the caller once when it prompts a created child that is still running", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-send-running-child-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });

      const created = await invokeToolWithParsedInput(registeredTool(server, "create_agent"), {
        relationship: { kind: "subagent" },
        workspace: { kind: "current" },
        title: "Busy Child",
        provider: "codex/gpt-5.4",
        initialPrompt: "Run a long command",
      });
      const childId = z.object({ agentId: z.string() }).parse(created.structuredContent).agentId;
      await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("running"));

      const sent = await invokeToolWithParsedInput(registeredTool(server, "send_agent_prompt"), {
        agentId: childId,
        prompt: "Stop and reply instead",
        activeTurnBehavior: "interrupt",
      });
      expect(sent.structuredContent).toMatchObject({
        success: true,
        deliveryStatus: "queued",
      });
      const childSession = childClient.sessions[0]!;
      await vi.waitFor(() => expect(childSession.prompts).toHaveLength(2));

      expect(parentClient.sessions[0]!.prompts).toHaveLength(0);
      childSession.finishTurn();

      function finishNotifications() {
        return (parentClient.sessions[0]?.prompts ?? []).filter((prompt) =>
          prompt.includes(`Agent ${childId} (Busy Child) finished.`),
        );
      }
      await vi.waitFor(() => expect(finishNotifications()).not.toHaveLength(0));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(finishNotifications()).toHaveLength(1);
      expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
      expect(parseAgentMessage(parentClient.sessions[0]!.prompts[0]!)).toMatchObject({
        source: { kind: "agent-notification", agentId: childId, event: "finished" },
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("reports queue admission before the background prompt starts", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-background-send-status-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        {
          workspaceId: "wks_parent",
          labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      const tool = registeredTool(server, "send_agent_prompt");
      await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
        agentId: child.id,
      });
      const childSession = childClient.sessions[0]!;
      const acknowledgeTurnStart = childSession.holdTurnStart();

      const pending = invokeToolWithParsedInput(tool, {
        agentId: child.id,
        prompt: "/review the diff",
      });
      await vi.waitFor(() => expect(childSession.prompts).toHaveLength(1));
      // The provider reads the sender's command at character 0; the marker trails it.
      expect(String(childSession.prompts[0])).toMatch(/^\/review the diff\n\n<paseo-message /);
      expect(parseAgentMessage(childSession.prompts[0])).toEqual({
        id: expect.any(String),
        source: { kind: "agent-message", agentId: parent.id },
        text: "/review the diff",
      });
      acknowledgeTurnStart();
      const response = await pending;

      expect(response.structuredContent).toMatchObject({ success: true, deliveryStatus: "queued" });
      expect(agentManager.getAgent(child.id)?.lifecycle).toBe("running");

      childSession.finishTurn();
      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(child.id);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("accepts a background turn completed as the manager publishes its start", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-fast-background-send-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });

    try {
      const parent = await agentManager.createAgent(
        { provider: "claude", cwd: existingCwd },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const child = await agentManager.createAgent(
        { provider: "codex", cwd: existingCwd },
        undefined,
        {
          workspaceId: "wks_parent",
          labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        },
      );
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
        agentId: child.id,
      });
      let finished = false;
      const unsubscribe = agentManager.subscribe(
        (event) => {
          if (
            !finished &&
            event.type === "agent_state" &&
            event.agent.id === child.id &&
            event.agent.lifecycle === "running"
          ) {
            finished = true;
            childClient.sessions[0]!.finishTurn();
          }
        },
        { agentId: child.id, replayState: false },
      );

      const response = await invokeToolWithParsedInput(
        registeredTool(server, "send_agent_prompt"),
        {
          agentId: child.id,
          prompt: "Fast reply",
        },
      );
      unsubscribe();
      expect(response.structuredContent).toMatchObject({
        success: true,
        deliveryStatus: "queued",
      });
      await vi.waitFor(() => expect(agentManager.getAgent(child.id)?.lifecycle).toBe("idle"));
      await vi.waitFor(() => {
        const parentPrompts = parentClient.sessions[0]!.prompts;
        expect(parentPrompts).toHaveLength(1);
        expect(parentPrompts[0]).toContain(child.id);
        expect(parentPrompts[0]).toContain("finished");
      });
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });
});

describe("message order for one recipient", () => {
  const logger = createTestLogger();
  const existingCwd = process.cwd();

  /** A sending agent, a person, and a recipient whose turns end only when the test says so. */
  async function setupRecipient(options: HeldTurnOptions = {}) {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-message-order-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", true, options);
    const agentManager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
    });
    const sender = await agentManager.createAgent(
      { provider: "codex", cwd: existingCwd },
      undefined,
      { workspaceId: "wks_parent" },
    );
    const recipient = await agentManager.createAgent(
      { provider: "codex", cwd: existingCwd },
      undefined,
      { workspaceId: "wks_parent" },
    );
    const session = client.sessions[1]!;

    const timers: Array<{ at: number; callback: () => void }> = [];
    let now = 0;
    const base = {
      agentManager,
      agentStorage: storage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    };
    const agentServer = await createAgentMcpServer(
      { ...base, callerAgentId: sender.id },
      undefined,
      (delayMs, callback) => {
        const timer = { at: now + delayMs, callback };
        timers.push(timer);
        return () => {
          const index = timers.indexOf(timer);
          if (index >= 0) timers.splice(index, 1);
        };
      },
    );
    const delivery = serverDeliveries.get(agentServer)!;
    let personPromptsAdmitted = 0;
    // A person reaches the same daemon queue through a server with no caller agent.
    const personServer = await createAgentMcpServer({
      ...base,
      agentMessages: () => ({
        ...delivery,
        sendDirect(direct, send) {
          const sending = delivery.sendDirect(direct, send);
          personPromptsAdmitted++;
          return sending;
        },
      }),
    });
    const agentSend = registeredTool(agentServer, "send_agent_prompt");
    const personSend = registeredTool(personServer, "send_agent_prompt");

    function advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        now = due.at;
        due.callback();
      }
      now = end;
    }
    /** Everything the queue will deliver without a new prompt has been delivered. */
    async function settled(): Promise<void> {
      await agentManager.flush();
      await delivery.waitForDispatch(recipient.id, new AbortController().signal);
      await agentManager.flush();
      expect(delivery.hasPending(recipient.id)).toBe(false);
    }
    /** Resolves when the message is queued; a steer or an interrupt by default when it is dispatched. */
    function agentSends(
      prompt: string,
      activeTurnBehavior: "queue" | "steer" | "interrupt" = "queue",
      awaitDispatch = activeTurnBehavior !== "queue",
    ) {
      return invokeToolWithParsedInput(
        agentSend,
        { agentId: recipient.id, prompt, activeTurnBehavior },
        awaitDispatch,
      );
    }

    await agentSends("Original work");
    advance(2000);
    await settled();
    expect(session.prompts).toHaveLength(1);

    return {
      recipientId: recipient.id,
      session,
      agentManager,
      advance,
      settled,
      agentSends,
      // The fork blocks a top-level send until the turn ends unless it asks for the background.
      personSends: (prompt: string) =>
        invokeToolWithParsedInput(personSend, {
          agentId: recipient.id,
          prompt,
          background: true,
        }),
      /** The person's prompts that have taken their place in the recipient's queue. */
      personPromptsAdmitted: () => personPromptsAdmitted,
      /** Stop reached the queue: what it holds waits for the recipient's next prompt. */
      queueIsHeld: () => !delivery.hasPending(recipient.id),
      stop: () =>
        invokeToolWithParsedInput(registeredTool(agentServer, "cancel_agent"), {
          agentId: recipient.id,
        }),
      /** Who wrote each message of a provider prompt, in the order the recipient reads them. */
      prompt: (index: number) =>
        parseAgentMessages(session.prompts[index]!)?.map((message) => ({
          from: message.source?.kind === "agent-message" ? message.source.agentId : "person",
          text: message.text,
        })),
      senderId: sender.id,
      cleanup: () => removeAgentStateDir(agentManager, storage, workdir),
    };
  }

  it("an interrupt delivers the message queued before it first, in the same turn", async () => {
    const recipient = await setupRecipient();
    try {
      await recipient.agentSends("Go ahead and cut the release");
      recipient.advance(10 * 60_000);
      expect(recipient.session.prompts).toHaveLength(1);

      await recipient.agentSends("Pause the release", "interrupt");

      expect(recipient.prompt(1)).toEqual([
        { from: recipient.senderId, text: "Go ahead and cut the release" },
        { from: recipient.senderId, text: "Pause the release" },
      ]);
      // The older steer is spent: the pause turn ending starts nothing.
      recipient.session.finishTurn();
      recipient.advance(10 * 60_000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(2);
      expect(recipient.agentManager.getAgent(recipient.recipientId)?.lifecycle).toBe("idle");
    } finally {
      await recipient.cleanup();
    }
  });

  it("a steer carries the message queued before it into the running turn", async () => {
    const recipient = await setupRecipient({ steerResult: "accepted" });
    try {
      await recipient.agentSends("Report the test results");
      await recipient.agentSends("Use the staging database", "steer");

      expect(recipient.session.prompts).toHaveLength(1);
      expect(
        parseAgentMessages(String(recipient.session.steeredPrompts[0]))?.map(
          (message) => message.text,
        ),
      ).toEqual(["Report the test results", "Use the staging database"]);
      recipient.session.finishTurn();
      recipient.advance(10 * 60_000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(1);
    } finally {
      await recipient.cleanup();
    }
  });

  it("a person's prompt runs alone without sweeping the queued message, which dispatches after the turn settles", async () => {
    const recipient = await setupRecipient();
    try {
      await recipient.agentSends("Go ahead and cut the release");
      recipient.advance(2000);

      await recipient.personSends("Pause the release");

      expect(recipient.session.prompts).toHaveLength(2);
      expect(recipient.session.prompts[1]).toBe("Pause the release");
      const rows = await recipient.agentManager.getTimeline(recipient.recipientId);
      expect(rows.flatMap((row) => (row.type === "user_message" ? [row.text] : []))).toEqual([
        "Pause the release",
      ]);
      recipient.session.finishTurn();
      recipient.advance(10 * 60_000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(3);
      expect(recipient.prompt(2)).toEqual([
        { from: recipient.senderId, text: "Go ahead and cut the release" },
      ]);
    } finally {
      await recipient.cleanup();
    }
  });

  it("Stop holds the queued steer until a later prompt reopens the queue without sweeping it", async () => {
    const recipient = await setupRecipient();
    try {
      await recipient.agentSends("Go ahead and cut the release");
      recipient.advance(2000);

      await recipient.stop();

      recipient.advance(10 * 60_000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(1);
      expect(recipient.agentManager.getAgent(recipient.recipientId)?.lifecycle).toBe("idle");

      await recipient.personSends("Carry on");
      expect(recipient.session.prompts).toHaveLength(2);
      expect(recipient.session.prompts[1]).toBe("Carry on");
      recipient.session.finishTurn();
      recipient.advance(2000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(3);
      expect(recipient.prompt(2)).toEqual([
        { from: recipient.senderId, text: "Go ahead and cut the release" },
      ]);
    } finally {
      await recipient.cleanup();
    }
  });

  it("cancel_agent with no turn to stop holds nothing: a queued steer keeps its quiet window", async () => {
    const recipient = await setupRecipient();
    try {
      recipient.session.finishTurn();
      await vi.waitFor(() =>
        expect(recipient.agentManager.getAgent(recipient.recipientId)?.lifecycle).toBe("idle"),
      );
      await recipient.agentSends("Go ahead and cut the release");

      // Nothing is running, so there is no Stop: the tool reports that it canceled no run.
      const result = await recipient.stop();
      expect(result.structuredContent).toMatchObject({ success: false });

      recipient.advance(2000);
      await recipient.settled();
      expect(recipient.prompt(1)).toEqual([
        { from: recipient.senderId, text: "Go ahead and cut the release" },
      ]);
    } finally {
      await recipient.cleanup();
    }
  });

  it("a person's direct prompt does not sweep queued prompts while queued agent messages keep their order", async () => {
    const recipient = await setupRecipient();
    try {
      const acknowledgeStart = recipient.session.holdTurnStart();
      const interrupt = recipient.agentSends("Check the logs", "interrupt");
      await vi.waitFor(() => expect(recipient.session.prompts).toHaveLength(2));

      // The provider has not acknowledged the interrupt's turn when these three arrive.
      await recipient.agentSends("Go ahead and cut the release");
      const person = recipient.personSends("Pause the release");
      await vi.waitFor(() => expect(recipient.personPromptsAdmitted()).toBe(1));
      await recipient.agentSends("Tests passed");
      acknowledgeStart();
      await Promise.all([interrupt, person]);

      expect(recipient.session.prompts[2]).toBe("Pause the release");
      recipient.session.finishTurn();
      recipient.advance(2000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(4);
      expect(recipient.prompt(3)).toEqual([
        { from: recipient.senderId, text: "Go ahead and cut the release" },
        { from: recipient.senderId, text: "Tests passed" },
      ]);
    } finally {
      await recipient.cleanup();
    }
  });

  it("Stop during a starting turn holds the interrupt that was waiting to replace it", async () => {
    const recipient = await setupRecipient();
    try {
      recipient.session.holdTurnStart();
      const person = recipient.personSends("Run the migration").catch(() => undefined);
      await vi.waitFor(() => expect(recipient.session.prompts).toHaveLength(2));
      // The interrupt waits for the starting turn before it can replace it.
      await recipient.agentSends("Skip the backup", "interrupt", false);

      await recipient.stop();
      await person;

      // The next prompt is sent after the interrupt's dispatch has ended, so it runs alone and
      // reopens the held interrupt to run after this turn finishes.
      await recipient.personSends("Carry on");
      expect(recipient.session.prompts).toHaveLength(3);
      expect(recipient.session.prompts[2]).toBe("Carry on");
      recipient.session.finishTurn();
      recipient.advance(2000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(4);
      expect(recipient.prompt(3)).toEqual([{ from: recipient.senderId, text: "Skip the backup" }]);
    } finally {
      await recipient.cleanup();
    }
  });

  it("a steer sent while the provider is still stopping does not release the interrupt Stop held", async () => {
    const recipient = await setupRecipient();
    try {
      recipient.session.holdTurnStart();
      const person = recipient.personSends("Run the migration").catch(() => undefined);
      await vi.waitFor(() => expect(recipient.session.prompts).toHaveLength(2));
      await recipient.agentSends("Skip the backup", "interrupt", false);

      const providerStops = recipient.session.holdInterrupt();
      const stopping = recipient.stop();
      await vi.waitFor(() => expect(recipient.queueIsHeld()).toBe(true));
      await recipient.agentSends("Use the staging database");
      providerStops();
      await stopping;
      await person;
      expect(recipient.session.prompts).toHaveLength(2);

      // The interrupt from before the Stop waits for the later steer's quiet window.
      recipient.advance(2000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(3);
      expect(recipient.prompt(2)).toEqual([
        { from: recipient.senderId, text: "Skip the backup" },
        { from: recipient.senderId, text: "Use the staging database" },
      ]);
    } finally {
      await recipient.cleanup();
    }
  });

  it("the first interrupt after Stop takes the held messages along in one turn", async () => {
    const recipient = await setupRecipient();
    try {
      recipient.session.holdTurnStart();
      const person = recipient.personSends("Run the migration").catch(() => undefined);
      await vi.waitFor(() => expect(recipient.session.prompts).toHaveLength(2));
      // The interrupt waits for the starting turn, and the steer's closed window waits behind it.
      await recipient.agentSends("Skip the backup", "interrupt", false);
      await recipient.agentSends("Use the staging database");
      recipient.advance(2000);

      const providerStops = recipient.session.holdInterrupt();
      const stopping = recipient.stop();
      await vi.waitFor(() => expect(recipient.queueIsHeld()).toBe(true));
      await recipient.agentSends("Stop after the schema step", "interrupt", false);
      providerStops();
      await stopping;
      await person;
      await recipient.settled();

      expect(recipient.session.prompts).toHaveLength(3);
      expect(recipient.prompt(2)).toEqual([
        { from: recipient.senderId, text: "Skip the backup" },
        { from: recipient.senderId, text: "Use the staging database" },
        { from: recipient.senderId, text: "Stop after the schema step" },
      ]);
    } finally {
      await recipient.cleanup();
    }
  });

  it("a queued message stays in the queue when the provider rejects the person's turn", async () => {
    const recipient = await setupRecipient();
    try {
      await recipient.agentSends("Go ahead and cut the release");
      recipient.advance(2000);

      recipient.session.rejectNextTurnStart(new Error("Provider is overloaded"));
      await expect(recipient.personSends("Pause the release")).rejects.toThrow(
        "Provider is overloaded",
      );
      expect(recipient.session.prompts[1]).toBe("Pause the release");

      // The provider rejected the person's prompt; the queued steer still dispatches on its own.
      recipient.advance(2000);
      await recipient.settled();
      expect(recipient.session.prompts).toHaveLength(3);
      expect(recipient.prompt(2)).toEqual([
        { from: recipient.senderId, text: "Go ahead and cut the release" },
      ]);
    } finally {
      await recipient.cleanup();
    }
  });
});

describe("finish notifications for a child that ends its turn with work pending", () => {
  const logger = createTestLogger();
  const existingCwd = process.cwd();

  async function setup() {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-pending-work-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const agentManager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });
    const parent = await agentManager.createAgent(
      { provider: "claude", cwd: existingCwd, modeId: "bypassPermissions" },
      undefined,
      { workspaceId: "wks_parent" },
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage: storage,
      callerAgentId: parent.id,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    async function createChild(from: typeof server, title: string) {
      const created = await invokeToolWithParsedInput(registeredTool(from, "create_agent"), {
        relationship: { kind: "subagent" },
        workspace: { kind: "current" },
        title,
        provider: "codex/gpt-5.4",
        initialPrompt: "Build it",
      });
      const id = z.object({ agentId: z.string() }).parse(created.structuredContent).agentId;
      await vi.waitFor(() => expect(agentManager.getAgent(id)?.lifecycle).toBe("running"));
      const session = childClient.sessions.at(-1)!;
      return { id, session };
    }
    const parentPrompts = () => parentClient.sessions[0]?.prompts ?? [];
    return {
      workdir,
      storage,
      agentManager,
      parent,
      server,
      createChild,
      parentPrompts,
    };
  }

  it("holds settled finish while a background task is active, notifies when settled, and stays durable for later turns", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, parent, server, createChild, parentPrompts } = context;
    try {
      const child = await createChild(server, "Builder");
      child.session.pendingWakeup = true;
      child.session.publishBackgroundWork([{ id: "build", description: "npm run build" }]);
      child.session.finishTurn("WAITING for the build");
      // Child still has active background work: stays waiting, parent is NOT prematurely notified.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(parentPrompts()).toHaveLength(0);
      expect(agentManager.getAgentWaitingOn(parent.id)).toBe(1);

      // Claude publishes the empty roster before the turn its task notification starts.
      child.session.publishBackgroundWork([]);
      child.session.startAutonomousTurn();
      await vi.waitFor(() => expect(agentManager.getAgent(child.id)?.lifecycle).toBe("running"));
      child.session.pendingWakeup = false;
      child.session.finishTurn("FINAL: done");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain(`Agent ${child.id} (Builder) finished.`);
      expect(parentPrompts()[0]).toContain("FINAL: done");
      expect(parseAgentMessage(parentPrompts()[0]!)).toMatchObject({
        source: { kind: "agent-notification", agentId: child.id, event: "finished" },
      });
      expect(agentManager.getAgentWaitingOn(parent.id)).toBe(0);

      // Durable subscription remains active for later autonomous turns.
      child.session.startAutonomousTurn();
      child.session.finishTurn("Follow-up work");
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(2));
      expect(parentPrompts()[1]).toContain(`Agent ${child.id} (Builder) finished.`);
      expect(parentPrompts()[1]).toContain("Follow-up work");
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("sends settled finish when the background task stops without another turn and stays durable", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, server, createChild, parentPrompts } = context;
    try {
      const child = await createChild(server, "Builder");
      child.session.pendingWakeup = true;
      child.session.publishBackgroundWork([{ id: "server", description: "dev server" }]);
      child.session.finishTurn("Started the dev server");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(parentPrompts()).toHaveLength(0);

      child.session.pendingWakeup = false;
      child.session.publishBackgroundWork([]);
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain(`Agent ${child.id} (Builder) finished.`);
      expect(parentPrompts()[0]).toContain("Started the dev server");

      // Durable subscription stays active for subsequent turns.
      child.session.startAutonomousTurn();
      child.session.finishTurn("Later turn");
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(2));
      expect(parentPrompts()[1]).toContain("Later turn");
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("a heartbeat does not hold the child's finish notification", async () => {
    const { workdir, storage, agentManager, server, createChild, parentPrompts } = await setup();
    try {
      const child = await createChild(server, "Watcher");
      agentManager.setDaemonBackgroundWork({
        agentId: child.id,
        namespace: "heartbeat",
        id: "check-ci",
        kind: "heartbeat",
        countsAsRunning: false,
        description: "Check CI",
        startedAt: new Date().toISOString(),
        stop: async () => {},
      });
      child.session.finishTurn("Done; a heartbeat checks CI");
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain(`Agent ${child.id} (Watcher) finished.`);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("a change-request watch holds the child's finish notification until the watch clears", async () => {
    const { workdir, storage, agentManager, parent, server, createChild, parentPrompts } =
      await setup();
    try {
      const child = await createChild(server, "PR Watcher");
      agentManager.setDaemonBackgroundWork({
        agentId: child.id,
        namespace: "change-request-watch",
        id: "https://github.com/owner/repo/pull/42",
        kind: "monitor",
        countsAsRunning: true,
        description: "owner/repo #42",
        startedAt: new Date().toISOString(),
        stop: async () => {},
      });
      expect(agentManager.getAgentWaitingOn(child.id)).toBe(1);
      child.session.finishTurn("Done; watching the PR");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(parentPrompts()).toHaveLength(0);
      expect(agentManager.getAgentWaitingOn(parent.id)).toBe(1);

      agentManager.removeDaemonBackgroundWork({
        agentId: child.id,
        namespace: "change-request-watch",
        id: "https://github.com/owner/repo/pull/42",
      });
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain(`Agent ${child.id} (PR Watcher) finished.`);
      expect(agentManager.getAgentWaitingOn(parent.id)).toBe(0);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("holds a helper's settled finish while it waits on its own child, then notifies once settled", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, parent, server, createChild, parentPrompts } = context;
    try {
      const helper = await createChild(server, "Helper");
      const helperServer = await createAgentMcpServer(
        {
          agentManager,
          agentStorage: storage,
          callerAgentId: helper.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        },
        undefined,
        undefined,
        server,
      );
      const sub = await createChild(helperServer, "Sub helper");
      helper.session.finishTurn("Waiting for my helper");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(parentPrompts()).toHaveLength(0);
      expect(agentManager.getAgentWaitingOn(helper.id)).toBe(1);
      expect(agentManager.getAgentWaitingOn(parent.id)).toBe(1);

      sub.session.finishTurn("SUB RESULT");
      // The sub helper's finish starts the helper's next turn.
      await vi.waitFor(() => expect(helper.session.prompts).toHaveLength(2));
      expect(helper.session.prompts[1]).toContain(`Agent ${sub.id} (Sub helper) finished.`);
      await vi.waitFor(() => expect(agentManager.getAgent(helper.id)?.lifecycle).toBe("running"));
      helper.session.finishTurn("HELPER FINAL");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain(`Agent ${helper.id} (Helper) finished.`);
      expect(parentPrompts()[0]).toContain("HELPER FINAL");
      expect(agentManager.getAgentWaitingOn(parent.id)).toBe(0);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("a permission request after waking up reaches the parent, and the settled turn still reports", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, server, createChild, parentPrompts } = context;
    try {
      const child = await createChild(server, "Planner");
      child.session.pendingWakeup = true;
      child.session.finishTurn("Waiting for research");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(parentPrompts()).toHaveLength(0);

      child.session.startAutonomousTurn();
      child.session.pendingWakeup = false;
      child.session.requestPermission("plan-approval");
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain("needs permission");
      expect(parentPrompts()[0]).toContain("plan-approval");

      await invokeToolWithParsedInput(registeredTool(server, "respond_to_permission"), {
        agentId: child.id,
        requestId: "plan-approval",
        response: { behavior: "allow" },
      });
      child.session.finishTurn("Plan executed");
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(2));
      expect(parentPrompts()[1]).toContain(`Agent ${child.id} (Planner) finished.`);
      expect(parentPrompts()[1]).toContain("Plan executed");
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("does not wake the parent again with a redundant finished notice after the child reports via send_agent_prompt, while keeping subscription durable", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, parent, server, createChild, parentPrompts } = context;
    try {
      const child = await createChild(server, "Researcher");
      const childServer = await createAgentMcpServer(
        {
          agentManager,
          agentStorage: storage,
          callerAgentId: child.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        },
        undefined,
        undefined,
        server,
      );

      // Child calls send_agent_prompt to report back, then finishes its wrap-up turn after the parent already woke up.
      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "running");
      await invokeToolWithParsedInput(registeredTool(childServer, "send_agent_prompt"), {
        agentId: parent.id,
        prompt: "Full research report",
      });
      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "completed");

      // Parent wakes up and receives the explicit report before the child's wrap-up turn finishes.
      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain("Full research report");

      child.session.finishTurn("Sent the full research report to parent agent.");
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(parentPrompts()).toHaveLength(1);
      // Durable subscription remains active after report dedup.
      expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(1);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("still sends finished when the child runs further tools after calling send_agent_prompt", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, parent, server, createChild, parentPrompts } = context;
    try {
      const child = await createChild(server, "Worker");
      const childServer = await createAgentMcpServer(
        {
          agentManager,
          agentStorage: storage,
          callerAgentId: child.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        },
        undefined,
        undefined,
        server,
      );

      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "running");
      await invokeToolWithParsedInput(registeredTool(childServer, "send_agent_prompt"), {
        agentId: parent.id,
        prompt: "Starting phase 2 now",
      });
      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "completed");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      expect(parentPrompts()[0]).toContain("Starting phase 2 now");

      // Child continues working with more tools, then finishes without sending another message.
      child.session.emitToolCall("bash-1", "Bash", "running");
      child.session.emitToolCall("bash-1", "Bash", "completed");
      child.session.finishTurn("Phase 2 complete.");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(2));
      expect(parentPrompts()[1]).toContain(`Agent ${child.id} (Worker) finished.`);
      expect(parentPrompts()[1]).toContain("Phase 2 complete.");
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("still sends errored if the child fails after calling send_agent_prompt", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, parent, server, createChild, parentPrompts } = context;
    try {
      const child = await createChild(server, "Worker");
      const childServer = await createAgentMcpServer(
        {
          agentManager,
          agentStorage: storage,
          callerAgentId: child.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        },
        undefined,
        undefined,
        server,
      );

      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "running");
      await invokeToolWithParsedInput(registeredTool(childServer, "send_agent_prompt"), {
        agentId: parent.id,
        prompt: "Partial progress",
      });
      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "completed");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      child.session.failTurn("Unexpected provider crash");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(2));
      expect(parentPrompts()[1]).toContain(`Agent ${child.id} (Worker) errored.`);
      expect(parentPrompts()[1]).toContain("Unexpected provider crash");
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });

  it("skips the turn-1 finished notice after send_agent_prompt when pending work wakes a later turn, then notifies on turn 2", async () => {
    const context = await setup();
    const { workdir, storage, agentManager, parent, server, createChild, parentPrompts } = context;
    try {
      const child = await createChild(server, "Builder");
      const childServer = await createAgentMcpServer(
        {
          agentManager,
          agentStorage: storage,
          callerAgentId: child.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        },
        undefined,
        undefined,
        server,
      );

      child.session.pendingWakeup = true;
      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "running");
      await invokeToolWithParsedInput(registeredTool(childServer, "send_agent_prompt"), {
        agentId: parent.id,
        prompt: "Build started in background",
      });
      child.session.emitToolCall("send-1", "mcp__paseo__send_agent_prompt", "completed");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(1));
      child.session.finishTurn("Sent update to parent.");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(parentPrompts()).toHaveLength(1);

      // Background task wakes the child for turn 2, which finishes without calling send_agent_prompt.
      child.session.startAutonomousTurn();
      await vi.waitFor(() => expect(agentManager.getAgent(child.id)?.lifecycle).toBe("running"));
      child.session.pendingWakeup = false;
      child.session.finishTurn("Build succeeded.");

      await vi.waitFor(() => expect(parentPrompts()).toHaveLength(2));
      expect(parentPrompts()[1]).toContain(`Agent ${child.id} (Builder) finished.`);
      expect(parentPrompts()[1]).toContain("Build succeeded.");
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });
});

describe("send_agent_prompt MCP tool to an OMP child", () => {
  const logger = createTestLogger();
  const existingCwd = process.cwd();

  async function setupOmpChild(schedule?: (delayMs: number, callback: () => void) => () => void) {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-omp-child-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const omp = new FakeOmp();
    const agentManager = new AgentManager({
      clients: {
        claude: parentClient,
        omp: new OmpAgentClient({
          logger,
          runtime: omp,
          noTurnScheduler: { waitForSettle: async () => {} },
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
      },
      registry: storage,
      logger,
    });
    const parent = await agentManager.createAgent(
      { provider: "claude", cwd: existingCwd },
      undefined,
      { workspaceId: "wks_parent" },
    );
    const child = await agentManager.createAgent(
      { provider: "omp", cwd: existingCwd, title: "OMP child" },
      undefined,
      { workspaceId: "wks_parent" },
    );
    const server = await createAgentMcpServer(
      {
        agentManager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      },
      undefined,
      schedule,
    );
    await invokeToolWithParsedInput(registeredTool(server, "subscribe_agent"), {
      agentId: child.id,
    });
    return {
      agentManager,
      storage,
      workdir,
      parentClient,
      ompSession: omp.latestSession(),
      childId: child.id,
      tool: registeredTool(server, "send_agent_prompt"),
    };
  }

  async function expectOneFinishNotification(
    agentManager: AgentManager,
    parentClient: HeldTurnAgentClient,
    childId: string,
  ) {
    await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("idle"));
    await vi.waitFor(() => {
      expect(parentClient.sessions[0]!.prompts).toHaveLength(1);
      expect(parentClient.sessions[0]!.prompts[0]).toContain(
        `Agent ${childId} (OMP child) finished.`,
      );
    });
  }

  it.each([
    { command: "follow-up", streamingBehavior: "followUp" },
    { command: "steer", streamingBehavior: "steer" },
  ] as const)(
    "delivers /$command to a running OMP child while ordinary messages in the same quiet window wait",
    async ({ command, streamingBehavior }) => {
      let flush!: () => void;
      const { agentManager, storage, workdir, ompSession, childId, tool } = await setupOmpChild(
        (_delay, callback) => {
          flush = callback;
          return () => {};
        },
      );
      try {
        ompSession.beginTurn();
        ompSession.streamAssistantText("background job finished, working on it");
        await vi.waitFor(() => {
          expect(agentManager.getAgent(childId)?.activeTurnId).toMatch(/^autonomous-/);
        });
        const activeTurnId = agentManager.getAgent(childId)?.activeTurnId;
        const delivery = toolDeliveries.get(tool)!;
        let ordinaryBeforeDispatch = 0;
        const ordinary = await delivery.enqueue({
          recipientId: childId,
          source: { kind: "agent-message", agentId: "parent" },
          text: "ordinary follow-up",
          beforeDispatch: () => {
            ordinaryBeforeDispatch++;
          },
        });
        const response = await invokeToolWithParsedInput(
          tool,
          {
            agentId: childId,
            prompt: `/${command} then summarize the logs`,
          },
          false,
        );
        flush();
        await vi.waitFor(() => {
          expect(ompSession.prompts).toEqual([
            { message: "then summarize the logs", imageCount: 0, streamingBehavior },
          ]);
        });
        expect(ordinaryBeforeDispatch).toBe(0);
        expect(agentManager.getAgent(childId)?.activeTurnId).toBe(activeTurnId);
        expect(response.structuredContent).toMatchObject({
          success: true,
          deliveryStatus: "queued",
          status: "running",
        });
        expect(ompSession.abortRequested).toBe(false);
        expect(agentManager.getAgent(childId)?.lifecycle).toBe("running");

        ompSession.finishTurn();
        await ordinary.dispatched;
        expect(ordinaryBeforeDispatch).toBe(1);
        expect(ompSession.prompts).toHaveLength(2);
        expect(ompSession.prompts[1]!.message).toContain("ordinary follow-up");
        ompSession.beginTurn();
        ompSession.finishTurn();
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it.each([
    { command: "follow-up", streamingBehavior: "followUp" },
    { command: "steer", streamingBehavior: "steer" },
  ] as const)(
    "delivers /$command into a turn OMP started on its own, without aborting it",
    async ({ command, streamingBehavior }) => {
      const { agentManager, storage, workdir, parentClient, ompSession, childId, tool } =
        await setupOmpChild();
      try {
        ompSession.beginTurn();
        ompSession.streamAssistantText("background job finished, working on it");
        await vi.waitFor(() => {
          expect(agentManager.getAgent(childId)?.activeTurnId).toMatch(/^autonomous-/);
        });

        const response = await invokeToolWithParsedInput(tool, {
          agentId: childId,
          prompt: `/${command} then summarize the logs`,
        });

        expect(response.structuredContent).toMatchObject({
          success: true,
          status: "running",
        });
        await vi.waitFor(() => {
          expect(ompSession.prompts).toEqual([
            { message: "then summarize the logs", imageCount: 0, streamingBehavior },
          ]);
        });
        expect(ompSession.abortRequested).toBe(false);
        expect(agentManager.getAgent(childId)?.lifecycle).toBe("running");

        ompSession.finishTurn();
        await expectOneFinishNotification(agentManager, parentClient, childId);
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it.each(["before ack", "after ack"])(
    "reports an idle follow-up rejected %s and notifies its parent",
    async (order) => {
      const { agentManager, storage, workdir, parentClient, ompSession, childId, tool } =
        await setupOmpChild();
      try {
        ompSession.promptAck = { requestId: "follow-up-rejected" };
        const rejection = {
          type: "prompt_result",
          id: "follow-up-rejected",
          agentInvoked: false,
          status: "error",
          sessionSettled: true,
          error: { message: "Provider rejected the follow-up", retryable: false },
        } as const;
        const promptStarted = ompSession.nextPrompt();
        const response = invokeToolWithParsedInput(tool, {
          agentId: childId,
          prompt: "/follow-up check the build",
        });
        await promptStarted;
        if (order === "before ack") ompSession.emit(rejection);
        await response;
        if (order === "after ack") ompSession.emit(rejection);
        await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("error"));
        expect(agentManager.getAgent(childId)?.lastError).toContain(
          "Provider rejected the follow-up",
        );
        await vi.waitFor(() => expect(parentClient.sessions[0]!.prompts).toHaveLength(1));
        expect(parentClient.sessions[0]!.prompts[0]).toContain(
          `Agent ${childId} (OMP child) errored.`,
        );
      } finally {
        await removeAgentStateDir(agentManager, storage, workdir);
      }
    },
  );

  it("lets an idle child start a run with the follow-up", async () => {
    const { agentManager, storage, workdir, parentClient, ompSession, childId, tool } =
      await setupOmpChild();
    try {
      const response = await invokeToolWithParsedInput(tool, {
        agentId: childId,
        prompt: "/follow-up check the build",
      });

      expect(response.structuredContent).toMatchObject({
        success: true,
        deliveryStatus: "queued",
        status: "idle",
      });
      await vi.waitFor(() => {
        expect(ompSession.prompts).toEqual([
          { message: "check the build", imageCount: 0, streamingBehavior: "followUp" },
        ]);
      });

      ompSession.beginTurn();
      ompSession.streamAssistantText("Build is green");
      await vi.waitFor(() => expect(agentManager.getAgent(childId)?.lifecycle).toBe("running"));
      ompSession.finishTurn();
      await expectOneFinishNotification(agentManager, parentClient, childId);
    } finally {
      await removeAgentStateDir(agentManager, storage, workdir);
    }
  });
});

describe("update_agent MCP tool", () => {
  const logger = createTestLogger();

  it("does not register the replaced feature-specific MCP tool", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });

    expect(lookupTool(server, "set_agent_feature")).toBeUndefined();
  });

  it("updates runtime settings before metadata", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(createManagedAgent({ id: "agent-1" }));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "update_agent");
    const input = {
      agentId: "agent-1",
      name: "Updated agent",
      labels: { role: "worker" },
      settings: {
        modeId: "full-access",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        features: { fast_mode: true },
      },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    const response = await tool.handler(input);

    expect(spies.agentManager.setAgentMode).toHaveBeenCalledWith("agent-1", "full-access");
    expect(spies.agentManager.setAgentModel).toHaveBeenCalledWith("agent-1", "gpt-5.4");
    expect(spies.agentManager.setAgentThinkingOption).toHaveBeenCalledWith("agent-1", "high");
    expect(spies.agentManager.setAgentOptions).toHaveBeenCalledWith("agent-1", { fast_mode: true });
    expect(spies.agentManager.updateAgentMetadata).toHaveBeenCalledWith("agent-1", {
      title: "Updated agent",
      labels: { role: "worker" },
    });
    expect(response.structuredContent).toEqual({ success: true });
  });

  it("reports success for a no-op update with neither metadata nor settings", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "update_agent");

    const response = await tool.handler({ agentId: "agent-1" });

    expect(response.structuredContent).toEqual({ success: true });
    expect(spies.agentManager.updateAgentMetadata).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentMode).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentModel).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentThinkingOption).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentOptions).not.toHaveBeenCalled();
  });

  it("rejects settings during a provider switch before resuming or applying them", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.assertSettingsMutationAllowedDuringSwitch.mockImplementation(() => {
      throw new Error("Cannot update settings while agent agent-1 is switching providers");
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });

    await expect(
      registeredTool(server, "update_agent").handler({
        agentId: "agent-1",
        settings: { modeId: "full-access" },
      }),
    ).rejects.toThrow("switching providers");
    await expect(
      registeredTool(server, "set_agent_mode").handler({
        agentId: "agent-1",
        modeId: "full-access",
      }),
    ).rejects.toThrow("switching providers");

    expect(spies.agentManager.resumeAgentFromPersistence).not.toHaveBeenCalled();
    expect(spies.agentManager.setAgentMode).not.toHaveBeenCalled();
  });

  it("does not update metadata when runtime settings fail", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(createManagedAgent({ id: "agent-1" }));
    spies.agentManager.setAgentOptions.mockRejectedValue(new Error("unsupported feature"));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "update_agent");

    await expect(
      tool.handler({
        agentId: "agent-1",
        name: "Should not persist",
        labels: { role: "worker" },
        settings: { features: { fast_mode: true } },
      }),
    ).rejects.toThrow("unsupported feature");

    expect(spies.agentManager.updateAgentMetadata).not.toHaveBeenCalled();
  });
});

describe("rename_workspace MCP tool", () => {
  const logger = createTestLogger();

  it("renames the caller workspace when workspaceId is omitted", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_parent",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const workspaces = new Map([[workspace.workspaceId, workspace]]);
    const upsertedWorkspaces: PersistedWorkspaceRecord[] = [];
    const emittedWorkspaceIds: string[][] = [];
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "parent-agent",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
        upsert: async (record) => {
          upsertedWorkspaces.push(record);
          workspaces.set(record.workspaceId, record);
        },
      },
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "rename_workspace");

    const response = await invokeToolWithParsedInput(tool, {
      title: "  Payments flow  ",
    });

    expect(upsertedWorkspaces).toEqual([
      {
        ...workspace,
        title: "Payments flow",
        updatedAt: expect.any(String),
      },
    ]);
    expect(response.structuredContent).toEqual({
      success: true,
      workspaceId: "wks_parent",
      title: "Payments flow",
    });
    expect(emittedWorkspaceIds).toEqual([["wks_parent"]]);
  });

  it("renames an explicit workspace outside the caller workspace", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const parentWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_parent",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const otherWorkspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_other",
      projectId: "proj_other",
      cwd: TARGET_CWD,
      kind: "local_checkout",
      displayName: "other",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const workspaces = new Map([
      [parentWorkspace.workspaceId, parentWorkspace],
      [otherWorkspace.workspaceId, otherWorkspace],
    ]);
    const upsertedWorkspaces: PersistedWorkspaceRecord[] = [];
    const emittedWorkspaceIds: string[][] = [];
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "parent-agent",
        cwd: REPO_CWD,
        workspaceId: parentWorkspace.workspaceId,
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
        upsert: async (record) => {
          upsertedWorkspaces.push(record);
          workspaces.set(record.workspaceId, record);
        },
      },
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "rename_workspace");

    const response = await invokeToolWithParsedInput(tool, {
      workspaceId: "wks_other",
      title: "Payments flow",
    });

    expect(upsertedWorkspaces).toEqual([
      {
        ...otherWorkspace,
        title: "Payments flow",
        updatedAt: expect.any(String),
      },
    ]);
    expect(response.structuredContent).toEqual({
      success: true,
      workspaceId: "wks_other",
      title: "Payments flow",
    });
    expect(emittedWorkspaceIds).toEqual([["wks_other"]]);
  });

  it("rejects archived workspaces", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_archived",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      archivedAt: "2026-07-03T10:00:00.000Z",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T10:00:00.000Z",
    });
    const workspaces = new Map([[workspace.workspaceId, workspace]]);
    const upsertedWorkspaces: PersistedWorkspaceRecord[] = [];
    const emittedWorkspaceIds: string[][] = [];
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "parent-agent",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: {
        get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
        upsert: async (record) => {
          upsertedWorkspaces.push(record);
          workspaces.set(record.workspaceId, record);
        },
      },
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "rename_workspace");

    await expect(
      invokeToolWithParsedInput(tool, {
        title: "Payments flow",
      }),
    ).rejects.toThrow("Workspace wks_archived is archived");
    expect(upsertedWorkspaces).toEqual([]);
    expect(emittedWorkspaceIds).toEqual([]);
  });
});

describe("update_workspace MCP tool", () => {
  const logger = createTestLogger();

  function createWorkspaceRegistryStub(initial: PersistedWorkspaceRecord[]) {
    const records = new Map(initial.map((record) => [record.workspaceId, record]));
    const updatedRecords: PersistedWorkspaceRecord[] = [];
    return {
      records,
      updatedRecords,
      registry: {
        get: async (workspaceId: string) => records.get(workspaceId) ?? null,
        listActive: async () => Array.from(records.values()).filter((r) => !r.archivedAt),
        upsert: async (record: PersistedWorkspaceRecord) => {
          records.set(record.workspaceId, record);
        },
        update: async (
          workspaceId: string,
          updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
        ) => {
          const existing = records.get(workspaceId);
          if (!existing) return null;
          const next = updater(existing);
          records.set(workspaceId, next);
          updatedRecords.push(next);
          return next;
        },
      },
    };
  }

  it("patches metadata on the caller workspace when workspaceId is omitted", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_caller",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "main",
      metadata: { existing: "keep", obsolete: true },
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const stub = createWorkspaceRegistryStub([workspace]);
    const emittedWorkspaceIds: string[][] = [];
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "caller-agent",
        cwd: REPO_CWD,
        workspaceId: workspace.workspaceId,
      }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: stub.registry,
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      callerAgentId: "caller-agent",
      logger,
    });
    const tool = registeredTool(server, "update_workspace");

    const response = await invokeToolWithParsedInput(tool, {
      metadata: {
        issues: [
          "https://github.com/getpaseo/paseo/issues/101",
          "https://github.com/getpaseo/paseo/issues/102",
        ],
        body: "Investigation notes",
        obsolete: null,
      },
    });

    expect(response.structuredContent).toEqual({
      workspaceId: "wks_caller",
      projectId: "proj_parent",
      cwd: REPO_CWD,
      isolation: "local",
      kind: "local_checkout",
      title: null,
      background: false,
      parentWorkspaceId: null,
      metadata: {
        existing: "keep",
        issues: [
          "https://github.com/getpaseo/paseo/issues/101",
          "https://github.com/getpaseo/paseo/issues/102",
        ],
        body: "Investigation notes",
      },
    });
    expect(emittedWorkspaceIds).toEqual([["wks_caller"]]);
  });

  it("updates both title (including clearing with null) and metadata on an explicit workspace", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const workspace = createPersistedWorkspaceRecord({
      workspaceId: "wks_explicit",
      projectId: "proj_other",
      cwd: TARGET_CWD,
      kind: "worktree",
      displayName: "feat/x",
      title: "Old title",
      metadata: { summary: "old" },
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const stub = createWorkspaceRegistryStub([workspace]);
    const emittedWorkspaceIds: string[][] = [];
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: stub.registry,
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      logger,
    });
    const tool = registeredTool(server, "update_workspace");

    const updated = await invokeToolWithParsedInput(tool, {
      workspaceId: "wks_explicit",
      title: "  New title  ",
      metadata: { summary: "updated", custom: { nested: [1, 2] } },
    });
    expect(updated.structuredContent).toMatchObject({
      workspaceId: "wks_explicit",
      title: "New title",
      metadata: { summary: "updated", custom: { nested: [1, 2] } },
    });

    const cleared = await invokeToolWithParsedInput(tool, {
      workspaceId: "wks_explicit",
      title: null,
      metadata: { summary: null },
    });
    expect(cleared.structuredContent).toMatchObject({
      workspaceId: "wks_explicit",
      title: null,
      metadata: { custom: { nested: [1, 2] } },
    });
    expect(emittedWorkspaceIds).toEqual([["wks_explicit"], ["wks_explicit"]]);
  });

  it("rejects missing workspaceId outside an agent session, empty updates, unknown IDs, archived workspaces, and non-JSON metadata", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const archived = createPersistedWorkspaceRecord({
      workspaceId: "wks_archived",
      projectId: "proj_1",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "archived",
      archivedAt: "2026-07-03T10:00:00.000Z",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const active = createPersistedWorkspaceRecord({
      workspaceId: "wks_active",
      projectId: "proj_1",
      cwd: REPO_CWD,
      kind: "local_checkout",
      displayName: "active",
      createdAt: "2026-07-03T09:00:00.000Z",
      updatedAt: "2026-07-03T09:00:00.000Z",
    });
    const stub = createWorkspaceRegistryStub([archived, active]);
    const emittedWorkspaceIds: string[][] = [];
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      workspaceRegistry: stub.registry,
      emitWorkspaceUpdatesForWorkspaceIds: async (workspaceIds) => {
        emittedWorkspaceIds.push(Array.from(workspaceIds));
      },
      logger,
    });
    const tool = registeredTool(server, "update_workspace");

    await expect(invokeToolWithParsedInput(tool, { metadata: { body: "orphan" } })).rejects.toThrow(
      "workspaceId is required outside an agent-scoped session",
    );

    await expect(invokeToolWithParsedInput(tool, { workspaceId: "wks_active" })).rejects.toThrow(
      "Specify at least one field to update: title or metadata",
    );

    await expect(
      invokeToolWithParsedInput(tool, { workspaceId: "wks_missing", metadata: { body: "x" } }),
    ).rejects.toThrow("Workspace wks_missing not found");

    await expect(
      invokeToolWithParsedInput(tool, { workspaceId: "wks_archived", metadata: { body: "x" } }),
    ).rejects.toThrow("Workspace wks_archived is archived");

    await expect(
      invokeToolWithParsedInput(tool, {
        workspaceId: "wks_active",
        metadata: { bad: Number.NaN },
      }),
    ).rejects.toThrow(/metadata/i);

    expect(stub.updatedRecords).toEqual([]);
    expect(emittedWorkspaceIds).toEqual([]);
  });
});

describe("schedule working directories", () => {
  const cases = [
    ["packages/api", resolvePath(REPO_CWD, "packages/api")],
    ["~/notes", join(homedir(), "notes")],
    ["~", homedir()],
    [REPO_CWD, REPO_CWD],
  ];

  async function setup() {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      provider: "opencode",
      cwd: REPO_CWD,
      currentModeId: "build",
      config: { title: "Parent agent", model: "openai/gpt-5.5" },
    });
    spies.agentManager.getAgent.mockReturnValue(caller);
    const stored = createStoredSchedule({
      prompt: "say hello",
      cadence: { type: "every", everyMs: 300000 },
      target: { type: "new-agent", config: { provider: "opencode", cwd: REPO_CWD } },
    });
    let patch: UpdateScheduleInput | undefined;
    const service: Pick<ScheduleService, "createOrReplace" | "inspect" | "update"> = {
      createOrReplace: async (input) => createStoredSchedule(input),
      inspect: async () => stored,
      update: async (input) => {
        patch = input;
        return stored;
      },
    };
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: service as ScheduleService,
      callerAgentId: caller.id,
      logger: createTestLogger(),
    });
    return { server, getPatch: () => patch };
  }

  it.each(cases)("creates a schedule with cwd %s", async (cwd, expected) => {
    const { server } = await setup();
    const response = await registeredTool(server, "create_schedule").handler({
      prompt: "say hello",
      cron: "*/5 * * * *",
      cwd,
    });
    expect(response.structuredContent.target).toMatchObject({ config: { cwd: expected } });
  });

  it.each(cases)("updates a schedule with cwd %s", async (cwd, expected) => {
    const { server, getPatch } = await setup();
    await registeredTool(server, "update_schedule").handler({ id: "schedule-1", cwd });
    expect(getPatch()).toEqual({ id: "schedule-1", newAgentConfig: { cwd: expected } });
  });
});

describe("create_schedule MCP tool", () => {
  const logger = createTestLogger();

  it("requires provider for schedules", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await expect(
      tool.handler({
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Default schedule",
      }),
    ).rejects.toThrow("provider");
    expect(createOrReplace).not.toHaveBeenCalled();
  });

  it("keeps provider forms compatible without materializing default schedule isolation", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await tool.handler({
      prompt: "say hello",
      cron: "*/5 * * * *",
      provider: "codex",
    });
    await tool.handler({
      prompt: "say hello again",
      cron: "*/10 * * * *",
      provider: "codex/gpt-5.4",
    });
    await tool.handler({
      prompt: "say hello in a worktree",
      cron: "*/15 * * * *",
      provider: "codex",
      isolation: "worktree",
    });

    expect(createOrReplace).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: process.cwd(),
          },
        },
      }),
    );
    expect(createOrReplace).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: process.cwd(),
            model: "gpt-5.4",
          },
        },
      }),
    );
    expect(createOrReplace).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        target: {
          type: "new-agent",
          config: {
            provider: "codex",
            cwd: process.cwd(),
            isolation: "worktree",
          },
        },
      }),
    );
  });

  it("inherits the caller provider, model, and features when provider is omitted", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      provider: "opencode",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: {
        title: "Parent agent",
        model: "openai/gpt-5.5",
        providerOptions: { auto_accept: true },
      },
    } as ManagedAgent);
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    const response = await tool.handler({
      prompt: "say hello",
      cron: "*/5 * * * *",
    });

    expect(response.structuredContent.target).toEqual({
      type: "new-agent",
      config: {
        provider: "opencode",
        cwd: REPO_CWD,
        modeId: "build",
        model: "openai/gpt-5.5",
        providerOptions: { auto_accept: true },
      },
    });
  });

  it("passes timezone through cron create_schedule input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn(async (scheduleInput: CreateScheduleInput) =>
      createStoredSchedule(scheduleInput),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await invokeToolWithParsedInput(tool, {
      prompt: "say hello",
      cron: "0 9 * * 1-5",
      timezone: "  America/New_York  ",
      provider: "codex",
    });

    expect(createOrReplace).toHaveBeenCalledWith(
      expect.objectContaining({
        cadence: {
          type: "cron",
          expression: "0 9 * * 1-5",
          timezone: "America/New_York",
        },
      }),
    );
  });

  it("rejects removed create_schedule every input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    const parsed = await tool.inputSchema.safeParseAsync({
      prompt: "say hello",
      every: "10m",
      provider: "codex",
    });
    expect(parsed.success).toBe(false);

    expect(createOrReplace).not.toHaveBeenCalled();
  });

  it("rejects create_schedule without cron", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await expect(
      tool.handler({
        prompt: "say hello",
        provider: "codex",
      }),
    ).rejects.toThrow(/cron/);

    expect(createOrReplace).not.toHaveBeenCalled();
  });

  it.each(["", "   "])("rejects create_schedule blank timezone %#", async (timezone) => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "create_schedule");

    await expect(
      invokeToolWithParsedInput(tool, {
        prompt: "say hello",
        cron: "0 9 * * 1-5",
        timezone,
        provider: "codex",
      }),
    ).rejects.toThrow();

    expect(createOrReplace).not.toHaveBeenCalled();
  });
});

describe("create_heartbeat MCP tool", () => {
  const logger = createTestLogger();

  it("creates a self-targeted cron heartbeat", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue({
      id: "parent-agent",
      provider: "codex",
      cwd: REPO_CWD,
      lifecycle: "idle",
      currentModeId: "build",
      availableModes: [],
      config: { title: "Parent agent" },
    } as ManagedAgent);
    const createOrReplace = vi.fn(async (input: CreateScheduleInput) =>
      createStoredSchedule(input),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });
    const tool = registeredTool(server, "create_heartbeat");

    await invokeToolWithParsedInput(tool, {
      prompt: "check status",
      cron: "*/15 * * * *",
      timezone: "America/New_York",
      name: "status heartbeat",
    });

    expect(createOrReplace).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "check status",
        cadence: {
          type: "cron",
          expression: "*/15 * * * *",
          timezone: "America/New_York",
        },
        target: { type: "agent", agentId: "parent-agent" },
        name: "status heartbeat",
      }),
    );
  });

  it("is omitted outside an agent-scoped session", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const createOrReplace = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { createOrReplace } as unknown as ScheduleService,
      logger,
    });

    expect(lookupTool(server, "create_heartbeat")).toBeUndefined();
    expect(lookupTool(server, "delete_heartbeat")).toBeUndefined();
    expect(createOrReplace).not.toHaveBeenCalled();
  });
});

describe("heartbeat ownership MCP tools", () => {
  const logger = createTestLogger();

  it("deletes the caller's heartbeat", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const heartbeat = createStoredSchedule({
      prompt: "check status",
      cadence: { type: "cron", expression: "*/15 * * * *" },
      target: { type: "agent", agentId: "parent-agent" },
    });
    const inspect = vi.fn(async () => heartbeat);
    const deleteSchedule = vi.fn(async () => undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: {
        inspect,
        delete: deleteSchedule,
      } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });

    await registeredTool(server, "delete_heartbeat").handler({ id: heartbeat.id });

    expect(deleteSchedule).toHaveBeenCalledWith(heartbeat.id);
  });

  it("rejects another agent's heartbeat", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const foreignHeartbeat = createStoredSchedule({
      prompt: "foreign",
      cadence: { type: "cron", expression: "0 * * * *" },
      target: { type: "agent", agentId: "other-agent" },
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: {
        inspect: vi.fn(async () => foreignHeartbeat),
        delete: vi.fn(),
      } as unknown as ScheduleService,
      callerAgentId: "parent-agent",
      logger,
    });

    await expect(
      registeredTool(server, "delete_heartbeat").handler({ id: foreignHeartbeat.id }),
    ).rejects.toThrow("does not belong to caller");
  });
});

describe("update_schedule MCP tool", () => {
  const logger = createTestLogger();

  function makeStoredSchedule(): StoredSchedule {
    return {
      id: "schedule-1",
      name: "test schedule",
      prompt: "say hello",
      cadence: { type: "every", everyMs: 300000 },
      target: { type: "new-agent", config: { provider: "claude", cwd: "/tmp" } },
      status: "active",
      createdAt: "2026-04-11T00:00:00.000Z",
      updatedAt: "2026-04-11T00:00:00.000Z",
      nextRunAt: "2026-04-11T00:05:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    };
  }

  function scheduleServiceWithUpdate(
    update: (input: UpdateScheduleInput) => Promise<StoredSchedule>,
    stored = makeStoredSchedule(),
  ): ScheduleService {
    return {
      update,
      inspect: vi.fn(async () => stored),
    } as unknown as ScheduleService;
  }

  it("calls scheduleService.update with correct input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => ({
      ...stored,
      name: "updated name",
      prompt: "new prompt",
      updatedAt: "2026-04-11T01:00:00.000Z",
    }));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      name: "updated name",
      prompt: "new prompt",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      name: "updated name",
      prompt: "new prompt",
    });
  });

  it("converts every to cadence", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      every: "10m",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence: { type: "cron", expression: "*/10 * * * *" },
    });
  });

  it("passes timezone through cron update_schedule input", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await invokeToolWithParsedInput(tool, {
      id: "schedule-1",
      cron: "0 9 * * 1-5",
      timezone: "Europe/Zurich",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence: {
        type: "cron",
        expression: "0 9 * * 1-5",
        timezone: "Europe/Zurich",
      },
    });
  });

  it("accepts a blank cron field when updating every cadence", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await invokeToolWithParsedInput(tool, {
      id: "schedule-1",
      every: "10m",
      cron: "",
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence: { type: "cron", expression: "*/10 * * * *" },
    });
  });

  it.each([
    {
      label: "whitespace cron field",
      input: { id: "schedule-1", every: "10m", cron: "   " },
      cadence: { type: "cron", expression: "*/10 * * * *" },
    },
    {
      label: "blank every field for cron cadence",
      input: { id: "schedule-1", every: "", cron: "*/10 * * * *" },
      cadence: { type: "cron", expression: "*/10 * * * *" },
    },
    {
      label: "whitespace every field for cron cadence",
      input: { id: "schedule-1", every: "   ", cron: "*/10 * * * *" },
      cadence: { type: "cron", expression: "*/10 * * * *" },
    },
  ])("normalizes update_schedule blank cadence input for $label", async ({ input, cadence }) => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await invokeToolWithParsedInput(tool, input);

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      cadence,
    });
  });

  it("rejects both every and cron", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      tool.handler({
        id: "schedule-1",
        every: "5m",
        cron: "* * * * *",
      }),
    ).rejects.toThrow("Specify at most one of every or cron");
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects update_schedule timezone without cron", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      invokeToolWithParsedInput(tool, {
        id: "schedule-1",
        every: "10m",
        timezone: "Europe/Zurich",
      }),
    ).rejects.toThrow("timezone can only be used with cron");

    expect(update).not.toHaveBeenCalled();
  });

  it.each(["", "   "])("rejects update_schedule blank timezone %#", async (timezone) => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      invokeToolWithParsedInput(tool, {
        id: "schedule-1",
        cron: "0 9 * * 1-5",
        timezone,
      }),
    ).rejects.toThrow();

    expect(update).not.toHaveBeenCalled();
  });

  it("passes new-agent config and expiry updates", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      provider: "codex/gpt-5.4",
      mode: "full-access",
      cwd: REPO_CWD,
      expiresIn: "1h",
    });

    const updateInput = update.mock.calls[0]?.[0];
    expect(updateInput).toMatchObject({
      id: "schedule-1",
      newAgentConfig: {
        provider: "codex",
        model: "gpt-5.4",
        modeId: "full-access",
        cwd: REPO_CWD,
      },
    });
    expect(updateInput?.expiresAt).toEqual(expect.any(String));
  });

  it("clears model, mode, max runs, and expiry", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const stored = makeStoredSchedule();
    const update = vi.fn(async (_input: UpdateScheduleInput) => stored);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update, stored),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await tool.handler({
      id: "schedule-1",
      model: null,
      mode: null,
      maxRuns: null,
      clearExpires: true,
    });

    expect(update).toHaveBeenCalledWith({
      id: "schedule-1",
      maxRuns: null,
      expiresAt: null,
      newAgentConfig: {
        model: null,
        modeId: null,
      },
    });
  });

  it("rejects conflicting model and expiry inputs", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const update = vi.fn();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: scheduleServiceWithUpdate(update),
      logger,
    });
    const tool = registeredTool(server, "update_schedule");

    await expect(
      tool.handler({
        id: "schedule-1",
        provider: "codex/gpt-5.4",
        model: "gpt-5.5",
      }),
    ).rejects.toThrow("Conflicting model values provided");
    await expect(
      tool.handler({
        id: "schedule-1",
        expiresIn: "1h",
        clearExpires: true,
      }),
    ).rejects.toThrow("Specify at most one of expiresIn or clearExpires");
    expect(update).not.toHaveBeenCalled();
  });
});

describe("schedule_logs MCP tool", () => {
  const logger = createTestLogger();

  function makeRun(overrides: Partial<{ id: string; status: string }> = {}) {
    return {
      id: overrides.id ?? "run-1",
      scheduledFor: "2026-04-11T00:00:00.000Z",
      startedAt: "2026-04-11T00:00:01.000Z",
      endedAt: "2026-04-11T00:00:05.000Z",
      status: overrides.status ?? "succeeded",
      agentId: null,
      output: "done",
      error: null,
    };
  }

  it("returns runs for a schedule", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const runs = [makeRun({ id: "run-1" }), makeRun({ id: "run-2", status: "failed" })];
    const logs = vi.fn(async (_id: string) => runs);
    const inspect = vi.fn(async () => ({
      id: "schedule-1",
      target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp" } },
    }));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      scheduleService: { logs, inspect } as unknown as ScheduleService,
      logger,
    });
    const tool = registeredTool(server, "schedule_logs");

    const result = await tool.handler({ id: "schedule-1" });

    expect(logs).toHaveBeenCalledWith("schedule-1");
    expect(result.structuredContent).toEqual({ runs });
  });

  it("throws when schedule service is not configured", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "schedule_logs");

    await expect(tool.handler({ id: "schedule-1" })).rejects.toThrow(
      "Schedule service is not configured",
    );
  });
});

describe("provider listing MCP tool", () => {
  const logger = createTestLogger();

  it("returns providers from the registry, including custom providers", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["claude", "zai"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({
        provider: "claude",
        label: "Claude",
        description: "Test provider",
        modes: [{ id: "default", label: "Default", description: "Built-in mode" }],
      }),
      buildSnapshotEntry({
        provider: "zai" as AgentProvider,
        label: "ZAI",
        description: "Custom Claude profile",
        defaultModeId: "default",
        modes: [{ id: "default", label: "Default", description: "Custom mode" }],
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_providers");
    const response = await tool.handler({});
    const modelVisibleText = String(response.content[0]?.text);

    expect(response.structuredContent).toEqual({
      providers: [
        {
          id: "claude",
          label: "Claude",
          description: "Test provider",
          enabled: true,
          status: "available",
          modes: [{ id: "default", label: "Default", description: "Built-in mode" }],
        },
        {
          id: "zai",
          label: "ZAI",
          status: "available",
          description: "Custom Claude profile",
          enabled: true,
          modes: [{ id: "default", label: "Default", description: "Custom mode" }],
        },
      ],
    });
    expect(modelVisibleText).toContain("providers_count=2");
    expect(modelVisibleText).not.toContain("providers_ids=");
    expect(modelVisibleText).toContain('"providers":[{"id":"claude"');
  });

  it("returns provider modes from the shared snapshot catalog", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({
        provider: "codex",
        label: "Codex",
        modes: [{ id: "dynamic", label: "Dynamic", description: "Runtime mode" }],
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_providers");

    const response = await tool.handler({});

    expect(response.structuredContent.providers).toEqual([
      expect.objectContaining({
        id: "codex",
        modes: [{ id: "dynamic", label: "Dynamic", description: "Runtime mode" }],
      }),
    ]);
  });

  it("returns disabled providers with metadata without checking availability", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listProviders.mockResolvedValue([
      buildSnapshotEntry({
        provider: "codex",
        label: "Codex",
        description: "OpenAI coding agent",
        enabled: false,
        modes: [{ id: "read-only", label: "Read Only", description: "No edits" }],
      }),
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_providers");
    const response = await tool.handler({});

    expect(response.structuredContent).toEqual({
      providers: [
        {
          id: "codex",
          label: "Codex",
          description: "OpenAI coding agent",
          enabled: false,
          status: "unavailable",
          modes: [],
        },
      ],
    });
  });
});

function daemonConfigStoreStub(agentProfiles?: AgentProfile[]): Pick<DaemonConfigStore, "get"> {
  const config = MutableDaemonConfigSchema.parse({
    relay: { enabled: true },
    mcp: { injectIntoAgents: true },
    ...(agentProfiles !== undefined ? { agentProfiles } : {}),
  });
  return { get: () => config };
}

describe("agent profile listing MCP tool", () => {
  const logger = createTestLogger();

  it("joins shared usage to matching profiles and leaves unmatched profiles intact", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const profiles: AgentProfile[] = [
      { id: "one", name: "One", provider: "claude", model: "a" },
      { id: "two", name: "Two", provider: "claude", model: "b" },
      { id: "mock", name: "Mock", provider: "mock" },
    ];
    const report = {
      id: "claude:account",
      status: "ready" as const,
      stale: false,
      entry: {
        id: "claude:account",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: {},
        fetchedAt: "now",
        report: {
          status: "available" as const,
          windows: [{ id: "weekly", label: "Weekly", usedPct: 100 }],
        },
      },
    };
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: daemonConfigStoreStub(profiles),
      logger,
      resolveTargetUsageReports: async () => [[report], [report], []],
    });
    const response = await registeredTool(server, "list_profiles").handler({});
    expect(response.structuredContent).toEqual({
      usage: {
        "claude:account": {
          sourceId: "claude",
          sourceLabel: "Claude",
          status: "available",
          fetchedAt: "now",
          stale: false,
          windows: [{ id: "weekly", label: "Weekly", usedPct: 100 }],
        },
      },
      profiles: [
        { ...profiles[0], usageReportIds: ["claude:account"] },
        { ...profiles[1], usageReportIds: ["claude:account"] },
        profiles[2],
      ],
    });
  });

  it("returns configured profiles, including systemPrompt and notes", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const profiles: AgentProfile[] = [
      {
        id: "ui-profile",
        name: "UI work",
        provider: "claude",
        model: "claude-test-model",
        modeId: "bypassPermissions",
        thinkingOptionId: "high",
        options: { fast_mode: true },
        systemPrompt: "Focus on layout, accessibility, and design tokens.",
        notes: "Use for UI work: components, layout, design tokens. Not for backend.",
        peerSubrole: "engineer",
      },
    ];
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: daemonConfigStoreStub(profiles),
      logger,
    });
    const tool = registeredTool(server, "list_profiles");

    expect(tool.description).toContain("create_agent.launchProfileId");
    expect(tool.description).toContain("peerSubrole");
    expect(tool.description).toContain("defaultSubrole");
    expect(tool.description).toContain("routing guidance only");

    const response = await tool.handler({});

    // The config store holds profiles with `options` only; the tool reports them as stored.
    expect(response.structuredContent).toEqual({
      profiles: [
        {
          id: "ui-profile",
          name: "UI work",
          provider: "claude",
          model: "claude-test-model",
          modeId: "bypassPermissions",
          thinkingOptionId: "high",
          options: { fast_mode: true },
          systemPrompt: "Focus on layout, accessibility, and design tokens.",
          notes: "Use for UI work: components, layout, design tokens. Not for backend.",
          peerSubrole: "engineer",
        },
      ],
    });
  });

  it("forwards settings.systemPrompt from create_agent into the created agent config", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.createAgent.mockResolvedValue({
      id: "ui-worker-agent",
      provider: "opencode",
      cwd: process.cwd(),
      workspaceId: "ws-system-prompt",
      lifecycle: "idle",
      currentModeId: null,
      availableModes: [],
      config: { title: "UI worker", systemPrompt: "Focus on layout and tokens." },
    } as ManagedAgent);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      ensureWorkspaceForCreate: async () => "ws-system-prompt",
      logger,
    });
    const tool = registeredTool(server, "create_agent");

    await tool.handler({
      title: "UI worker",
      provider: "opencode/test-model",
      initialPrompt: "Polish the profile form",
      settings: {
        systemPrompt: "  Focus on layout and tokens.  ",
      },
    });

    expect(spies.agentManager.createAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "opencode",
        model: "test-model",
        systemPrompt: "Focus on layout and tokens.",
      }),
      undefined,
      expect.any(Object),
    );
  });

  it("returns only Human-approved Peer profiles to a role-bound Lead", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      cwd: REPO_CWD,
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    mockStoredAgentRecords(spies.agentStorage.get, [
      createActiveStoredRecord({
        id: caller.id,
        cwd: caller.cwd,
        workspaceId: caller.workspaceId,
        roleBinding: caller.roleBinding,
      }),
    ]);
    const scout: AgentProfile = {
      id: "peer-scout",
      name: "Peer Scout",
      provider: "codex",
      model: "gpt-5.6-luna",
      notes: "Use for bounded reconnaissance.",
      peerSubrole: "scout",
    };
    const reviewer: AgentProfile = {
      id: "peer-reviewer",
      name: "Peer Reviewer",
      provider: "codex",
      model: "gpt-5.4",
      peerSubrole: "reviewer",
    };
    const architect: AgentProfile = {
      id: "peer-architect-claude",
      name: "Peer Architect — Claude",
      provider: "claude",
      model: "claude-opus-4-1",
      peerSubrole: "architect",
    };
    const engineer: AgentProfile = {
      id: "peer-engineer-cursor",
      name: "Peer Engineer — Cursor",
      provider: "cursor",
      model: "composer-1.5",
      peerSubrole: "engineer",
    };
    const config = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: true },
      peerDelegation: {
        enabled: true,
        allowedModels: [{ provider: "codex", model: "gpt-5.6-luna" }],
        runMode: "unattended",
      },
      peerDelegationProfileIds: [scout.id, architect.id, reviewer.id, engineer.id],
      peerDelegationProviderPriority: ["claude", "codex", "cursor"],
      peerDelegationDefaultSubrole: "engineer",
      agentProfiles: [scout, reviewer, architect, engineer],
    });
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: { get: () => config },
      callerAgentId: caller.id,
      logger,
    });

    const response = await registeredTool(server, "list_profiles").handler({});

    expect(response.structuredContent).toEqual({
      defaultSubrole: "engineer",
      providerPriority: ["claude", "codex", "cursor"],
      profiles: [architect, scout, reviewer, engineer],
    });
  });

  it("returns an empty array when no profiles are configured", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      daemonConfigStore: daemonConfigStoreStub(),
      logger,
    });
    const tool = registeredTool(server, "list_profiles");

    const response = await tool.handler({});

    expect(response.structuredContent).toEqual({ profiles: [] });
  });

  it("returns an empty array when no daemon config store is provided", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "list_profiles");

    const response = await tool.handler({});

    expect(response.structuredContent).toEqual({ profiles: [] });
  });
});

describe("provider MCP tools", () => {
  const logger = createTestLogger();

  it("does not register the replaced feature-specific provider discovery MCP tool", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });

    expect(lookupTool(server, "list_provider_features")).toBeUndefined();
  });

  it("inspects provider features for a draft agent configuration", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.listDraftControls.mockResolvedValue({
      controls: [{ type: "toggle", key: "fast_mode", label: "Fast mode" }],
      options: { fast_mode: true },
    });
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    const codexEntry = buildSnapshotEntry({
      provider: "codex",
      label: "Codex",
      description: "OpenAI coding agent",
      modes: [{ id: "full-access", label: "Full Access", description: "Can edit files" }],
    });
    provStub.listProviders.mockResolvedValue([codexEntry]);
    provStub.getProvider.mockResolvedValue(codexEntry);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "inspect_provider");
    const input = {
      provider: "codex/gpt-5.4",
      cwd: "~/repo",
      settings: {
        modeId: "full-access",
        thinkingOptionId: "high",
        features: { fast_mode: true },
      },
    };

    const parsed = await tool.inputSchema.safeParseAsync(input);
    expect(parsed.success).toBe(true);

    const response = await tool.handler(input);

    expect(spies.agentManager.listDraftControls).toHaveBeenCalledWith({
      provider: "codex",
      cwd: expect.stringContaining("repo"),
      modeId: "full-access",
      model: "gpt-5.4",
      thinkingOptionId: "high",
      providerOptions: { fast_mode: true },
    });
    expect(response.structuredContent).toEqual({
      provider: "codex",
      label: "Codex",
      description: "OpenAI coding agent",
      enabled: true,
      status: "available",
      modes: [{ id: "full-access", label: "Full Access", description: "Can edit files" }],
      selectedModel: "gpt-5.4",
      features: [
        {
          type: "toggle",
          id: "fast_mode",
          label: "Fast mode",
          value: true,
        },
      ],
    });
  });

  it("offers a Lead only plugin Peer routes whose provider declares the role launch hook", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const caller = createManagedAgent({
      id: "lead-agent",
      workspaceId: "wks_lead",
      roleBinding: createTestRoleBinding("lead"),
    });
    spies.agentManager.getAgent.mockImplementation((agentId: string) =>
      agentId === caller.id ? caller : null,
    );
    const pluginRoleSupport = {
      status: "supported",
      injectionMethod: "plugin-role-launch-hook",
      roleIds: ["peer"],
    } as const;
    spies.agentManager.getProviderRoleBindingSupport.mockImplementation((provider: string) =>
      provider === "plugin-declared" ? pluginRoleSupport : undefined,
    );
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["plugin-declared", "plugin-plain"]);
    provStub.listModels.mockImplementation(async ({ provider }) => [
      { provider, id: "free-model", label: "Free model" },
    ]);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      daemonConfigStore: {
        get: () =>
          MutableDaemonConfigSchema.parse({
            mcp: { injectIntoAgents: true },
            peerDelegation: {
              enabled: true,
              runMode: "unattended",
              allowedModels: [
                { provider: "plugin-declared", model: "free-model" },
                { provider: "plugin-plain", model: "free-model" },
              ],
            },
          }),
      },
      callerAgentId: caller.id,
      logger,
    });
    const tool = registeredTool(server, "list_models");

    const declared = await tool.handler({ provider: "plugin-declared" });
    const plain = await tool.handler({ provider: "plugin-plain" });

    expect(declared.structuredContent.models.map((model: { id: string }) => model.id)).toEqual([
      "free-model",
    ]);
    expect(plain.structuredContent.models).toEqual([]);
  });

  it("rejects disabled providers without fetching models", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.listModels.mockRejectedValue(new Error("Provider 'codex' is disabled"));
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "list_models");

    await expect(tool.handler({ provider: "codex" })).rejects.toThrow(
      "Provider 'codex' is disabled",
    );
  });

  it("inspect_provider rejects disabled providers without fetching models", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const provStub = createProviderSnapshotManagerStub();
    provStub.listRegisteredProviderIds.mockReturnValue(["codex"]);
    provStub.getProvider.mockResolvedValue(
      buildSnapshotEntry({ provider: "codex", label: "Codex", enabled: false }),
    );
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: provStub.manager,
      logger,
    });
    const tool = registeredTool(server, "inspect_provider");

    await expect(tool.handler({ provider: "codex", cwd: "~/repo" })).rejects.toThrow(
      "Provider 'codex' is disabled",
    );
  });
});

describe("speak MCP tool", () => {
  const logger = createTestLogger();

  it("invokes registered speak handler for caller agent", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const speak = vi.fn().mockResolvedValue(undefined);
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "voice-agent-1",
      enableVoiceTools: true,
      resolveSpeakHandler: () => speak,
      logger,
    });
    const tool = registeredTool(server, "speak");
    expect(tool).toBeDefined();

    await tool.handler({ text: "Hello from voice agent." });
    expect(speak).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Hello from voice agent.",
        callerAgentId: "voice-agent-1",
      }),
    );
  });

  it("keeps a client with a 60 s tool timeout waiting while playback blocks the call", async () => {
    vi.useFakeTimers();
    try {
      const { agentManager, agentStorage } = createTestDeps();
      let finishPlayback!: () => void;
      const playback = new Promise<void>((resolve) => {
        finishPlayback = resolve;
      });
      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createOpenCodeManager().manager,
        callerAgentId: "voice-agent-long",
        enableVoiceTools: true,
        resolveSpeakHandler: () => () => playback,
        logger,
      });
      const client = await connectInMemoryMcpClient(server);

      const outcome = client
        .callTool(
          { name: "speak", arguments: { text: "A long reply." } },
          {
            timeout: 60_000,
            resetTimeoutOnProgress: true,
            onprogress: () => {},
          },
        )
        .then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );

      await vi.advanceTimersByTimeAsync(150_000);
      finishPlayback();
      await vi.advanceTimersByTimeAsync(0);

      const settled = await outcome;
      expect(settled).toEqual({
        result: expect.objectContaining({ structuredContent: { ok: true } }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when no speak handler exists", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "voice-agent-2",
      enableVoiceTools: true,
      resolveSpeakHandler: () => null,
      logger,
    });
    const tool = registeredTool(server, "speak");
    await expect(tool.handler({ text: "Hello." })).rejects.toThrow(
      "No speak handler registered for your session",
    );
  });

  it("does not register speak tool unless voice tools are enabled", async () => {
    const { agentManager, agentStorage } = createTestDeps();
    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "agent-no-voice",
      logger,
    });
    const tool = lookupTool(server, "speak");
    expect(tool).toBeUndefined();
  });
});

describe("agent snapshot MCP serialization", () => {
  const logger = createTestLogger();

  it("records exact authoritative Paseo MCP receipts for Cursor callers", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({ id: "cursor-caller", provider: "cursor" }),
    );
    spies.agentManager.listAgents.mockReturnValue([]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "cursor-caller",
      logger,
    });
    const response = await registeredTool(server, "list_agents").handler({ cwd: REPO_CWD });

    expect(response.structuredContent).toEqual({ agents: [], totalCount: 0, hasMore: false });
    expect(spies.agentManager.appendTimelineItem).toHaveBeenCalledTimes(2);
    const [runningAgentId, running] = spies.agentManager.appendTimelineItem.mock.calls[0]!;
    const [completedAgentId, completed] = spies.agentManager.appendTimelineItem.mock.calls[1]!;
    expect(runningAgentId).toBe("cursor-caller");
    expect(completedAgentId).toBe("cursor-caller");
    expect(running).toMatchObject({
      type: "tool_call",
      name: "mcp__paseo__list_agents",
      status: "running",
      detail: { type: "unknown", input: { cwd: REPO_CWD }, output: null },
      metadata: {
        source: "paseo-mcp-server",
        authoritativeToolName: "list_agents",
      },
    });
    expect(completed).toMatchObject({
      type: "tool_call",
      callId: running.callId,
      name: "mcp__paseo__list_agents",
      status: "completed",
      detail: {
        type: "unknown",
        input: { cwd: REPO_CWD },
        output: { agents: [], totalCount: 0, hasMore: false },
      },
    });
  });

  it("does not duplicate native provider MCP receipts", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({ id: "claude-caller", provider: "claude" }),
    );
    spies.agentManager.listAgents.mockReturnValue([]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      callerAgentId: "claude-caller",
      logger,
    });
    await registeredTool(server, "list_agents").handler({});

    expect(spies.agentManager.appendTimelineItem).not.toHaveBeenCalled();
  });

  it("returns compact list items from list_agents and strips internal UI labels", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentStorage.get.mockResolvedValue({ title: "Compact Agent" });
    spies.agentManager.listAgents = vi.fn().mockReturnValue([
      createManagedAgent({
        id: "agent-compact",
        provider: "codex",
        cwd: REPO_CWD,
        workspaceId: "wks_compact",
        config: { title: "Compact Agent", model: "gpt-5.4", thinkingOptionId: "high" },
        runtimeInfo: { provider: "codex", sessionId: "session-123", model: "gpt-5.4" },
        labels: {
          role: "researcher",
          "paseo.open-agent-tab.client-1": "true",
        },
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "list_agents");
    const response = await invokeToolWithParsedInput(tool, {});
    const structured = z
      .object({
        agents: z.array(z.record(z.string(), z.unknown())),
        totalCount: z.number(),
        hasMore: z.boolean(),
      })
      .parse(response.structuredContent);

    expect(structured).toEqual({
      agents: [
        {
          agentId: "agent-compact",
          title: "Compact Agent",
          provider: "codex/gpt-5.4",
          workspaceId: "wks_compact",
          status: "idle",
          cwd: REPO_CWD,
          updatedAt: expect.any(String),
          labels: { role: "researcher" },
        },
      ],
      totalCount: 1,
      hasMore: false,
    });
    expect(structured.agents[0]).not.toHaveProperty("requiresAttention");
    expect(structured.agents[0]).not.toHaveProperty("attentionReason");
    expect(structured.agents[0]).not.toHaveProperty("background");
    expect(structured.agents[0]).not.toHaveProperty("archivedAt");
    expect(structured.agents[0]).not.toHaveProperty("features");
    expect(structured.agents[0]).not.toHaveProperty("availableModes");
    expect(structured.agents[0]).not.toHaveProperty("capabilities");
    expect(structured.agents[0]).not.toHaveProperty("runtimeInfo");
    expect(structured.agents[0]).not.toHaveProperty("persistence");
    expect(structured.agents[0]).not.toHaveProperty("pendingPermissions");
  });

  it.each(["loaded", "stored"])(
    "reports background work for a %s agent from get_agent_status",
    async (source) => {
      const { agentManager, agentStorage, spies } = createTestDeps();
      const agent = createManagedAgent({ id: "agent-with-shell", cwd: REPO_CWD });
      if (source === "stored") {
        const record = createStoredRecord({
          id: agent.id,
          cwd: agent.cwd,
          archivedAt: null,
          lastStatus: "idle",
          updatedAt: new Date().toISOString(),
        });
        spies.agentStorage.get.mockResolvedValue(record);
        spies.agentStorage.listActive.mockResolvedValue([record]);
      } else {
        spies.agentManager.getAgent.mockReturnValue(agent);
        spies.agentManager.listAgents.mockReturnValue([agent]);
      }
      spies.agentManager.getAgentBackgroundWorkSummary.mockReturnValue({ count: 1 });
      spies.agentManager.getAgentWaitingOn.mockReturnValue(3);

      const server = await createAgentMcpServer({
        agentManager,
        agentStorage,
        providerSnapshotManager: createClaudeOnlyManager(),
        logger,
      });
      const status = await registeredTool(server, "get_agent_status").handler({
        agentId: "agent-with-shell",
      });
      const list = await invokeToolWithParsedInput(registeredTool(server, "list_agents"), {});

      expect(status.structuredContent).toEqual({
        status: "idle",
        snapshot: expect.objectContaining({
          status: "idle",
          backgroundWork: { count: 1 },
          waitingOn: 3,
        }),
      });
      expect(list.structuredContent).toEqual({
        agents: [
          expect.objectContaining({ agentId: "agent-with-shell", status: "idle", waitingOn: 3 }),
        ],
        totalCount: 1,
        hasMore: false,
      });
      expect(spies.agentManager.getAgentBackgroundWorkSummary).toHaveBeenCalledWith(
        "agent-with-shell",
      );
    },
  );

  it("returns archived agent snapshots from storage for get_agent_status", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const record = createStoredRecord({
      id: "archived-agent",
      archivedAt: "2026-04-12T00:00:00.000Z",
    });
    spies.agentManager.getAgent.mockReturnValue(null);
    spies.agentStorage.get.mockResolvedValue(record);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_status");
    const response = await tool.handler({ agentId: "archived-agent" });

    expect(response.structuredContent).toEqual({
      status: "closed",
      snapshot: expect.objectContaining({
        id: "archived-agent",
        archivedAt: "2026-04-12T00:00:00.000Z",
        title: "Stored agent",
        status: "closed",
      }),
    });
    expect(spies.agentStorage.get).toHaveBeenCalledWith("archived-agent");
  });

  it("returns full-detail snapshots from get_agent_status", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentStorage.get.mockResolvedValue({ title: "Full detail agent" });
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "full-detail-agent",
        provider: "codex",
        cwd: "/tmp/full-detail",
        config: { model: "gpt-5.4", thinkingOptionId: "high" },
        runtimeInfo: {
          provider: "codex",
          sessionId: "session-full",
          model: "gpt-5.4",
          thinkingOptionId: "xhigh",
          modeId: "auto",
        },
        currentModeId: "auto",
        availableModes: [
          {
            id: "auto",
            label: "Auto",
            description: "Default coding mode",
          },
        ],
        controls: [{ type: "toggle", key: "web-search", label: "Web search" }],
        effectiveOptions: { "web-search": true },
        pendingPermissions: new Map(),
        persistence: {
          provider: "codex",
          sessionId: "session-full",
        },
        capabilities: {
          supportsStreaming: false,
          supportsSessionPersistence: false,
          supportsSessionListing: true,
          supportsDynamicModes: false,
          supportsMcpServers: true,
          supportsReasoningStream: false,
          supportsToolInvocations: true,
          supportsNewProviderCapability: true,
        },
      }),
    );

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "get_agent_status");
    const response = await tool.handler({ agentId: "full-detail-agent" });
    const snapshot = z.record(z.string(), z.unknown()).parse(response.structuredContent.snapshot);

    const parsed = AgentSnapshotPayloadSchema.safeParse(snapshot);
    if (!parsed.success) {
      throw new Error(
        `get_agent_status response failed AgentSnapshotPayloadSchema: ${JSON.stringify(parsed.error.issues, null, 2)}`,
      );
    }
    expect(response.structuredContent.status).toBe("idle");
    expect(snapshot).toEqual(
      expect.objectContaining({
        id: "full-detail-agent",
        title: "Full detail agent",
        provider: "codex",
        model: "gpt-5.4",
        thinkingOptionId: "high",
        effectiveThinkingOptionId: "xhigh",
        currentModeId: "auto",
        runtimeInfo: {
          provider: "codex",
          sessionId: "session-full",
          model: "gpt-5.4",
          thinkingOptionId: "xhigh",
          modeId: "auto",
        },
        persistence: {
          provider: "codex",
          sessionId: "session-full",
        },
      }),
    );
    expect(snapshot.capabilities).toEqual(
      expect.objectContaining({
        supportsMcpServers: true,
        supportsToolInvocations: true,
      }),
    );
    expect(snapshot.availableModes).toEqual([
      {
        id: "auto",
        label: "Auto",
        description: "Default coding mode",
      },
    ]);
    expect(snapshot.features).toEqual([
      {
        type: "toggle",
        id: "web-search",
        label: "Web search",
        value: true,
      },
    ]);
    expect(snapshot.pendingPermissions).toEqual([]);
  });

  it("returns a live internal agent from get_agent_status by exact id", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({
        id: "internal-loop-worker",
        internal: true,
        workspaceId: "workspace-loop",
      }),
    );

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_status");
    const response = await tool.handler({ agentId: "internal-loop-worker" });

    expect(response.structuredContent).toEqual({
      status: "idle",
      snapshot: expect.objectContaining({
        id: "internal-loop-worker",
        workspaceId: "workspace-loop",
      }),
    });
    expect(spies.agentManager.getAgent).toHaveBeenCalledWith("internal-loop-worker");
  });

  it("does not expose internal stored agents from get_agent_status", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.getAgent.mockReturnValue(null);
    spies.agentStorage.get.mockResolvedValue(
      createStoredRecord({
        id: "internal-agent",
        internal: true,
      }),
    );

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_status");

    await expect(tool.handler({ agentId: "internal-agent" })).rejects.toThrow(
      "Agent internal-agent not found",
    );
  });

  it("searches across all workspaces when cwd is omitted on agent-scoped list_agents and filters by workspaceId", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = new Date().toISOString();
    spies.agentStorage.get.mockImplementation(async (id: string) => {
      if (id === "in-cwd") return { title: "Local Worker" };
      if (id === "other-cwd") return { title: "Relay Lead" };
      return null;
    });
    spies.agentManager.getAgent.mockReturnValue(
      createManagedAgent({ id: "caller-agent", cwd: "/tmp/workspace", workspaceId: "wks_caller" }),
    );
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({
        id: "in-cwd",
        cwd: "/tmp/workspace",
        workspaceId: "wks_caller",
        config: { title: "Local Worker" },
      }),
      createManagedAgent({
        id: "other-cwd",
        cwd: "/tmp/other",
        workspaceId: "wks_other",
        config: { title: "Relay Lead" },
      }),
    ]);
    spies.agentStorage.listActive.mockResolvedValue([
      createStoredRecord({
        id: "stored-in-cwd",
        cwd: "/tmp/workspace",
        workspaceId: "wks_caller",
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: null,
      }),
      createStoredRecord({
        id: "archived-in-cwd",
        cwd: "/tmp/workspace",
        workspaceId: "wks_caller",
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: now,
      }),
      createStoredRecord({ id: "internal-agent", archivedAt: null, internal: true }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
      callerAgentId: "caller-agent",
    });
    const tool = registeredTool(server, "list_agents");
    const allActive = await invokeToolWithParsedInput(tool, {});
    const allIds = agentsOf(allActive).map((agent) => agent.agentId);
    expect(new Set(allIds)).toEqual(new Set(["in-cwd", "other-cwd", "stored-in-cwd"]));

    const byQuery = await invokeToolWithParsedInput(tool, { query: "Relay Lead" });
    expect(agentsOf(byQuery)).toEqual([
      expect.objectContaining({
        agentId: "other-cwd",
        title: "Relay Lead",
        workspaceId: "wks_other",
      }),
    ]);

    const byWorkspace = await invokeToolWithParsedInput(tool, { workspaceId: "wks_other" });
    expect(agentsOf(byWorkspace).map((agent) => agent.agentId)).toEqual(["other-cwd"]);
  });

  it("allows explicit cwd, status, labels, archive, query, and limit filters without sinceHours", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = Date.now();
    const recent = new Date(now - 60 * 60 * 1000).toISOString();
    const old = new Date(now - 72 * 60 * 60 * 1000).toISOString();
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({
        id: "running-target",
        cwd: TARGET_CWD,
        lifecycle: "running",
        labels: { role: "lead" },
        updatedAt: new Date(recent),
      }),
      createManagedAgent({
        id: "idle-target",
        cwd: TARGET_CWD,
        lifecycle: "idle",
        labels: { role: "worker" },
        updatedAt: new Date(recent),
      }),
      createManagedAgent({
        id: "old-running-target",
        cwd: TARGET_CWD,
        lifecycle: "running",
        labels: { role: "lead" },
        createdAt: new Date(old),
        updatedAt: new Date(old),
      }),
    ]);
    spies.agentStorage.listActive.mockResolvedValue([
      createStoredRecord({
        id: "recent-archived",
        cwd: TARGET_CWD,
        labels: { role: "lead" },
        archivedAt: recent,
        updatedAt: recent,
      }),
      createStoredRecord({
        id: "old-archived",
        cwd: TARGET_CWD,
        labels: { role: "lead" },
        archivedAt: old,
        updatedAt: old,
      }),
      createStoredRecord({
        id: "recent-other-cwd",
        cwd: resolvePath("/tmp/other"),
        labels: { role: "lead" },
        archivedAt: recent,
        updatedAt: recent,
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    expect(tool.inputSchema.shape).not.toHaveProperty("sinceHours");

    const response = await invokeToolWithParsedInput(tool, {
      cwd: TARGET_CWD,
      includeArchived: true,
      statuses: ["running", "closed"],
      labels: { role: "lead" },
      limit: 4,
    });

    expect(response.structuredContent).toMatchObject({
      totalCount: 4,
      hasMore: false,
    });
    expect(agentsOf(response).map((agent) => agent.agentId)).toEqual([
      "running-target",
      "old-running-target",
      "recent-archived",
      "old-archived",
    ]);
  });

  it("bounds unfiltered list_agents to 20 items with totalCount and hasMore", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = Date.now();
    const archivedRecords = Array.from({ length: 25 }, (_, index) =>
      createStoredRecord({
        id: `recent-archived-${index.toString().padStart(2, "0")}`,
        archivedAt: new Date(now - index * 60 * 1000).toISOString(),
        updatedAt: new Date(now - index * 60 * 1000).toISOString(),
      }),
    );
    spies.agentStorage.listActive.mockResolvedValue(archivedRecords);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    const response = await invokeToolWithParsedInput(tool, { includeArchived: true });
    const agentIds = agentsOf(response).map((agent) => agent.agentId);

    expect(response.structuredContent).toMatchObject({
      totalCount: 25,
      hasMore: true,
    });
    expect(agentIds).toHaveLength(20);
    expect(agentIds).toEqual(
      Array.from(
        { length: 20 },
        (_, index) => `recent-archived-${index.toString().padStart(2, "0")}`,
      ),
    );
  });

  it("returns compact list items for stored archived agents", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = new Date().toISOString();
    spies.agentStorage.listActive.mockResolvedValue([
      createStoredRecord({
        id: "stored-archived-compact",
        cwd: REPO_CWD,
        workspaceId: "wks_archived",
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: now,
        labels: {
          "paseo.open-agent-tab.client-1": "true",
        },
        features: [
          {
            type: "toggle",
            id: "danger-zone",
            label: "Danger zone",
            value: false,
          },
        ],
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    const response = await invokeToolWithParsedInput(tool, {
      cwd: REPO_CWD,
      includeArchived: true,
    });
    const item = agentsOf(response)[0];

    expect(item).toEqual({
      agentId: "stored-archived-compact",
      title: "Stored agent",
      provider: "claude/claude-sonnet-4-20250514",
      workspaceId: "wks_archived",
      status: "closed",
      cwd: REPO_CWD,
      updatedAt: now,
      archivedAt: now,
    });
    expect(item).not.toHaveProperty("labels");
    expect(item).not.toHaveProperty("requiresAttention");
    expect(item).not.toHaveProperty("attentionReason");
    expect(item).not.toHaveProperty("background");
    expect(item).not.toHaveProperty("features");
    expect(item).not.toHaveProperty("availableModes");
    expect(item).not.toHaveProperty("capabilities");
    expect(item).not.toHaveProperty("runtimeInfo");
    expect(item).not.toHaveProperty("persistence");
    expect(item).not.toHaveProperty("pendingPermissions");
  });

  it("sorts list_agents by attention, status priority, then activity without query and by match class then recency with query", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = Date.now();
    const titles: Record<string, string> = {
      "idle-recent": "unrelayed",
      "running-older": "relay worker",
      "closed-newest": "rxexlxaxy",
      "initializing-middle": "other",
      "idle-attention-oldest": "relay attention",
      "error-recent": "other error",
    };
    spies.agentStorage.get.mockImplementation(async (id: string) =>
      titles[id] ? { title: titles[id] } : null,
    );
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({
        id: "idle-recent",
        lifecycle: "idle",
        config: { title: "unrelayed" },
        createdAt: new Date(now),
        updatedAt: new Date(now),
      }),
      createManagedAgent({
        id: "running-older",
        lifecycle: "running",
        config: { title: "relay worker" },
        createdAt: new Date(now - 60 * 60 * 1000),
        updatedAt: new Date(now - 60 * 60 * 1000),
      }),
      createManagedAgent({
        id: "closed-newest",
        lifecycle: "closed",
        config: { title: "rxexlxaxy" },
        createdAt: new Date(now + 60 * 1000),
        updatedAt: new Date(now + 60 * 1000),
      }),
      createManagedAgent({
        id: "initializing-middle",
        lifecycle: "initializing",
        config: { title: "other" },
        createdAt: new Date(now - 30 * 60 * 1000),
        updatedAt: new Date(now - 30 * 60 * 1000),
      }),
      createManagedAgent({
        id: "idle-attention-oldest",
        lifecycle: "idle",
        config: { title: "relay attention" },
        createdAt: new Date(now - 2 * 60 * 60 * 1000),
        updatedAt: new Date(now - 2 * 60 * 60 * 1000),
        attention: {
          requiresAttention: true,
          attentionReason: "permission",
          attentionTimestamp: new Date(now - 2 * 60 * 60 * 1000),
        },
      }),
      createManagedAgent({
        id: "error-recent",
        lifecycle: "error",
        config: { title: "other error" },
        createdAt: new Date(now),
        updatedAt: new Date(now),
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      providerSnapshotManager: createOpenCodeManager().manager,
      logger,
    });
    const tool = registeredTool(server, "list_agents");
    const response = await invokeToolWithParsedInput(tool, {});

    expect(agentsOf(response).map((agent) => agent.agentId)).toEqual([
      "idle-attention-oldest",
      "running-older",
      "initializing-middle",
      "idle-recent",
      "error-recent",
      "closed-newest",
    ]);

    const queried = await invokeToolWithParsedInput(tool, { query: "relay" });
    expect(agentsOf(queried).map((agent) => agent.agentId)).toEqual([
      "running-older",
      "idle-attention-oldest",
      "idle-recent",
      "closed-newest",
    ]);
  });

  it("emits list_agents payloads with compact discovery fields", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const now = new Date().toISOString();
    spies.agentManager.listAgents.mockReturnValue([createManagedAgent()]);
    spies.agentStorage.listActive.mockResolvedValue([
      createStoredRecord({
        id: "stored-non-archived",
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: null,
      }),
      createStoredRecord({ id: "stored-archived", archivedAt: now }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_agents");
    const response = await invokeToolWithParsedInput(tool, { includeArchived: true });

    const CompactSchema = z.object({
      agents: z.array(
        z.object({
          agentId: z.string(),
          title: z.string(),
          status: z.string(),
          provider: z.string(),
          workspaceId: z.string().optional(),
          cwd: z.string(),
          updatedAt: z.string(),
          requiresAttention: z.literal(true).optional(),
          attentionReason: z.string().optional(),
          background: z.literal(true).optional(),
          archivedAt: z.string().optional(),
          labels: z.record(z.string(), z.string()).optional(),
        }),
      ),
      totalCount: z.number(),
      hasMore: z.boolean(),
    });
    CompactSchema.parse(response.structuredContent);
  });

  it("emits list_pending_permissions payloads that satisfy the permission schema", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    spies.agentManager.listAgents.mockReturnValue([
      createManagedAgent({
        id: "agent-with-permission",
        provider: "codex",
        pendingPermissions: new Map([
          [
            "perm-minimal",
            {
              id: "perm-minimal",
              provider: "codex",
              name: "request_user_input",
              kind: "question",
              title: "Need input",
              input: { prompt: "Pick one" },
              detail: undefined,
              metadata: { source: "test" },
            },
          ],
        ]),
      }),
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "list_pending_permissions");
    const response = await tool.handler({});

    const permissions = z
      .array(
        z.object({
          agentId: z.string(),
          status: z.string(),
          request: AgentPermissionRequestPayloadSchema,
        }),
      )
      .parse(response.structuredContent.permissions);
    expect(permissions).toEqual([
      {
        agentId: "agent-with-permission",
        status: "idle",
        request: {
          id: "perm-minimal",
          provider: "codex",
          name: "request_user_input",
          kind: "question",
          title: "Need input",
          input: { prompt: "Pick one" },
          metadata: { source: "test" },
        },
      },
    ]);
  });

  it("loads archived agents before reading get_agent_activity", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const record = createStoredRecord({ id: "archived-activity-agent" });
    const snapshot = {
      id: "archived-activity-agent",
      currentModeId: "default",
    } as ManagedAgent;
    let resumed = false;
    spies.agentManager.getAgent.mockImplementation(() => (resumed ? snapshot : null));
    spies.agentStorage.get.mockResolvedValue(record);
    spies.agentManager.resumeAgentFromPersistence.mockImplementation(async () => {
      resumed = true;
      return snapshot;
    });
    spies.agentManager.getTimeline.mockReturnValue([
      {
        kind: "status",
        timestamp: "2026-04-11T00:00:00.000Z",
        text: "Agent resumed",
      },
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_activity");
    const response = await tool.handler({ agentId: "archived-activity-agent" });

    expect(response.structuredContent).toEqual(
      expect.objectContaining({
        agentId: "archived-activity-agent",
        updateCount: 1,
        currentModeId: "default",
      }),
    );
    expect(spies.agentManager.resumeAgentFromPersistence).toHaveBeenCalled();
  });

  it("reads get_agent_activity from stored history without resuming the provider", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const record = createStoredRecord({ id: "stored-activity-agent", lastModeId: "plan" });
    spies.agentManager.getAgent.mockReturnValue(null);
    spies.agentStorage.get.mockResolvedValue(record);
    spies.agentManager.hasStoredHistory.mockResolvedValue(true);
    spies.agentManager.getTimeline.mockReturnValue([
      { type: "assistant_message", text: "Stored reply" },
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger,
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_activity");
    const response = await tool.handler({ agentId: "stored-activity-agent" });

    expect(response.structuredContent).toEqual(
      expect.objectContaining({
        agentId: "stored-activity-agent",
        updateCount: 1,
        currentModeId: "plan",
      }),
    );
    expect(spies.agentManager.resumeAgentFromPersistence).not.toHaveBeenCalled();
  });

  it("get_agent_activity limit counts projected messages, not raw deltas", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const snapshot = createManagedAgent({ id: "live-activity-agent", currentModeId: "default" });
    spies.agentManager.getAgent.mockReturnValue(snapshot);
    spies.agentManager.getTimeline.mockReturnValue([
      { type: "user_message", text: "Say hi" },
      { type: "assistant_message", text: "Hello " },
      { type: "assistant_message", text: "world" },
      { type: "assistant_message", text: "." },
      { type: "assistant_message", text: " How" },
      { type: "assistant_message", text: " are" },
      { type: "assistant_message", text: " you?" },
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger: createTestLogger(),
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_activity");
    const response = await tool.handler({ agentId: "live-activity-agent", limit: 1 });

    const content = String(response.structuredContent.content);
    expect(content).toContain("Hello world. How are you?");
  });

  it("get_agent_activity limit=2 returns the last two projected entries whole", async () => {
    const { agentManager, agentStorage, spies } = createTestDeps();
    const snapshot = createManagedAgent({ id: "live-activity-agent-2", currentModeId: "default" });
    spies.agentManager.getAgent.mockReturnValue(snapshot);
    spies.agentManager.getTimeline.mockReturnValue([
      { type: "user_message", text: "u1" },
      { type: "assistant_message", text: "first " },
      { type: "assistant_message", text: "answer" },
      { type: "user_message", text: "u2" },
      { type: "assistant_message", text: "second " },
      { type: "assistant_message", text: "answer" },
      { type: "user_message", text: "u3" },
      { type: "assistant_message", text: "third " },
      { type: "assistant_message", text: "answer" },
    ]);

    const server = await createAgentMcpServer({
      agentManager,
      agentStorage,
      logger: createTestLogger(),
      providerSnapshotManager: createClaudeOnlyManager(),
    });
    const tool = registeredTool(server, "get_agent_activity");
    const response = await tool.handler({ agentId: "live-activity-agent-2", limit: 2 });

    const content = String(response.structuredContent.content);
    expect(content).toContain("[User] u3");
    expect(content).toContain("third answer");
    expect(content).not.toContain("[User] u2");
    expect(content).not.toContain("second answer");
    expect(content).not.toContain("first answer");
  });
});

it("rejects hidden agent-worktree placement and directs callers to workspace creation", async () => {
  const { agentManager, agentStorage } = createTestDeps();
  const server = await createAgentMcpServer({
    agentManager,
    agentStorage,
    providerSnapshotManager: createOpenCodeManager().manager,
    logger: createTestLogger(),
  });
  const tool = registeredTool(server, "create_agent");
  await expect(
    tool.handler({
      provider: "codex/gpt-5.4",
      title: "Worktree agent",
      initialPrompt: "test",
      relationship: { kind: "detached" },
      workspace: {
        kind: "create",
        source: {
          kind: "worktree",
          cwd: process.cwd(),
          target: { kind: "branch-off", worktreeSlug: "legacy" },
        },
      },
    }),
  ).rejects.toThrow("create_workspace");
  await expect(
    tool.handler({
      provider: "codex/gpt-5.4",
      title: "Worktree agent",
      initialPrompt: "test",
      cwd: process.cwd(),
      worktreeName: "legacy",
      baseBranch: "main",
    }),
  ).rejects.toThrow("create_workspace");
});

// A local child is observed by the fork's durable watch, which only notifies the child's parent.
describe("local durable finish watch MCP wiring", () => {
  const logger = createTestLogger();
  const existingCwd = process.cwd();
  it.each(["concurrent", "repeated"] as const)(
    "reports %s permission requests and final completion",
    async (sequence) => {
      const workdir = await mkdtemp(join(tmpdir(), "mcp-local-permissions-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const parentClient = new HeldTurnAgentClient("claude", false);
      const childClient = new HeldTurnAgentClient("codex", true);
      const manager = new AgentManager({
        clients: { claude: parentClient, codex: childClient },
        registry: storage,
        logger,
      });
      let mcp: Client | undefined;
      try {
        const parent = await manager.createAgent(
          { provider: "claude", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent" },
        );
        const child = await manager.createAgent(
          { provider: "codex", cwd: existingCwd },
          undefined,
          { workspaceId: "wks_parent", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
        );
        const server = await createAgentMcpServer({
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        });
        mcp = await connectInMemoryMcpClient(server);
        await mcp.callTool({
          name: "subscribe_agent",
          arguments: { agentId: child.id },
        });
        await sendMcpAndAwaitDispatch(mcp, server, {
          agentId: child.id,
          prompt: "Permission work",
        });
        const prompts = () => parentClient.sessions[0]!.prompts.map(String).join("\n");
        const permissionIds = () =>
          [...prompts().matchAll(/<permission-request>\n([\s\S]+?)\n<\/permission-request>/g)].map(
            (match) => JSON.parse(match[1]!).requestId,
          );
        const respond = async (requestId: string) => {
          const result = await mcp!.callTool({
            name: "respond_to_permission",
            arguments: { agentId: child.id, requestId, response: { behavior: "allow" } },
          });
          expect(result.isError).not.toBe(true);
        };
        childClient.sessions[0]!.requestPermission("first");
        if (sequence === "concurrent") {
          childClient.sessions[0]!.requestPermission("second");
          await vi.waitFor(() => expect(permissionIds()).toEqual(["first", "second"]));
          await respond("first");
          await respond("second");
        } else {
          await vi.waitFor(() => expect(permissionIds()).toEqual(["first"]));
          await respond("first");
          childClient.sessions[0]!.requestPermission("second");
          await vi.waitFor(() => expect(permissionIds()).toEqual(["first", "second"]));
          await respond("second");
        }
        expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(1);
        expect(prompts()).not.toContain("finished.");
        childClient.sessions[0]!.finishTurn("Permission work complete");
        await vi.waitFor(() => expect(prompts()).toContain("finished."));
        expect(prompts()).toContain("Permission work complete");
        expect(permissionIds()).toEqual(["first", "second"]);
        // Subscription stays durable after the turn finishes.
        expect(await serverSubscriptionStores.get(server)!.list()).toHaveLength(1);
      } finally {
        await mcp?.close();
        await removeAgentStateDir(manager, storage, workdir);
      }
    },
  );

  it("returns a tool error when subscription storage cannot commit during subscribe_agent", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-registration-failure-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", true);
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    const baseStore = createMemoryAgentSubscriptionStore();
    const failingStore: AgentSubscriptionStore = {
      ...baseStore,
      upsert: async () => {
        throw new Error("SQLite write failed");
      },
    };
    let mcp: Client | undefined;
    try {
      const parent = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      const child = await manager.createAgent({ provider: "codex", cwd: existingCwd }, undefined, {
        workspaceId: "wks_parent",
      });
      const server = await createAgentMcpServer(
        {
          agentManager: manager,
          agentStorage: storage,
          callerAgentId: parent.id,
          providerSnapshotManager: createOpenCodeManager().manager,
          logger,
        },
        failingStore,
      );
      mcp = await connectInMemoryMcpClient(server);
      const result = await mcp.callTool({
        name: "subscribe_agent",
        arguments: { agentId: child.id },
      });
      expect(result.isError).toBe(true);
      expect(await baseStore.list()).toEqual([]);
    } finally {
      await mcp?.close();
      await removeAgentStateDir(manager, storage, workdir);
    }
  });

  it("supports subscribe_agent, unsubscribe_agent, list_agent_subscriptions, and create_agent detached/subscribe options", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-subscriptions-api-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", true);
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    let mcp: Client | undefined;
    try {
      const parent = await manager.createAgent(
        { provider: "codex", cwd: existingCwd, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const peer = await manager.createAgent(
        { provider: "codex", cwd: existingCwd, title: "Peer" },
        undefined,
        { workspaceId: "wks_parent" },
      );
      const archivedPeer = await manager.createAgent(
        { provider: "codex", cwd: existingCwd, title: "Archived Peer" },
        undefined,
        { workspaceId: "wks_parent" },
      );
      await manager.archiveAgent(archivedPeer.id);

      const server = await createAgentMcpServer({
        agentManager: manager,
        agentStorage: storage,
        callerAgentId: parent.id,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      mcp = await connectInMemoryMcpClient(server);

      // Self-subscribe and archived target are rejected.
      const selfSub = await mcp.callTool({
        name: "subscribe_agent",
        arguments: { agentId: parent.id },
      });
      expect(selfSub.isError).toBe(true);
      const archivedSub = await mcp.callTool({
        name: "subscribe_agent",
        arguments: { agentId: archivedPeer.id },
      });
      expect(archivedSub.isError).toBe(true);

      // Prefix resolution + idempotent subscribe.
      const sub1 = await mcp.callTool({
        name: "subscribe_agent",
        arguments: { agentId: peer.id.slice(0, 8) },
      });
      expect(sub1.isError).not.toBe(true);
      expect(sub1.structuredContent).toMatchObject({
        subscription: { agentId: peer.id, boundToParent: false },
        targetStatus: "idle",
        targetWaitingOn: 0,
      });
      const sub2 = await mcp.callTool({
        name: "subscribe_agent",
        arguments: { agentId: peer.id },
      });
      expect(sub2.structuredContent).toMatchObject({
        subscription: { agentId: peer.id, boundToParent: false },
        targetStatus: "idle",
        targetWaitingOn: 0,
      });

      // Detached create defaults to subscribe: false and omits parent labels.
      const detachedDefault = await mcp.callTool({
        name: "create_agent",
        arguments: {
          title: "Detached Silent",
          provider: "codex/gpt-5.4",
          initialPrompt: "Independent silent work",
          detached: true,
        },
      });
      expect(detachedDefault.isError).not.toBe(true);
      const detachedSilentId = z
        .object({ agentId: z.string(), detached: z.literal(true), subscribed: z.literal(false) })
        .parse(detachedDefault.structuredContent).agentId;
      expect(manager.getAgent(detachedSilentId)?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();

      // Detached create with explicit subscribe: true subscribes with boundToParent: false.
      const detachedSub = await mcp.callTool({
        name: "create_agent",
        arguments: {
          title: "Detached Watched",
          provider: "codex/gpt-5.4",
          initialPrompt: "Independent watched work",
          detached: true,
          subscribe: true,
        },
      });
      expect(detachedSub.isError).not.toBe(true);
      const detachedWatchedId = z
        .object({ agentId: z.string(), detached: z.literal(true), subscribed: z.literal(true) })
        .parse(detachedSub.structuredContent).agentId;
      expect(manager.getAgent(detachedWatchedId)?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();

      const listed = await mcp.callTool({ name: "list_agent_subscriptions", arguments: {} });
      expect(listed.structuredContent).toMatchObject({
        subscriptions: expect.arrayContaining([
          expect.objectContaining({ agentId: peer.id, boundToParent: false }),
          expect.objectContaining({ agentId: detachedWatchedId, boundToParent: false }),
        ]),
      });
      expect(
        (listed.structuredContent as { subscriptions: Array<{ agentId: string }> }).subscriptions,
      ).toHaveLength(2);

      // Idempotent unsubscribe.
      const unsub1 = await mcp.callTool({
        name: "unsubscribe_agent",
        arguments: { agentId: peer.id },
      });
      expect(unsub1.structuredContent).toMatchObject({ unsubscribed: true });
      const unsub2 = await mcp.callTool({
        name: "unsubscribe_agent",
        arguments: { agentId: peer.id },
      });
      expect(unsub2.structuredContent).toMatchObject({ unsubscribed: false });
    } finally {
      await mcp?.close();
      await removeAgentStateDir(manager, storage, workdir);
    }
  });
});

describe("modern MCP protocol (2026-07-28)", () => {
  // 2026-07-28 clients skip initialize and carry the protocol version and
  // capabilities on every request. Drive createMcpHandler directly so this
  // covers the modern path: widening the accepted version list alone would
  // keep the legacy tests green without serving it.
  const modernRequest = (id: number, method: string): Request =>
    new Request("http://localhost/_internal/mcp/agents", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        // SEP-2243: modern requests must also repeat the method in a header.
        "mcp-method": method,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
          },
        },
      }),
    });

  it("answers a per-request modern envelope and lists catalog tools", async () => {
    const server = await createAgentMcpServerWithDependencies({
      agentManager: new BoundaryAgentManagerFake() as unknown as AgentManager,
      agentStorage: new BoundaryAgentStorageFake() as unknown as AgentStorage,
      providerSnapshotManager:
        new BoundaryProviderSnapshotManagerFake() as unknown as ProviderSnapshotManager,
      projectConfigStore: createTestProjectConfigStore(),
      logger: createTestLogger(),
    });
    const handler = createMcpHandler(() => server, { legacy: "stateless" });

    try {
      const response = await handler.fetch(modernRequest(1, "tools/list"));
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        result?: { tools?: Array<{ name: string }> };
      };
      const names = (payload.result?.tools ?? []).map((tool) => tool.name);
      expect(names.length).toBeGreaterThan(0);
      expect(names).toContain("list_agents");
    } finally {
      await handler.close();
      await server.close();
    }
  });
});

describe("agent tool shortId prefix resolution (#8556)", () => {
  const logger = createTestLogger();
  const existingCwd = process.cwd();

  it("resolves unique shortId prefixes across live and stored agent tools", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-short-id-live-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const parentClient = new HeldTurnAgentClient("claude", false);
    const childClient = new HeldTurnAgentClient("codex", true);
    const manager = new AgentManager({
      clients: { claude: parentClient, codex: childClient },
      registry: storage,
      logger,
    });
    const parentId = "11111111-aaaa-4bbb-8ccc-000000000001";
    const childId = "a6d6857c-1111-4222-8333-444444444444";
    const storedOnlyId = "c8f8079e-1111-4222-8333-444444444444";
    const childShortId = childId.slice(0, 7);
    const storedShortId = storedOnlyId.slice(0, 7);
    let mcp: Client | undefined;

    try {
      await manager.createAgent(
        { provider: "claude", cwd: existingCwd, modeId: "bypassPermissions" },
        parentId,
        { workspaceId: "wks_short_id" },
      );
      await manager.createAgent({ provider: "codex", cwd: existingCwd }, childId, {
        workspaceId: "wks_short_id",
        labels: { [PARENT_AGENT_ID_LABEL]: parentId },
      });
      await storage.upsert(
        createStoredRecord({
          id: storedOnlyId,
          provider: "claude",
          cwd: existingCwd,
          workspaceId: "wks_short_id",
          title: "Stored worker",
        }),
      );

      const server = await createAgentMcpServer({
        agentManager: manager,
        agentStorage: storage,
        callerAgentId: parentId,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });
      mcp = await connectInMemoryMcpClient(server);

      const statusLower = await registeredTool(server, "get_agent_status").handler({
        agentId: childShortId,
      });
      expect(statusLower.structuredContent.snapshot).toMatchObject({ id: childId });

      const statusUpper = await registeredTool(server, "get_agent_status").handler({
        agentId: childShortId.toUpperCase(),
      });
      expect(statusUpper.structuredContent.snapshot).toMatchObject({ id: childId });

      const storedStatus = await registeredTool(server, "get_agent_status").handler({
        agentId: storedShortId,
      });
      expect(storedStatus.structuredContent.snapshot).toMatchObject({
        id: storedOnlyId,
        title: "Stored worker",
      });

      const subscribeResult = await mcp.callTool({
        name: "subscribe_agent",
        arguments: { agentId: childShortId },
      });
      expect(subscribeResult.isError).not.toBe(true);
      expect(subscribeResult.structuredContent).toMatchObject({
        subscription: { agentId: childId },
      });

      const sendResult = await mcp.callTool({
        name: "send_agent_prompt",
        arguments: { agentId: childShortId, prompt: "Short ID work" },
      });
      expect(sendResult.isError).not.toBe(true);
      await serverDeliveries.get(server)!.waitForDispatch(childId, new AbortController().signal);

      childClient.sessions[0]!.requestPermission("perm-short");
      const respondResult = await mcp.callTool({
        name: "respond_to_permission",
        arguments: {
          agentId: childShortId,
          requestId: "perm-short",
          response: { behavior: "allow" },
        },
      });
      expect(respondResult.isError).not.toBe(true);

      const activity = await registeredTool(server, "get_agent_activity").handler({
        agentId: childShortId,
      });
      expect(activity.structuredContent).toMatchObject({ agentId: childId });

      const updateResult = await registeredTool(server, "update_agent").handler({
        agentId: childShortId,
        name: "Renamed via shortId",
      });
      expect(updateResult.structuredContent).toEqual({ success: true });
      expect((await storage.get(childId))?.title).toBe("Renamed via shortId");

      const modeResult = await registeredTool(server, "set_agent_mode").handler({
        agentId: childShortId,
        modeId: "full-access",
      });
      expect(modeResult.structuredContent).toEqual({ success: true, newMode: "full-access" });

      function readParentNotificationText(): string {
        return parentClient.sessions[0]!.prompts.flatMap(
          (prompt) => parseAgentMessages(prompt) ?? [],
        )
          .map((message) => message.text)
          .join("\n");
      }

      childClient.sessions[0]!.finishTurn("Done via shortId");
      await vi.waitFor(() => {
        expect(readParentNotificationText()).toContain("Done via shortId");
      });

      const cancelResult = await registeredTool(server, "cancel_agent").handler({
        agentId: childShortId,
      });
      expect(cancelResult.structuredContent).toEqual({ success: false });

      const archiveResult = await registeredTool(server, "archive_agent").handler({
        agentId: childShortId,
      });
      expect(archiveResult.structuredContent).toEqual({ success: true });
      expect((await storage.get(childId))?.archivedAt).toBeTruthy();

      const killResult = await registeredTool(server, "kill_agent").handler({
        agentId: parentId.slice(0, 7),
      });
      expect(killResult.structuredContent).toEqual({ success: true });
      expect(manager.getAgent(parentId)).toBeNull();
    } finally {
      await mcp?.close();
      await removeAgentStateDir(manager, storage, workdir);
    }
  });

  it("rejects ambiguous prefixes, empty IDs, internal prefixes, and unknown activity IDs with PaseoToolInputError", async () => {
    const workdir = await mkdtemp(join(tmpdir(), "mcp-short-id-errors-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new HeldTurnAgentClient("codex", false);
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
    });
    const firstId = "deadbee1-1111-4222-8333-444444444444";
    const secondId = "deadbee2-1111-4222-8333-444444444444";
    const internalId = "f9a9180f-1111-4222-8333-444444444444";

    try {
      await manager.createAgent({ provider: "codex", cwd: existingCwd }, firstId, {
        workspaceId: "wks_short_id",
      });
      await manager.createAgent({ provider: "codex", cwd: existingCwd }, secondId, {
        workspaceId: "wks_short_id",
      });
      await storage.upsert(
        createStoredRecord({
          id: internalId,
          provider: "codex",
          cwd: existingCwd,
          workspaceId: "wks_short_id",
          internal: true,
        }),
      );

      const server = await createAgentMcpServer({
        agentManager: manager,
        agentStorage: storage,
        providerSnapshotManager: createOpenCodeManager().manager,
        logger,
      });

      const statusTool = registeredTool(server, "get_agent_status");
      const killTool = registeredTool(server, "kill_agent");
      const activityTool = registeredTool(server, "get_agent_activity");

      await expect(statusTool.handler({ agentId: "deadbee" })).rejects.toThrow(PaseoToolInputError);
      await expect(statusTool.handler({ agentId: "deadbee" })).rejects.toThrow(
        new RegExp(`ambiguous.*${firstId}.*${secondId}|ambiguous.*${secondId}.*${firstId}`, "i"),
      );

      await expect(killTool.handler({ agentId: "deadbee" })).rejects.toThrow(PaseoToolInputError);
      expect(manager.getAgent(firstId)).not.toBeNull();
      expect(manager.getAgent(secondId)).not.toBeNull();

      await expect(statusTool.handler({ agentId: "   " })).rejects.toThrow(PaseoToolInputError);
      await expect(statusTool.handler({ agentId: internalId.slice(0, 7) })).rejects.toThrow(
        PaseoToolInputError,
      );
      await expect(activityTool.handler({ agentId: "0000000" })).rejects.toThrow(
        PaseoToolInputError,
      );
    } finally {
      await removeAgentStateDir(manager, storage, workdir);
    }
  });
});
