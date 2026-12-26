import { randomUUID } from "node:crypto";
import type { AgentSubscriptions } from "../agent-subscriptions/index.js";
import type { AgentPromptSource } from "../agent-messages/index.js";
import type { Logger } from "pino";

import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type { CreatePaseoWorktreeInput } from "../../paseo-worktree-service.js";
import { expandUserPath, resolvePathFromBase } from "../../path-utils.js";
import { toWorktreeRequestError } from "../../worktree-errors.js";
import type {
  CreatePaseoWorktreeWorkflowFn,
  CreatePaseoWorktreeWorkflowResult,
} from "../../worktree-session.js";
import type {
  AgentAttachment,
  AgentProfileLaunchReceipt,
  FirstAgentContext,
} from "../../messages.js";
import type { AgentManager, CreateAgentOptions, ManagedAgent } from "../agent-manager.js";
import type { AgentPromptInput, AgentRunOptions, AgentSessionConfig } from "../agent-sdk-types.js";
import type { AgentStorage } from "../agent-storage.js";
import type { AgentOwner } from "../agent-owner.js";
import type { PaseoRoleId } from "@getpaseo/protocol/role-binding";
import type {
  AssignmentAssignerReceipt,
  AssignmentEnvelope,
} from "@getpaseo/protocol/assignment-contract";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { startCreatedAgentInitialPrompt } from "../agent-prompt.js";
import { resolveCreateAgentTitles } from "../create-agent-title.js";
import { resolveAgentPrompt, type ResolvedAgentPrompt } from "../prompt-attachments.js";
import { resolveClientMessageId } from "../../client-message-id.js";
import { resolveRequiredProviderModel, type ResolvedProviderModel } from "../mcp-shared.js";
import {
  inheritAgentBackground,
  inheritWorkspaceBackground,
  resolveCreateAgentIntent,
} from "./intent.js";
import type { ProviderOptions, UploadedImage } from "@getpaseo/protocol/agent-types";
import { foldFeatureValues, type LegacyFeatureValues } from "../option-controls.js";
import {
  councilLabelKeys,
  validateCouncilSeatBootstrapLabels,
} from "@getpaseo/protocol/council-labels";

/** How a workspace this creation makes inherits its creator's visibility. */
interface McpWorkspaceIntent {
  background?: boolean;
  callerWorkspaceId?: string;
}

export interface CreateAgentCommandDependencies {
  agentSubscriptions?: AgentSubscriptions;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  paseoHome?: string;
  worktreesRoot?: string;
  terminalManager?: TerminalManager | null;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "resolveCreateConfig">;
  createPaseoWorktree?: CreatePaseoWorktreeWorkflowFn;
  // Mints a fresh directory workspace for a cwd and returns its id.
  ensureWorkspaceForCreate?: EnsureWorkspaceForCreate;
  // Archives a directory workspace minted by ensureWorkspaceForCreate when
  // admission or provider launch fails before an agent exists.
  rollbackWorkspaceAfterFailedCreate?: (workspaceId: string) => Promise<void>;
  rollbackWorktreeAfterFailedCreate?: (
    createdWorktree: CreatePaseoWorktreeWorkflowResult,
  ) => Promise<void>;
}

export type EnsureWorkspaceForCreate = (
  cwd: string,
  firstAgentContext?: FirstAgentContext,
  context?: { background?: boolean; callerWorkspaceId?: string },
) => Promise<string>;

export interface CreateAgentFromSessionInput {
  kind: "session";
  onAgentReady?: (agent: ManagedAgent) => Promise<void>;
  agentId?: string;
  /** Wire configs from older clients can still carry `featureValues`; they are folded on entry. */
  config: AgentSessionConfig & LegacyFeatureValues;
  workspaceId: string;
  roleId?: PaseoRoleId;
  assignment?: AssignmentEnvelope;
  assignmentAssigner?: AssignmentAssignerReceipt;
  background: boolean;
  initialPrompt?: string;
  source?: AgentPromptSource;
  clientMessageId?: string;
  outputSchema?: Record<string, unknown>;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  resolvedPrompt?: ResolvedAgentPrompt;
  labels: Record<string, string>;
  metadata?: CreateAgentOptions["metadata"];
  env?: Record<string, string>;
  provisionalTitle: string | null;
  firstAgentContext: FirstAgentContext;
}

export interface CreateAgentFromMcpInput {
  kind: "mcp";
  provider: string;
  roleId?: PaseoRoleId;
  executionProfileId?: string;
  assignment?: AssignmentEnvelope;
  title: string;
  initialPrompt?: string;
  config?: Partial<AgentSessionConfig>;
  cwd?: string;
  workspaceId?: string;
  /**
   * Directory workspace provisioned by the caller before this command ran.
   * The command adopts rollback ownership until an agent is durably created.
   */
  createdDirectoryWorkspaceId?: string;
  launchProfile?: AgentProfileLaunchReceipt;
  thinking?: string;
  providerOptions?: ProviderOptions;
  labels?: Record<string, string>;
  mode?: string;
  unattended?: boolean;
  promptFailure?: CreateAgentPromptFailureMode;
  /**
   * GKG MCP contract: true returns right after the initial prompt dispatches; false waits for the
   * child's first run to settle. Unrelated to workspace visibility. Omitted means true, the
   * dispatch-only behavior upstream daemon callers (Hub, schedules) rely on.
   */
  runInBackground?: boolean;
  subscribe: boolean;
  internal?: boolean;
  /** Omitted with a caller, the caller agent's own background applies. */
  background?: boolean;
  detached?: boolean;
  owner?: AgentOwner;
  env?: Record<string, string>;
  onCreated?: (created: {
    agentId: string;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
  }) => void | Promise<void>;
  onWorktreeCreated?: (createdWorktree: CreatePaseoWorktreeWorkflowResult) => void;
  callerAgentId?: string;
  callerContext?: {
    lockedCwd?: string;
    allowCustomCwd?: boolean;
    childAgentDefaultLabels?: Record<string, string>;
  } | null;
  worktree?: {
    worktreeName?: string;
    branchName?: string;
    baseBranch?: string;
    refName?: string;
    action?: "branch-off" | "checkout";
    githubPrNumber?: number;
  };
}

export type CreateAgentCommandInput = CreateAgentFromSessionInput | CreateAgentFromMcpInput;
export type CreateAgentPromptFailureMode = "throw" | "log" | "return-error";

export interface CreateAgentCommandResult {
  snapshot: ManagedAgent;
  liveSnapshot: ManagedAgent;
  background: boolean;
  initialPromptStarted: boolean;
  initialPromptError: unknown | null;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

export type BoundCreateAgentCommand = (
  input: CreateAgentCommandInput,
) => Promise<CreateAgentCommandResult>;

function requireResolvedWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new Error("createAgentCommand requires a resolved workspaceId");
  }
  return workspaceId;
}

export function formatProviderModel(provider: string, model: string | null | undefined): string {
  if (!model || provider.includes("/")) {
    return provider;
  }
  return `${provider}/${model}`;
}

function resolveProviderModel(providerValue: string): ResolvedProviderModel {
  const providerInput = providerValue.trim();
  if (providerInput.includes("/")) {
    return resolveRequiredProviderModel(providerInput);
  }
  if (!providerInput) {
    throw new Error("provider is required");
  }
  return { provider: providerInput, model: undefined };
}

interface ResolvedCreateAgent {
  config: AgentSessionConfig;
  createOptions: CreateAgentOptions;
  prompt?: AgentPromptInput;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  runOptions?: AgentRunOptions;
  background: boolean;
  promptFailure: CreateAgentPromptFailureMode;
  promptLogger?: Logger;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

interface CreateAgentTransaction {
  createdDirectoryWorkspaceId: string | null;
  createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
}

function createAgentTransaction(input: CreateAgentCommandInput): CreateAgentTransaction {
  return {
    createdDirectoryWorkspaceId:
      input.kind === "mcp" ? (input.createdDirectoryWorkspaceId ?? null) : null,
    createdWorktree: null,
  };
}

async function rollbackFailedCreate(
  dependencies: CreateAgentCommandDependencies,
  transaction: CreateAgentTransaction,
  createdAgentId: string | null,
): Promise<void> {
  if (createdAgentId) return;

  if (transaction.createdWorktree && dependencies.rollbackWorktreeAfterFailedCreate) {
    await dependencies
      .rollbackWorktreeAfterFailedCreate(transaction.createdWorktree)
      .catch((rollbackError) => {
        dependencies.logger.warn(
          {
            err: rollbackError,
            workspaceId: transaction.createdWorktree?.workspace.workspaceId,
          },
          "Failed to roll back worktree after agent create failed",
        );
      });
  }

  if (transaction.createdDirectoryWorkspaceId && dependencies.rollbackWorkspaceAfterFailedCreate) {
    await dependencies
      .rollbackWorkspaceAfterFailedCreate(transaction.createdDirectoryWorkspaceId)
      .catch((rollbackError) => {
        dependencies.logger.warn(
          {
            err: rollbackError,
            workspaceId: transaction.createdDirectoryWorkspaceId,
          },
          "Failed to roll back directory workspace after agent create failed",
        );
      });
  }
}

export async function createAgentCommand(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
): Promise<CreateAgentCommandResult> {
  const transaction = createAgentTransaction(input);
  let createdAgentId: string | null = null;
  try {
    assertCouncilCreateAuthority(input);
    preflightRoleCreate(dependencies.agentManager, input);
    const resolved =
      input.kind === "session"
        ? await resolveSessionCreateAgent(dependencies, input)
        : await resolveMcpCreateAgent(dependencies, input, transaction);

    const snapshot = await dependencies.agentManager.createAgent(
      resolved.config,
      input.kind === "session" ? input.agentId : undefined,
      resolved.createOptions,
    );
    createdAgentId = snapshot.id;

    if (input.kind === "session") await input.onAgentReady?.(snapshot);

    const subscription = await subscribeCallerBeforePrompt(dependencies, input, {
      childAgentId: snapshot.id,
      hasPrompt: resolved.prompt !== undefined,
    });

    // Until the first turn starts, nothing else records that the watcher is waiting for it.
    const firstTurnAwaited = subscription && resolved.prompt !== undefined;
    if (firstTurnAwaited) {
      await dependencies.agentStorage.setInterruptedTurn(snapshot.id, randomUUID());
    }

    let liveSnapshot = snapshot;
    let initialPromptStarted = false;
    let initialPromptError: unknown | null = null;
    if (input.kind === "mcp") {
      await input.onCreated?.({
        agentId: snapshot.id,
        createdWorktree: resolved.createdWorktree ?? null,
      });
    }
    if (resolved.prompt !== undefined) {
      const sendResult = await sendInitialPrompt(dependencies, resolved, snapshot).catch(
        async (error) => {
          if (subscription) await dependencies.agentSubscriptions?.unsubscribe(subscription);
          throw error;
        },
      );
      initialPromptStarted = sendResult.started;
      liveSnapshot = sendResult.liveSnapshot;
      initialPromptError = sendResult.error ?? null;
      // The run being waited for never started, so nothing will ever settle this watch.
      if (subscription && !initialPromptStarted) {
        await dependencies.agentSubscriptions?.unsubscribe(subscription);
      }
      // Not awaited: the create must not answer later than the run it has just started.
      if (firstTurnAwaited) {
        void dependencies.agentStorage
          .setInterruptedTurn(snapshot.id, null)
          .catch((error) =>
            dependencies.logger.warn({ err: error, agentId: snapshot.id }, "Turn mark not cleared"),
          );
      }
    }

    return {
      snapshot,
      liveSnapshot,
      background: resolved.background,
      initialPromptStarted,
      initialPromptError,
      ...(resolved.createdWorktree ? { createdWorktree: resolved.createdWorktree } : {}),
    };
  } catch (error) {
    await rollbackFailedCreate(dependencies, transaction, createdAgentId);
    throw error;
  }
}

/**
 * Subscribe before the initial prompt is dispatched: a run that ends at once, or a daemon that
 * dies in between, still leaves a stored watcher.
 */
async function subscribeCallerBeforePrompt(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
  child: { childAgentId: string; hasPrompt: boolean },
): Promise<{ subscriberAgentId: string; targetAgentId: string } | null> {
  if (input.kind !== "mcp" || !input.subscribe || !input.callerAgentId) return null;
  const subscription = {
    subscriberAgentId: input.callerAgentId,
    targetAgentId: child.childAgentId,
  };
  await requireAgentSubscriptions(dependencies).subscribe({
    ...subscription,
    // A detached child has no parent label, so the watch does not end with that relation.
    boundToParent: !(input.detached ?? false),
    initiallyActive: child.hasPrompt,
    awaitingInitialRun: child.hasPrompt,
  });
  return subscription;
}

function preflightRoleCreate(agentManager: AgentManager, input: CreateAgentCommandInput): void {
  if (!input.roleId) return;
  if (input.kind === "session") {
    agentManager.preflightRoleCreate({
      provider: input.config.provider,
      roleId: input.roleId,
      assignment: input.assignment,
      systemPrompt: input.config.systemPrompt ?? undefined,
      cwd: input.config.cwd,
    });
    return;
  }
  const parentAgent = input.callerAgentId
    ? requireParentAgent(agentManager, input.callerAgentId)
    : null;
  agentManager.preflightRoleCreate({
    provider: resolveProviderModel(input.provider).provider,
    roleId: input.roleId,
    executionProfileId: input.executionProfileId,
    assignment: input.assignment,
    systemPrompt: input.config?.systemPrompt ?? undefined,
    ...(!input.worktree ? { cwd: resolveMcpInitialCwd(input, parentAgent) } : {}),
  });
}

function assertCouncilCreateAuthority(input: CreateAgentCommandInput): void {
  const labels =
    input.kind === "mcp"
      ? { ...input.callerContext?.childAgentDefaultLabels, ...input.labels }
      : input.labels;
  const validationError = validateCouncilSeatBootstrapLabels(labels);
  if (validationError) {
    throw new Error(validationError);
  }
  if (councilLabelKeys(labels).length === 0) return;
  if (input.kind !== "mcp" || input.roleId !== "peer" || !input.callerAgentId) {
    throw new Error(
      "Council seat labels require an agent-scoped role-bound Peer created by a Lead",
    );
  }
}

function assertCouncilMcpParentAuthority(
  input: CreateAgentFromMcpInput,
  parentAgent: ManagedAgent | null,
): void {
  const labels = { ...input.callerContext?.childAgentDefaultLabels, ...input.labels };
  if (councilLabelKeys(labels).length > 0 && parentAgent?.roleBinding?.roleId !== "lead") {
    throw new Error("Council seat labels may be assigned only by a role-bound Lead");
  }
}

async function resolveSessionCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromSessionInput,
): Promise<ResolvedCreateAgent> {
  const trimmedPrompt = input.initialPrompt?.trim();
  const builtSessionConfig = foldFeatureValues(input.config);
  const resolvedCreateConfig = await dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: builtSessionConfig.cwd,
    provider: builtSessionConfig.provider,
    requestedMode: builtSessionConfig.modeId,
    providerOptions: builtSessionConfig.providerOptions,
    parent: null,
    // Resolve an unattended candidate for standing roles so write-authorized
    // assignments do not stop on provider ceremony. AgentManager then aligns
    // the effective capability with the immutable assignment: no-write is
    // provider-enforced or fails closed. Ordinary interactive sessions keep
    // the provider default unless their caller requests a mode explicitly.
    unattended: input.roleId !== undefined,
  });
  const sessionConfig: AgentSessionConfig = {
    ...builtSessionConfig,
    modeId: resolvedCreateConfig.modeId,
    providerOptions: resolvedCreateConfig.providerOptions,
  };
  const { prompt, uploadedImages } =
    input.resolvedPrompt ??
    (await resolveAgentPrompt({
      paseoHome: dependencies.paseoHome,
      text: trimmedPrompt ?? "",
      images: input.images,
      attachments: input.attachments,
      logger: dependencies.logger,
    }));
  const hasPromptContent = Array.isArray(prompt) ? prompt.length > 0 : prompt.length > 0;
  // The first message is recorded under its id, with its images. Clients that send none (the
  // CLI, plugins) get one here, as the app's own sends already carry one.
  const clientMessageId = resolveClientMessageId(input.clientMessageId);
  const runOptions: AgentRunOptions = {
    ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
    clientMessageId,
  };
  const workspaceId = input.workspaceId;

  return {
    config: sessionConfig,
    createOptions: {
      approveProjectResources: true,
      labels: input.labels,
      metadata: input.metadata,
      initialPrompt: trimmedPrompt,
      env: input.env,
      initialTitle: input.provisionalTitle,
      // Paseo never persists an internal agent, so nothing could resume its
      // provider session either. Same as the daemon's own ephemeral helpers.
      ...(sessionConfig.internal ? { persistSession: false } : {}),
      workspaceId: requireResolvedWorkspaceId(workspaceId),
      roleId: input.roleId,
      assignment: input.assignment,
      assignmentAssigner: input.assignmentAssigner,
      background: input.background,
    },
    prompt: hasPromptContent ? prompt : undefined,
    ...(uploadedImages.length > 0 ? { uploadedImages } : {}),
    source: input.source,
    runOptions,
    background: true,
    // Registration commits creation. First-turn failures belong to the created agent.
    promptFailure: "return-error",
    promptLogger: dependencies.logger.child({ clientMessageId }),
  };
}

async function resolveMcpCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
  transaction: CreateAgentTransaction,
): Promise<ResolvedCreateAgent> {
  const resolvedProviderModel = resolveProviderModel(input.provider);
  const provider = resolvedProviderModel.provider;
  const parentAgent = resolveMcpParentAgent(dependencies.agentManager, input.callerAgentId);
  assertCouncilMcpParentAuthority(input, parentAgent);
  const cwd = resolveMcpInitialCwd(input, parentAgent);
  const workspaceIntent = {
    background: inheritWorkspaceBackground(input.background, parentAgent),
    callerWorkspaceId: parentAgent?.workspaceId,
  };
  const { resolvedCwd, createdWorkspaceId, createdWorktree } = await resolveMcpCwd({
    dependencies,
    cwd,
    worktree: input.worktree,
    title: input.title,
    initialPrompt: input.initialPrompt ?? "",
    workspaceIntent,
  });
  recordMcpWorktreeProvision({
    dependencies,
    input,
    transaction,
    provider,
    resolvedCwd,
    createdWorktree,
  });

  const intent = await resolveCreateAgentIntent({
    explicitWorkspaceId: createdWorkspaceId ?? input.workspaceId,
    caller: parentAgent
      ? { id: parentAgent.id, cwd: resolvedCwd, workspaceId: parentAgent.workspaceId }
      : null,
    labels: input.labels,
    childAgentDefaultLabels: input.callerContext?.childAgentDefaultLabels,
    detached: input.detached ?? false,
    resolveWorkspace: async (workspaceId) => ({ workspaceId, cwd: resolvedCwd }),
    createWorkspace: async () => {
      const workspaceId = requireResolvedWorkspaceId(
        await ensureWorkspaceForMcpCreate(
          dependencies,
          resolvedCwd,
          input.title,
          input.initialPrompt ?? "",
          workspaceIntent,
        ),
      );
      transaction.createdDirectoryWorkspaceId = workspaceId;
      return { workspaceId, cwd: resolvedCwd };
    },
  });
  const resolvedCreateConfig = await resolveMcpProviderCreateConfig({
    dependencies,
    input,
    provider,
    resolvedCwd,
    parentAgent,
  });

  const trimmedPrompt = input.initialPrompt?.trim() ?? "";
  return {
    config: buildMcpSessionConfig({
      input,
      resolvedProviderModel,
      provider,
      resolvedCwd: intent.cwd,
      trimmedPrompt,
      resolvedMode: resolvedCreateConfig.modeId,
      resolvedProviderOptions: resolvedCreateConfig.providerOptions,
    }),
    createOptions: {
      ...(Object.keys(intent.labels).length > 0 ? { labels: intent.labels } : {}),
      workspaceId: intent.workspaceId,
      ...(input.owner ? { owner: input.owner } : {}),
      ...(input.launchProfile ? { launchProfile: input.launchProfile } : {}),
      ...(input.env ? { env: input.env } : {}),
      background: inheritAgentBackground(input.background, parentAgent),
      ...(input.roleId
        ? {
            roleId: input.roleId,
            ...(input.executionProfileId ? { executionProfileId: input.executionProfileId } : {}),
            assignment: input.assignment,
            assignmentAssigner: input.callerAgentId
              ? { kind: "agent", agentId: input.callerAgentId }
              : { kind: "human-session" },
          }
        : {}),
    },
    prompt: trimmedPrompt ? trimmedPrompt : undefined,
    source: input.callerAgentId
      ? { kind: "agent-message", agentId: input.callerAgentId }
      : undefined,
    createdWorktree,
    background: input.runInBackground ?? true,
    promptFailure: input.promptFailure ?? "log",
  };
}

function resolveMcpParentAgent(
  agentManager: AgentManager,
  callerAgentId: string | undefined,
): ManagedAgent | null {
  return callerAgentId ? requireParentAgent(agentManager, callerAgentId) : null;
}

function recordMcpWorktreeProvision(input: {
  dependencies: CreateAgentCommandDependencies;
  input: CreateAgentFromMcpInput;
  transaction: CreateAgentTransaction;
  provider: string;
  resolvedCwd: string;
  createdWorktree: CreatePaseoWorktreeWorkflowResult | undefined;
}): void {
  input.transaction.createdWorktree = input.createdWorktree ?? null;
  if (input.createdWorktree) input.input.onWorktreeCreated?.(input.createdWorktree);
  if (!input.input.roleId || !input.createdWorktree) return;
  input.dependencies.agentManager.preflightRoleCreate({
    provider: input.provider,
    roleId: input.input.roleId,
    executionProfileId: input.input.executionProfileId,
    assignment: input.input.assignment,
    systemPrompt: input.input.config?.systemPrompt ?? undefined,
    cwd: input.resolvedCwd,
  });
}

function resolveMcpInitialCwd(
  input: CreateAgentFromMcpInput,
  parentAgent: ManagedAgent | null,
): string {
  if (!parentAgent) {
    return expandUserPath(input.cwd ?? process.cwd());
  }
  return resolveChildAgentCwd({
    parentCwd: parentAgent.cwd,
    requestedCwd: input.cwd,
    lockedCwd: input.callerContext?.lockedCwd,
    allowCustomCwd: input.callerContext?.allowCustomCwd ?? true,
  });
}

async function resolveMcpProviderCreateConfig(params: {
  dependencies: CreateAgentCommandDependencies;
  input: CreateAgentFromMcpInput;
  provider: string;
  resolvedCwd: string;
  parentAgent: ManagedAgent | null;
}): Promise<{ modeId?: string; providerOptions?: ProviderOptions }> {
  const passthroughConfig = params.input.config;
  return params.dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: params.resolvedCwd,
    provider: params.provider,
    requestedMode: params.input.mode ?? passthroughConfig?.modeId,
    providerOptions: mergeMcpProviderOptions(params.input),
    parent: params.parentAgent,
    // A role-bound child must not silently fall back to an approval-bearing
    // provider default when a caller omits `unattended`. Explicit mode remains
    // authoritative inside the bounded assignment.
    unattended: params.input.unattended ?? params.input.roleId !== undefined,
  });
}

function mergeMcpProviderOptions(input: CreateAgentFromMcpInput): ProviderOptions | undefined {
  if (!input.providerOptions) return input.config?.providerOptions;
  return { ...input.config?.providerOptions, ...input.providerOptions };
}

function buildMcpSessionConfig(params: {
  input: CreateAgentFromMcpInput;
  resolvedProviderModel: ResolvedProviderModel;
  provider: string;
  resolvedCwd: string;
  trimmedPrompt: string;
  resolvedMode?: string;
  resolvedProviderOptions?: ProviderOptions;
}): AgentSessionConfig {
  const passthroughConfig = params.input.config;
  const { provisionalTitle } = resolveCreateAgentTitles({
    configTitle: passthroughConfig?.title ?? params.input.title,
    initialPrompt: params.trimmedPrompt,
  });
  const providerOptions = params.resolvedProviderOptions ?? mergeMcpProviderOptions(params.input);
  const config: AgentSessionConfig = {
    ...passthroughConfig,
    provider: params.provider,
    cwd: params.resolvedCwd,
    modeId: params.resolvedMode ?? passthroughConfig?.modeId,
    model: params.resolvedProviderModel.model ?? passthroughConfig?.model,
    thinkingOptionId: params.input.thinking ?? passthroughConfig?.thinkingOptionId,
    internal: params.input.internal ?? passthroughConfig?.internal,
  };
  if (provisionalTitle) {
    config.title = provisionalTitle;
  }
  if (providerOptions) {
    config.providerOptions = providerOptions;
  }
  return config;
}

async function ensureWorkspaceForMcpCreate(
  dependencies: CreateAgentCommandDependencies,
  cwd: string,
  title: string,
  initialPrompt: string,
  workspaceIntent: McpWorkspaceIntent,
): Promise<string | undefined> {
  if (!dependencies.ensureWorkspaceForCreate) {
    return undefined;
  }
  return dependencies.ensureWorkspaceForCreate(
    cwd,
    { title, prompt: initialPrompt },
    workspaceIntent,
  );
}

async function sendInitialPrompt(
  dependencies: CreateAgentCommandDependencies,
  resolved: ResolvedCreateAgent,
  snapshot: ManagedAgent,
): Promise<{ started: boolean; liveSnapshot: ManagedAgent; error?: unknown }> {
  try {
    const prompt = resolved.prompt;
    if (prompt === undefined) {
      return { started: false, liveSnapshot: snapshot };
    }
    const liveSnapshot = await startCreatedAgentInitialPrompt({
      agentStorage: dependencies.agentStorage,
      agentManager: dependencies.agentManager,
      agentId: snapshot.id,
      snapshot,
      prompt,
      ...(resolved.uploadedImages ? { uploadedImages: resolved.uploadedImages } : {}),
      source: resolved.source,
      runOptions: resolved.runOptions,
      logger: resolved.promptLogger ?? dependencies.logger,
    });
    return { started: true, liveSnapshot };
  } catch (error) {
    if (resolved.promptFailure === "throw") {
      throw error;
    }
    if (resolved.promptFailure === "return-error") {
      return {
        started: false,
        liveSnapshot: dependencies.agentManager.getAgent(snapshot.id) ?? snapshot,
        error,
      };
    }
    dependencies.logger.error({ err: error, agentId: snapshot.id }, "Failed to run initial prompt");
    return { started: false, liveSnapshot: snapshot };
  }
}

function requireParentAgent(agentManager: AgentManager, parentAgentId: string): ManagedAgent {
  const parentAgent = agentManager.getAgent(parentAgentId);
  if (!parentAgent) {
    throw new Error(`Parent agent ${parentAgentId} not found`);
  }
  return parentAgent;
}

function resolveChildAgentCwd(params: {
  parentCwd: string;
  requestedCwd?: string;
  lockedCwd?: string;
  allowCustomCwd: boolean;
}): string {
  const lockedCwd = params.lockedCwd?.trim();
  if (lockedCwd) {
    return expandUserPath(lockedCwd);
  }

  const requestedCwd = params.requestedCwd?.trim();
  if (!requestedCwd || !params.allowCustomCwd) {
    return params.parentCwd;
  }

  return resolvePathFromBase(params.parentCwd, requestedCwd);
}

async function resolveMcpCwd(params: {
  dependencies: CreateAgentCommandDependencies;
  cwd: string;
  title: string;
  initialPrompt: string;
  workspaceIntent: McpWorkspaceIntent;
  worktree: CreateAgentFromMcpInput["worktree"];
}): Promise<{
  resolvedCwd: string;
  createdWorkspaceId?: string;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}> {
  const { dependencies, worktree } = params;
  if (!worktree) {
    return { resolvedCwd: params.cwd };
  }
  const shouldCreateWorktree = Boolean(
    worktree.worktreeName || worktree.refName || worktree.action || worktree.githubPrNumber,
  );
  if (!shouldCreateWorktree) {
    return { resolvedCwd: params.cwd };
  }
  if (
    worktree.worktreeName &&
    !worktree.baseBranch &&
    !worktree.refName &&
    !worktree.action &&
    worktree.githubPrNumber === undefined
  ) {
    throw new Error("baseBranch is required when creating a worktree");
  }
  const createdWorktree = await createMcpWorktree({
    input: {
      cwd: params.cwd,
      ...params.workspaceIntent,
      worktreeSlug: worktree.worktreeName,
      branchName: worktree.branchName,
      refName: worktree.refName,
      baseBranch: worktree.baseBranch,
      action: worktree.action,
      githubPrNumber: worktree.githubPrNumber,
      firstAgentContext: { title: params.title, prompt: params.initialPrompt },
      paseoHome: dependencies.paseoHome,
      worktreesRoot: dependencies.worktreesRoot,
    },
    createPaseoWorktree: dependencies.createPaseoWorktree,
  });
  return {
    resolvedCwd: createdWorktree.workspace.cwd,
    createdWorkspaceId: createdWorktree.workspace.workspaceId,
    createdWorktree,
  };
}

interface CreateMcpWorktreeOptions {
  input: CreatePaseoWorktreeInput;
  createPaseoWorktree: CreatePaseoWorktreeWorkflowFn | undefined;
}

async function createMcpWorktree(
  options: CreateMcpWorktreeOptions,
): Promise<CreatePaseoWorktreeWorkflowResult> {
  try {
    if (!options.createPaseoWorktree) {
      throw new Error("Paseo worktree service is not configured");
    }
    return await options.createPaseoWorktree(options.input);
  } catch (error) {
    throw toWorktreeRequestError(error);
  }
}

function requireAgentSubscriptions(
  dependencies: CreateAgentCommandDependencies,
): AgentSubscriptions {
  if (!dependencies.agentSubscriptions) throw new Error("Agent subscriptions are not configured");
  return dependencies.agentSubscriptions;
}
