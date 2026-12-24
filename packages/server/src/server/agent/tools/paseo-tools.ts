import { createHash, randomUUID } from "node:crypto";
import type { ChangeRequestWatches } from "../change-request-watches/index.js";
import { changeRequestStatusSchema } from "../../../services/change-request-source.js";
import { registerPluginTools } from "./plugin-tools.js";
import type { AgentSubscriptions } from "../agent-subscriptions/index.js";
import type {
  AgentMessageDelivery,
  AgentPromptSource,
  QueuedSenderHooks,
} from "../agent-messages/index.js";
import type { AgentMessageReceipt } from "../agent-messages/delivery.js";
import {
  describeSubscribedUpdates,
  TOP_LEVEL_QUEUED_PROMPT_GUIDANCE,
} from "../agent-messages/guidance.js";
import {
  createHostResolver,
  type HostOperation,
  type HostOperations,
  type ToolHosts,
} from "../host-operations/index.js";
import { AgentDirectory } from "../directory.js";
import { stat } from "node:fs/promises";
import { z } from "zod";
import {
  AssignmentEnvelopeSchema,
  type AssignmentEffectClass,
} from "@getpaseo/protocol/assignment-contract";
import type { PolicyOwner } from "@getpaseo/protocol/policy-owner";
import {
  COUNCIL_REPORT_RECEIPT_VERSION,
  COUNCIL_REPORT_RECEIPT_VERSION_LABEL,
} from "@getpaseo/protocol/council-labels";
import {
  CouncilPhaseSchema,
  CouncilSeatIntegritySchema,
  CouncilSeatReportReceiptSchema,
  CouncilSeatRoleSchema,
  CouncilTierSchema,
  type CouncilCaseRecord,
  type CouncilSeatReportReceipt,
  type CouncilSeatRole,
} from "@getpaseo/protocol/council/types";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { HostDirectorySchema } from "@getpaseo/protocol/hosts";
import { resolveWorkspaceIsolation } from "@getpaseo/protocol/workspace-isolation";
import { ensureValidJson } from "../../json-utils.js";
import { CompactUsageReportSchema, projectCompactUsageReport } from "./usage-projection.js";
import type { TargetUsageReport } from "../../plugins/usage-sources/index.js";
import { applyRecordPatch } from "../../record-patch.js";
import type { Logger } from "pino";

import type { AgentMode, AgentProvider, AgentSessionConfig } from "../agent-sdk-types.js";
import type { AgentManager, ManagedAgent } from "../agent-manager.js";
import { AgentActiveTurnBehaviorSchema } from "@getpaseo/protocol/messages";
import {
  buildAgentCheckpoint,
  type AgentCheckpointSources,
  type CheckpointCallerRelationship,
  type CheckpointCouncilSnapshot,
  type CheckpointPolicy,
  type CheckpointRoleActor,
} from "../agent-checkpoint.js";
import { readBeadsCheckpoint } from "../agent-checkpoint-adapter.js";
import {
  buildAgentEpisodeReport,
  EpisodeReportRequestSchema,
  type AgentEpisodeReportSources,
  type EpisodeActivitySource,
  type EpisodeAssignmentSource,
  type EpisodeHandoffSource,
  type EpisodeNotebookSource,
  type EpisodeProjectSource,
  type EpisodeReportRequest,
} from "../agent-episode-report.js";
import {
  AgentProfileLaunchReceiptSchema,
  AgentProfileSchema,
  PeerSubroleSchema,
  type AgentProfile,
  type AgentProfileLaunchReceipt,
  type PeerDelegationModelRoute,
  type PeerDelegationRunMode,
  type PeerSubrole,
  type DaemonPermission,
} from "@getpaseo/protocol/messages";
import type { DaemonConfigStore } from "../../daemon-config-store.js";
import { normalizeDaemonToolGroups, type ResolvedDaemonToolsConfig } from "../../tools-config.js";
import {
  BUILTIN_TOOL_METADATA,
  isBuiltInToolGroup,
  isToolAllowedInScope,
  type BuiltInToolName,
  type PaseoToolMetadata,
} from "./tool-metadata.js";
import { featuresFromControls } from "@getpaseo/protocol/option-controls";
import {
  orderPeerDelegationProfiles,
  resolvePeerDelegationProviderPriority,
  selectPeerDelegationProfileForSubrole,
  selectPeerDelegationProfiles,
} from "@getpaseo/protocol/peer-delegation-priority";
import {
  AgentFeatureSchema,
  AgentPermissionRequestPayloadSchema,
  AgentPermissionResponseSchema,
  AgentSnapshotPayloadSchema,
  WorkspaceScriptPayloadSchema,
} from "../../messages.js";
import { buildStoredAgentPayload, toAgentPayload } from "../agent-projections.js";
import {
  AgentDiscoveryItemSchema,
  toAgentMcpListItem,
  toWorkspaceMcpInspectPayload,
  toWorkspaceMcpListItem,
  WorkspaceDiscoveryItemSchema,
  WorkspaceInspectPayloadSchema,
} from "../discovery-projections.js";
import { summarizeAgentActivity } from "../activity-curator.js";
import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";
import {
  AgentNotFoundError,
  ensureUnarchivedAgentLoaded,
  hasPendingAgentInitialization,
  loadAgentHistory,
} from "../agent-loading.js";
import { isStoredAgentProviderAvailable } from "../../persistence-hooks.js";
import {
  killTerminalsForWorkspace,
  requireActiveWorkspaceForArchive,
  type ArchiveDependencies,
} from "../../workspace-archive-service.js";
import { createWorkspaceArchive, type WorkspaceArchive } from "../../workspace-archive/index.js";
import {
  createAgentCommand,
  formatProviderModel,
  type CreateAgentFromMcpInput,
} from "../create-agent/create.js";
import { inheritWorkspaceBackground } from "../create-agent/intent.js";
import type { VoiceCallerContext, VoiceSpeakHandler } from "../../voice-types.js";
import type { FirstAgentContext } from "../../messages.js";
import { everyMsToFiveFieldCron } from "@getpaseo/protocol/schedule/cadence";
import { expandUserPath, isSameOrDescendantPath, resolvePathFromBase } from "../../path-utils.js";
import { isRealpathInsideRoot } from "../../../utils/path.js";
import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import { encodeTerminalKeyInput } from "@getpaseo/protocol/terminal-key-input";
import { TerminalInputModeTracker } from "@getpaseo/protocol/terminal-input-mode";
import type {
  CreatePaseoWorktreeWorkflowFn,
  CreatePaseoWorktreeWorkflowResult,
} from "../../worktree-session.js";
import { computeNextRunAt, validateScheduleCadence } from "../../schedule/cron.js";
import {
  InvalidScheduleIdError,
  ScheduleNotFoundError,
  ScheduleStateConflictError,
  type ScheduleService,
} from "../../schedule/service.js";
import {
  ScheduleRunSchema,
  ScheduleSummarySchema,
  StoredScheduleSchema,
  type ScheduleCadence,
  type UpdateScheduleInput,
} from "@getpaseo/protocol/schedule/types";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import {
  AgentModelSchema,
  AgentProviderEnum,
  AgentStatusEnum,
  ProviderModeSchema,
  ProviderSummarySchema,
  parseDurationString,
  resolveRequiredProviderModel,
  sanitizePermissionRequest,
  serializeSnapshotWithMetadata,
  toScheduleSummary,
  waitForAgentWithTimeout,
} from "../mcp-shared.js";
import {
  resolveLocalSenderTitle,
  sendPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "../agent-prompt.js";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  ChatMessageSchema,
  ChatRoomDetailSchema,
  type ChatMessage,
} from "@getpaseo/protocol/chat/types";
import { LaunchContractReceiptSchema } from "@getpaseo/protocol/launch-contract";
import type { FileBackedChatService } from "../../chat/chat-service.js";
import { postChatMessageWithMentions } from "../../chat/post.js";
import { respondToAgentPermission } from "../permission-response.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
  setAgentModeCommand,
  updateAgentCommand,
  validateAgentLabelUpdate,
} from "../lifecycle-command.js";
import type { ForgeService } from "../../../services/forge-service.js";
import type { WorkspaceGitService } from "../../workspace-git-service.js";
import {
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import { resolveRegisteredProjectForWorkspaceCwd } from "../../project/harness-binding-scope.js";
import { checkoutFromPersistedWorkspacePlacement } from "../../workspace-registry-model.js";
import {
  projectWorkspaceDescriptorRecord,
  resolveWorkspaceDescriptorName,
  WorkspaceDirectory,
} from "../../workspace-directory.js";
import type { WorkspaceRuntimeStore } from "../../workspace-runtime-store/index.js";
import { resolveWorktreeSourceCwd } from "../../workspace-source.js";
import type { WorkspaceScriptsService } from "../../session/workspace-scripts/workspace-scripts-service.js";
import {
  type ArchiveCommandDependencies,
  type CreatePaseoWorktreeCommandInput,
  createPaseoWorktreeCommand,
} from "../../worktree/commands.js";
import { registerBrowserTools } from "../../browser-tools/tools.js";
import type { BrowserToolsBroker } from "../../browser-tools/broker.js";
import { registerBeadsTools } from "../../beads/beads-tools.js";
import { registerProjectNotebookTools } from "../../project/project-notebook-tools.js";
import { beadsActorForAgent, type BeadsService } from "../../beads/beads-service.js";
import { DEFAULT_HARNESS_PROJECT_METADATA_PATH } from "../../project/harness-bootstrap-defaults.js";
import { inspectHarnessProjectMetadata } from "../../project/harness-project-metadata-file.js";
import {
  inspectProjectNotebook,
  type ProjectNotebookRevision,
} from "../../../utils/project-notebook-file.js";
import {
  SupervisorNotebookRecordSchema,
  type SupervisorNotebookRecord,
} from "@getpaseo/protocol/notebook-record";
import {
  PaseoToolInputError,
  type PaseoToolCatalog,
  type PaseoToolConfig,
  type PaseoToolDefinition,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "./types.js";
import { isPaseoToolEnabled } from "../paseo-tool-policy.js";
import {
  isPeerDelegationProviderAdmitted,
  type ProviderOverride,
  type ProviderPaseoToolsPolicy,
} from "@getpaseo/protocol/provider-config";
import { getUnattendedModeId } from "@getpaseo/protocol/provider-manifest";
import {
  policyOwnerForRoleBinding,
  toRoleBindingReceipt,
  type PersistedRoleBinding,
} from "../role-binding.js";
import { toLaunchContractReceipt } from "../launch-contract.js";
import {
  PaseoRoleIdSchema,
  RoleBindingReceiptSchema,
  type RoleBindingInjectionMethod,
  type PaseoRoleId,
} from "@getpaseo/protocol/role-binding";
import { noWriteModeForInjectionMethod } from "../assignment-capability-boundary.js";
import {
  ManualCoordinationSignalKindSchema,
  CoordinationSignalResolutionSchema,
  CoordinationSignalSchema,
} from "@getpaseo/protocol/coordination-signal";
import { requestCoordinationSignal, resolveCoordinationSignal } from "../coordination-signals.js";
import {
  LeadHandoffPacketSchema,
  LeadHandoffTransitionSchema,
  PrepareLeadHandoffInputSchema,
} from "@getpaseo/protocol/lead-handoff";
import {
  assertAgentPromptLease,
  prepareLeadHandoff,
  transitionLeadHandoff,
} from "../lead-handoffs.js";
import type { CouncilCaseStore } from "../../council/council-case-store.js";
import { createAgentCallerPolicy } from "../agent-caller-policy.js";

export interface PaseoToolHostDependencies {
  resolveTargetUsageReports?: (
    targets: { provider: string; model?: string }[],
  ) => Promise<TargetUsageReport[][]>;
  agentMessages?: () => AgentMessageDelivery;
  changeRequestWatches?: ChangeRequestWatches;
  agentSubscriptions?: () => AgentSubscriptions;
  serverId?: string;
  hosts?: () => ToolHosts;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager?: TerminalManager | null;
  getDaemonTcpPort?: () => number | null;
  scheduleService?: ScheduleService | null;
  chatService?: FileBackedChatService | null;
  councilCaseStore?: Pick<
    CouncilCaseStore,
    "list" | "create" | "assertSeatLaunch" | "assignSeat" | "recordSeat"
  > | null;
  resolveAgentIdentifier?: (
    identifier: string,
  ) => Promise<{ ok: true; agentId: string } | { ok: false; error: string }>;
  sendAgentMessage?: (agentId: string, text: string) => Promise<void>;
  sendAgentMessageAtSafeBoundary?: (agentId: string, text: string) => Promise<void>;
  providerSnapshotManager: ProviderSnapshotManager;
  daemonConfigStore?: Pick<DaemonConfigStore, "get">;
  github?: ForgeService;
  workspaceGitService?: Pick<
    WorkspaceGitService,
    "listWorktrees" | "resolveRepoRoot" | "invalidateWorktrees" | "scheduleRefreshForCwd"
  >;
  projectConfigStore: ArchiveDependencies["projectConfigStore"];
  findWorkspaceIdForCwd?: ArchiveDependencies["findWorkspaceIdForCwd"];
  worktreeManagers?: ArchiveDependencies["worktreeManagers"];
  workspaceArchiveOperations?: ArchiveDependencies["workspaceArchiveOperations"];
  /** Centralized daemon WorkspaceArchive factory; when provided, skips re-assembling archive deps. */
  createWorkspaceArchive?: (overrides?: Partial<ArchiveDependencies>) => WorkspaceArchive;
  assertWorkspaceAutomationAllowed?: ArchiveDependencies["assertWorkspaceAutomationAllowed"];
  isCheckoutUntrusted?: ArchiveDependencies["isCheckoutUntrusted"];
  listActiveWorkspaces?: ArchiveDependencies["listActiveWorkspaces"];
  archiveWorkspaceRecord?: ArchiveDependencies["archiveWorkspaceRecord"];
  emitWorkspaceUpdatesForWorkspaceIds?: ArchiveDependencies["emitWorkspaceUpdatesForWorkspaceIds"];
  workspaceRegistry?: Pick<WorkspaceRegistry, "get" | "listActive" | "upsert" | "update">;
  projectRegistry?: Pick<ProjectRegistry, "get" | "list">;
  workspaceRuntimeStore?: WorkspaceRuntimeStore;
  getArchivingAt?: (workspaceId: string) => string | null;
  createDirectoryWorkspace?: (
    cwd: string,
    title?: string | null,
    projectId?: string,
    context?: {
      background?: boolean;
      callerWorkspaceId?: string;
      metadata?: Record<string, JsonValue>;
    },
  ) => Promise<PersistedWorkspaceRecord>;
  createManagedDirectoryWorkspace?: (input: {
    workspaceId?: string;
    title?: string | null;
    metadata?: Record<string, JsonValue>;
    background?: boolean;
    callerWorkspaceId?: string;
  }) => Promise<PersistedWorkspaceRecord>;
  workspaceScripts?: Pick<WorkspaceScriptsService, "list" | "launch" | "stop">;
  markWorkspaceArchiving?: ArchiveDependencies["markWorkspaceArchiving"];
  clearWorkspaceArchiving?: ArchiveDependencies["clearWorkspaceArchiving"];
  lifecycle?: ArchiveDependencies["lifecycle"];
  createPaseoWorktree?: CreatePaseoWorktreeWorkflowFn;
  // Mints a fresh directory workspace for a cwd and returns its id.
  ensureWorkspaceForCreate?: (
    cwd: string,
    firstAgentContext?: FirstAgentContext,
    context?: { background?: boolean; callerWorkspaceId?: string },
  ) => Promise<string>;
  rollbackWorkspaceAfterFailedCreate?: (workspaceId: string) => Promise<void>;
  rollbackWorktreeAfterFailedCreate?: (
    createdWorktree: CreatePaseoWorktreeWorkflowResult,
  ) => Promise<void>;
  toolsConfig?: ResolvedDaemonToolsConfig;
  allowedPermissions?: ReadonlySet<DaemonPermission>;
  // COMPAT(legacyBrowserToolsOption): added in v0.18.2, prefer toolsConfig.groups.browser.
  browserToolsEnabled?: boolean;
  browserToolsBroker?: BrowserToolsBroker | null;
  beadsService?: BeadsService | null;
  paseoToolPolicy?: ProviderPaseoToolsPolicy;
  paseoHome?: string;
  worktreesRoot?: string;
  /**
   * ID of the agent that is using this tool catalog.
   * Used for cwd/mode inheritance when agents spawn child agents.
   */
  callerAgentId?: string;
  /**
   * Optional resolver for session-bound speak handlers.
   * Used by hidden voice agents to narrate through daemon-managed TTS.
   */
  resolveSpeakHandler?: (callerAgentId: string) => VoiceSpeakHandler | null;
  resolveCallerContext?: (callerAgentId: string) => VoiceCallerContext | null;
  enableVoiceTools?: boolean;
  voiceOnly?: boolean;
  logger: Logger;
}

type LaunchableAgentProfile = AgentProfile & { model: string };

const ExecutionProfileBindingReceiptSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  definitionDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});

function councilSeatLaunch(
  labels: Readonly<Record<string, string>> | undefined,
): { caseId: string; role: CouncilSeatRole } | null {
  const caseId = labels?.["council.case_id"]?.trim();
  if (!caseId) return null;
  const role = CouncilSeatRoleSchema.parse(labels?.["council.role"]);
  return { caseId, role };
}

function requireCouncilReportContext(
  labels: Readonly<Record<string, string>>,
  agentId: string,
  reportSentinels: (role: CouncilSeatRole) => {
    startSentinel: string;
    endSentinel: string;
  },
): {
  roomId: string;
  kickoffMessageId: string;
  startSentinel: string;
  endSentinel: string;
} {
  const roomId = labels["council.room_id"]?.trim();
  const kickoffMessageId = labels["council.kickoff_message_id"]?.trim();
  const seatRole = CouncilSeatRoleSchema.safeParse(labels["council.role"]);
  if (!roomId || !kickoffMessageId || !seatRole.success) {
    throw new Error(
      `Council seat '${agentId}' is missing daemon-issued Room, kickoff, or role labels`,
    );
  }
  const sentinels = reportSentinels(seatRole.data);
  if (
    labels["council.report_start_sentinel"] !== sentinels.startSentinel ||
    labels["council.report_end_sentinel"] !== sentinels.endSentinel
  ) {
    throw new Error(`Council seat '${agentId}' has invalid report sentinel labels`);
  }
  return { roomId, kickoffMessageId, ...sentinels };
}

function assertCouncilSeatTerminal(agent: ManagedAgent): void {
  if (agent.lifecycle !== "idle" && agent.lifecycle !== "closed") {
    throw new Error(
      `Council seat '${agent.id}' is not terminal; current lifecycle is '${agent.lifecycle}'`,
    );
  }
  if (
    agent.lastError ||
    (agent.attention?.requiresAttention && agent.attention.attentionReason === "error")
  ) {
    throw new Error(`Council seat '${agent.id}' ended with an error`);
  }
}

function requireCouncilKickoff(input: {
  messages: readonly ChatMessage[];
  roomId: string;
  kickoffMessageId: string;
  callerAgentId: string;
  caseId: string;
  assertBody(body: string, caseId: string): void;
}): ChatMessage {
  const kickoff = input.messages.find((message) => message.id === input.kickoffMessageId);
  if (
    !kickoff ||
    kickoff.roomId !== input.roomId ||
    kickoff.authorAgentId !== input.callerAgentId ||
    kickoff.authorKind !== "agent"
  ) {
    throw new Error(`Council '${input.caseId}' kickoff receipt is unavailable or invalid`);
  }
  input.assertBody(kickoff.body, input.caseId);
  return kickoff;
}

function requireCouncilReport(input: {
  messages: readonly ChatMessage[];
  roomId: string;
  reportMessageId: string;
  agentId: string;
  kickoff: ChatMessage;
  startSentinel: string;
  endSentinel: string;
}): ChatMessage {
  const report = input.messages.find((message) => message.id === input.reportMessageId);
  if (
    !report ||
    report.roomId !== input.roomId ||
    report.authorAgentId !== input.agentId ||
    report.authorKind !== "agent"
  ) {
    throw new Error(
      `Council report '${input.reportMessageId}' is not authored by Peer '${input.agentId}' in Room '${input.roomId}'`,
    );
  }
  if (report.createdAt < input.kickoff.createdAt) {
    throw new Error(`Council report '${input.reportMessageId}' predates the Council kickoff`);
  }
  const reportLines = report.body.trim().split(/\r?\n/u);
  if (
    reportLines[0] !== input.startSentinel ||
    reportLines.at(-1) !== input.endSentinel ||
    reportLines.slice(1, -1).every((line) => line.trim().length === 0)
  ) {
    throw new Error(
      `Council report '${input.reportMessageId}' does not satisfy ${input.startSentinel}..${input.endSentinel}`,
    );
  }
  return report;
}

async function validateCouncilSeatReportReceipt(input: {
  agentManager: AgentManager;
  chatService: FileBackedChatService;
  target: Pick<ManagedAgent | StoredAgentRecord, "labels" | "roleBinding">;
  callerAgentId: string;
  caseId: string;
  agentId: string;
  phase: "sealed" | "review" | "audit" | "verdict";
  reportMessageId?: string;
}): Promise<CouncilSeatReportReceipt> {
  if (input.phase === "sealed") {
    throw new Error("A valid Council seat must advance beyond the sealed phase");
  }
  const liveTarget = input.agentManager.getAgent(input.agentId);
  if (!liveTarget) {
    throw new Error(
      `Council seat '${input.agentId}' must be loaded so its terminal lifecycle can be audited`,
    );
  }
  assertCouncilSeatTerminal(liveTarget);
  if (!input.reportMessageId) {
    throw new Error("integrity=valid requires reportMessageId from the Peer post_room receipt");
  }

  if (!input.target.roleBinding) {
    throw new Error(`Council seat '${input.agentId}' has no pinned role policy`);
  }
  const councilPolicy = input.agentManager.resolveSlpPolicyForRoleBinding(
    input.target.roleBinding,
  ).councilPolicy;
  const context = requireCouncilReportContext(
    input.target.labels,
    input.agentId,
    councilPolicy.reportSentinels,
  );
  const messages = await input.chatService.readMessages({ room: context.roomId, limit: 100 });
  const kickoff = requireCouncilKickoff({
    messages,
    callerAgentId: input.callerAgentId,
    ...context,
    caseId: input.caseId,
    assertBody: (body, caseId) => councilPolicy.assertKickoffBody({ body, caseId }),
  });
  const report = requireCouncilReport({
    messages,
    roomId: context.roomId,
    reportMessageId: input.reportMessageId,
    agentId: input.agentId,
    kickoff,
    startSentinel: context.startSentinel,
    endSentinel: context.endSentinel,
  });
  return {
    roomId: context.roomId,
    kickoffMessageId: context.kickoffMessageId,
    reportMessageId: input.reportMessageId,
    reportDigest: createHash("sha256").update(report.body).digest("hex"),
    authorAgentId: input.agentId,
    startSentinel: context.startSentinel,
    endSentinel: context.endSentinel,
    createdAt: report.createdAt,
  };
}

function assertCouncilSeatRecordAuthority(input: {
  target: Pick<ManagedAgent | StoredAgentRecord, "labels" | "roleBinding" | "workspaceId">;
  callerAgentId: string;
  callerWorkspaceId: string | undefined;
  caseId: string;
  agentId: string;
}): void {
  if (input.target.roleBinding?.roleId !== "peer") {
    throw new Error("A Council seat must be a role-bound Peer");
  }
  if (getParentAgentIdFromLabels(input.target.labels) !== input.callerAgentId) {
    throw new Error("A Lead may record only its own direct Peer child");
  }
  if (
    input.callerWorkspaceId &&
    input.target.workspaceId &&
    input.target.workspaceId !== input.callerWorkspaceId
  ) {
    throw new Error("A Council seat must belong to the Lead workspace");
  }
  if (input.target.labels["council.case_id"] !== input.caseId) {
    throw new Error(`Peer '${input.agentId}' is not a seat in Council '${input.caseId}'`);
  }
}

async function updateCouncilCompatibilityReceipt(input: {
  agentManager: AgentManager;
  logger: Logger;
  agentId: string;
  caseId: string;
  phase: "sealed" | "review" | "audit" | "verdict";
  integrity: "unspecified" | "valid" | "compromised" | "missing" | "redundant";
  disposition?: string;
  reportReceipt?: CouncilSeatReportReceipt;
}): Promise<void> {
  const labels: Record<string, string> = {
    "council.phase": input.phase,
    "council.integrity": input.integrity,
  };
  if (input.disposition) labels["council.disposition"] = input.disposition;
  if (input.reportReceipt) {
    labels["council.report_message_id"] = input.reportReceipt.reportMessageId;
    labels["council.report_digest"] = input.reportReceipt.reportDigest;
    labels["council.report_created_at"] = input.reportReceipt.createdAt;
    labels[COUNCIL_REPORT_RECEIPT_VERSION_LABEL] = COUNCIL_REPORT_RECEIPT_VERSION;
  }

  try {
    const result = await updateAgentCommand(
      { agentManager: input.agentManager },
      { agentId: input.agentId, labels },
      { allowCouncilLabels: true },
    );
    if (!result.accepted) {
      throw new Error(result.error ?? "Council compatibility label update was rejected");
    }
  } catch (error) {
    input.logger.warn(
      { agentId: input.agentId, caseId: input.caseId, error },
      "Canonical Council seat recorded but compatibility labels were not updated",
    );
  }
}

async function assertCanonicalCouncilSeatLaunch(input: {
  launch: { caseId: string; role: CouncilSeatRole } | null;
  store: PaseoToolHostDependencies["councilCaseStore"];
  callerAgentId: string | undefined;
  workspaceId: string | null;
}): Promise<void> {
  if (!input.launch) return;
  if (!input.callerAgentId || !input.store) {
    throw new Error("Council seat launch requires a Lead-owned canonical Council case");
  }
  await input.store.assertSeatLaunch(
    input.launch.caseId,
    input.launch.role,
    input.callerAgentId,
    input.workspaceId,
  );
}

function createCouncilSeatAssignmentHooks(input: {
  launch: { caseId: string; role: CouncilSeatRole } | null;
  store: PaseoToolHostDependencies["councilCaseStore"];
  callerAgentId: string | undefined;
  workspaceId: string | null;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
}): Pick<CreateAgentFromMcpInput, "onCreated"> {
  const { launch, callerAgentId, store } = input;
  if (!launch || !callerAgentId || !store) return {};
  return {
    onCreated: async ({ agentId }) => {
      try {
        await store.assignSeat({
          caseId: launch.caseId,
          role: launch.role,
          agentId,
          parentAgentId: callerAgentId,
          workspaceId: input.workspaceId,
        });
      } catch (error) {
        await archiveAgentCommand(
          {
            agentManager: input.agentManager,
            agentStorage: input.agentStorage,
            logger: input.logger,
          },
          agentId,
        ).catch((archiveError) => {
          input.logger.error(
            { archiveError, agentId, caseId: launch.caseId },
            "Failed to archive an unassigned Council seat",
          );
        });
        throw error;
      }
    },
  };
}

function formatPeerRouteList(routes: readonly PeerDelegationModelRoute[]): string[] {
  return routes.map((route) => formatProviderModel(route.provider, route.model));
}

function selectPeerLaunchProfile(input: {
  profileIds: readonly string[];
  profiles: readonly AgentProfile[];
  requestedProfileId?: string;
  requestedSubrole?: PeerSubrole;
  defaultSubrole?: PeerSubrole;
  providerPriority?: readonly string[];
}): AgentProfile {
  if (input.profileIds.length === 0) {
    throw new Error(
      "Lead-to-Peer creation is blocked because no Agent Profiles are Human-approved",
    );
  }
  const profilesById = new Map(input.profiles.map((profile) => [profile.id, profile]));
  if (input.requestedProfileId !== undefined) {
    if (!input.profileIds.includes(input.requestedProfileId)) {
      throw new Error(
        `Peer Agent Profile '${input.requestedProfileId}' is not allowed by the Human-configured policy`,
      );
    }
    const requested = profilesById.get(input.requestedProfileId);
    if (!requested) {
      throw new Error(
        `Peer Agent Profile '${input.requestedProfileId}' no longer exists; call list_profiles and choose an exact returned ID`,
      );
    }
    if (input.requestedSubrole && requested.peerSubrole !== input.requestedSubrole) {
      const profileSubrole = requested.peerSubrole
        ? `'${requested.peerSubrole}'`
        : "no Peer subrole";
      throw new Error(
        `Peer Agent Profile '${requested.name}' (${requested.id}) is tagged for ${profileSubrole} and cannot satisfy requested subrole '${input.requestedSubrole}'`,
      );
    }
    return requested;
  }

  const available = input.profileIds.flatMap((id) => {
    const candidate = profilesById.get(id);
    return candidate ? [candidate] : [];
  });
  if (available.length === 0) {
    throw new Error(
      "The Human-approved Peer Agent Profiles no longer exist; ask the Human to update Agents settings",
    );
  }
  const selectedSubrole = input.requestedSubrole ?? input.defaultSubrole;
  if (selectedSubrole) {
    const selected = selectPeerDelegationProfileForSubrole(
      available,
      available.map((profile) => profile.id),
      input.providerPriority,
      selectedSubrole,
    );
    if (!selected) {
      throw new Error(
        `No Human-approved Peer Agent Profile is tagged for subrole '${selectedSubrole}'; choose an exact launchProfileId or update Agents settings`,
      );
    }
    return selected;
  }
  if (available.length > 1) {
    throw new Error(
      `Select an exact Human-approved Peer Agent Profile with launchProfileId: ${available
        .map((candidate) => `${candidate.name} (${candidate.id})`)
        .join(", ")}`,
    );
  }
  return available[0];
}

function projectLaunchProfileReceipt(profile: LaunchableAgentProfile | undefined): {
  launchProfile?: AgentProfileLaunchReceipt;
} {
  if (!profile) return {};
  return {
    launchProfile: {
      id: profile.id,
      name: profile.name,
      ...(profile.peerSubrole ? { peerSubrole: profile.peerSubrole } : {}),
    },
  };
}

function resolvePeerPolicyProviderRoute(
  requestedProvider: string,
  allowedRoutes: readonly PeerDelegationModelRoute[] | undefined,
): string {
  if (allowedRoutes?.length === 0) {
    throw new Error(
      "Lead-to-Peer creation is disabled by the Human-configured Peer delegation model policy",
    );
  }
  if (requestedProvider || allowedRoutes === undefined) return requestedProvider;
  if (allowedRoutes.length === 1) {
    const onlyRoute = allowedRoutes[0];
    return formatProviderModel(onlyRoute.provider, onlyRoute.model);
  }
  throw new Error(
    `Select an exact Human-approved Peer provider/model route: ${formatPeerRouteList(allowedRoutes).join(", ")}`,
  );
}

function assertPeerPolicyAllowsRoute(
  providerRoute: string,
  provider: string,
  model: string | undefined,
  allowedRoutes: readonly PeerDelegationModelRoute[] | undefined,
): void {
  if (
    allowedRoutes === undefined ||
    allowedRoutes.some((route) => route.provider === provider && route.model === model)
  ) {
    return;
  }
  throw new Error(
    `Peer route '${providerRoute}' is not allowed by the Human-configured policy. Allowed routes: ${formatPeerRouteList(allowedRoutes).join(", ") || "none"}`,
  );
}

function resolvePeerPolicyMode(input: {
  provider: string;
  modes: readonly AgentMode[];
  defaultModeId: string | null | undefined;
  runMode: PeerDelegationRunMode;
}): string {
  const { provider, modes, defaultModeId, runMode } = input;
  if (runMode === "unattended") {
    const unattendedMode = modes.find((mode) => mode.isUnattended === true);
    if (unattendedMode) return unattendedMode.id;
    const manifestUnattendedModeId = getUnattendedModeId(provider);
    if (manifestUnattendedModeId && modes.some((mode) => mode.id === manifestUnattendedModeId)) {
      return manifestUnattendedModeId;
    }
    throw new Error(
      `Provider '${provider}' has no qualified unattended mode for Human-approved Peer delegation`,
    );
  }

  const defaultMode = modes.find((mode) => mode.id === defaultModeId);
  if (defaultMode && defaultMode.isUnattended !== true) return defaultMode.id;
  const guardedMode =
    modes.find((mode) => mode.isUnattended !== true && mode.colorTier !== "planning") ??
    modes.find((mode) => mode.isUnattended !== true);
  if (guardedMode) return guardedMode.id;
  throw new Error(`Provider '${provider}' has no guarded mode for Human-approved Peer delegation`);
}

function registerConfiguredBeadsTools(
  options: PaseoToolHostDependencies,
  registerTool: Parameters<typeof registerBeadsTools>[0]["registerTool"],
): void {
  if (!options.callerAgentId || !options.beadsService || !options.workspaceRegistry) return;
  const roleBinding = resolveCatalogRoleBinding(options.agentManager, options.callerAgentId);
  if (!roleBinding) return;
  registerBeadsTools({
    registerTool,
    service: options.beadsService,
    agentStorage: options.agentStorage,
    workspaceRegistry: options.workspaceRegistry,
    projectRegistry: options.projectRegistry,
    callerAgentId: options.callerAgentId,
    roleId: roleBinding.roleId,
  });
}

function registerConfiguredProjectNotebookTools(
  options: PaseoToolHostDependencies,
  registerTool: Parameters<typeof registerBeadsTools>[0]["registerTool"],
): void {
  if (!options.callerAgentId || !options.workspaceRegistry || !options.projectRegistry) return;
  const roleBinding = resolveCatalogRoleBinding(options.agentManager, options.callerAgentId);
  if (!roleBinding) return;
  registerProjectNotebookTools({
    registerTool,
    agentStorage: options.agentStorage,
    workspaceRegistry: options.workspaceRegistry,
    projectRegistry: options.projectRegistry,
    callerAgentId: options.callerAgentId,
    roleId: roleBinding.roleId,
  });
}

function resolveCatalogRoleBinding(agentManager: AgentManager, agentId: string) {
  const resolver = (
    agentManager as AgentManager & {
      getRoleBindingForToolCatalog?: AgentManager["getRoleBindingForToolCatalog"];
    }
  ).getRoleBindingForToolCatalog;
  return typeof resolver === "function"
    ? resolver.call(agentManager, agentId)
    : agentManager.getAgent(agentId)?.roleBinding;
}

function resolveOptionalCatalogRoleBinding(
  agentManager: AgentManager,
  agentId: string | undefined,
) {
  return agentId ? resolveCatalogRoleBinding(agentManager, agentId) : undefined;
}

function projectFoundationLaunchReceipts(
  agent: Pick<ManagedAgent, "roleBinding" | "launchContract">,
  options?: { includeExecutionProfile?: boolean },
) {
  return {
    ...(agent.roleBinding ? { roleBinding: toRoleBindingReceipt(agent.roleBinding) } : {}),
    ...(agent.launchContract
      ? { launchContract: toLaunchContractReceipt(agent.launchContract) }
      : {}),
    ...(options?.includeExecutionProfile && agent.roleBinding?.executionProfile
      ? { executionProfile: agent.roleBinding.executionProfile }
      : {}),
  };
}

function resolveCoordinationDescriptions(
  agentManager: AgentManager,
  hasCallerRoleBinding: boolean,
  resolvePolicy: () => ReturnType<AgentManager["resolveSlpPolicyForRoleBinding"]>,
) {
  const hasResolver = hasCallerRoleBinding
    ? typeof (
        agentManager as AgentManager & {
          resolveSlpPolicyForRoleBinding?: AgentManager["resolveSlpPolicyForRoleBinding"];
        }
      ).resolveSlpPolicyForRoleBinding === "function"
    : typeof (
        agentManager as AgentManager & {
          resolveActiveSlpPolicy?: AgentManager["resolveActiveSlpPolicy"];
        }
      ).resolveActiveSlpPolicy === "function";
  const unavailable = "Requires an active bundled role policy.";
  const fallback = {
    prepareLeadHandoff: unavailable,
    transitionLeadHandoff: unavailable,
    signalAgent: unavailable,
    askAttentionQuestion: unavailable,
    resolveAgentSignal: unavailable,
  };
  if (!hasResolver) return fallback;
  try {
    return resolvePolicy().coordinationPolicy.descriptions;
  } catch (error) {
    if (hasCallerRoleBinding) throw error;
    return fallback;
  }
}

function resolveCatalogCoordinationDescriptions(input: {
  agentManager: AgentManager;
  callerRoleBinding: PersistedRoleBinding | undefined;
  resolveSlpPolicy: () => ReturnType<AgentManager["resolveSlpPolicyForRoleBinding"]>;
}) {
  if (input.callerRoleBinding && !isSlpPolicyBinding(input.callerRoleBinding)) {
    return {
      prepareLeadHandoff: "Unsupported for this pinned policy owner.",
      transitionLeadHandoff: "Unsupported for this pinned policy owner.",
      signalAgent: "Unsupported for this pinned policy owner.",
      askAttentionQuestion: "Unsupported for this pinned policy owner.",
      resolveAgentSignal: "Unsupported for this pinned policy owner.",
    };
  }
  return resolveCoordinationDescriptions(
    input.agentManager,
    input.callerRoleBinding !== undefined,
    input.resolveSlpPolicy,
  );
}

type CheckpointToolRegistrar = (
  name: BuiltInToolName,
  config: PaseoToolConfig,
  handler: (
    input: { agentId: string; report?: EpisodeReportRequest },
    context: PaseoToolExecutionContext,
  ) => Promise<PaseoToolResult>,
) => void;

function registerAgentCheckpointTool(input: {
  callerAgentId: string | undefined;
  options: PaseoToolHostDependencies;
  registerTool: CheckpointToolRegistrar;
}): void {
  const callerAgentId = input.callerAgentId;
  if (!callerAgentId) return;
  input.registerTool(
    "get_agent_checkpoint",
    {
      title: "Get agent checkpoint",
      description:
        "Read a bounded, evidence-backed checkpoint for an exact agent relationship. This is read-only: it reports lifecycle, pending permission, coordination, canonical Council, and exact target-bound Beads evidence without inferring completion or acceptance. An explicit report request adds bounded task-episode lineage and activity analysis without loading a provider session or granting writer, Beads, acceptance, or rule-promotion authority.",
      inputSchema: {
        agentId: z.string().trim().min(1),
        report: EpisodeReportRequestSchema.optional(),
      },
    },
    async ({ agentId, report }, context) => {
      if (report) {
        const reportRequest = EpisodeReportRequestSchema.parse(report);
        const result = await buildProductionAgentEpisodeReport({
          options: input.options,
          callerAgentId,
          targetAgentId: agentId,
          request: reportRequest,
          signal: context.signal,
        });
        return {
          content: [],
          structuredContent: ensureValidJson(result),
        };
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          checkpoint: await buildProductionAgentCheckpoint({
            options: input.options,
            callerAgentId,
            targetAgentId: agentId,
            signal: context.signal,
          }),
        }),
      };
    },
  );
}

function executionProfileInputShape(enabled: boolean): z.ZodRawShape {
  if (!enabled) {
    return {};
  }
  return {
    executionProfile: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Optional execution profile ID owned by the selected role policy."),
  };
}

function executionProfileOutputShape(enabled: boolean): z.ZodRawShape {
  if (!enabled) {
    return {};
  }
  return { executionProfile: ExecutionProfileBindingReceiptSchema.optional() };
}

function resolveExecutionProfileRequest(
  parsedArgs: object,
  callerRoleId: string | undefined,
  resolvePolicy: () => ReturnType<AgentManager["resolveSlpPolicyForRoleBinding"]>,
) {
  if (!("executionProfile" in parsedArgs) || parsedArgs.executionProfile === undefined) {
    return undefined;
  }
  return resolvePolicy().executionProfilePolicy.resolveCreateRequest({
    value: parsedArgs.executionProfile,
    callerRoleId,
    requestedRole: "role" in parsedArgs ? parsedArgs.role : undefined,
  });
}

type AgentScopedRoleTopologyAction =
  | {
      kind: "create_agent";
      requestedRole: PaseoRoleId | undefined;
      requestedEffectClass: AssignmentEffectClass | undefined;
      requestedExternalEffects: readonly string[] | undefined;
    }
  | { kind: "send_agent_prompt"; targetAgentId: string };

function hasSupervisorDelegationLease(caller: StoredAgentRecord): boolean {
  return (
    caller.roleBinding?.roleId === "supervisor" &&
    caller.roleBinding.assignmentContract?.envelope.effectClass === "delegation"
  );
}

function hasLeadDelegationAuthority(caller: StoredAgentRecord): boolean {
  if (caller.roleBinding?.roleId !== "lead") return false;
  const effectClass = caller.roleBinding.assignmentContract?.envelope.effectClass;
  return effectClass === "mutating" || effectClass === "delegation";
}

function assertRoleBoundCreateAuthorized(
  caller: StoredAgentRecord,
  requestedRole: PaseoRoleId | undefined,
): void {
  const callerRole = caller.roleBinding?.roleId;
  if (callerRole === "lead") {
    if (requestedRole === "peer" && hasLeadDelegationAuthority(caller)) return;
    if (requestedRole === "peer") {
      throw new Error(
        "A role-bound Lead needs Work & coordinate or Coordinate only authority to create a Peer",
      );
    }
    throw new Error("A role-bound Lead may create only a role-bound Peer");
  }
  if (callerRole === "supervisor") {
    if (hasSupervisorDelegationLease(caller) && requestedRole === "lead") return;
    throw new Error(
      "A role-bound Supervisor may create only a role-bound Lead under a Human-issued delegation assignment",
    );
  }
  throw new Error(`Role-bound ${callerRole} agents cannot use create_agent`);
}

function assertRoleBoundPromptAuthorized(input: {
  caller: StoredAgentRecord;
  callerAgentId: string;
  target: StoredAgentRecord | null;
  targetAgentId: string;
}): void {
  const { target } = input;
  if (!target) {
    throw new Error(`Target agent ${input.targetAgentId} is unavailable in durable storage`);
  }
  const callerRole = input.caller.roleBinding?.roleId;
  const isDirectChild = getParentAgentIdFromLabels(target.labels) === input.callerAgentId;
  if (callerRole === "lead") {
    if (
      hasLeadDelegationAuthority(input.caller) &&
      target.roleBinding?.roleId === "peer" &&
      isDirectChild
    ) {
      return;
    }
    if (!hasLeadDelegationAuthority(input.caller)) {
      throw new Error(
        "A role-bound Lead needs Work & coordinate or Coordinate only authority to prompt a Peer",
      );
    }
    throw new Error("A role-bound Lead may prompt only its own direct Peer child");
  }
  if (callerRole === "supervisor") {
    if (
      hasSupervisorDelegationLease(input.caller) &&
      target.roleBinding?.roleId === "lead" &&
      isDirectChild
    ) {
      return;
    }
    throw new Error(
      "A role-bound Supervisor may prompt only its own direct Lead child under a Human-issued delegation assignment",
    );
  }
  throw new Error(`Role-bound ${callerRole} agents cannot use send_agent_prompt`);
}

async function assertAgentScopedRoleTopologyAuthorized(params: {
  agentStorage: AgentStorage;
  callerAgentId: string | undefined;
  action: AgentScopedRoleTopologyAction;
}): Promise<void> {
  if (!params.callerAgentId) {
    return;
  }

  const caller = await params.agentStorage.get(params.callerAgentId);
  if (!caller) {
    throw new Error(`Caller agent ${params.callerAgentId} is unavailable in durable storage`);
  }
  const callerRole = caller.roleBinding?.roleId;
  if (!callerRole) {
    return;
  }
  if (params.action.kind === "create_agent") {
    assertRoleBoundCreateAuthorized(caller, params.action.requestedRole);
    const callerExternalEffects = new Set(
      (caller.roleBinding?.assignmentContract?.envelope.resourceGrants?.externalEffects ?? []).map(
        (grant) => grant.trim(),
      ),
    );
    const deniedExternalEffects = (params.action.requestedExternalEffects ?? [])
      .map((grant) => grant.trim())
      .filter((grant) => !callerExternalEffects.has(grant));
    if (deniedExternalEffects.length > 0) {
      throw new Error(
        `A role-bound Lead may grant a Peer only its own external access grants; denied: ${deniedExternalEffects.join("; ")}`,
      );
    }
    return;
  }
  assertRoleBoundPromptAuthorized({
    caller,
    callerAgentId: params.callerAgentId,
    target: await params.agentStorage.get(params.action.targetAgentId),
    targetAgentId: params.action.targetAgentId,
  });
}

/**
 * A queued message is handed over after the tool call returns, so delivery asks again whether its
 * role-bound sender may still send it. It reads the storage cache: the answer must be synchronous.
 */
async function queuedSenderAuthorization(
  agentStorage: AgentStorage,
  callerAgentId: string,
  targetAgentId: string,
): Promise<(() => void) | undefined> {
  if (!(await agentStorage.get(callerAgentId))?.roleBinding) return undefined;
  return () => {
    const caller = agentStorage.getCached(callerAgentId);
    if (!caller) {
      throw new Error(`Caller agent ${callerAgentId} is unavailable in durable storage`);
    }
    // A released write lease changes no role or parent label, so the topology alone would pass.
    assertAgentPromptLease(caller);
    const target = agentStorage.getCached(targetAgentId);
    assertRoleBoundPromptAuthorized({ caller, callerAgentId, target, targetAgentId });
  };
}

/**
 * Rebuilds the sender hooks of a queued message restored after a restart, which lost the
 * closures it was admitted with. A role-bound sender is authorized again from durable records;
 * a local sender whose record is gone is refused.
 */
export async function restoreQueuedSender(
  dependencies: { agentStorage: AgentStorage; serverId: string },
  recipientId: string,
  source: AgentPromptSource,
): Promise<QueuedSenderHooks> {
  const { agentStorage } = dependencies;
  if (source.kind !== "agent-message") return {};
  // Another daemon's agent never had a local authority check.
  if (source.serverId && source.serverId !== dependencies.serverId) return {};
  const callerAgentId = source.agentId;
  if (!(await agentStorage.get(callerAgentId))) {
    return {
      authorize: () => {
        throw new Error(`Caller agent ${callerAgentId} is unavailable in durable storage`);
      },
    };
  }
  return { authorize: await queuedSenderAuthorization(agentStorage, callerAgentId, recipientId) };
}

function policyOwnersMatch(left: PolicyOwner, right: PolicyOwner): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "legacy-core" || right.kind === "legacy-core") return true;
  return (
    left.pluginId === right.pluginId &&
    left.generationDigest === right.generationDigest &&
    left.policyVersion === right.policyVersion
  );
}

function isSlpPolicyBinding(binding: PersistedRoleBinding): boolean {
  const owner = policyOwnerForRoleBinding(binding);
  return owner.kind === "legacy-core" || owner.pluginId === "slp";
}

function resolveBinding(
  record: StoredAgentRecord | null,
  live: Pick<ManagedAgent, "roleBinding"> | null,
): PersistedRoleBinding | undefined {
  return record?.roleBinding ?? live?.roleBinding;
}

function hasCurrentBeadsStatusCheckpoint(record: StoredAgentRecord): boolean {
  const assignmentDigest = record.roleBinding?.assignmentContract?.receipt.assignmentDigest;
  return Boolean(
    assignmentDigest && record.beadsStatusCheckpoint?.assignmentDigest === assignmentDigest,
  );
}

function resolveCheckpointRelationship(input: {
  callerAgentId: string;
  caller: StoredAgentRecord;
  targetAgentId: string;
  target: StoredAgentRecord | null;
  targetLive: ManagedAgent | null;
}): CheckpointCallerRelationship {
  if (input.callerAgentId === input.targetAgentId) return "self";
  if (!input.target) return "unrelated";

  const targetBinding = resolveBinding(input.target, input.targetLive);
  const parentAgentId = getParentAgentIdFromLabels(input.target.labels);
  if (
    input.caller.roleBinding?.roleId === "lead" &&
    hasLeadDelegationAuthority(input.caller) &&
    targetBinding?.roleId === "peer" &&
    parentAgentId === input.callerAgentId
  ) {
    return "owns-target";
  }
  if (
    input.caller.roleBinding?.roleId === "supervisor" &&
    hasSupervisorDelegationLease(input.caller) &&
    targetBinding?.roleId === "lead" &&
    parentAgentId === input.callerAgentId
  ) {
    return "supervises-target";
  }
  return "unrelated";
}

/**
 * Translate the persisted role profile into the checkpoint policy's semantic
 * action ceiling. The mapping is deliberately narrower than the raw tool
 * list: each action is emitted only when the exact selected tool and current
 * assignment effect class can carry that operation.
 */
function resolveCheckpointAllowedActions(binding: PersistedRoleBinding): string[] | null {
  const selectedTools = binding.roleProfile?.allowedTools;
  if (!selectedTools) return null;
  const tools = new Set(selectedTools);
  const actions: string[] = [];
  if (binding.roleId === "lead" && tools.has("send_agent_prompt")) {
    actions.push("request_status_update");
  }
  if (
    binding.roleId === "peer" &&
    binding.assignment?.mutationBoundary.mode !== "no-write" &&
    (tools.has("beads_create") || tools.has("beads_update") || tools.has("post_room"))
  ) {
    actions.push("continue_bounded_work");
  }
  if (binding.roleId === "peer" && tools.has("post_room")) {
    actions.push("handback_with_evidence");
  }
  if (
    binding.roleId === "supervisor" &&
    (tools.has("ask_attention_question") || tools.has("signal_agent"))
  ) {
    actions.push("flag_to_human");
  }
  return actions;
}

function toCheckpointActor(
  agentId: string,
  record: StoredAgentRecord | null,
  live: Pick<ManagedAgent, "roleBinding"> | null,
): CheckpointRoleActor {
  const binding = resolveBinding(record, live);
  return {
    agentId,
    roleId: binding?.roleId ?? null,
    assignment: binding?.assignment ?? null,
  };
}

function toCheckpointCouncilSnapshot(council: CouncilCaseRecord): CheckpointCouncilSnapshot {
  return {
    caseId: council.id,
    phase: council.phase,
    parentAgentId: council.parentAgentId,
    seats: council.seats.map((seat) => ({
      role: seat.role,
      agentId: seat.agentId,
      phase: seat.phase,
      integrity: seat.integrity,
      hasReportReceipt: seat.reportReceipt !== null,
      reportReceiptPointer: seat.reportReceipt?.reportMessageId ?? null,
      disposition: seat.disposition,
    })),
  };
}

async function readCheckpointCouncil(input: {
  store: Pick<CouncilCaseStore, "list"> | null | undefined;
  callerAgentId: string;
  targetAgentId: string;
  relationship: CheckpointCallerRelationship;
  targetWorkspaceId: string | undefined;
}): Promise<CheckpointCouncilSnapshot | null> {
  if (!input.store) return null;
  try {
    const candidates = (await input.store.list()).filter((council) => {
      const targetIsCaseOwner = council.parentAgentId === input.targetAgentId;
      const targetIsSeat = council.seats.some((seat) => seat.agentId === input.targetAgentId);
      if (!targetIsCaseOwner && !targetIsSeat) return false;
      if (
        (input.relationship === "owns-target" || input.relationship === "supervises-target") &&
        council.parentAgentId !== input.callerAgentId
      ) {
        return false;
      }
      if (
        input.targetWorkspaceId !== undefined &&
        council.workspaceId !== null &&
        council.workspaceId !== input.targetWorkspaceId
      ) {
        return false;
      }
      return true;
    });
    return candidates.length === 1 ? toCheckpointCouncilSnapshot(candidates[0]!) : null;
  } catch {
    return null;
  }
}

async function readCheckpointBeads(input: {
  options: PaseoToolHostDependencies;
  callerAgentId: string;
  targetAgentId: string;
  target: StoredAgentRecord;
  targetBinding: PersistedRoleBinding | undefined;
  signal?: AbortSignal;
}) {
  const issueIds = input.targetBinding?.assignmentContract?.envelope.resourceGrants?.beadsIssueIds;
  if (!issueIds || issueIds.length === 0) return { accessible: true as const, issue: null };
  if (issueIds.length !== 1) {
    return {
      accessible: false as const,
      reason: "exact Beads issue-to-target binding is unavailable",
    };
  }
  const workspaceId = input.target.workspaceId;
  if (!workspaceId || !input.options.workspaceRegistry || !input.options.beadsService) {
    return { accessible: false as const, reason: "Beads checkpoint is unavailable" };
  }
  const workspace = await input.options.workspaceRegistry.get(workspaceId).catch(() => null);
  if (!workspace || workspace.archivedAt) {
    return { accessible: false as const, reason: "Beads checkpoint is unavailable" };
  }
  const { projectId } = workspace;
  if (!projectId) {
    return { accessible: false as const, reason: "target workspace has no project" };
  }
  if (input.options.projectRegistry) {
    const project = await input.options.projectRegistry.get(projectId).catch(() => null);
    if (!project || project.archivedAt) {
      return { accessible: false as const, reason: "Beads checkpoint is unavailable" };
    }
  }
  const snapshot = await readBeadsCheckpoint({
    service: input.options.beadsService,
    project: {
      projectId,
      actor: beadsActorForAgent(input.callerAgentId),
    },
    targetAgentId: input.targetAgentId,
    binding: { issueId: issueIds[0]!, targetAgentId: input.targetAgentId },
    // BeadsService.get exposes issue metadata, not a complete dependency read.
    // Keep dependency disposition UNKNOWN instead of promoting dependency_count.
    dependencies: { complete: false, openDependencyCount: null },
    signal: input.signal,
  });
  return snapshot.accessible
    ? snapshot
    : { accessible: false as const, reason: "Beads checkpoint is unavailable" };
}

function checkpointReadAuthorizationReason(input: {
  target: StoredAgentRecord | null;
  relationship: CheckpointCallerRelationship;
  ownerMatches: boolean;
}): string {
  if (!input.target) return "target lifecycle record is unavailable";
  if (input.relationship === "unrelated") {
    return "caller has no authorized relationship to target";
  }
  if (!input.ownerMatches) return "caller and target policy generations do not match";
  return "relationship and pinned policy owner are authorized";
}

function resolveCheckpointOwnerMatch(
  callerBinding: PersistedRoleBinding,
  targetBinding: PersistedRoleBinding | undefined,
): boolean {
  if (!targetBinding) return true;
  try {
    return policyOwnersMatch(
      policyOwnerForRoleBinding(callerBinding),
      policyOwnerForRoleBinding(targetBinding),
    );
  } catch {
    return false;
  }
}

function resolveCheckpointPendingPermission(targetLive: ManagedAgent | null) {
  if (!targetLive) return null;
  const request = Array.from(targetLive.pendingPermissions.values())[0];
  return request ? { key: request.id, requestedAt: null } : null;
}

function requireCheckpointCaller(input: {
  caller: StoredAgentRecord | null;
  callerBinding: PersistedRoleBinding | undefined;
}): { caller: StoredAgentRecord; callerBinding: PersistedRoleBinding } {
  if (!input.caller) throw new Error("checkpoint_policy_generation_unavailable");
  if (!input.callerBinding || !isSlpPolicyBinding(input.callerBinding)) {
    throw new Error("checkpoint_policy_generation_unavailable");
  }
  return { caller: input.caller, callerBinding: input.callerBinding };
}

async function resolveCheckpointTarget(input: {
  options: PaseoToolHostDependencies;
  callerAgentId: string;
  targetAgentId: string;
  caller: StoredAgentRecord;
  targetLive: ManagedAgent | null;
}): Promise<StoredAgentRecord | null> {
  const target =
    input.targetAgentId === input.callerAgentId
      ? input.caller
      : await input.options.agentStorage.get(input.targetAgentId);
  if (target?.internal || input.targetLive?.internal) {
    throw new Error("checkpoint_target_unavailable");
  }
  return target;
}

function isCheckpointReadAuthorized(
  target: StoredAgentRecord | null,
  relationship: CheckpointCallerRelationship,
  ownerMatches: boolean,
): boolean {
  return Boolean(target) && relationship !== "unrelated" && ownerMatches;
}

async function resolveCheckpointBeads(input: {
  options: PaseoToolHostDependencies;
  callerAgentId: string;
  targetAgentId: string;
  caller: StoredAgentRecord;
  target: StoredAgentRecord;
  targetBinding: PersistedRoleBinding | undefined;
  readAuthorized: boolean;
  signal?: AbortSignal;
}) {
  if (!input.readAuthorized) return { accessible: true as const, issue: null };
  const issueIds = input.targetBinding?.assignmentContract?.envelope.resourceGrants?.beadsIssueIds;
  if (!issueIds || issueIds.length === 0) return { accessible: true as const, issue: null };
  if (!hasCurrentBeadsStatusCheckpoint(input.caller)) {
    return { accessible: false as const, reason: "Beads checkpoint is unavailable" };
  }
  return readCheckpointBeads({
    options: input.options,
    callerAgentId: input.callerAgentId,
    targetAgentId: input.targetAgentId,
    target: input.target,
    targetBinding: input.targetBinding,
    signal: input.signal,
  });
}

interface ProductionCheckpointResolution {
  checkpoint: ReturnType<typeof buildAgentCheckpoint>;
  sources: AgentCheckpointSources;
  checkpointPolicy: CheckpointPolicy;
  caller: StoredAgentRecord;
  callerBinding: PersistedRoleBinding;
  target: StoredAgentRecord | null;
  targetLive: ManagedAgent | null;
  targetBinding: PersistedRoleBinding | undefined;
  relationship: CheckpointCallerRelationship;
}

async function resolveProductionAgentCheckpoint(input: {
  options: PaseoToolHostDependencies;
  callerAgentId: string;
  targetAgentId: string;
  signal?: AbortSignal;
}): Promise<ProductionCheckpointResolution> {
  const caller = await input.options.agentStorage.get(input.callerAgentId);
  const callerLive = input.options.agentManager.getAgent(input.callerAgentId);
  const { caller: resolvedCaller, callerBinding } = requireCheckpointCaller({
    caller,
    callerBinding: resolveBinding(caller, callerLive),
  });

  const targetLive = input.options.agentManager.getAgent(input.targetAgentId);
  const target = await resolveCheckpointTarget({
    options: input.options,
    callerAgentId: input.callerAgentId,
    targetAgentId: input.targetAgentId,
    caller: resolvedCaller,
    targetLive,
  });

  const targetBinding = resolveBinding(target, targetLive);
  const relationship = resolveCheckpointRelationship({
    callerAgentId: input.callerAgentId,
    caller: resolvedCaller,
    targetAgentId: input.targetAgentId,
    target,
    targetLive,
  });
  const ownerMatches = resolveCheckpointOwnerMatch(callerBinding, targetBinding);
  const readAuthorized = isCheckpointReadAuthorized(target, relationship, ownerMatches);
  const actor = toCheckpointActor(input.targetAgentId, target, targetLive);
  const callerActor = toCheckpointActor(input.callerAgentId, resolvedCaller, callerLive);
  const targetWorkspaceId = target?.workspaceId ?? targetLive?.workspaceId;
  const council = readAuthorized
    ? await readCheckpointCouncil({
        store: input.options.councilCaseStore,
        callerAgentId: input.callerAgentId,
        targetAgentId: input.targetAgentId,
        relationship,
        targetWorkspaceId,
      })
    : null;
  const beads = target
    ? await resolveCheckpointBeads({
        options: input.options,
        callerAgentId: input.callerAgentId,
        targetAgentId: input.targetAgentId,
        caller: resolvedCaller,
        target,
        targetBinding,
        readAuthorized,
        signal: input.signal,
      })
    : { accessible: true as const, issue: null };
  const sources: AgentCheckpointSources = {
    now: new Date(),
    caller: callerActor,
    target: actor,
    readAuthorization: {
      authorized: readAuthorized,
      reason: checkpointReadAuthorizationReason({ target, relationship, ownerMatches }),
    },
    callerContext: {
      relationshipToTarget: relationship,
      allowedActions: resolveCheckpointAllowedActions(callerBinding),
    },
    targetLifecycle: targetLive?.lifecycle ?? target?.lastStatus ?? null,
    pendingPermission: resolveCheckpointPendingPermission(targetLive),
    coordinationSignals: target?.coordinationSignals ?? [],
    council,
    beads,
  };
  let checkpointPolicy: CheckpointPolicy;
  try {
    checkpointPolicy =
      input.options.agentManager.resolveSlpPolicyForRoleBinding(callerBinding).checkpointPolicy;
  } catch {
    // A checkpoint is useful only when the caller's pinned SLP generation is
    // available. Do not expose resolver details (or accidentally let a
    // non-SLP contribution masquerade as SLP) through this read-only tool.
    throw new Error("checkpoint_policy_generation_unavailable");
  }
  return {
    checkpoint: buildAgentCheckpoint(sources, checkpointPolicy),
    sources,
    checkpointPolicy,
    caller: resolvedCaller,
    callerBinding,
    target,
    targetLive,
    targetBinding,
    relationship,
  };
}

async function buildProductionAgentCheckpoint(input: {
  options: PaseoToolHostDependencies;
  callerAgentId: string;
  targetAgentId: string;
  signal?: AbortSignal;
}): Promise<ReturnType<typeof buildAgentCheckpoint>> {
  return (await resolveProductionAgentCheckpoint(input)).checkpoint;
}

const EPISODE_NOTEBOOK_RECORD_MARKER = "<!-- paseo-supervisor-notebook-record-v1 -->";
const MAX_EPISODE_NOTEBOOK_BYTES = 128 * 1024;
const MAX_EPISODE_NOTEBOOK_RECORDS = 64;
const MAX_EPISODE_HANDOFF_PACKETS = 32;

function episodeAssignmentSource(
  binding: PersistedRoleBinding | undefined,
): EpisodeAssignmentSource | null {
  const contract = binding?.assignmentContract;
  if (!contract) return null;
  return {
    receipt: contract.receipt,
    objective: contract.envelope.objective,
    effectClass: contract.envelope.effectClass,
    roleId: contract.receipt.roleId,
    handbackAndStop: contract.envelope.handbackAndStop,
    evidence: contract.envelope.evidence,
  };
}

function unavailableEpisodeActivity(reason: string): EpisodeActivitySource {
  return { status: "unavailable", rows: [], truncated: false, reason };
}

function unavailableEpisodeNotebook(reason: string): EpisodeNotebookSource {
  return {
    status: "unavailable",
    location: null,
    revision: null,
    records: [],
    parseErrors: 0,
    reason,
  };
}

function unavailableEpisodeHandoff(reason: string): EpisodeHandoffSource {
  return { status: "unavailable", packets: [], reason };
}

function unavailableEpisodeProject(
  reason: string,
  status: EpisodeProjectSource["status"] = "unavailable",
): EpisodeProjectSource {
  return {
    status,
    projectId: null,
    workspaceId: null,
    cwd: null,
    rootPath: null,
    reason,
  };
}

function episodeProjectIdentityIsCurrent(input: {
  target: StoredAgentRecord;
  binding: NonNullable<PersistedRoleBinding["harnessBinding"]>;
  workspace: { workspaceId: string; cwd: string };
  project: { projectId: string; rootPath: string };
  workspaceRoot: string;
}): boolean {
  return (
    input.target.workspaceId === input.binding.workspaceId &&
    input.workspace.workspaceId === input.binding.workspaceId &&
    input.workspace.cwd === input.binding.workspaceRoot &&
    input.project.projectId === input.binding.projectId &&
    input.project.rootPath === input.binding.projectRoot &&
    input.target.cwd === input.binding.cwd &&
    isRealpathInsideRoot(input.workspaceRoot, input.target.cwd)
  );
}

async function resolveEpisodeProjectTopology(
  projectRegistry: Pick<ProjectRegistry, "list">,
  target: StoredAgentRecord,
  workspaceRoot: string,
  projectId: string,
): Promise<"available" | "unavailable" | "stale" | "ambiguous"> {
  const registeredProjects = await projectRegistry.list().catch(() => null);
  if (!registeredProjects) return "unavailable";
  const topology = resolveRegisteredProjectForWorkspaceCwd({
    cwd: target.cwd,
    workspaceRoot,
    projectId,
    registeredProjects,
  });
  if (topology.status === "allowed") return "available";
  return topology.reason === "ambiguous_registered_roots" ? "ambiguous" : "stale";
}

function episodeProjectTopologyReason(status: "unavailable" | "stale" | "ambiguous"): string {
  if (status === "unavailable") return "registered project topology is unavailable";
  if (status === "ambiguous") return "registered workspace/project topology is ambiguous";
  return "registered workspace/project topology does not own target cwd";
}

async function readEpisodeProjectSource(
  options: PaseoToolHostDependencies,
  target: StoredAgentRecord | null,
  targetBinding: PersistedRoleBinding | undefined,
): Promise<EpisodeProjectSource> {
  if (!target?.workspaceId || !options.workspaceRegistry || !options.projectRegistry) {
    return unavailableEpisodeProject("registered workspace/project source is unavailable");
  }
  const binding = targetBinding?.harnessBinding;
  if (!binding?.workspaceRoot) {
    return unavailableEpisodeProject("target harness project identity is missing", "stale");
  }
  const workspace = await options.workspaceRegistry.get(target.workspaceId).catch(() => null);
  if (!workspace || workspace.archivedAt) {
    return unavailableEpisodeProject("target workspace is unavailable or archived");
  }
  if (!workspace.projectId) {
    return unavailableEpisodeProject("target workspace has no project");
  }
  const project = await options.projectRegistry.get(workspace.projectId).catch(() => null);
  if (!project || project.archivedAt) {
    return unavailableEpisodeProject("target project is unavailable or archived");
  }
  const workspaceRoot = workspace.cwd ?? project.rootPath;
  if (!episodeProjectIdentityIsCurrent({ target, binding, workspace, project, workspaceRoot })) {
    return unavailableEpisodeProject(
      "target harness project/workspace/cwd identity is stale",
      "stale",
    );
  }
  const topologyStatus = await resolveEpisodeProjectTopology(
    options.projectRegistry,
    target,
    workspaceRoot,
    project.projectId,
  );
  if (topologyStatus !== "available") {
    return unavailableEpisodeProject(episodeProjectTopologyReason(topologyStatus), topologyStatus);
  }
  return {
    status: "available",
    projectId: project.projectId,
    workspaceId: workspace.workspaceId,
    cwd: target.cwd,
    rootPath: project.rootPath,
  };
}

async function readEpisodeActivitySource(
  agentManager: AgentManager,
  targetAgentId: string,
  request: EpisodeReportRequest,
): Promise<EpisodeActivitySource> {
  try {
    // Reading stored history never loads or resumes a provider session, and the
    // explicit request supplies the hard row cap.
    const fetched = await agentManager.fetchTimeline(targetAgentId, {
      direction: "tail",
      limit: request.window.maxActivityItems,
    });
    const rows = fetched.rows.slice(0, request.window.maxActivityItems);
    const truncated = fetched.hasOlder || fetched.rows.length > rows.length;
    if (fetched.staleCursor) {
      return {
        status: "stale",
        rows,
        truncated,
        reason: "durable activity cursor is stale",
      };
    }
    if (fetched.reset || fetched.gap) {
      return {
        status: "ambiguous",
        rows,
        truncated,
        reason: "durable activity contains a reset or sequence gap",
      };
    }
    return { status: "available", rows, truncated };
  } catch {
    return unavailableEpisodeActivity("durable activity source is unavailable");
  }
}

function parseEpisodeNotebookRecords(content: string): {
  records: SupervisorNotebookRecord[];
  parseErrors: number;
} {
  const lines = content.split(/\r?\n/u);
  const records: SupervisorNotebookRecord[] = [];
  let parseErrors = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.trim() !== EPISODE_NOTEBOOK_RECORD_MARKER) continue;
    const payload = lines[index + 1]?.trim();
    if (!payload) {
      parseErrors += 1;
      continue;
    }
    const parsed = SupervisorNotebookRecordSchema.safeParse(safeParseEpisodeJson(payload));
    if (!parsed.success) {
      parseErrors += 1;
      continue;
    }
    if (records.length < MAX_EPISODE_NOTEBOOK_RECORDS) {
      records.push(parsed.data);
    } else {
      parseErrors += 1;
    }
    index += 1;
  }
  return { records, parseErrors };
}

function safeParseEpisodeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function sameEpisodeNotebookRevision(
  left: ProjectNotebookRevision,
  right: NonNullable<EpisodeReportRequest["notebookRevision"]>,
): boolean {
  return left.mtimeMs === right.mtimeMs && left.size === right.size && left.sha256 === right.sha256;
}

type EpisodeNotebookLocationResolution = { location: string } | { source: EpisodeNotebookSource };

interface EpisodeNotebookIdentityFields {
  notebookId: string;
  location: string;
}

function episodeNotebookIdentityConflict(input: {
  projectId: string;
  claim?: EpisodeNotebookIdentityFields;
  durableIdentity?: EpisodeNotebookIdentityFields;
  targetBinding: PersistedRoleBinding | undefined;
}): string | null {
  if (
    input.claim &&
    input.durableIdentity &&
    (input.claim.notebookId !== input.durableIdentity.notebookId ||
      input.claim.location !== input.durableIdentity.location)
  ) {
    return "durable notebook identity does not match its writer claim";
  }
  const binding = input.targetBinding?.harnessBinding;
  const bindingNotebook = binding?.notebook;
  if (binding?.projectId && binding.projectId !== input.projectId) {
    return "target harness binding project does not match registry";
  }
  const configuredIdentity = input.durableIdentity ?? input.claim;
  if (
    bindingNotebook &&
    configuredIdentity &&
    (bindingNotebook.notebookId !== configuredIdentity.notebookId ||
      bindingNotebook.location !== configuredIdentity.location)
  ) {
    return "target harness notebook binding is stale";
  }
  if (bindingNotebook && !input.claim && bindingNotebook.designatedWriterId !== null) {
    return "target harness notebook claim was revoked";
  }
  return null;
}

function resolveEpisodeNotebookLocation(
  project: EpisodeProjectSource,
  targetBinding: PersistedRoleBinding | undefined,
): EpisodeNotebookLocationResolution {
  const metadata = inspectHarnessProjectMetadata(
    project.rootPath!,
    DEFAULT_HARNESS_PROJECT_METADATA_PATH,
  );
  if (metadata.status === "unreadable") {
    return { source: unavailableEpisodeNotebook("harness metadata is unreadable") };
  }
  if (metadata.status === "corrupt") {
    return {
      source: { ...unavailableEpisodeNotebook("harness metadata is corrupt"), status: "ambiguous" },
    };
  }

  const claim = metadata.status === "valid" ? metadata.metadata.supervisorNotebook : undefined;
  const durableIdentity =
    metadata.status === "valid" ? metadata.metadata.supervisorNotebookIdentity : undefined;
  const conflict = episodeNotebookIdentityConflict({
    projectId: project.projectId!,
    claim,
    durableIdentity,
    targetBinding,
  });
  if (conflict) {
    return {
      source: {
        ...unavailableEpisodeNotebook(conflict),
        status: "stale",
      },
    };
  }

  const location =
    durableIdentity?.location ??
    claim?.location ??
    targetBinding?.harnessBinding?.notebook?.location;
  if (!location) {
    return {
      source: {
        status: "missing",
        location: null,
        revision: null,
        records: [],
        parseErrors: 0,
        reason: "no durable supervisor notebook claim is present",
      },
    };
  }
  return { location };
}

function readEpisodeNotebookFile(
  projectRoot: string,
  location: string,
  request: EpisodeReportRequest,
): EpisodeNotebookSource {
  const snapshot = inspectProjectNotebook(projectRoot, location);
  if (snapshot.status === "missing") {
    return {
      status: "missing",
      location,
      revision: null,
      records: [],
      parseErrors: 0,
      reason: "designated supervisor notebook file is missing",
    };
  }
  if (snapshot.status === "unreadable") {
    return {
      status: "unavailable",
      location,
      revision: null,
      records: [],
      parseErrors: 0,
      reason: "designated supervisor notebook file is unreadable",
    };
  }
  if (snapshot.revision.size > MAX_EPISODE_NOTEBOOK_BYTES) {
    return {
      status: "ambiguous",
      location,
      revision: snapshot.revision,
      records: [],
      parseErrors: 0,
      reason: "designated supervisor notebook exceeds the bounded report size",
    };
  }
  if (
    request.notebookRevision &&
    !sameEpisodeNotebookRevision(snapshot.revision, request.notebookRevision)
  ) {
    return {
      status: "stale",
      location,
      revision: snapshot.revision,
      records: [],
      parseErrors: 0,
      reason: "designated supervisor notebook revision does not match the request",
    };
  }
  const parsed = parseEpisodeNotebookRecords(snapshot.content);
  return {
    status: parsed.parseErrors > 0 ? "ambiguous" : "available",
    location,
    revision: snapshot.revision,
    records: parsed.records,
    parseErrors: parsed.parseErrors,
    ...(parsed.parseErrors > 0
      ? { reason: "one or more notebook record markers were invalid or exceeded the bound" }
      : {}),
  };
}

function readEpisodeNotebookSource(
  project: EpisodeProjectSource,
  targetBinding: PersistedRoleBinding | undefined,
  request: EpisodeReportRequest,
): EpisodeNotebookSource {
  if (project.status !== "available" || !project.rootPath || !project.projectId) {
    return unavailableEpisodeNotebook("registered project source is unavailable");
  }
  const resolved = resolveEpisodeNotebookLocation(project, targetBinding);
  return "source" in resolved
    ? resolved.source
    : readEpisodeNotebookFile(project.rootPath, resolved.location, request);
}

function readEpisodeHandoffSource(target: StoredAgentRecord | null): EpisodeHandoffSource {
  if (!target) return unavailableEpisodeHandoff("target lifecycle record is unavailable");
  const packets = target.leadHandoffs ?? [];
  if (packets.length > MAX_EPISODE_HANDOFF_PACKETS) {
    return {
      status: "ambiguous",
      packets: packets.slice(-MAX_EPISODE_HANDOFF_PACKETS),
      reason: "handoff packet history exceeded the bounded report limit",
    };
  }
  return { status: "available", packets };
}

function episodeSourcesForResolution(
  resolution: ProductionCheckpointResolution,
  project: EpisodeProjectSource,
  activity: EpisodeActivitySource,
  notebook: EpisodeNotebookSource,
  handoff: EpisodeHandoffSource,
  authorizedSources: boolean,
): AgentEpisodeReportSources {
  return {
    callerAgentId: resolution.sources.caller.agentId,
    targetAgentId: resolution.sources.target.agentId,
    callerRoleId: resolution.sources.caller.roleId,
    relationshipToTarget: resolution.relationship,
    readAuthorization: resolution.sources.readAuthorization,
    checkpoint: resolution.checkpoint,
    assignment: authorizedSources ? episodeAssignmentSource(resolution.targetBinding) : null,
    project,
    beads: resolution.sources.beads,
    activity,
    notebook,
    handoff,
  };
}

async function buildProductionAgentEpisodeReport(input: {
  options: PaseoToolHostDependencies;
  callerAgentId: string;
  targetAgentId: string;
  request: EpisodeReportRequest;
  signal?: AbortSignal;
}): Promise<{
  checkpoint: ReturnType<typeof buildAgentCheckpoint>;
  episodeReport: ReturnType<typeof buildAgentEpisodeReport>;
}> {
  const resolution = await resolveProductionAgentCheckpoint(input);
  const episodePolicy = resolution.checkpointPolicy.episodeReport;
  if (!episodePolicy) throw new Error("episode_report_policy_generation_unavailable");

  if (!resolution.sources.readAuthorization.authorized) {
    const sources = episodeSourcesForResolution(
      resolution,
      unavailableEpisodeProject("episode report authorization denied"),
      unavailableEpisodeActivity("episode report authorization denied"),
      unavailableEpisodeNotebook("episode report authorization denied"),
      unavailableEpisodeHandoff("episode report authorization denied"),
      false,
    );
    return {
      checkpoint: resolution.checkpoint,
      episodeReport: buildAgentEpisodeReport(sources, input.request, episodePolicy),
    };
  }

  const project = await readEpisodeProjectSource(
    input.options,
    resolution.target,
    resolution.targetBinding,
  );
  const assignment = episodeAssignmentSource(resolution.targetBinding);
  const issueIds =
    resolution.targetBinding?.assignmentContract?.envelope.resourceGrants?.beadsIssueIds;
  const exactProject =
    project.status === "available" && project.projectId === input.request.projectId;
  const exactAssignment = Boolean(
    assignment &&
    assignment.receipt.assignmentDigest === input.request.assignmentDigest &&
    assignment.objective === input.request.objective,
  );
  const exactIssueGrant = issueIds?.length === 1 && issueIds[0] === input.request.issueId;
  if (!exactProject || !exactAssignment || !exactIssueGrant) {
    const sources = episodeSourcesForResolution(
      resolution,
      project,
      unavailableEpisodeActivity(
        "episode identity did not match; bounded activity was not fetched",
      ),
      unavailableEpisodeNotebook("episode identity did not match; notebook was not fetched"),
      unavailableEpisodeHandoff("episode identity did not match; handoff history was not fetched"),
      true,
    );
    return {
      checkpoint: resolution.checkpoint,
      episodeReport: buildAgentEpisodeReport(sources, input.request, episodePolicy),
    };
  }

  const activity = await readEpisodeActivitySource(
    input.options.agentManager,
    input.targetAgentId,
    input.request,
  );
  const notebook = readEpisodeNotebookSource(project, resolution.targetBinding, input.request);
  const handoff = readEpisodeHandoffSource(resolution.target);
  const sources = episodeSourcesForResolution(
    resolution,
    project,
    activity,
    notebook,
    handoff,
    true,
  );
  return {
    checkpoint: resolution.checkpoint,
    episodeReport: buildAgentEpisodeReport(sources, input.request, episodePolicy),
  };
}

interface ProviderSummary {
  id: AgentProvider;
  label: string;
  description: string;
  enabled: boolean;
  modes: AgentMode[];
  status: string;
  error?: string;
}

// MCP clients time out a silent tool call after 60 s, so progress goes out well inside that.
const SPEAK_PROGRESS_INTERVAL_MS = 10_000;

const FULL_AGENT_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const AGENT_ID_INPUT_SCHEMA = z
  .string()
  .describe("Full agent UUID or a unique ID prefix (for example, from list_agents or paseo ls).");

function formatAmbiguousAgentMatches(ids: readonly string[]): string {
  const preview = ids.slice(0, 5).join(", ");
  return ids.length > 5 ? `${preview}, …` : preview;
}

const WorkspaceAutomationSummarySchema = z.object({
  parentWorkspaceId: z.string().optional(),
  workspaceId: z.string(),
  projectId: z.string().nullable(),
  cwd: z.string(),
  isolation: z.enum(["local", "worktree", "managed"]),
  kind: z.enum(["directory", "local_checkout", "worktree"]),
  title: z.string().nullable(),
  background: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()),
});

function toWorkspaceAutomationSummary(workspace: PersistedWorkspaceRecord) {
  return {
    workspaceId: workspace.workspaceId,
    projectId: workspace.projectId,
    cwd: workspace.cwd,
    isolation: resolveWorkspaceIsolation({
      workspaceKind: workspace.kind,
      projectId: workspace.projectId,
      isPaseoOwnedDirectory: workspace.isPaseoOwnedDirectory,
    }),
    kind: workspace.kind,
    title: workspace.title,
    background: workspace.background,
    parentWorkspaceId: workspace.parentWorkspaceId,
    metadata: workspace.metadata ?? {},
  };
}

function validateWorkspaceMetadataPatch(
  metadata: Record<string, unknown>,
): Record<string, JsonValue> {
  try {
    const serialized = JSON.stringify(metadata, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new PaseoToolInputError("Invalid metadata value: numbers must be finite");
      }
      if (
        value === undefined ||
        typeof value === "function" ||
        typeof value === "symbol" ||
        typeof value === "bigint"
      ) {
        throw new PaseoToolInputError("Invalid metadata value: values must be JSON-serializable");
      }
      return value;
    });
    return JSON.parse(serialized) as Record<string, JsonValue>;
  } catch (error) {
    if (error instanceof PaseoToolInputError) throw error;
    throw new PaseoToolInputError(
      `Invalid metadata value: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

type WorkspaceWorktreeMode = "branch-off" | "checkout-branch" | "checkout-pr";

interface WorkspaceWorktreeOptions {
  mode?: WorkspaceWorktreeMode;
  worktreeSlug?: string;
  branchName?: string;
  baseBranch?: string;
  branch?: string;
  prNumber?: number;
  forge?: string;
}

type WorkspaceWorktreeTarget = Pick<
  CreatePaseoWorktreeCommandInput,
  "action" | "branchName" | "refName" | "checkoutSource"
>;

function assertOptionsAbsent(
  options: Array<[name: string, value: unknown]>,
  message: string,
): void {
  if (options.some(([, value]) => value !== undefined)) {
    throw new PaseoToolInputError(message);
  }
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

function resolveWorkspaceWorktreeTarget(input: WorkspaceWorktreeOptions): WorkspaceWorktreeTarget {
  switch (input.mode ?? "branch-off") {
    case "branch-off":
      assertOptionsAbsent(
        [
          ["branch", input.branch],
          ["prNumber", input.prNumber],
          ["forge", input.forge],
        ],
        "branch, prNumber, and forge require a checkout mode",
      );
      return {
        action: "branch-off",
        ...(input.branchName ? { branchName: input.branchName } : {}),
        ...(input.baseBranch ? { refName: input.baseBranch } : {}),
      };
    case "checkout-branch":
      if (!input.branch) {
        throw new PaseoToolInputError("branch is required for checkout-branch mode");
      }
      assertOptionsAbsent(
        [
          ["branchName", input.branchName],
          ["baseBranch", input.baseBranch],
          ["prNumber", input.prNumber],
          ["forge", input.forge],
        ],
        "branchName, baseBranch, prNumber, and forge are not valid for checkout-branch mode",
      );
      return { action: "checkout", refName: input.branch };
    case "checkout-pr":
      if (input.prNumber === undefined) {
        throw new PaseoToolInputError("prNumber is required for checkout-pr mode");
      }
      assertOptionsAbsent(
        [
          ["branchName", input.branchName],
          ["baseBranch", input.baseBranch],
          ["branch", input.branch],
        ],
        "branchName, baseBranch, and branch are not valid for checkout-pr mode",
      );
      return {
        action: "checkout",
        checkoutSource: {
          kind: "change_request",
          ...(input.forge ? { forge: input.forge } : {}),
          number: input.prNumber,
        },
      };
  }
}

function toProviderSummary(entry: {
  provider: AgentProvider;
  label?: string;
  description?: string;
  enabled: boolean;
  modes?: AgentMode[];
  status: string;
  error?: string;
}): ProviderSummary {
  return {
    id: entry.provider,
    label: entry.label ?? entry.provider,
    description: entry.description ?? "",
    enabled: entry.enabled,
    modes: entry.modes ?? [],
    status: entry.status === "ready" ? "available" : entry.status,
    ...(entry.error ? { error: entry.error } : {}),
  };
}

function resolveScheduleProviderAndModel(params: {
  provider?: string;
  defaultProvider: AgentProvider;
}): { provider: AgentProvider; model?: string } {
  const providerInput = params.provider?.trim() || params.defaultProvider;
  const slashIndex = providerInput.indexOf("/");
  if (slashIndex === -1) {
    return { provider: providerInput };
  }

  const provider = providerInput.slice(0, slashIndex).trim();
  const model = providerInput.slice(slashIndex + 1).trim();
  if (!provider || !model) {
    throw new PaseoToolInputError("provider must be <provider> or <provider>/<model>");
  }

  return {
    provider: provider,
    model,
  };
}

function resolveScheduleUpdateProviderAndModel(params: {
  provider?: string;
  model?: string | null;
}): { provider?: string; model?: string | null } {
  const providerInput = params.provider?.trim();
  const modelInput = typeof params.model === "string" ? params.model.trim() : params.model;

  if (params.model !== undefined && modelInput === "") {
    throw new PaseoToolInputError("model cannot be empty");
  }

  if (!providerInput) {
    return params.model !== undefined ? { model: modelInput } : {};
  }

  const slashIndex = providerInput.indexOf("/");
  if (slashIndex === -1) {
    return {
      provider: providerInput,
      ...(params.model !== undefined ? { model: modelInput } : {}),
    };
  }

  const provider = providerInput.slice(0, slashIndex).trim();
  const modelFromProvider = providerInput.slice(slashIndex + 1).trim();
  if (!provider || !modelFromProvider) {
    throw new PaseoToolInputError("provider must be <provider> or <provider>/<model>");
  }
  if (params.model === null) {
    throw new PaseoToolInputError("provider specifies a model but model is null");
  }
  if (typeof modelInput === "string" && modelInput !== modelFromProvider) {
    throw new PaseoToolInputError("Conflicting model values provided");
  }

  return {
    provider,
    model: modelInput ?? modelFromProvider,
  };
}

interface ScheduleUpdateToolInput {
  id: string;
  every?: string;
  cron?: string;
  timezone?: string;
  name?: string | null;
  prompt?: string;
  maxRuns?: number | null;
  provider?: string;
  model?: string | null;
  mode?: string | null;
  cwd?: string;
  archiveOnFinish?: boolean;
  expiresIn?: string;
  clearExpires?: boolean;
}

function normalizeScheduleCadenceArg(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed;
}

function normalizeScheduleTimeZoneArg(value: string | undefined): string | undefined {
  return normalizeScheduleCadenceArg(value);
}

function addScheduleCadenceIssue(
  input: { cron?: string; timezone?: string },
  context: z.RefinementCtx,
): void {
  const expression = input.cron?.trim();
  if (!expression) {
    return;
  }
  const cadence: ScheduleCadence = {
    type: "cron",
    expression,
    ...(input.timezone !== undefined ? { timezone: input.timezone.trim() } : {}),
  };
  try {
    validateScheduleCadence(cadence);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.addIssue({
      code: "custom",
      path: [message.startsWith("Invalid cron time zone:") ? "timezone" : "cron"],
      message,
    });
    return;
  }
  try {
    computeNextRunAt(cadence, new Date());
  } catch (error) {
    context.addIssue({
      code: "custom",
      path: ["cron"],
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function parseToolArguments<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new PaseoToolInputError(result.error.message, result.error.issues);
  }
  return result.data;
}

// COMPAT(retiredFinishNotificationArgs): added in v0.22.4, remove after 2027-06-30.
// Refused before any side effect, so a caller never believes a bell or a reply wait was set up.
function assertNoRetiredArguments(name: BuiltInToolName, input: Record<string, unknown>): void {
  if (input.notifyOnFinish !== undefined) {
    const replacement = name === "create_agent" ? "`subscribe`" : "`subscribe_agent`";
    throw new PaseoToolInputError(
      `notifyOnFinish was removed from ${name}. Retry without it and use ${replacement} to choose whether you are notified.`,
    );
  }
  if (name === "send_agent_prompt" && input.background === false) {
    throw new PaseoToolInputError(
      "send_agent_prompt no longer waits for a reply, so background: false was removed. Retry without it and use `subscribe_agent` to be notified.",
    );
  }
}

function addScheduleDurationIssue(value: string, context: z.RefinementCtx): void {
  try {
    parseDurationString(value);
  } catch (error) {
    context.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

const scheduleDurationInputSchema = z.string().superRefine(addScheduleDurationIssue);

function resolveScheduleUpdateCadence(input: ScheduleUpdateToolInput): ScheduleCadence | undefined {
  const every = normalizeScheduleCadenceArg(input.every);
  const cron = normalizeScheduleCadenceArg(input.cron);
  const timeZone = normalizeScheduleTimeZoneArg(input.timezone);

  if (every !== undefined && cron !== undefined) {
    throw new PaseoToolInputError("Specify at most one of every or cron");
  }
  if (timeZone !== undefined && cron === undefined) {
    throw new PaseoToolInputError("timezone can only be used with cron");
  }
  if (every !== undefined) {
    // COMPAT(scheduleEveryInput): accept the old hidden field and canonicalize it before write.
    // Added in v0.2.0; remove after 2027-01-17.
    const everyMs = parseDurationString(parseToolArguments(scheduleDurationInputSchema, every));
    const expression = everyMsToFiveFieldCron(everyMs);
    if (expression) {
      return { type: "cron", expression };
    }
    throw new PaseoToolInputError(`${every} cannot be represented faithfully by five-field cron`);
  }
  if (cron !== undefined) {
    return {
      type: "cron",
      expression: cron,
      ...(timeZone !== undefined ? { timezone: timeZone } : {}),
    };
  }
  return undefined;
}

function resolveScheduleUpdateExpiresAt(input: ScheduleUpdateToolInput): string | null | undefined {
  if (input.expiresIn !== undefined && input.clearExpires) {
    throw new PaseoToolInputError("Specify at most one of expiresIn or clearExpires");
  }
  if (input.expiresIn !== undefined) {
    return new Date(Date.now() + parseDurationString(input.expiresIn)).toISOString();
  }
  if (input.clearExpires) {
    return null;
  }
  return undefined;
}

function resolveScheduleCwd(baseCwd: string, cwd: string): string {
  return resolvePathFromBase(baseCwd, cwd.trim());
}

function buildScheduleUpdateInput(
  input: ScheduleUpdateToolInput,
  getBaseCwd: () => string,
): UpdateScheduleInput {
  const cadence = resolveScheduleUpdateCadence(input);
  const expiresAt = resolveScheduleUpdateExpiresAt(input);
  const providerModelPatch = resolveScheduleUpdateProviderAndModel({
    provider: input.provider,
    model: input.model,
  });
  const newAgentConfig = {
    ...(providerModelPatch.provider !== undefined ? { provider: providerModelPatch.provider } : {}),
    ...(providerModelPatch.model !== undefined ? { model: providerModelPatch.model } : {}),
    ...(input.mode !== undefined ? { modeId: input.mode } : {}),
    ...(input.cwd !== undefined ? { cwd: resolveScheduleCwd(getBaseCwd(), input.cwd) } : {}),
    ...(input.archiveOnFinish !== undefined ? { archiveOnFinish: input.archiveOnFinish } : {}),
  };

  return {
    id: input.id,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(cadence !== undefined ? { cadence } : {}),
    ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(Object.keys(newAgentConfig).length > 0 ? { newAgentConfig } : {}),
  };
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

const TerminalSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  cwd: z.string(),
});

interface TerminalKeyTokenInput {
  key: string;
  literal: boolean;
  preamble: string;
}

function resolveTerminalKeyToken({ key, literal, preamble }: TerminalKeyTokenInput): string {
  if (literal) {
    return key;
  }

  const match = /^((?:[CMS]-)*)(.+)$/.exec(key);
  if (!match) {
    return key;
  }
  const [, modifiers, token] = match;
  const aliases: Record<string, string> = {
    Up: "ArrowUp",
    Down: "ArrowDown",
    Left: "ArrowLeft",
    Right: "ArrowRight",
    BSpace: "Backspace",
    Space: " ",
  };
  const inputMode = new TerminalInputModeTracker();
  inputMode.feed(preamble);
  const encodedKey = Object.hasOwn(aliases, token) ? aliases[token] : token;
  return (
    encodeTerminalKeyInput(
      {
        key: encodedKey,
        ctrl: modifiers.includes("C-"),
        alt: modifiers.includes("M-"),
        shift: modifiers.includes("S-"),
      },
      { inputMode: inputMode.getState() },
    ) || key
  );
}

export function createPaseoToolCatalog(options: PaseoToolHostDependencies): PaseoToolCatalog {
  return createToolCatalog(options, options.callerAgentId ? "agent" : "top-level");
}

export function createPaseoAgentToolManifest(
  options: PaseoToolHostDependencies,
): Pick<PaseoToolCatalog, "tools"> {
  // Plugins register before a caller exists, but every execution uses an agent-bound catalog.
  return { tools: createToolCatalog(options, "agent").tools };
}

// oxlint-disable-next-line complexity -- GKG role/assignment branches merged into upstream v0.13 flow
function createToolCatalog(
  options: PaseoToolHostDependencies,
  scope: "agent" | "top-level",
): PaseoToolCatalog {
  const {
    agentManager,
    agentStorage,
    terminalManager,
    workspaceScripts,
    scheduleService,
    providerSnapshotManager,
    daemonConfigStore,
    callerAgentId,
    resolveSpeakHandler,
    resolveCallerContext,
    logger,
  } = options;
  const childLogger = logger.child({
    module: "agent",
    component: "paseo-tool-catalog",
  });
  const callerContext = callerAgentId ? (resolveCallerContext?.(callerAgentId) ?? null) : null;
  const callerRoleBinding = resolveOptionalCatalogRoleBinding(agentManager, callerAgentId);
  const callerRoleId = callerRoleBinding?.roleId;
  const resolveSlpPolicy = () =>
    callerRoleBinding
      ? agentManager.resolveSlpPolicyForRoleBinding(callerRoleBinding)
      : agentManager.resolveActiveSlpPolicy();
  const coordinationDescriptions = resolveCatalogCoordinationDescriptions({
    agentManager,
    callerRoleBinding,
    resolveSlpPolicy,
  });
  const canCreateExecutionProfile = callerRoleId === "lead";
  const callerPolicy = createAgentCallerPolicy({
    callerAgentId,
    serverId: options.serverId,
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });

  const parseToolInput = async (tool: PaseoToolDefinition, input: unknown): Promise<unknown> => {
    const inputSchema = tool.inputSchema;
    if (!inputSchema) {
      return input;
    }
    const schema =
      typeof inputSchema === "object" &&
      inputSchema !== null &&
      typeof (inputSchema as { safeParseAsync?: unknown }).safeParseAsync === "function"
        ? (inputSchema as z.ZodType)
        : z.object(inputSchema as z.ZodRawShape).passthrough();
    const result = await schema.safeParseAsync(input);
    if (!result.success) {
      throw new PaseoToolInputError(result.error.message, result.error.issues);
    }
    return result.data;
  };

  function agentMessages(): AgentMessageDelivery {
    if (!options.agentMessages) throw new Error("Agent message delivery is not configured");
    return options.agentMessages();
  }
  function agentSubscriptions(): AgentSubscriptions {
    if (!options.agentSubscriptions) throw new Error("Agent subscriptions are not configured");
    return options.agentSubscriptions();
  }
  /** Settings apply to a running session, so a stored agent is resumed first, as the app does. */
  async function loadAgentForSettings(agentId: string): Promise<void> {
    // Reject first, like the app's settings path: a call that waits out a provider switch would
    // otherwise land on the replacement provider's session.
    agentManager.assertSettingsMutationAllowedDuringSwitch(agentId);
    await ensureUnarchivedAgentLoaded(agentId, {
      agentManager,
      agentStorage,
      logger: childLogger,
    });
  }
  async function resolveToolAgentId(requestedId: string): Promise<string> {
    const trimmed = requestedId.trim();
    if (!trimmed) {
      throw new PaseoToolInputError("Agent ID cannot be empty");
    }

    const liveAgents = agentManager.listAgents();
    const liveExact = liveAgents.find((agent) => !agent.internal && agent.id === trimmed);
    if (liveExact) {
      return liveExact.id;
    }

    const storedRecords = await agentStorage.listActive({ includeArchived: true });
    const knownIds = new Set<string>();
    for (const agent of liveAgents) {
      if (!agent.internal) {
        knownIds.add(agent.id);
      }
    }
    for (const record of storedRecords) {
      if (!record.internal) {
        knownIds.add(record.id);
      }
    }

    if (knownIds.has(trimmed)) {
      return trimmed;
    }

    const normalized = trimmed.toLowerCase();
    if (FULL_AGENT_UUID_PATTERN.test(trimmed)) {
      for (const id of knownIds) {
        if (id.toLowerCase() === normalized) {
          return id;
        }
      }
      return trimmed;
    }

    const prefixMatches = Array.from(knownIds).filter((id) =>
      id.toLowerCase().startsWith(normalized),
    );
    if (prefixMatches.length === 1 && prefixMatches[0]) {
      return prefixMatches[0];
    }
    if (prefixMatches.length > 1) {
      throw new PaseoToolInputError(
        `Agent ID prefix "${trimmed}" is ambiguous (${formatAmbiguousAgentMatches(prefixMatches)}). Pass a longer prefix or the full agent UUID.`,
      );
    }

    return trimmed;
  }

  const subscribedCreateGuidance = (callerCanSteer: boolean) =>
    `You have a durable subscription to this agent and will be notified when it settles (idle with no active work or PR watches), errors, needs input, or closes while active. ${describeSubscribedUpdates(callerCanSteer)} Call unsubscribe_agent to stop receiving updates.`;
  const UNSUBSCRIBED_CREATE_GUIDANCE =
    "Creation acknowledged. You are not subscribed to this agent; call subscribe_agent if you want lifecycle updates, or check with get_agent_status/get_agent_activity.";
  const TOP_LEVEL_CREATE_GUIDANCE =
    "Creation acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.";

  function createAgentGuidance(subscribed: boolean): string {
    if (!callerAgentId) return TOP_LEVEL_CREATE_GUIDANCE;
    return subscribed
      ? subscribedCreateGuidance(agentManager.canSteer(callerAgentId))
      : UNSUBSCRIBED_CREATE_GUIDANCE;
  }

  async function registerRemoteCreation(
    name: string,
    destination: string | undefined,
    input: Record<string, unknown>,
    response: PaseoToolResult,
  ): Promise<{ detached: boolean; subscribed: boolean; guidance: string } | undefined> {
    if (name !== "create_agent" || destination === options.serverId || response.isError) {
      return undefined;
    }
    const detached = input.detached === true;
    // A role-bound agent never watches another host; asking after the create would only fail it.
    const shouldSubscribe = Boolean(
      callerAgentId &&
      !resolveCatalogRoleBinding(agentManager, callerAgentId) &&
      (input.subscribe === undefined ? !detached : input.subscribe === true),
    );
    if (shouldSubscribe && callerAgentId) {
      const targetAgentId = (response.structuredContent as { agentId: string }).agentId;
      const hasInitialPrompt =
        typeof input.initialPrompt === "string" && input.initialPrompt.trim().length > 0;
      await agentSubscriptions().subscribe({
        subscriberAgentId: callerAgentId,
        targetAgentId,
        targetServerId: destination,
        boundToParent: !detached,
        initiallyActive: hasInitialPrompt,
        awaitingInitialRun: hasInitialPrompt,
      });
    }
    return {
      detached,
      subscribed: shouldSubscribe,
      guidance: createAgentGuidance(shouldSubscribe),
    };
  }
  const localHostOperations = new Map<string, HostOperation>();
  const tools = new Map<string, PaseoToolDefinition>();
  const builtinNames = new Set<string>();
  const hostTools = new Map([
    ["create_agent", "createAgent"],
    ["create_workspace", "createWorkspace"],
    ["list_workspaces", "listWorkspaces"],
    ["inspect_workspace", "inspectWorkspace"],
    ["update_workspace", "updateWorkspace"],
    ["send_agent_prompt", "sendPrompt"],
    ["get_agent_status", "getStatus"],
    ["get_agent_activity", "getActivity"],
    ["list_agents", "listAgents"],
  ] as const satisfies ReadonlyArray<readonly [string, keyof HostOperations]>);
  const hostResolver = createHostResolver({
    serverId: options.serverId ?? "self",
    callerAgentId,
    caller: () => resolveCallerAgent(),
    callerPolicy,
    lockedCwd: callerContext?.lockedCwd,
    hosts: () => {
      if (!options.hosts) throw new Error("Connected hosts are not configured");
      return options.hosts();
    },
    local: {
      createAgent: (args, context) => localHostOperations.get("create_agent")!(args, context),
      createWorkspace: (args, context) =>
        localHostOperations.get("create_workspace")!(args, context),
      listWorkspaces: (args, context) => localHostOperations.get("list_workspaces")!(args, context),
      inspectWorkspace: (args, context) =>
        localHostOperations.get("inspect_workspace")!(args, context),
      updateWorkspace: (args, context) =>
        localHostOperations.get("update_workspace")!(args, context),
      sendPrompt: (args, context) => localHostOperations.get("send_agent_prompt")!(args, context),
      getStatus: (args, context) => localHostOperations.get("get_agent_status")!(args, context),
      getActivity: (args, context) => localHostOperations.get("get_agent_activity")!(args, context),
      listAgents: (args, context) => localHostOperations.get("list_agents")!(args, context),
    },
  });
  const toolsConfig: ResolvedDaemonToolsConfig = options.toolsConfig ?? {
    enabled: true,
    groups: normalizeDaemonToolGroups(undefined, options.browserToolsEnabled),
  };
  // A role contract, not the general "Enable tools" switch, decides what a role session may call.
  const toolsEnabled = toolsConfig.enabled || Boolean(callerRoleBinding);
  const registerTool = (
    name: BuiltInToolName,
    config: PaseoToolConfig,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Tool handlers are schema-validated at registration boundaries.
    handler: (input: any, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>,
  ) => {
    builtinNames.add(name);
    const metadata: PaseoToolMetadata = BUILTIN_TOOL_METADATA[name];
    // Only the MCP Server limits a catalogue by permission, and its clients hold no role contract.
    if (options.allowedPermissions && metadata.roleCoordination) {
      return;
    }
    if (!isToolAllowedInScope(metadata.scope, scope)) {
      return;
    }
    // Voice mode delivers `speak` on its own, whether or not agent tools are enabled.
    if (scope === "agent" && !toolsEnabled && metadata.group !== "voice") {
      return;
    }
    if (isBuiltInToolGroup(metadata.group) && !toolsConfig.groups[metadata.group]) {
      return;
    }
    if (options.allowedPermissions && !options.allowedPermissions.has(metadata.permission)) {
      return;
    }
    if (!isPaseoToolEnabled(options.paseoToolPolicy, name)) {
      return;
    }
    // Role-bound callers stay on this host: another daemon cannot apply their role authority.
    const operation = callerRoleBinding
      ? undefined
      : hostTools.get(name as Parameters<typeof hostTools.get>[0]);
    if (operation) {
      localHostOperations.set(name, handler);
      const original = config.inputSchema;
      const selector = {
        serverId: z
          .string()
          .min(1)
          .optional()
          .describe("Destination server ID from list_hosts; omit for this host."),
      };
      config = {
        ...config,
        inputSchema:
          original instanceof z.ZodObject
            ? original.extend(selector)
            : { ...(original as z.ZodRawShape), ...selector },
      };
      handler = async ({ serverId, ...input }, context) => {
        const destination = serverId ?? options.serverId;
        const operationContext =
          name === "send_agent_prompt" && destination !== options.serverId && callerAgentId
            ? {
                ...context,
                remoteCaller: {
                  canSteer: agentManager.canSteer(callerAgentId),
                  isSubscribed: (resolvedAgentId: string) =>
                    options.agentSubscriptions?.().isSubscribed({
                      subscriberAgentId: callerAgentId,
                      targetAgentId: resolvedAgentId,
                      targetServerId: destination,
                    }) ?? false,
                },
              }
            : context;
        try {
          const response = await hostResolver.use(serverId, (host) =>
            host[operation](input, operationContext),
          );
          const remoteCreateMeta = await registerRemoteCreation(name, destination, input, response);
          return {
            ...response,
            structuredContent: {
              ...(response.structuredContent as object),
              ...remoteCreateMeta,
              ...(destination ? { serverId: destination } : {}),
            },
          };
        } catch (error) {
          if (!options.serverId) throw error;
          const failure = {
            serverId: destination,
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof Error && "code" in error ? { code: error.code } : {}),
            ...(error instanceof Error && "outcome" in error ? { outcome: error.outcome } : {}),
          };
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(failure) }],
            structuredContent: failure,
          };
        }
      };
    }
    if (name === "create_agent" || name === "send_agent_prompt") {
      const next = handler;
      handler = async (input, context) => {
        assertNoRetiredArguments(name, input);
        return next(input, context);
      };
    }
    tools.set(name, {
      name,
      title: config.title,
      description: config.description ?? name,
      group: metadata.group,
      scope: metadata.scope,
      permission: metadata.permission,
      inputSchema: config.inputSchema,
      outputSchema: config.outputSchema,
      handler: handler as PaseoToolDefinition["handler"],
    });
  };
  const toCatalog = (): PaseoToolCatalog => ({
    tools,
    getTool(name: string): PaseoToolDefinition | undefined {
      return tools.get(name);
    },
    async executeTool(
      name: string,
      input: unknown,
      context: PaseoToolExecutionContext = {},
    ): Promise<PaseoToolResult> {
      const tool = tools.get(name);
      if (!tool) {
        throw new PaseoToolInputError(`Paseo tool not found: ${name}`);
      }
      return tool.handler(await parseToolInput(tool, input), context);
    },
  });

  const buildCronScheduleCadence = (input: {
    cron: string | undefined;
    timezone?: string;
  }): ScheduleCadence => {
    const expression = input.cron?.trim() ?? "";
    if (!expression) {
      throw new PaseoToolInputError("cron is required");
    }
    const timezone = normalizeScheduleTimeZoneArg(input.timezone);
    return {
      type: "cron",
      expression,
      ...(timezone !== undefined ? { timezone } : {}),
    };
  };

  const buildScheduleExpiry = (expiresIn: string | undefined): string | undefined => {
    return expiresIn === undefined
      ? undefined
      : new Date(Date.now() + parseDurationString(expiresIn)).toISOString();
  };

  const resolveCallerAgent = () => {
    if (!callerAgentId) {
      return null;
    }
    const parentAgent = agentManager.getAgent(callerAgentId);
    if (!parentAgent) {
      throw new PaseoToolInputError(`Parent agent ${callerAgentId} not found`);
    }
    return parentAgent;
  };

  const workspaceBackgroundIntent = (background: boolean | undefined) => {
    const caller = resolveCallerAgent();
    return {
      background: inheritWorkspaceBackground(background, caller),
      callerWorkspaceId: caller?.workspaceId,
    };
  };

  const resolveCreateAgentConfig = (
    selectedProvider: string,
    rawSystemPrompt?: string,
  ): Partial<AgentSessionConfig> | undefined => {
    const inheritedConfig = resolveInheritedProviderConfig(selectedProvider);
    const systemPrompt = rawSystemPrompt?.trim();
    if (!inheritedConfig && !systemPrompt) {
      return undefined;
    }
    return {
      ...inheritedConfig,
      ...(systemPrompt ? { systemPrompt } : {}),
    };
  };

  const resolveInheritedProviderConfig = (
    selectedProvider: string,
  ): Pick<AgentSessionConfig, "providerOptions"> | undefined => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent?.provider !== selectedProvider || !callerAgent.config?.providerOptions) {
      return undefined;
    }
    return { providerOptions: callerAgent.config.providerOptions };
  };

  const isPeerProviderAdmitted = (
    providerId: string,
    override: Pick<ProviderOverride, "extends"> | undefined,
  ) =>
    isPeerDelegationProviderAdmitted({
      providerId,
      override,
      roleBinding: agentManager.getProviderRoleBindingSupport(providerId),
    });

  const resolvePeerDelegationAllowedRoutes = () => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent?.roleBinding?.roleId !== "lead") return undefined;
    if (!daemonConfigStore) return undefined;
    const config = daemonConfigStore.get();
    const policy = config.peerDelegation;
    if (!policy?.enabled) return [];
    if (config.peerDelegationProfileIds !== undefined) {
      const selected = new Set(config.peerDelegationProfileIds);
      const seen = new Set<string>();
      return (config.agentProfiles ?? []).flatMap((profile) => {
        if (!selected.has(profile.id) || !profile.model?.trim()) return [];
        try {
          const route = resolveRequiredProviderModel(`${profile.provider}/${profile.model}`);
          if (!route.model) return [];
          if (!isPeerProviderAdmitted(route.provider, config.providers?.[route.provider])) {
            return [];
          }
          const key = formatProviderModel(route.provider, route.model);
          if (seen.has(key)) return [];
          seen.add(key);
          return [{ provider: route.provider, model: route.model }];
        } catch {
          return [];
        }
      });
    }
    return policy.allowedModels.filter((route) =>
      isPeerProviderAdmitted(route.provider, config.providers?.[route.provider]),
    );
  };

  const resolvePeerLaunchProfile = (input: {
    requestedRole?: PaseoRoleId;
    requestedProfileId?: string;
    requestedSubrole?: PeerSubrole;
    requestedProvider?: string;
    hasRequestedSettings: boolean;
  }): LaunchableAgentProfile | undefined => {
    const callerAgent = resolveCallerAgent();
    const isLeadToPeer =
      callerAgent?.roleBinding?.roleId === "lead" && input.requestedRole === "peer";
    if (!isLeadToPeer) {
      if (input.requestedProfileId !== undefined) {
        throw new Error("launchProfileId is only valid for role-bound Lead-to-Peer creation");
      }
      return undefined;
    }
    if (!daemonConfigStore) return undefined;
    const config = daemonConfigStore.get();
    const profileIds = config.peerDelegationProfileIds;
    if (profileIds === undefined) {
      if (input.requestedProfileId !== undefined) {
        throw new Error(
          "Peer Agent Profile routing is not configured on this host; ask the Human to select allowed profiles in Agents settings",
        );
      }
      return undefined;
    }
    if (!config.peerDelegation?.enabled) {
      throw new Error("Lead-to-Peer creation is disabled by the Human-configured policy");
    }
    const profile = selectPeerLaunchProfile({
      profileIds,
      profiles: config.agentProfiles ?? [],
      requestedProfileId: input.requestedProfileId,
      requestedSubrole: input.requestedSubrole,
      defaultSubrole: config.peerDelegationDefaultSubrole ?? undefined,
      providerPriority: config.peerDelegationProviderPriority,
    });

    if (!profile.model?.trim()) {
      throw new Error(
        `Peer Agent Profile '${profile.name}' (${profile.id}) has no model and cannot launch a role-bound Peer`,
      );
    }
    if (input.requestedProvider?.trim() || input.hasRequestedSettings) {
      throw new Error(
        "When Peer Agent Profile routing is configured, omit provider and settings; launchProfileId supplies the exact runtime preset",
      );
    }
    return { ...profile, model: profile.model.trim() };
  };

  const resolvePeerDelegationRunMode = (): PeerDelegationRunMode | undefined => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent?.roleBinding?.roleId !== "lead" || !daemonConfigStore) return undefined;
    const policy = daemonConfigStore.get().peerDelegation;
    return policy?.enabled ? policy.runMode : undefined;
  };

  const assertRequestedProviderModelAvailable = async (input: {
    provider: AgentProvider;
    model: string | undefined;
    requestedRole?: PaseoRoleId;
  }): Promise<void> => {
    if (!callerAgentId || !input.requestedRole) return;
    const models = await providerSnapshotManager.listModels({
      provider: input.provider,
      wait: true,
    });
    if (models.length === 0 || models.some((model) => model.id === input.model)) return;
    throw new Error(
      `Model '${input.model}' is not available for provider '${input.provider}'; call list_models and retry with an exact returned route, or omit provider to inherit the caller route`,
    );
  };

  const resolvePeerModeEnforcement = async (input: {
    provider: AgentProvider;
    requestedRole?: PaseoRoleId;
    requestedMode?: string;
    requestedCwd?: string;
    assignmentNoWrite?: boolean;
    launchProfile?: LaunchableAgentProfile;
  }): Promise<{ enforcedMode?: string; unattended?: boolean }> => {
    const runMode = input.requestedRole === "peer" ? resolvePeerDelegationRunMode() : undefined;
    if (!runMode && !input.assignmentNoWrite) return {};
    const providerEntry = await providerSnapshotManager.getProvider({
      provider: input.provider,
      cwd: input.requestedCwd,
      wait: true,
    });
    if (input.assignmentNoWrite) {
      const fallbackInjectionMethods: Partial<Record<AgentProvider, RoleBindingInjectionMethod>> = {
        codex: "codex-developer-instructions",
        claude: "claude-system-prompt",
        cursor: "cursor-project-rule-capsule",
        "gemini-antigravity": "antigravity-custom-agent",
      };
      const injectionMethod =
        providerEntry.roleBinding?.status === "supported"
          ? providerEntry.roleBinding.injectionMethod
          : fallbackInjectionMethods[input.provider];
      const enforcedMode = injectionMethod ? noWriteModeForInjectionMethod(injectionMethod) : null;
      if (!enforcedMode) {
        throw new Error(
          `assignment_capability_boundary_required: provider '${input.provider}' has no qualified no-write mode`,
        );
      }
      if (!(providerEntry.modes ?? []).some((mode) => mode.id === enforcedMode)) {
        throw new Error(
          `assignment_capability_boundary_required: provider '${input.provider}' does not expose required no-write mode '${enforcedMode}'`,
        );
      }
      return { enforcedMode, unattended: false };
    }
    if (!runMode) return {};
    const enforcedMode = resolvePeerPolicyMode({
      provider: input.provider,
      modes: providerEntry.modes ?? [],
      defaultModeId: providerEntry.defaultModeId,
      runMode,
    });
    if (input.requestedMode !== undefined && input.requestedMode !== enforcedMode) {
      if (input.launchProfile) {
        throw new Error(
          `Peer Agent Profile '${input.launchProfile.name}' (${input.launchProfile.id}) uses mode '${input.requestedMode}', which conflicts with the Human-configured '${runMode}' policy requiring '${enforcedMode}'. Update the stored profile or choose a compatible profile; caller settings cannot override launchProfileId`,
        );
      }
      throw new Error(
        `Peer mode '${input.requestedMode}' conflicts with the Human-configured '${runMode}' policy; use '${enforcedMode}' or omit settings.modeId`,
      );
    }
    return { enforcedMode, unattended: runMode === "unattended" };
  };

  const resolveCreateAgentProviderRoute = async (input: {
    requestedProvider?: string;
    requestedRole?: PaseoRoleId;
    requestedMode?: string;
    requestedCwd?: string;
    assignmentNoWrite?: boolean;
    launchProfile?: LaunchableAgentProfile;
  }): Promise<{
    providerRoute: string;
    provider: AgentProvider;
    enforcedMode?: string;
    unattended?: boolean;
  }> => {
    const requestedProvider = input.requestedProvider?.trim();
    const callerAgent = resolveCallerAgent();
    const inheritedModel = callerAgent?.config?.model ?? callerAgent?.runtimeInfo?.model;
    const allowedPeerRoutes =
      input.requestedRole === "peer" ? resolvePeerDelegationAllowedRoutes() : undefined;
    let providerRoute = resolvePeerPolicyProviderRoute(requestedProvider ?? "", allowedPeerRoutes);
    if (!providerRoute && callerAgent && inheritedModel) {
      providerRoute = formatProviderModel(callerAgent.provider, inheritedModel);
    }
    if (!providerRoute) {
      throw new Error(
        callerAgent
          ? "create_agent could not inherit a model from the caller; call list_models and provide an exact provider/model route"
          : "provider is required",
      );
    }

    const resolved = resolveRequiredProviderModel(providerRoute);
    assertPeerPolicyAllowsRoute(
      providerRoute,
      resolved.provider,
      resolved.model,
      allowedPeerRoutes,
    );
    await assertRequestedProviderModelAvailable({
      provider: resolved.provider,
      model: resolved.model,
      requestedRole: input.requestedRole,
    });
    const modeEnforcement = await resolvePeerModeEnforcement({
      provider: resolved.provider,
      requestedRole: input.requestedRole,
      requestedMode: input.requestedMode,
      requestedCwd: input.requestedCwd,
      assignmentNoWrite: input.assignmentNoWrite,
      launchProfile: input.launchProfile,
    });
    return {
      providerRoute,
      provider: resolved.provider,
      ...modeEnforcement,
    };
  };

  const resolveScopedCwd = (requestedCwd?: string, opts?: { required?: boolean }): string => {
    const callerAgent = resolveCallerAgent();
    if (callerAgent) {
      return resolveChildAgentCwd({
        parentCwd: callerAgent.cwd,
        requestedCwd,
        lockedCwd: callerContext?.lockedCwd,
        allowCustomCwd: callerContext?.allowCustomCwd ?? true,
      });
    }

    const trimmedCwd = requestedCwd?.trim();
    if (!trimmedCwd) {
      if (opts?.required) {
        throw new PaseoToolInputError("cwd is required");
      }
      throw new PaseoToolInputError("cwd is required outside an agent-scoped session");
    }

    return expandUserPath(trimmedCwd);
  };

  async function resolveTerminalWorkspaceId(resolvedCwd: string): Promise<string> {
    // An agent-spawned terminal belongs to the caller agent's workspace. Only if
    // the caller has no workspace do we mint one for the cwd.
    const callerAgent = callerAgentId ? agentManager.getAgent(callerAgentId) : null;
    if (callerAgent?.workspaceId) {
      return callerAgent.workspaceId;
    }

    if (!options.ensureWorkspaceForCreate) {
      if (callerAgentId) {
        throw new Error(
          `Caller agent ${callerAgentId} has no workspace and workspace minting is not configured`,
        );
      }
      throw new PaseoToolInputError("workspaceId is required outside an agent-scoped session");
    }

    return options.ensureWorkspaceForCreate(resolvedCwd);
  }

  function resolveWorkspaceIdForRename(requestedWorkspaceId?: string): string {
    const explicitWorkspaceId = requestedWorkspaceId?.trim();
    if (explicitWorkspaceId) {
      return explicitWorkspaceId;
    }

    if (callerAgentId) {
      const callerAgent = resolveCallerAgent();
      if (!callerAgent?.workspaceId) {
        throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
      }
      return callerAgent.workspaceId;
    }
    throw new PaseoToolInputError("workspaceId is required outside an agent-scoped session");
  }

  const buildCallerAgentScheduleConfigExtras = (
    callerAgent: NonNullable<ReturnType<typeof resolveCallerAgent>>,
    resolvedProvider: string,
  ): Record<string, unknown> => {
    return {
      ...(callerAgent.config.thinkingOptionId
        ? { thinkingOptionId: callerAgent.config.thinkingOptionId }
        : {}),
      ...(callerAgent.provider === resolvedProvider && callerAgent.config.providerOptions
        ? { providerOptions: callerAgent.config.providerOptions }
        : {}),
      ...(callerAgent.config.systemPrompt ? { systemPrompt: callerAgent.config.systemPrompt } : {}),
      ...(callerAgent.config.mcpServers ? { mcpServers: callerAgent.config.mcpServers } : {}),
    };
  };

  const buildCallerAgentScheduleConfig = (
    callerAgent: NonNullable<ReturnType<typeof resolveCallerAgent>>,
    params?: { provider?: string; cwd?: string },
  ) => {
    const hasProviderOverride = params?.provider !== undefined;
    const resolvedProviderModel = hasProviderOverride
      ? resolveScheduleProviderAndModel({
          provider: params?.provider,
          defaultProvider: callerAgent.provider,
        })
      : null;
    const resolvedProvider = resolvedProviderModel?.provider ?? callerAgent.provider;
    let resolvedModel: string | undefined;
    if (resolvedProviderModel?.model) {
      resolvedModel = resolvedProviderModel.model;
    } else if (!hasProviderOverride && callerAgent.config.model) {
      resolvedModel = callerAgent.config.model;
    }
    return {
      provider: resolvedProvider,
      cwd: params?.cwd?.trim() ? resolveScheduleCwd(callerAgent.cwd, params.cwd) : callerAgent.cwd,
      ...(callerAgent.currentModeId && callerAgent.provider === resolvedProvider
        ? {
            modeId: callerAgent.currentModeId,
          }
        : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...buildCallerAgentScheduleConfigExtras(callerAgent, resolvedProvider),
    };
  };

  const resolveNewAgentScheduleTarget = (params?: {
    provider?: string;
    cwd?: string;
    isolation?: "local" | "worktree";
    archiveOnFinish?: boolean;
  }) => {
    const archiveOnFinish =
      params?.archiveOnFinish === undefined ? {} : { archiveOnFinish: params.archiveOnFinish };
    const callerAgent = resolveCallerAgent();
    if (callerAgent) {
      return {
        type: "new-agent" as const,
        config: {
          ...buildCallerAgentScheduleConfig(callerAgent, params),
          ...(params?.isolation ? { isolation: params.isolation } : {}),
          ...archiveOnFinish,
        },
      };
    }

    if (!params?.provider?.trim()) {
      throw new PaseoToolInputError("provider is required when target is new-agent");
    }

    const resolvedProviderModel = resolveScheduleProviderAndModel({
      provider: params?.provider,
      defaultProvider: params.provider,
    });
    return {
      type: "new-agent" as const,
      config: {
        provider: resolvedProviderModel.provider,
        cwd: params?.cwd?.trim() ? expandUserPath(params.cwd) : process.cwd(),
        ...(resolvedProviderModel.model ? { model: resolvedProviderModel.model } : {}),
        ...(params?.isolation ? { isolation: params.isolation } : {}),
        ...archiveOnFinish,
      },
    };
  };

  async function requireScheduleTarget(id: string, type: "agent" | "new-agent") {
    if (!scheduleService) {
      throw new Error("Schedule service is not configured");
    }
    let schedule: Awaited<ReturnType<ScheduleService["inspect"]>>;
    try {
      schedule = await scheduleService.inspect(id);
    } catch (error) {
      if (error instanceof ScheduleNotFoundError || error instanceof InvalidScheduleIdError) {
        throw new PaseoToolInputError(error.message);
      }
      throw error;
    }
    if (schedule.target.type !== type) {
      throw new PaseoToolInputError(
        type === "agent" ? `Heartbeat not found: ${id}` : `Schedule not found: ${id}`,
      );
    }
    return schedule;
  }

  async function runScheduleAction<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ScheduleStateConflictError || error instanceof InvalidScheduleIdError) {
        throw new PaseoToolInputError(error.message);
      }
      throw error;
    }
  }

  async function requireCallerHeartbeat(id: string) {
    if (!callerAgentId) {
      throw new PaseoToolInputError("Heartbeat operations require an agent-scoped session");
    }
    const schedule = await requireScheduleTarget(id, "agent");
    if (schedule.target.type !== "agent" || schedule.target.agentId !== callerAgentId) {
      throw new PaseoToolInputError(`Heartbeat ${id} does not belong to caller ${callerAgentId}`);
    }
    return schedule;
  }
  const ProviderModelInputSchema = AgentProviderEnum.trim()
    .refine((value) => value.includes("/"), {
      message: "provider must be provider/model, for example codex/gpt-5.4",
    })
    .refine(
      (value) => {
        if (!value.includes("/")) {
          return true;
        }
        try {
          resolveRequiredProviderModel(value);
          return true;
        } catch {
          return false;
        }
      },
      { message: "provider must be provider/model, for example codex/gpt-5.4" },
    );
  const ProviderOrProviderModelInputSchema = AgentProviderEnum.trim()
    .min(1, "provider is required")
    .refine(
      (value) => {
        if (!value.includes("/")) {
          return true;
        }
        try {
          resolveRequiredProviderModel(value);
          return true;
        } catch {
          return false;
        }
      },
      {
        message: "provider must be provider or provider/model, for example codex/gpt-5.4",
      },
    );
  const CreateAgentSettingsInputSchema = z
    .object({
      modeId: z.string().optional().describe("Session mode to configure before the first run."),
      thinkingOptionId: z.string().optional().describe("Thinking option ID."),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Provider-specific feature values, for example { fast_mode: true } for Codex."),
      systemPrompt: z
        .string()
        .optional()
        .describe("Optional system prompt applied to the new agent."),
    })
    .strict();
  const UpdateAgentSettingsInputSchema = z
    .object({
      modeId: z.string().optional().describe("Session mode ID."),
      model: z.string().nullable().optional().describe("Model ID. Pass null to clear."),
      thinkingOptionId: z
        .string()
        .nullable()
        .optional()
        .describe("Thinking option ID. Pass null to clear."),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Provider-specific feature values, for example { fast_mode: true } for Codex."),
    })
    .strict();
  const InspectProviderSettingsInputSchema = z
    .object({
      modeId: z.string().optional().describe("Draft session mode ID."),
      model: z.string().optional().describe("Draft model ID."),
      thinkingOptionId: z.string().optional().describe("Draft thinking option ID."),
      features: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Draft provider feature values."),
    })
    .strict();
  const AgentRelationshipInputSchema = z.discriminatedUnion("kind", [
    z
      .object({ kind: z.literal("subagent") })
      .strict()
      .describe("Create a child agent under this agent's subagent track."),
    z
      .object({ kind: z.literal("detached") })
      .strict()
      .describe("Create a root agent that does not appear in this agent's subagent track."),
  ]);
  const AgentWorkspaceInputSchema = z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("current"),
        cwd: z.string().optional().describe("Optional runtime cwd. Defaults to the caller's cwd."),
      })
      .strict()
      .describe("Use the caller's current workspace."),
    z
      .object({
        kind: z.literal("existing"),
        workspaceId: z.string().min(1).describe("Existing workspace id to attach the agent to."),
        cwd: z
          .string()
          .optional()
          .describe("Optional runtime cwd. Defaults to the existing workspace cwd."),
      })
      .strict()
      .describe("Attach the agent to an existing workspace."),
    z
      .object({
        kind: z.literal("create"),
        source: z.discriminatedUnion("kind", [
          z
            .object({
              kind: z.literal("directory"),
              path: z
                .string()
                .optional()
                .describe("Optional directory path. Defaults to the caller's cwd."),
            })
            .strict(),
        ]),
      })
      .strict()
      .describe("Create a new workspace for the agent."),
  ]);
  const createAgentProviderField = ProviderModelInputSchema.describe(
    "Required provider/model pair, for example codex/gpt-5.4.",
  );
  const commonCreateAgentFields = {
    title: z
      .string()
      .trim()
      .min(1, "Title is required")
      .max(60, "Title must be 60 characters or fewer")
      .describe("Short descriptive title (<= 60 chars) summarizing the agent's focus."),
    role: PaseoRoleIdSchema.optional().describe(
      "Paseo Foundation role to bind through the provider-native durable instruction channel.",
    ),
    ...executionProfileInputShape(canCreateExecutionProfile),
    assignment: AssignmentEnvelopeSchema.optional().describe(
      "Required immutable one-task authority envelope when role is set.",
    ),
    labels: z.record(z.string(), z.string()).optional().describe("Labels to set on the agent"),
    settings: CreateAgentSettingsInputSchema.optional().describe(
      "Initial runtime settings for the new agent.",
    ),
    initialPrompt: z
      .string()
      .trim()
      .min(1, "initialPrompt is required")
      .describe("Required first task to run immediately after creation."),
    background: z
      .boolean()
      .optional()
      .describe(
        "Hide the agent from the UI. Inherits your visibility when omitted. Omit unless the user asks for a specific value.",
      ),
  };
  const legacyCreateAgentPlacementFields = {
    relationship: AgentRelationshipInputSchema.describe(
      "Whether the created agent is a subagent under you or a detached root agent.",
    ),
    workspace: AgentWorkspaceInputSchema.describe(
      "Workspace ownership/location for the created agent.",
    ),
  };
  const canonicalCreateAgentFields = {
    ...commonCreateAgentFields,
    provider: createAgentProviderField,
    workspaceId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Existing workspace id. Agent-scoped calls default to the caller workspace; top-level calls create a new local workspace when omitted.",
      ),
  };
  const agentToAgentInputSchema = {
    ...canonicalCreateAgentFields,
    launchProfileId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional exact Human-approved Agent Profile ID for a role-bound Lead creating a Peer. Call list_profiles first; omit only when the Human-configured defaultSubrole should resolve the route.",
      ),
    provider: createAgentProviderField
      .optional()
      .describe(
        "Optional provider/model override. Omit it to inherit the caller's exact validated provider/model route; never infer a provider from a model name.",
      ),
    cwd: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Directory for the child workspace. It must be the caller cwd or a descendant; omit it to use the caller workspace.",
      ),
    detached: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Create an independent agent with no parent link, UI nesting, or archive cascade. Defaults to false (attached subagent). Setting true flips the default for subscribe to false.",
      ),
    subscribe: z
      .boolean()
      .optional()
      .describe(
        "Create a durable subscription to receive updates when this agent settles (idle with no active work or PR watches), errors, needs input, or closes while active. Defaults to true for attached subagents and false when detached.",
      ),
  };
  const canonicalTopLevelInputSchema = {
    ...canonicalCreateAgentFields,
    background: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Run agent in background. If false (default), waits for completion or permission request. If true, returns immediately. This is run blocking, not workspace visibility (see create_workspace background).",
      ),
    detached: z
      .boolean()
      .optional()
      .describe("Agent-scoped only: create an independent agent with no parent link."),
    subscribe: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Agent-scoped only: create a durable subscription for lifecycle updates from the created agent.",
      ),
  };
  const legacyAgentToAgentInputSchema = {
    ...commonCreateAgentFields,
    launchProfileId: agentToAgentInputSchema.launchProfileId,
    provider: createAgentProviderField
      .optional()
      .describe("Optional provider/model override; omit it to inherit the caller route."),
    ...legacyCreateAgentPlacementFields,
    detached: agentToAgentInputSchema.detached.optional(),
    subscribe: agentToAgentInputSchema.subscribe,
  };
  const legacyTopLevelCreateAgentInputSchema = {
    ...commonCreateAgentFields,
    provider: createAgentProviderField,
    relationship: legacyCreateAgentPlacementFields.relationship.optional(),
    workspace: legacyCreateAgentPlacementFields.workspace.optional(),
    background: canonicalTopLevelInputSchema.background,
    detached: canonicalTopLevelInputSchema.detached,
    subscribe: canonicalTopLevelInputSchema.subscribe,
    cwd: z
      .string()
      .optional()
      .describe("Legacy top-level working directory. Prefer workspace.source.path."),
    mode: z.string().optional().describe("Legacy session mode ID. Prefer settings.modeId."),
    thinking: z
      .string()
      .optional()
      .describe("Legacy thinking option ID. Prefer settings.thinkingOptionId."),
    features: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Legacy feature values. Prefer settings.features."),
  };
  const createAgentInputSchema = z
    .object(scope === "agent" ? agentToAgentInputSchema : canonicalTopLevelInputSchema)
    .passthrough();
  const agentToAgentCreateAgentArgsSchema = z.object(agentToAgentInputSchema).strict();
  const legacyAgentToAgentCreateAgentArgsSchema = z.object(legacyAgentToAgentInputSchema).strict();
  const canonicalTopLevelCreateAgentArgsSchema = z.object(canonicalTopLevelInputSchema).strict();
  const legacyTopLevelCreateAgentArgsSchema = z
    .object(legacyTopLevelCreateAgentInputSchema)
    .strict();
  const commonSendAgentPromptInputSchema = {
    agentId: AGENT_ID_INPUT_SCHEMA,
    prompt: z.string(),
    sessionMode: z.string().optional().describe("Optional mode to set before running the prompt."),
  };
  const activeTurnBehaviorField = AgentActiveTurnBehaviorSchema.optional();
  // passthrough keeps retired arguments visible to the handler, which refuses them.
  const sendAgentPromptInputSchema = z
    .object({
      ...commonSendAgentPromptInputSchema,
      activeTurnBehavior: activeTurnBehaviorField.describe(
        scope === "agent"
          ? 'Default "steer": the message joins the running turn, or waits until the turn ends if the provider cannot steer. "queue": the message waits until the running turn ends. "interrupt": the running turn stops and a new turn starts with the message. A steer or interrupt carries earlier agent-queued messages ahead of it (never human-queued items), in order.'
          : 'Default "interrupt": the running turn stops and a new turn starts with the prompt. "steer": the prompt joins the running turn; a provider that cannot steer interrupts the turn instead. "queue": ordinary prompts wait for the running turn to end. Some provider commands can run alongside an active turn.',
      ),
    })
    .passthrough();
  const inspectProviderInputSchema = {
    provider: ProviderOrProviderModelInputSchema.describe(
      "Provider ID, optionally with a model ID (for example codex or codex/gpt-5.4).",
    ),
    cwd: z
      .string()
      .optional()
      .describe("Working directory used to resolve provider feature availability."),
    settings: InspectProviderSettingsInputSchema.optional().describe(
      "Draft provider settings used to compute available features.",
    ),
  };
  type AgentToAgentCreateAgentArgs = z.infer<typeof agentToAgentCreateAgentArgsSchema>;
  type LegacyAgentToAgentCreateAgentArgs = z.infer<typeof legacyAgentToAgentCreateAgentArgsSchema>;
  type TopLevelCreateAgentArgs = z.infer<typeof canonicalTopLevelCreateAgentArgsSchema>;
  type LegacyTopLevelCreateAgentArgs = z.infer<typeof legacyTopLevelCreateAgentArgsSchema>;

  if (options.voiceOnly || options.enableVoiceTools || callerContext?.enableVoiceTools) {
    registerTool(
      "speak",
      {
        title: "Speak",
        description:
          "Speak text to the user via daemon-managed voice output. Blocks until playback completes.",
        inputSchema: {
          text: z
            .string()
            .trim()
            .min(1, "text is required")
            .max(4000, "text must be 4000 characters or fewer"),
        },
        outputSchema: {
          ok: z.boolean(),
        },
      },
      async (args, context) => {
        if (!callerAgentId) {
          throw new PaseoToolInputError("speak is only available to agent-scoped tool sessions");
        }
        const handler = resolveSpeakHandler?.(callerAgentId) ?? null;
        if (!handler) {
          throw new PaseoToolInputError(
            `No speak handler registered for your session '${callerAgentId}'`,
          );
        }
        // The call blocks until the audio finishes. MCP clients give up on a silent call
        // after their tool timeout (60 s for Claude Code and Pi), so report progress meanwhile.
        const progressTimer = context.notifyProgress
          ? setInterval(context.notifyProgress, SPEAK_PROGRESS_INTERVAL_MS)
          : undefined;
        try {
          await handler({
            text: args.text,
            callerAgentId,
            signal: context?.signal,
          });
        } finally {
          clearInterval(progressTimer);
        }
        return {
          content: [],
          structuredContent: ensureValidJson({ ok: true }),
        };
      },
    );
  }

  if (options.voiceOnly) {
    return toCatalog();
  }

  if (options.browserToolsBroker) {
    registerBrowserTools({
      registerTool,
      broker: options.browserToolsBroker,
      callerAgentId,
      resolveCallerAgent,
    });
  }

  registerConfiguredBeadsTools(options, registerTool);
  registerConfiguredProjectNotebookTools(options, registerTool);

  if (callerAgentId && options.chatService) {
    if (callerRoleId === "lead") {
      const resolveCallerRoomScope = async (): Promise<{
        workspaceId: string;
        projectId: string;
      }> => {
        const callerAgent = resolveCallerAgent();
        const workspaceId = callerAgent?.workspaceId;
        if (!workspaceId || !options.workspaceRegistry) {
          throw new Error("Caller has no active workspace to bind this room to");
        }
        const workspace = await options.workspaceRegistry.get(workspaceId);
        if (!workspace || workspace.archivedAt) {
          throw new Error(`Caller workspace '${workspaceId}' is unavailable or archived`);
        }
        if (!workspace.projectId) {
          throw new Error(`Caller workspace '${workspaceId}' has no project`);
        }
        return { workspaceId, projectId: workspace.projectId };
      };

      registerTool(
        "create_room",
        {
          title: "Create room",
          description:
            "Lead-only: create a Paseo room for bounded coordination and return its exact identity. Automatically bound to the caller's current workspace and project.",
          inputSchema: {
            name: z.string().trim().min(1),
            purpose: z.string().trim().min(1).optional(),
          },
          outputSchema: {
            room: ChatRoomDetailSchema,
          },
        },
        async ({ name, purpose }) => {
          const { workspaceId, projectId } = await resolveCallerRoomScope();
          const room = await options.chatService!.createRoom({
            name,
            purpose,
            workspaceId,
            projectId,
          });
          return {
            content: [],
            structuredContent: ensureValidJson({ room }),
          };
        },
      );

      const CouncilSeatPlanSchema = z.object({
        role: CouncilSeatRoleSchema,
        peerSubrole: PeerSubroleSchema,
        executionProfile: z.string().trim().min(1).optional(),
        reportStartSentinel: z.string(),
        reportEndSentinel: z.string(),
        labels: z.record(z.string(), z.string()),
      });

      registerTool(
        "start_council",
        {
          title: "Start council",
          description:
            "Lead-only: create one real Paseo Room and return canonical launch labels for ordinary Peer seats. Call list_profiles, choose a Human-approved Agent Profile matching each peerSubrole, then call create_agent once per seat with the exact labels. This does not create a second orchestration runtime.",
          inputSchema: {
            title: z.string().trim().min(1).max(120),
            question: z.string().trim().min(1),
            // Omission is meaningful: the pinned Council policy distinguishes the bare default
            // from a roles-only compatibility input. Resolve both fields inside the policy rather
            // than letting the host's schema synthesize an indistinguishable default.
            tier: CouncilTierSchema.optional(),
            roles: z.array(CouncilSeatRoleSchema).max(3).optional(),
            roomName: z.string().trim().min(1).optional(),
          },
          outputSchema: {
            caseId: z.string(),
            title: z.string(),
            question: z.string(),
            tier: CouncilTierSchema,
            phase: CouncilPhaseSchema,
            room: ChatRoomDetailSchema,
            kickoff: ChatMessageSchema,
            seats: z.array(CouncilSeatPlanSchema),
          },
        },
        async ({ title, question, tier, roles, roomName }) => {
          if (!options.councilCaseStore) {
            throw new Error("Canonical Council case store is unavailable");
          }
          const councilPolicy = resolveSlpPolicy().councilPolicy;
          const resolvedCouncil = councilPolicy.resolveTierAndRoles({ tier, roles });
          const resolvedTier = resolvedCouncil.tier;
          const uniqueRoles = resolvedCouncil.roles;
          const caseId = `case_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
          const { workspaceId, projectId } = await resolveCallerRoomScope();
          const room = await options.chatService!.createRoom({
            name: roomName ?? `council-${caseId}`,
            purpose: `${title}: ${question}`,
            workspaceId,
            projectId,
          });
          let kickoff;
          try {
            kickoff = await options.chatService!.dispatchMessage({
              room: room.id,
              authorAgentId: callerAgentId,
              authorKind: "agent",
              body: councilPolicy.buildKickoffBody({
                caseId,
                title,
                question,
                tier: resolvedTier,
                roles: uniqueRoles,
              }),
            });
            await options.councilCaseStore.create({
              id: caseId,
              title,
              question,
              tier: resolvedTier,
              roomId: room.id,
              kickoffMessageId: kickoff.id,
              workspaceId,
              projectId,
              parentAgentId: callerAgentId,
              roles: uniqueRoles,
            });
          } catch (error) {
            await options.chatService!.deleteRoom({ room: room.id }).catch(() => undefined);
            throw error;
          }
          const seats = councilPolicy.buildSeatPlans({
            caseId,
            title,
            tier: resolvedTier,
            roomId: room.id,
            kickoffMessageId: kickoff.id,
            roles: uniqueRoles,
          });
          return {
            content: [],
            structuredContent: ensureValidJson({
              caseId,
              title,
              question,
              tier: resolvedTier,
              phase: "sealed",
              room,
              kickoff,
              seats,
            }),
          };
        },
      );

      registerTool(
        "record_council_seat",
        {
          title: "Record council seat",
          description:
            "Lead-only: audit one direct Peer child and update the daemon-owned canonical Council case. integrity=valid requires a terminal seat and the exact Peer-authored Room report message returned by post_room; agent labels are compatibility receipts only.",
          inputSchema: {
            caseId: z.string().trim().min(1),
            agentId: z.string().trim().min(1),
            phase: CouncilPhaseSchema,
            integrity: CouncilSeatIntegritySchema,
            reportMessageId: z
              .string()
              .trim()
              .min(1)
              .optional()
              .describe("Required when integrity=valid; exact message ID returned by post_room."),
            disposition: z.string().trim().min(1).max(240).optional(),
          },
          outputSchema: {
            agentId: z.string(),
            caseId: z.string(),
            phase: CouncilPhaseSchema,
            integrity: CouncilSeatIntegritySchema,
            disposition: z.string().optional(),
            reportReceipt: CouncilSeatReportReceiptSchema.optional(),
          },
        },
        async ({ caseId, agentId, phase, integrity, reportMessageId, disposition }) => {
          const target = agentManager.getAgent(agentId) ?? (await agentStorage.get(agentId));
          if (!target) {
            throw new Error(`Council seat agent '${agentId}' is unavailable`);
          }
          const caller = resolveCallerAgent();
          assertCouncilSeatRecordAuthority({
            target,
            callerAgentId,
            callerWorkspaceId: caller?.workspaceId,
            caseId,
            agentId,
          });
          let reportReceipt: CouncilSeatReportReceipt | undefined;
          if (integrity === "valid") {
            reportReceipt = await validateCouncilSeatReportReceipt({
              agentManager,
              chatService: options.chatService!,
              target,
              callerAgentId,
              caseId,
              agentId,
              phase,
              reportMessageId,
            });
          }
          if (!options.councilCaseStore) {
            throw new Error("Canonical Council case store is unavailable");
          }
          await options.councilCaseStore.recordSeat({
            caseId,
            agentId,
            phase,
            integrity,
            ...(disposition ? { disposition } : {}),
            ...(reportReceipt ? { reportReceipt } : {}),
          });
          await updateCouncilCompatibilityReceipt({
            agentManager,
            logger: childLogger,
            agentId,
            caseId,
            phase,
            integrity,
            ...(disposition ? { disposition } : {}),
            ...(reportReceipt ? { reportReceipt } : {}),
          });
          return {
            content: [],
            structuredContent: ensureValidJson({
              agentId,
              caseId,
              phase,
              integrity,
              ...(disposition ? { disposition } : {}),
              ...(reportReceipt ? { reportReceipt } : {}),
            }),
          };
        },
      );
    }

    registerTool(
      "read_room",
      {
        title: "Read room",
        description: "Read recent messages from a Paseo room by name or ID.",
        inputSchema: {
          room: z.string().trim().min(1).describe("Room name or ID."),
          limit: z.number().int().positive().max(100).optional().default(50),
          since: z.string().datetime().optional(),
        },
        outputSchema: {
          messages: z.array(ChatMessageSchema),
        },
      },
      async ({ room, limit = 50, since }) => {
        const messages = await options.chatService!.readMessages({
          room,
          limit,
          since,
        });
        return {
          content: [],
          structuredContent: ensureValidJson({ messages }),
        };
      },
    );

    if (options.resolveAgentIdentifier && options.sendAgentMessage) {
      registerTool(
        "post_room",
        {
          title: "Post room message",
          description:
            "Post to a Paseo room as the calling agent. Use replyToMessageId to reply and @agent-id to wake another agent.",
          inputSchema: {
            room: z.string().trim().min(1).describe("Room name or ID."),
            body: z.string().trim().min(1),
            replyToMessageId: z.string().trim().min(1).optional(),
          },
          outputSchema: {
            message: ChatMessageSchema,
          },
        },
        async ({ room, body, replyToMessageId }) => {
          const message = await postChatMessageWithMentions({
            chatService: options.chatService!,
            room,
            authorAgentId: callerAgentId,
            authorKind: "agent",
            body,
            replyToMessageId,
            logger: childLogger,
            listStoredAgents: () => agentStorage.listAll(),
            listLiveAgents: () => agentManager.listAgents(),
            resolveAgentIdentifier: options.resolveAgentIdentifier!,
            sendAgentMessage: options.sendAgentMessage!,
          });
          return {
            content: [],
            structuredContent: ensureValidJson({ message }),
          };
        },
      );
    }
  }

  registerTool(
    "list_hosts",
    {
      title: "List hosts",
      description: "Discover this host and registered destination hosts for fleet tools.",
      inputSchema: {},
      outputSchema: HostDirectorySchema.shape,
    },
    async () => ({
      content: [],
      structuredContent: ensureValidJson(await hostResolver.directory()),
    }),
  );

  registerTool(
    "create_workspace",
    {
      title: "Create workspace",
      description:
        "Create a workspace using an existing local checkout, a new Paseo-managed worktree, or a standalone Paseo-managed directory without a project.",
      inputSchema: {
        isolation: z.enum(["local", "worktree", "managed"]),
        path: z
          .string()
          .optional()
          .describe(
            "Local directory or source checkout. Defaults to your current workspace. Local isolation adopts an existing directory and never creates one. Forbidden for managed isolation.",
          ),
        projectId: z
          .string()
          .optional()
          .describe("Existing project id to own the workspace. Forbidden for managed isolation."),
        title: z.string().trim().min(1).optional(),
        background: z
          .boolean()
          .optional()
          .describe(
            "Hide the workspace from the UI. Inherits your visibility when omitted. Omit unless the user asks for a specific value.",
          ),
        mode: z
          .enum(["branch-off", "checkout-branch", "checkout-pr"])
          .optional()
          .describe("Worktree creation mode. Defaults to branch-off."),
        worktreeSlug: z.string().trim().min(1).optional(),
        branchName: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("New branch name for branch-off mode."),
        baseBranch: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Base ref for branch-off mode. Defaults to the repository default branch. A bare branch name resolves remote-first (origin/<name>); pass refs/heads/<name> to branch from local commits.",
          ),
        branch: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Existing branch for checkout-branch mode."),
        prNumber: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Pull request or change request number for checkout-pr mode."),
        forge: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Forge for checkout-pr mode. Defaults to the source checkout."),
        metadata: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Optional structured metadata to attach to the workspace (top-level JSON keys; null values are omitted). Common keys include issues (array of issue URLs or refs) and body/summary/notes; any JSON-serializable custom keys are allowed.",
          ),
      },
      outputSchema: WorkspaceAutomationSummarySchema.shape,
    },
    async ({
      isolation,
      path,
      projectId,
      title,
      background,
      mode,
      worktreeSlug,
      branchName,
      baseBranch,
      branch,
      prNumber,
      forge,
      metadata,
    }) => {
      const initialMetadata =
        metadata !== undefined
          ? applyRecordPatch<JsonValue>({}, validateWorkspaceMetadataPatch(metadata))
          : undefined;
      let workspace: PersistedWorkspaceRecord;
      const worktreeOnlyOptions: Array<[string, unknown]> = [
        ["mode", mode],
        ["worktreeSlug", worktreeSlug],
        ["branchName", branchName],
        ["baseBranch", baseBranch],
        ["branch", branch],
        ["prNumber", prNumber],
        ["forge", forge],
      ];
      if (isolation === "managed") {
        assertOptionsAbsent([["path", path]], "path cannot be set when isolation is managed");
        assertOptionsAbsent(
          [["projectId", projectId]],
          "projectId cannot be set when isolation is managed",
        );
        assertOptionsAbsent(worktreeOnlyOptions, "Worktree options require isolation worktree");
        if (!options.createManagedDirectoryWorkspace) {
          throw new Error("Workspace provisioning is not configured");
        }
        workspace = await options.createManagedDirectoryWorkspace({
          ...(title ? { title } : {}),
          ...workspaceBackgroundIntent(background),
          ...(initialMetadata !== undefined ? { metadata: initialMetadata } : {}),
        });
      } else if (isolation === "local") {
        const cwd = resolveScopedCwd(path, { required: true });
        if (!(await isExistingDirectory(cwd))) {
          throw new PaseoToolInputError(`Directory not found: ${cwd}`);
        }
        assertOptionsAbsent(worktreeOnlyOptions, "Worktree options require isolation worktree");
        if (!options.createDirectoryWorkspace) {
          throw new Error("Workspace provisioning is not configured");
        }
        workspace = await options.createDirectoryWorkspace(cwd, title, projectId, {
          ...workspaceBackgroundIntent(background),
          ...(initialMetadata !== undefined ? { metadata: initialMetadata } : {}),
        });
      } else {
        let cwd =
          path !== undefined || !projectId ? resolveScopedCwd(path, { required: true }) : null;
        if (!cwd) {
          if (!options.projectRegistry) {
            throw new Error("Project registry is not configured");
          }
          cwd = await resolveWorktreeSourceCwd({ projectId }, options.projectRegistry);
        }
        const worktreeTarget = resolveWorkspaceWorktreeTarget({
          mode,
          worktreeSlug,
          branchName,
          baseBranch,
          branch,
          prNumber,
          forge,
        });
        const result = await createPaseoWorktreeCommand(
          {
            paseoHome: options.paseoHome,
            worktreesRoot: options.worktreesRoot,
            createPaseoWorktreeWorkflow: options.createPaseoWorktree,
          },
          {
            cwd,
            ...(projectId ? { projectId } : {}),
            ...(worktreeSlug ? { worktreeSlug } : {}),
            ...worktreeTarget,
            ...(title ? { title } : {}),
            ...(initialMetadata !== undefined ? { metadata: initialMetadata } : {}),
            ...workspaceBackgroundIntent(background),
          },
        );
        if (!result.ok) {
          throw result.cause;
        }
        workspace = result.createdWorktree.workspace;
      }

      return {
        content: [],
        structuredContent: ensureValidJson(toWorkspaceAutomationSummary(workspace)),
      };
    },
  );

  let cachedAgentDirectory: AgentDirectory | undefined;

  function getAgentDirectory(): AgentDirectory {
    if (!cachedAgentDirectory) {
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is not configured");
      }
      const workspaceRegistry = options.workspaceRegistry;
      cachedAgentDirectory = new AgentDirectory({
        manager: agentManager,
        storage: agentStorage,
        workspaces: workspaceRegistry,
        resolveProjectPlacement: async (workspaceId) => {
          const workspace = await workspaceRegistry.get(workspaceId);
          if (!workspace) return null;
          if (!workspace.projectId) return null;
          const project = await options.projectRegistry?.get(workspace.projectId);
          if (!project) return null;
          const snapshot = options.workspaceRuntimeStore?.get(workspace.cwd);
          return {
            projectKey: project.projectId,
            projectName: resolveProjectDisplayName(project),
            workspaceName: resolveWorkspaceDisplayName(workspace),
            checkout: checkoutFromPersistedWorkspacePlacement({
              workspace,
              fallbackBranch: snapshot?.git.currentBranch ?? null,
              fallbackWorktreeRoot: snapshot?.git.repoRoot,
            }),
          };
        },
        projectLive: (agent) =>
          projectLiveAgentSnapshot({ agentManager, agentStorage, logger: childLogger }, agent),
        projectStored: (record) =>
          projectStoredAgentSnapshot({ agentManager, providerSnapshotManager }, record),
        isProviderVisible: () => true,
        isStoredProviderAvailable: (record) =>
          isStoredAgentProviderAvailable(
            record,
            new Set(providerSnapshotManager.listRegisteredProviderIds()),
          ),
      });
    }
    return cachedAgentDirectory;
  }

  function getWorkspaceDirectory(): WorkspaceDirectory {
    if (!options.workspaceRegistry) {
      throw new Error("Workspace registry is not configured");
    }
    const workspaceRegistry = options.workspaceRegistry;
    const agentDirectory = getAgentDirectory();
    return new WorkspaceDirectory({
      logger: childLogger,
      projectRegistry: options.projectRegistry ?? { list: async () => [], get: async () => null },
      workspaceRegistry,
      getArchivingAt: options.getArchivingAt ?? (() => null),
      listAgentPayloads: (workspaceIds) =>
        agentDirectory.list({
          workspaceIds,
          includeBackground: true,
          includeAncestors: true,
        }),
      workspaceLastUserMessageTimes: (workspaceIds) =>
        agentDirectory.workspaceLastUserMessageTimes(workspaceIds),
      listProviderSubagentActivity: async () =>
        typeof agentManager.listProviderSubagentActivity === "function"
          ? agentManager.listProviderSubagentActivity()
          : [],
      listTerminalActivityContributions: async () => {
        if (!terminalManager || typeof terminalManager.listDirectories !== "function") {
          return [];
        }
        const directories = terminalManager.listDirectories();
        const terminalsByDirectory = await Promise.all(
          directories.map((cwd) => terminalManager.getTerminals(cwd)),
        );
        return terminalsByDirectory.flat().map((session) => {
          const item: {
            cwd: string;
            workspaceId?: string;
            activity: ReturnType<typeof session.getActivity>;
          } = {
            cwd: session.cwd,
            activity: session.getActivity(),
          };
          if (session.workspaceId) {
            item.workspaceId = session.workspaceId;
          }
          return item;
        });
      },
      isProviderVisibleToClient: () => true,
      resolveWorkspaceName: (workspace, nameOptions) =>
        resolveWorkspaceDescriptorName({
          workspace,
          includeGitData: nameOptions.includeGitData,
          snapshot: options.workspaceRuntimeStore?.get(workspace.cwd),
        }),
      resolveWorkspaceBranch: (workspace) =>
        options.workspaceRuntimeStore?.get(workspace.cwd)?.git.currentBranch ??
        workspace.branch ??
        null,
      buildWorkspaceDescriptor: async ({ workspace, projectRecord, includeGitData }) => {
        const resolvedProjectRecord =
          projectRecord ??
          (workspace.projectId ? await options.projectRegistry?.get(workspace.projectId) : null) ??
          null;
        return projectWorkspaceDescriptorRecord({
          workspace,
          resolvedProjectRecord,
          snapshot: options.workspaceRuntimeStore?.get(workspace.cwd),
          includeGitData,
        });
      },
    });
  }

  registerTool(
    "list_workspaces",
    {
      title: "List workspaces",
      description:
        "List active workspaces as compact summaries. Supports search query, projectId, and cwd filtering, bounded by limit (default 20, max 100).",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            "Search query ranked across workspace name, title, branch, project, directory path, workspaceId, labels, and metadata.",
          ),
        projectId: z.string().min(1).optional().describe("Filter to an exact project ID."),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe("Filter to exact or descendant directory path (expands leading ~)."),
        includeBackground: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include background workspaces (defaults to false)."),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .default(20)
          .describe("Maximum number of workspaces to return (default 20, max 100)."),
      },
      outputSchema: {
        workspaces: z.array(WorkspaceDiscoveryItemSchema),
        totalCount: z.number().int().nonnegative(),
        hasMore: z.boolean(),
      },
    },
    async ({ query, projectId, cwd, includeBackground = false, limit = 20 }) => {
      const result = await getWorkspaceDirectory().queryWorkspaces({
        query: query?.trim() || undefined,
        projectId: projectId?.trim() || undefined,
        cwd: cwd?.trim() || undefined,
        includeBackground,
        limit,
      });
      return {
        content: [],
        structuredContent: ensureValidJson({
          workspaces: result.workspaces.map(toWorkspaceMcpListItem),
          totalCount: result.totalCount,
          hasMore: result.hasMore,
        }),
      };
    },
  );

  registerTool(
    "inspect_workspace",
    {
      title: "Inspect workspace",
      description:
        "Inspect a single active workspace in full detail, including metadata, branches, labels, status, and timestamps. Omit workspaceId on the local host to inspect your current workspace.",
      inputSchema: {
        workspaceId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Workspace ID to inspect. Omit on the local host to inspect your current workspace.",
          ),
      },
      outputSchema: WorkspaceInspectPayloadSchema.shape,
    },
    async ({ workspaceId: requestedWorkspaceId }) => {
      const workspaceId = resolveWorkspaceIdForRename(requestedWorkspaceId);
      const workspace = await getWorkspaceDirectory().getWorkspace(workspaceId);
      if (!workspace) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
      }
      return {
        content: [],
        structuredContent: ensureValidJson(toWorkspaceMcpInspectPayload(workspace)),
      };
    },
  );

  registerTool(
    "archive_workspace",
    {
      title: "Archive workspace",
      description:
        "Archive a workspace. If archiving would delete or interrupt something, the call fails and lists the warnings without changing anything. Report them to the user. Pass force: true only when the user agreed or the work is known to be disposable.",
      inputSchema: { workspaceId: z.string().min(1), force: z.boolean().optional() },
      outputSchema: {
        workspaceId: z.string(),
        archivedAgentIds: z.array(z.string()),
        removedDirectory: z.boolean(),
        directoryLeftBehind: z.object({ path: z.string(), reason: z.string() }).optional(),
      },
    },
    async ({ workspaceId, force }) => {
      if (!options.listActiveWorkspaces) {
        throw new Error("Active workspace lister is required to archive workspaces");
      }
      const workspace = await requireActiveWorkspaceForArchive(
        { listActiveWorkspaces: options.listActiveWorkspaces },
        workspaceId,
      );
      const workspaceArchive = options.createWorkspaceArchive
        ? options.createWorkspaceArchive({ sessionLogger: childLogger })
        : createWorkspaceArchive(
            archiveWorktreeDependencies(options, {
              agentManager,
              agentStorage,
              terminalManager: terminalManager ?? null,
              logger: childLogger,
            }),
          );
      const result = await workspaceArchive.archive({
        requestId: "mcp:archive_workspace",
        force,
        ...(callerAgentId ? { actorAgentId: callerAgentId } : {}),
        scope: { kind: "workspace", workspaceId: workspace.workspaceId },
      });
      if (result.status === "blocked") {
        const message = [
          "Archive blocked:",
          ...result.warnings.map((warning) => `- ${warning.message}`),
          "Nothing was changed.",
        ].join("\n");
        return {
          isError: true,
          content: [{ type: "text", text: message }],
          structuredContent: ensureValidJson({
            workspaceId,
            blocked: true,
            warnings: result.warnings,
            error: message,
          }),
        };
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          workspaceId,
          archivedAgentIds: result.archivedAgentIds,
          removedDirectory: result.removedDirectory,
          ...(result.directoryLeftBehind
            ? { directoryLeftBehind: result.directoryLeftBehind }
            : {}),
        }),
      };
    },
  );

  registerTool(
    "create_agent",
    {
      title: "Create agent",
      description:
        "Create an agent. A role-bound Lead creating a Peer can pass an exact Human-approved launchProfileId, or omit it to use the Human-configured default Peer subrole and provider priority. Omit provider/settings when profile routing is configured because the resolved profile supplies them. Other agent-scoped creation can inherit the caller route. Agent-scoped creation attaches the agent as your subagent and creates a durable subscription so you hear when it settles (idle with no active work or PR watches), errors, needs input, or closes while active. Pass detached=true to create an independent agent with no parent link or archive cascade (defaults subscribe to false). Top-level creation requires provider/model. For a different provider, set settings.modeId from inspect_provider; omission is accepted for targets with no modes and for unattended execution supported by the target. An initial prompt is always required.",
      inputSchema: createAgentInputSchema,
      outputSchema: {
        agentId: z.string(),
        type: AgentProviderEnum,
        status: AgentStatusEnum,
        cwd: z.string(),
        workspaceId: z.string().optional(),
        currentModeId: z.string().nullable(),
        availableModes: z.array(ProviderModeSchema),
        roleBinding: RoleBindingReceiptSchema.optional(),
        launchContract: LaunchContractReceiptSchema.optional(),
        launchProfile: AgentProfileLaunchReceiptSchema.optional(),
        ...executionProfileOutputShape(canCreateExecutionProfile),
        lastMessage: z.string().nullable().optional(),
        permission: AgentPermissionRequestPayloadSchema.nullable().optional(),
        detached: z.boolean().optional(),
        subscribed: z.boolean().optional(),
        guidance: z.string().optional(),
      },
    },
    // oxlint-disable-next-line complexity -- GKG role/assignment branches merged into upstream v0.13 flow
    async (args: unknown) => {
      const resolvedArgs = await resolveCreateAgentToolArgs(args);
      const { parsedArgs } = resolvedArgs;
      let workspaceRollbackTransferred = false;
      try {
        callerPolicy.assertMutableLabels(parsedArgs.labels);
        const councilLaunch = councilSeatLaunch(parsedArgs.labels);
        await assertCanonicalCouncilSeatLaunch({
          launch: councilLaunch,
          store: options.councilCaseStore,
          callerAgentId,
          workspaceId: resolvedArgs.workspaceId ?? null,
        });
        const councilSeatAssignmentHooks = createCouncilSeatAssignmentHooks({
          launch: councilLaunch,
          store: options.councilCaseStore,
          callerAgentId,
          workspaceId: resolvedArgs.workspaceId ?? null,
          agentManager,
          agentStorage,
          logger: childLogger,
        });
        const launchSettings = resolveCreateLaunchSettings(resolvedArgs);
        const { launchProfile } = launchSettings;
        const launchProfileReceipt = projectLaunchProfileReceipt(launchProfile);
        const executionProfileId = resolveExecutionProfileRequest(
          parsedArgs,
          callerRoleId,
          resolveSlpPolicy,
        );
        const { requestedBackground } = resolveCreateRunBehavior(resolvedArgs);
        const { detached } = resolvedArgs;
        // A role-bound agent watches only its own children, and a detached agent is not one.
        const subscribe =
          resolvedArgs.kind === "agent-scoped"
            ? (resolvedArgs.parsedArgs.subscribe ?? !detached) && !(callerRoleId && detached)
            : false;
        const {
          providerRoute,
          provider: selectedProvider,
          enforcedMode,
          unattended,
        } = await resolveCreateAgentProviderRoute({
          requestedProvider: launchSettings.requestedProvider,
          requestedRole: parsedArgs.role,
          requestedMode: launchSettings.requestedMode,
          requestedCwd: resolvedArgs.cwd,
          launchProfile,
          assignmentNoWrite: isNoWritePeerAssignment(parsedArgs),
        });
        const inheritedConfig = resolveCreateAgentConfig(
          selectedProvider,
          parsedArgs.settings?.systemPrompt,
        );
        workspaceRollbackTransferred = true;
        const {
          snapshot,
          background: createdInBackground,
          initialPromptStarted,
        } = await createAgentCommand(
          {
            agentManager,
            agentStorage,
            logger: childLogger,
            agentSubscriptions: options.agentSubscriptions?.(),
            paseoHome: options.paseoHome,
            worktreesRoot: options.worktreesRoot,
            terminalManager,
            providerSnapshotManager,
            createPaseoWorktree: options.createPaseoWorktree,
            ...(options.ensureWorkspaceForCreate
              ? { ensureWorkspaceForCreate: options.ensureWorkspaceForCreate }
              : {}),
            ...(options.rollbackWorkspaceAfterFailedCreate
              ? { rollbackWorkspaceAfterFailedCreate: options.rollbackWorkspaceAfterFailedCreate }
              : {}),
            ...(options.rollbackWorktreeAfterFailedCreate
              ? { rollbackWorktreeAfterFailedCreate: options.rollbackWorktreeAfterFailedCreate }
              : {}),
          },
          {
            kind: "mcp",
            provider: providerRoute,
            roleId: parsedArgs.role,
            executionProfileId,
            assignment: parsedArgs.assignment,
            title: parsedArgs.title,
            initialPrompt: parsedArgs.initialPrompt,
            config: inheritedConfig,
            cwd: resolvedArgs.cwd,
            workspaceId: resolvedArgs.workspaceId,
            createdDirectoryWorkspaceId: resolvedArgs.createdDirectoryWorkspaceId,
            launchProfile: launchProfileReceipt.launchProfile,
            thinking: launchSettings.thinkingOptionId,
            providerOptions: launchSettings.featureValues,
            labels: {
              ...parsedArgs.labels,
              ...(callerAgentId && !resolvedArgs.detached && options.serverId
                ? { "paseo.parent-server-id": options.serverId }
                : {}),
            },
            mode: enforcedMode ?? launchSettings.requestedMode,
            promptFailure: "throw",
            unattended,
            runInBackground: requestedBackground,
            // Upstream visibility. Top-level `background` means run blocking instead.
            background:
              resolvedArgs.kind === "agent-scoped" ? resolvedArgs.parsedArgs.background : undefined,
            subscribe,
            detached,
            callerAgentId,
            callerContext,
            ...councilSeatAssignmentHooks,
          },
        );

        try {
          if (!createdInBackground && initialPromptStarted) {
            const result = await waitForAgentWithTimeout(agentManager, snapshot.id, {
              waitForActive: true,
            });

            const liveSnapshot = agentManager.getAgent(snapshot.id) ?? snapshot;
            const responseData = {
              agentId: snapshot.id,
              type: snapshot.provider,
              status: result.status,
              cwd: liveSnapshot.cwd,
              ...(liveSnapshot.workspaceId ? { workspaceId: liveSnapshot.workspaceId } : {}),
              currentModeId: liveSnapshot.currentModeId,
              availableModes: liveSnapshot.availableModes,
              ...projectFoundationLaunchReceipts(liveSnapshot, {
                includeExecutionProfile: canCreateExecutionProfile,
              }),
              ...launchProfileReceipt,
              lastMessage: result.lastMessage,
              permission: sanitizePermissionRequest(result.permission),
              detached,
              subscribed: false,
            };
            const validJson = ensureValidJson(responseData);

            const response = {
              content: [],
              structuredContent: validJson,
            };
            return response;
          }
        } catch (error) {
          childLogger.error({ err: error, agentId: snapshot.id }, "Failed to run initial prompt");
          throw error;
        }

        // Return immediately for async creation.
        const currentSnapshot = agentManager.getAgent(snapshot.id) ?? snapshot;
        // A prompt that never started has already dropped its subscription.
        const subscribed = Boolean(callerAgentId && subscribe && initialPromptStarted);
        const guidance = createAgentGuidance(subscribed);
        const response = {
          content: [],
          structuredContent: ensureValidJson({
            agentId: currentSnapshot.id,
            type: snapshot.provider,
            status: currentSnapshot.lifecycle,
            cwd: currentSnapshot.cwd,
            ...(currentSnapshot.workspaceId ? { workspaceId: currentSnapshot.workspaceId } : {}),
            currentModeId: currentSnapshot.currentModeId,
            availableModes: currentSnapshot.availableModes,
            ...projectFoundationLaunchReceipts(currentSnapshot, {
              includeExecutionProfile: canCreateExecutionProfile,
            }),
            ...launchProfileReceipt,
            lastMessage: null,
            permission: null,
            detached,
            subscribed,
            guidance,
          }),
        };
        return response;
      } catch (error) {
        await rollbackCreateAgentWorkspaceAfterValidationFailure(
          resolvedArgs,
          workspaceRollbackTransferred,
        );
        throw error;
      }
    },
  );

  type ResolvedCreateAgentToolArgs =
    | {
        kind: "agent-scoped";
        parsedArgs: AgentToAgentCreateAgentArgs | LegacyAgentToAgentCreateAgentArgs;
        detached: boolean;
        cwd: string | undefined;
        workspaceId: string | undefined;
        createdDirectoryWorkspaceId: string | undefined;
      }
    | {
        kind: "top-level";
        parsedArgs: TopLevelCreateAgentArgs | LegacyTopLevelCreateAgentArgs;
        detached: boolean;
        cwd: string | undefined;
        workspaceId: string | undefined;
        createdDirectoryWorkspaceId: string | undefined;
      };

  function isNoWritePeerAssignment(parsedArgs: ResolvedCreateAgentToolArgs["parsedArgs"]): boolean {
    return (
      parsedArgs.role === "peer" && parsedArgs.assignment?.mutationBoundary.mode === "no-write"
    );
  }

  async function rollbackCreateAgentWorkspaceAfterValidationFailure(
    resolvedArgs: ResolvedCreateAgentToolArgs,
    workspaceRollbackTransferred: boolean,
  ): Promise<void> {
    if (
      workspaceRollbackTransferred ||
      !resolvedArgs.createdDirectoryWorkspaceId ||
      !options.rollbackWorkspaceAfterFailedCreate
    ) {
      return;
    }

    await options
      .rollbackWorkspaceAfterFailedCreate(resolvedArgs.createdDirectoryWorkspaceId)
      .catch((rollbackError) => {
        childLogger.warn(
          {
            err: rollbackError,
            workspaceId: resolvedArgs.createdDirectoryWorkspaceId,
          },
          "Failed to roll back directory workspace after create_agent validation failed",
        );
      });
  }

  function resolveCreateRunBehavior(resolvedArgs: ResolvedCreateAgentToolArgs): {
    requestedBackground: boolean;
  } {
    return {
      requestedBackground:
        resolvedArgs.kind === "agent-scoped" || resolvedArgs.parsedArgs.background,
    };
  }

  function resolveCreateLaunchSettings(resolvedArgs: ResolvedCreateAgentToolArgs): {
    launchProfile?: LaunchableAgentProfile;
    requestedProvider?: string;
    requestedMode?: string;
    thinkingOptionId?: string;
    featureValues?: Record<string, unknown>;
  } {
    const { parsedArgs } = resolvedArgs;
    const launchProfile =
      resolvedArgs.kind === "agent-scoped"
        ? resolvePeerLaunchProfile({
            requestedRole: parsedArgs.role,
            requestedProfileId:
              "launchProfileId" in parsedArgs ? parsedArgs.launchProfileId : undefined,
            requestedSubrole:
              callerRoleId === "lead" && parsedArgs.role === "peer"
                ? resolveSlpPolicy().executionProfilePolicy.resolvePeerSubrole({
                    executionProfile:
                      "executionProfile" in parsedArgs ? parsedArgs.executionProfile : undefined,
                    assignmentDisposition: parsedArgs.assignment?.disposition,
                  })
                : undefined,
            requestedProvider: parsedArgs.provider,
            hasRequestedSettings: parsedArgs.settings !== undefined,
          })
        : undefined;
    return {
      ...(launchProfile ? { launchProfile } : {}),
      requestedProvider: launchProfile
        ? `${launchProfile.provider}/${launchProfile.model}`
        : parsedArgs.provider,
      requestedMode: launchProfile?.modeId ?? parsedArgs.settings?.modeId,
      thinkingOptionId: launchProfile?.thinkingOptionId ?? parsedArgs.settings?.thinkingOptionId,
      featureValues:
        launchProfile?.options ?? launchProfile?.featureValues ?? parsedArgs.settings?.features,
    };
  }

  // A role-bound agent watches only its own children, and a detached agent is not one.
  function assertRequestedSubscriptionPossible(args: unknown): void {
    const asked = args as {
      subscribe?: unknown;
      detached?: unknown;
      relationship?: { kind?: unknown };
    };
    const detached = asked?.detached === true || asked?.relationship?.kind === "detached";
    if (callerRoleId && detached && asked.subscribe === true) {
      throw new PaseoToolInputError(
        "A role-bound agent is notified only about its own subagents, so `subscribe: true` cannot apply to a detached agent. Retry without `subscribe`, or keep the agent attached to be notified.",
      );
    }
  }

  async function resolveCreateAgentToolArgs(args: unknown): Promise<ResolvedCreateAgentToolArgs> {
    const placement = args as {
      worktreeName?: unknown;
      branchName?: unknown;
      baseBranch?: unknown;
      refName?: unknown;
      githubPrNumber?: unknown;
      workspace?: { source?: { kind?: unknown } };
    };
    if (
      placement &&
      (placement.workspace?.source?.kind === "worktree" ||
        [
          placement.worktreeName,
          placement.branchName,
          placement.baseBranch,
          placement.refName,
          placement.githubPrNumber,
        ].some((value) => value !== undefined))
    ) {
      throw new PaseoToolInputError(
        "Agent worktree placement was removed. Use create_workspace first, then create_agent with workspaceId.",
      );
    }
    assertRequestedSubscriptionPossible(args);
    if (callerAgentId) {
      if (hasLegacyCreateAgentPlacement(args)) {
        // COMPAT(nestedCreateAgentPlacement): accept the old relationship/workspace shape without
        // advertising it to models. Added in v0.2.0; remove after 2027-01-17.
        const parsed = parseToolArguments(legacyAgentToAgentCreateAgentArgsSchema, args);
        await assertAgentScopedRoleTopologyAuthorized({
          agentStorage,
          callerAgentId,
          action: {
            kind: "create_agent",
            requestedRole: parsed.role,
            requestedEffectClass: parsed.assignment?.effectClass,
            requestedExternalEffects: parsed.assignment?.resourceGrants?.externalEffects,
          },
        });
        const { cwd, workspaceId, createdDirectoryWorkspaceId } = await resolveCreateAgentWorkspace(
          parsed.workspace,
          { title: parsed.title, prompt: parsed.initialPrompt },
        );
        return {
          kind: "agent-scoped",
          parsedArgs: parsed,
          detached: parsed.relationship.kind === "detached",
          cwd,
          workspaceId,
          createdDirectoryWorkspaceId,
        };
      }
      const parsed = parseToolArguments(agentToAgentCreateAgentArgsSchema, args);
      await assertAgentScopedRoleTopologyAuthorized({
        agentStorage,
        callerAgentId,
        action: {
          kind: "create_agent",
          requestedRole: parsed.role,
          requestedEffectClass: parsed.assignment?.effectClass,
          requestedExternalEffects: parsed.assignment?.resourceGrants?.externalEffects,
        },
      });
      const { cwd, workspaceId, createdDirectoryWorkspaceId } =
        await resolveCanonicalCreateAgentWorkspace(
          parsed.workspaceId,
          { title: parsed.title, prompt: parsed.initialPrompt },
          parsed.cwd,
        );
      return {
        kind: "agent-scoped",
        parsedArgs: parsed,
        detached: parsed.detached,
        cwd,
        workspaceId,
        createdDirectoryWorkspaceId,
      };
    }
    if (hasLegacyCreateAgentPlacement(args)) {
      // COMPAT(nestedCreateAgentPlacement): see the agent-scoped branch above.
      const parsedArgs = normalizeTopLevelCreateAgentArgs(
        parseToolArguments(legacyTopLevelCreateAgentArgsSchema, args),
      );
      if (parsedArgs.relationship?.kind === "subagent") {
        throw new PaseoToolInputError(
          "relationship subagent requires an agent-scoped tool session",
        );
      }
      if (!parsedArgs.workspace) {
        throw new PaseoToolInputError("Legacy create_agent placement could not be resolved");
      }
      const { cwd, workspaceId, createdDirectoryWorkspaceId } = await resolveCreateAgentWorkspace(
        parsedArgs.workspace,
        { title: parsedArgs.title, prompt: parsedArgs.initialPrompt },
      );
      return {
        kind: "top-level",
        parsedArgs,
        detached: true,
        cwd,
        workspaceId,
        createdDirectoryWorkspaceId,
      };
    }
    const parsedArgs = parseToolArguments(canonicalTopLevelCreateAgentArgsSchema, args);
    const { cwd, workspaceId, createdDirectoryWorkspaceId } =
      await resolveCanonicalCreateAgentWorkspace(parsedArgs.workspaceId, {
        title: parsedArgs.title,
        prompt: parsedArgs.initialPrompt,
      });
    return {
      kind: "top-level",
      parsedArgs,
      detached: parsedArgs.detached ?? false,
      cwd,
      workspaceId,
      createdDirectoryWorkspaceId,
    };
  }

  function hasLegacyCreateAgentPlacement(args: unknown): boolean {
    if (!args || typeof args !== "object") {
      return false;
    }
    const input = args as Record<string, unknown>;
    return [
      "relationship",
      "workspace",
      ...(!callerAgentId ? ["cwd"] : []),
      "worktreeName",
      "branchName",
      "baseBranch",
      "refName",
      "githubPrNumber",
    ].some((key) => input[key] !== undefined);
  }

  async function resolveCanonicalCreateAgentWorkspace(
    workspaceId?: string,
    firstAgentContext?: FirstAgentContext,
    requestedCwd?: string,
  ): Promise<{
    cwd: string | undefined;
    workspaceId: string;
    createdDirectoryWorkspaceId: string | undefined;
  }> {
    if (workspaceId && requestedCwd) {
      throw new PaseoToolInputError("Specify at most one of workspaceId or cwd");
    }
    if (workspaceId) {
      const resolved = await resolveCreateAgentWorkspace(
        { kind: "existing", workspaceId },
        undefined,
      );
      assertRoleBoundChildCwdWithinCallerRoot(resolved.cwd);
      return { cwd: resolved.cwd, workspaceId, createdDirectoryWorkspaceId: undefined };
    }
    if (requestedCwd) {
      if (!options.ensureWorkspaceForCreate) {
        throw new Error("Workspace creation is not configured");
      }
      const cwd = resolveScopedCwd(requestedCwd, { required: true });
      assertRoleBoundChildCwdWithinCallerRoot(cwd);
      const createdDirectoryWorkspaceId = await options.ensureWorkspaceForCreate(
        cwd,
        firstAgentContext,
        workspaceBackgroundIntent(undefined),
      );
      return {
        cwd,
        workspaceId: createdDirectoryWorkspaceId,
        createdDirectoryWorkspaceId,
      };
    }
    if (!callerAgentId) {
      if (!options.ensureWorkspaceForCreate) {
        throw new Error("Workspace creation is not configured");
      }
      const cwd = process.cwd();
      const createdDirectoryWorkspaceId = await options.ensureWorkspaceForCreate(
        cwd,
        firstAgentContext,
        workspaceBackgroundIntent(undefined),
      );
      return {
        cwd,
        workspaceId: createdDirectoryWorkspaceId,
        createdDirectoryWorkspaceId,
      };
    }
    const caller = resolveCallerAgent();
    if (!caller?.workspaceId) {
      throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
    }
    return {
      cwd: undefined,
      workspaceId: caller.workspaceId,
      createdDirectoryWorkspaceId: undefined,
    };
  }

  function assertRoleBoundChildCwdWithinCallerRoot(cwd: string | undefined): void {
    if (!callerAgentId || !cwd) return;
    const caller = resolveCallerAgent();
    if (!caller?.roleBinding) return;
    if (!isSameOrDescendantPath(caller.cwd, cwd)) {
      throw new Error(
        `Child workspace '${cwd}' is outside the role-bound caller cwd '${caller.cwd}'`,
      );
    }
  }

  function normalizeTopLevelCreateAgentArgs(
    args: LegacyTopLevelCreateAgentArgs,
  ): LegacyTopLevelCreateAgentArgs {
    const { cwd, mode, thinking, features, ...canonicalCandidate } = args;
    const settings = {
      ...canonicalCandidate.settings,
      ...(mode ? { modeId: mode } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      ...(features ? { features } : {}),
    };

    if (canonicalCandidate.relationship && canonicalCandidate.workspace) {
      return parseToolArguments(legacyTopLevelCreateAgentArgsSchema, {
        ...canonicalCandidate,
        ...(Object.keys(settings).length > 0 ? { settings } : {}),
      });
    }

    if (canonicalCandidate.relationship || canonicalCandidate.workspace) {
      throw new PaseoToolInputError("relationship and workspace must be provided together");
    }

    if (!cwd?.trim()) {
      throw new PaseoToolInputError("cwd is required for legacy top-level create_agent calls");
    }

    const workspace = {
      kind: "create" as const,
      source: { kind: "directory" as const, path: cwd },
    };

    return parseToolArguments(legacyTopLevelCreateAgentArgsSchema, {
      ...canonicalCandidate,
      relationship: { kind: "detached" },
      workspace,
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
    });
  }

  async function resolveCreateAgentWorkspace(
    workspace:
      | LegacyAgentToAgentCreateAgentArgs["workspace"]
      | NonNullable<LegacyTopLevelCreateAgentArgs["workspace"]>,
    firstAgentContext: FirstAgentContext | undefined,
  ): Promise<{
    cwd: string | undefined;
    workspaceId: string | undefined;
    createdDirectoryWorkspaceId: string | undefined;
  }> {
    if (workspace.kind === "current") {
      if (!callerAgentId) {
        throw new PaseoToolInputError("workspace current requires an agent-scoped tool session");
      }
      const callerAgent = resolveCallerAgent();
      if (!callerAgent?.workspaceId) {
        throw new PaseoToolInputError(`Caller agent ${callerAgentId} has no current workspace`);
      }
      return {
        cwd: resolveScopedCwd(workspace.cwd),
        workspaceId: callerAgent.workspaceId,
        createdDirectoryWorkspaceId: undefined,
      };
    }

    if (workspace.kind === "existing") {
      if (!options.listActiveWorkspaces) {
        throw new Error("Workspace lookup is not configured");
      }
      const existingWorkspace = (await options.listActiveWorkspaces()).find(
        (candidate) => candidate.workspaceId === workspace.workspaceId,
      );
      if (!existingWorkspace) {
        throw new PaseoToolInputError(`Workspace ${workspace.workspaceId} not found`);
      }
      const cwd = workspace.cwd
        ? resolveScopedCwd(workspace.cwd, { required: true })
        : existingWorkspace.cwd;
      const lockedCwd = callerContext?.lockedCwd?.trim();
      if (lockedCwd && !isSameOrDescendantPath(expandUserPath(lockedCwd), cwd)) {
        throw new PaseoToolInputError(
          `Workspace ${workspace.workspaceId} is outside the allowed cwd`,
        );
      }
      return {
        cwd,
        workspaceId: workspace.workspaceId,
        createdDirectoryWorkspaceId: undefined,
      };
    }

    if (workspace.source.kind === "directory") {
      const cwd = resolveScopedCwd(workspace.source.path, { required: true });
      if (!options.ensureWorkspaceForCreate) {
        throw new Error("Workspace creation is not configured");
      }
      const createdDirectoryWorkspaceId = await options.ensureWorkspaceForCreate(
        cwd,
        firstAgentContext,
        workspaceBackgroundIntent(undefined),
      );
      return {
        cwd,
        workspaceId: createdDirectoryWorkspaceId,
        createdDirectoryWorkspaceId,
      };
    }

    throw new PaseoToolInputError(
      "Use create_workspace first, then create_agent with workspaceId.",
    );
  }

  const subscribedPromptGuidance = (callerCanSteer: boolean) =>
    `You are subscribed to this agent and will be notified when it settles, errors, needs input, or closes while active. ${describeSubscribedUpdates(callerCanSteer)}`;
  const promptSubscriptionGuidance = (subscribed: boolean, subscriberAgentId: string) =>
    subscribed
      ? subscribedPromptGuidance(agentManager.canSteer(subscriberAgentId))
      : UNSUBSCRIBED_PROMPT_GUIDANCE;
  const UNSUBSCRIBED_PROMPT_GUIDANCE =
    "You are not subscribed to this agent and will not be notified automatically. Call subscribe_agent if you want lifecycle updates.";

  async function assertQueueRecipientExists(agentId: string): Promise<void> {
    if (!agentManager.getAgent(agentId) && !(await agentStorage.get(agentId))) {
      throw new PaseoToolInputError(`Agent ${agentId} not found`);
    }
  }

  registerTool(
    "prepare_lead_handoff",
    {
      title: "Prepare Lead handoff",
      description: coordinationDescriptions.prepareLeadHandoff,
      inputSchema: PrepareLeadHandoffInputSchema.omit({
        predecessorAgentId: true,
      }).shape,
      outputSchema: { handoff: LeadHandoffPacketSchema },
    },
    async (input) => {
      const caller = callerAgentId ? await agentStorage.get(callerAgentId) : null;
      const predecessorAgentId =
        resolveSlpPolicy().coordinationPolicy.assertPrepareLeadHandoffAuthority({
          callerAgentId,
          callerRoleId: caller?.roleBinding?.roleId,
        });
      const handoff = await prepareLeadHandoff({ agentStorage }, { ...input, predecessorAgentId });
      agentManager.notifyAgentState(predecessorAgentId);
      return { content: [], structuredContent: ensureValidJson({ handoff }) };
    },
  );

  registerTool(
    "transition_lead_handoff",
    {
      title: "Transition Lead handoff",
      description: coordinationDescriptions.transitionLeadHandoff,
      inputSchema: {
        predecessorAgentId: z.string().min(1),
        handoffId: z.string().min(1),
        transition: LeadHandoffTransitionSchema,
        successorAgentId: z.string().min(1).optional(),
        note: z.string().trim().min(1).max(1_000),
      },
      outputSchema: { handoff: LeadHandoffPacketSchema },
    },
    async ({ predecessorAgentId, handoffId, transition, successorAgentId, note }) => {
      resolveSlpPolicy().coordinationPolicy.assertLeadHandoffTransitionAuthority({
        callerAgentId,
        transition,
      });
      const handoff = await transitionLeadHandoff(
        {
          agentStorage,
          hasInFlightRun: (agentId) =>
            agentManager.hasInFlightRun(agentId) || hasPendingAgentInitialization(agentId),
          closePredecessorRuntime: async (agentId, signal) =>
            agentManager.closeAgentForLeadHandoff(agentId, signal),
        },
        {
          predecessorAgentId,
          handoffId,
          transition,
          actorAgentId: callerAgentId ?? null,
          successorAgentId,
          note,
        },
      );
      agentManager.notifyAgentState(predecessorAgentId);
      return { content: [], structuredContent: ensureValidJson({ handoff }) };
    },
  );

  registerTool(
    "ask_attention_question",
    {
      title: "Ask attention question",
      description: coordinationDescriptions.askAttentionQuestion,
      inputSchema: {
        agentId: z.string().min(1),
        observation: z.string().trim().min(1).max(1_000),
        question: z.string().trim().min(1).max(1_000),
        evidenceRefs: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
      },
      outputSchema: {
        signal: CoordinationSignalSchema,
      },
    },
    async ({ agentId, observation, question, evidenceRefs }) => {
      if (!options.sendAgentMessageAtSafeBoundary) {
        throw new Error("Attention question delivery is unavailable");
      }
      const target = await agentStorage.get(agentId);
      if (!target || target.internal || target.archivedAt) {
        throw new Error(`Agent ${agentId} is not available`);
      }
      let requesterRoleId: PaseoRoleId | undefined;
      let requesterWorkspaceId: string | undefined;
      if (callerAgentId) {
        const caller = await agentStorage.get(callerAgentId);
        requesterRoleId = caller?.roleBinding?.roleId;
        requesterWorkspaceId = caller?.workspaceId;
      }
      const coordinationPolicy = resolveSlpPolicy().coordinationPolicy;
      coordinationPolicy.assertAttentionQuestionAuthority({
        targetAgentId: agentId,
        targetRoleId: target.roleBinding?.roleId,
        callerRoleId: requesterRoleId,
        callerAgentId,
        callerWorkspaceId: requesterWorkspaceId,
        targetWorkspaceId: target.workspaceId,
        observation,
        question,
        evidenceRefs,
      });
      agentManager.assertAttentionQuestionTargetSupport(target.roleBinding);
      const signal = await requestCoordinationSignal(
        {
          agentManager,
          agentStorage,
          sendAtSafeBoundary: options.sendAgentMessageAtSafeBoundary,
          logger: childLogger,
        },
        {
          targetAgentId: agentId,
          requestedByAgentId: callerAgentId ?? null,
          kind: "continuity_attention",
          severity: "info",
          reason: "An evidence-backed attention question was raised for review at a safe boundary.",
          observation,
          question,
          evidenceRefs,
          coalescingKey: coordinationPolicy.attentionQuestionCoalescingKey({
            requester: callerAgentId
              ? { kind: "agent", agentId: callerAgentId }
              : { kind: "human" },
            targetAgentId: agentId,
            observation,
            question,
          }),
        },
      );
      return { content: [], structuredContent: ensureValidJson({ signal }) };
    },
  );

  registerTool(
    "signal_agent",
    {
      title: "Signal agent",
      description: coordinationDescriptions.signalAgent,
      inputSchema: {
        agentId: z.string().min(1),
        kind: ManualCoordinationSignalKindSchema,
        reason: z.string().trim().min(1).max(1_000),
        relatedAgentId: z.string().min(1).optional(),
        evidenceRefs: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
      },
      outputSchema: {
        signal: CoordinationSignalSchema,
      },
    },
    async ({ agentId, kind, reason, relatedAgentId, evidenceRefs }) => {
      if (!options.sendAgentMessageAtSafeBoundary) {
        throw new Error("Coordination signal delivery is unavailable");
      }
      const target = await agentStorage.get(agentId);
      if (!target || target.internal || target.archivedAt) {
        throw new Error(`Agent ${agentId} is not available`);
      }
      let requesterRoleId: PaseoRoleId | undefined;
      if (callerAgentId) {
        const caller = await agentStorage.get(callerAgentId);
        requesterRoleId = caller?.roleBinding?.roleId;
      }
      resolveSlpPolicy().coordinationPolicy.assertSignalAgentAuthority({
        targetAgentId: agentId,
        targetRoleId: target.roleBinding?.roleId,
        callerRoleId: requesterRoleId,
        callerAgentId,
        kind,
        relatedAgentId,
      });
      const signal = await requestCoordinationSignal(
        {
          agentManager,
          agentStorage,
          sendAtSafeBoundary: options.sendAgentMessageAtSafeBoundary,
          logger: childLogger,
        },
        {
          targetAgentId: agentId,
          requestedByAgentId: callerAgentId ?? null,
          kind,
          reason,
          relatedAgentId,
          evidenceRefs,
        },
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ signal }),
      };
    },
  );

  registerTool(
    "resolve_agent_signal",
    {
      title: "Resolve agent signal",
      description: coordinationDescriptions.resolveAgentSignal,
      inputSchema: {
        agentId: z.string().min(1).optional(),
        signalId: z.string().min(1),
        resolution: CoordinationSignalResolutionSchema,
        note: z.string().trim().max(1_000).optional(),
      },
      outputSchema: {
        signal: CoordinationSignalSchema,
      },
    },
    async ({ agentId, signalId, resolution, note }) => {
      const targetAgentId = resolveSlpPolicy().coordinationPolicy.assertResolveAgentSignalAuthority(
        {
          callerAgentId,
          requestedAgentId: agentId,
        },
      );
      const signal = await resolveCoordinationSignal(
        {
          agentManager,
          agentStorage,
          sendAtSafeBoundary: options.sendAgentMessageAtSafeBoundary ?? (async () => undefined),
          logger: childLogger,
        },
        { targetAgentId, signalId, resolution, note },
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ signal }),
      };
    },
  );

  registerTool(
    "send_agent_prompt",
    {
      title: "Send agent prompt",
      description:
        scope === "agent"
          ? "Send a message to another agent. The response returns at once without changing your subscriptions and reports `subscribed: true | false`. Its guidance says whether the message steers the running turn, waits for it to end, or interrupts it, and whether you will be notified automatically (call subscribe_agent if you are not subscribed and want lifecycle updates). By default activeTurnBehavior is steer (or queue if the provider cannot steer); pass queue to wait for turn end. The recipient reads your messages in the order you sent them. Paseo supplies caller identity."
          : "Send a prompt to an agent. With activeTurnBehavior queue, ordinary prompts wait for a running turn to end. Some provider commands can run alongside an active turn. The default is interrupt.",
      inputSchema: sendAgentPromptInputSchema,
      outputSchema: {
        success: z.boolean(),
        disposition: z.enum(["turn_started", "out_of_band", "steered"]).optional(),
        deliveryStatus: z.literal("queued").optional(),
        messageId: z.string().optional(),
        activeTurnBehavior: AgentActiveTurnBehaviorSchema.optional(),
        status: AgentStatusEnum,
        subscribed: z.boolean().optional(),
        guidance: z.string().optional(),
      },
    },
    async ({ agentId: requestedAgentId, prompt, sessionMode, activeTurnBehavior }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await assertAgentScopedRoleTopologyAuthorized({
        agentStorage,
        callerAgentId,
        action: { kind: "send_agent_prompt", targetAgentId: agentId },
      });
      const useQueue = Boolean(callerAgentId) || activeTurnBehavior === "queue";
      if (useQueue) await assertQueueRecipientExists(agentId);
      if (sessionMode !== undefined) {
        await callerPolicy.assertSelfWithinCeiling({ agentId, modeId: sessionMode });
      }
      const messageId = callerAgentId ? randomUUID() : undefined;
      const subscribed = callerAgentId
        ? (options.agentSubscriptions?.().isSubscribed({
            subscriberAgentId: callerAgentId,
            targetAgentId: agentId,
          }) ?? false)
        : false;
      function formatQueuedResponse(receipt: AgentMessageReceipt) {
        const baseGuidance = callerAgentId ? receipt.guidance : TOP_LEVEL_QUEUED_PROMPT_GUIDANCE;
        const guidance = callerAgentId
          ? `${baseGuidance} ${promptSubscriptionGuidance(subscribed, callerAgentId)}`
          : baseGuidance;
        return {
          content: [],
          structuredContent: ensureValidJson({
            success: true,
            deliveryStatus: receipt.status,
            messageId: receipt.messageId,
            activeTurnBehavior: receipt.activeTurnBehavior,
            status: agentManager.getAgent(agentId)?.lifecycle ?? "idle",
            subscribed,
            guidance,
          }),
        };
      }

      if (useQueue) {
        // Delivery checks the lease again; this keeps the caller's rejection synchronous.
        assertAgentPromptLease(await agentStorage.get(agentId));
        const authorize = callerAgentId
          ? await queuedSenderAuthorization(agentStorage, callerAgentId, agentId)
          : undefined;
        const receipt = await agentMessages().enqueue({
          authorize,
          recipientId: agentId,
          messageId,
          text: prompt,
          source: callerAgentId
            ? {
                kind: "agent-message",
                agentId: callerAgentId,
                title: await resolveLocalSenderTitle(callerAgentId, agentManager, agentStorage),
              }
            : undefined,
          sessionMode,
          activeTurnBehavior: activeTurnBehavior ?? "steer",
        });
        return formatQueuedResponse(receipt);
      }

      const dispatch = await sendPromptToAgent({
        agentMessages: agentMessages(),
        agentManager,
        agentStorage,
        agentId,
        prompt,
        source: undefined,
        sessionMode,
        activeTurnBehavior,
        logger: childLogger,
      }).catch((error) => {
        if (error instanceof AgentNotFoundError) {
          throw new PaseoToolInputError(error.message);
        }
        throw error;
      });
      if (dispatch.disposition === "queued") {
        return formatQueuedResponse(dispatch.receipt);
      }
      // Return once the provider has accepted the turn, so the status reports it running.
      if (dispatch.disposition === "turn_started") {
        await waitForAgentRunStartWithTimeout(agentManager, agentId, dispatch.started);
      }

      const responseData = {
        success: true,
        disposition: dispatch.disposition,
        status: agentManager.getAgent(agentId)?.lifecycle ?? "idle",
        subscribed,
        guidance: callerAgentId
          ? `Dispatch acknowledged. ${promptSubscriptionGuidance(subscribed, callerAgentId)}`
          : "Dispatch acknowledged. Observe completion using get_agent_status/get_agent_activity or SDK/RPC subscriptions and wait APIs.",
      };
      return { content: [], structuredContent: ensureValidJson(responseData) };
    },
  );

  function isLocalSubscribeTargetActive(
    agentId: string,
    targetStatus: z.infer<typeof AgentStatusEnum>,
    targetWaitingOn: number,
  ): boolean {
    return (
      agentManager.hasInFlightRun(agentId) ||
      targetStatus === "running" ||
      targetStatus === "initializing" ||
      targetWaitingOn > 0 ||
      agentManager.hasPendingWakeup(agentId) ||
      agentManager.hasPendingPermissions(agentId) ||
      (options.agentMessages?.().hasPending(agentId) ?? false)
    );
  }

  async function resolveLocalSubscribeTarget(
    requestedAgentId: string,
    subscriberId: string,
  ): Promise<{
    resolvedAgentId: string;
    targetStatus: z.infer<typeof AgentStatusEnum>;
    targetWaitingOn: number;
    initiallyActive: boolean;
    initialSettledTurnId: string | null | undefined;
  }> {
    const resolvedAgentId = await resolveToolAgentId(requestedAgentId);
    if (resolvedAgentId === subscriberId) {
      throw new PaseoToolInputError("An agent cannot subscribe to itself");
    }
    const live = agentManager.getAgent(resolvedAgentId);
    const stored = await agentStorage.get(resolvedAgentId);
    if (!live && !stored) {
      throw new PaseoToolInputError(`Agent ${requestedAgentId} not found`);
    }
    if (stored?.archivedAt) {
      throw new PaseoToolInputError(`Agent ${resolvedAgentId} is archived`);
    }
    const targetStatus = live ? live.lifecycle : (stored!.lastStatus ?? "closed");
    const targetWaitingOn = agentManager.getAgentWaitingOn(resolvedAgentId);
    const initiallyActive = isLocalSubscribeTargetActive(
      resolvedAgentId,
      targetStatus,
      targetWaitingOn,
    );
    const settledTurnId = live?.lastSettledTurnId ?? stored?.lastSettledTurnId ?? null;
    const initialSettledTurnId = initiallyActive ? undefined : (settledTurnId ?? "settled:initial");
    return {
      resolvedAgentId,
      targetStatus,
      targetWaitingOn,
      initiallyActive,
      initialSettledTurnId,
    };
  }

  async function resolveRemoteSubscribeTarget(
    requestedAgentId: string,
    targetServerId: string,
  ): Promise<{
    resolvedAgentId: string;
    targetStatus: z.infer<typeof AgentStatusEnum>;
    targetWaitingOn: number;
    initiallyActive: boolean;
    initialSettledTurnId: string | null | undefined;
  }> {
    if (callerContext?.lockedCwd) {
      throw new PaseoToolInputError("This caller is restricted to its local working directory");
    }
    if (!options.hosts) {
      throw new Error("Connected hosts are not configured");
    }
    const remote = await options.hosts().use(targetServerId, async (client) => {
      const entry = await client.fetchAgent(requestedAgentId);
      return entry?.agent ?? null;
    });
    if (!remote) {
      throw new PaseoToolInputError(`Agent ${requestedAgentId} not found`);
    }
    if (remote.archivedAt) {
      throw new PaseoToolInputError(`Agent ${remote.id} is archived`);
    }
    const targetWaitingOn = remote.waitingOn ?? 0;
    // COMPAT(localWaitingOn): added in v0.22.0, remove after 2027-06-14 once connected-host floor >= v0.22.0.
    const remoteLocalWaitingOn = remote.localWaitingOn ?? targetWaitingOn;
    const initiallyActive =
      remote.status === "running" ||
      remote.status === "initializing" ||
      remoteLocalWaitingOn > 0 ||
      remote.pendingPermissions.length > 0;
    let initialSettledTurnId: string | undefined;
    if (!initiallyActive) {
      initialSettledTurnId = remote.updatedAt ? `remote:${remote.updatedAt}` : "settled:initial";
    }
    return {
      resolvedAgentId: remote.id,
      targetStatus: remote.status,
      targetWaitingOn,
      initiallyActive,
      initialSettledTurnId,
    };
  }

  registerTool(
    "subscribe_agent",
    {
      title: "Subscribe to agent",
      description:
        "Create or keep a durable subscription to another agent so you are notified whenever it settles (idle with no active work or PR watches), errors, needs input, or closes while active. Idempotent. Supports local and remote hosts via serverId.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        serverId: z
          .string()
          .min(1)
          .optional()
          .describe("Destination server ID from list_hosts; omit for this host."),
      },
      outputSchema: {
        subscription: z.object({
          agentId: z.string(),
          serverId: z.string().optional(),
          boundToParent: z.boolean(),
          createdAt: z.string(),
        }),
        targetStatus: AgentStatusEnum,
        targetWaitingOn: z.number().int().nonnegative(),
        guidance: z.string(),
      },
    },
    async ({ agentId: requestedAgentId, serverId }) => {
      if (!callerAgentId) {
        throw new PaseoToolInputError("subscribe_agent requires an agent-scoped session");
      }
      const isRemote = Boolean(serverId && serverId !== options.serverId);
      const target = isRemote
        ? await resolveRemoteSubscribeTarget(requestedAgentId, serverId!)
        : await resolveLocalSubscribeTarget(requestedAgentId, callerAgentId);

      const record = await agentSubscriptions().subscribe({
        subscriberAgentId: callerAgentId,
        targetAgentId: target.resolvedAgentId,
        targetServerId: isRemote ? serverId! : null,
        initiallyActive: target.initiallyActive,
        awaitingInitialRun: false,
        ...(target.initialSettledTurnId !== undefined
          ? { initialSettledTurnId: target.initialSettledTurnId }
          : {}),
      });

      const guidance = target.initiallyActive
        ? "Subscribed. This agent is currently active; you will be notified when it settles, errors, needs input, or closes. Call unsubscribe_agent to stop receiving updates."
        : "Subscribed. This agent is currently idle; you will be notified on future turns when it settles, errors, needs input, or closes while active. Call unsubscribe_agent to stop receiving updates.";

      return {
        content: [],
        structuredContent: ensureValidJson({
          subscription: {
            agentId: record.targetAgentId,
            ...(record.targetServerId ? { serverId: record.targetServerId } : {}),
            boundToParent: record.boundToParent,
            createdAt: record.createdAt,
          },
          targetStatus: target.targetStatus,
          targetWaitingOn: target.targetWaitingOn,
          guidance,
        }),
      };
    },
  );

  registerTool(
    "unsubscribe_agent",
    {
      title: "Unsubscribe from agent",
      description:
        "Remove your durable subscription to another agent. Idempotent; succeeds even if already unsubscribed or if the target host is offline.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        serverId: z
          .string()
          .min(1)
          .optional()
          .describe("Destination server ID from list_hosts; omit for this host."),
      },
      outputSchema: {
        unsubscribed: z.boolean(),
        agentId: z.string(),
        serverId: z.string().optional(),
      },
    },
    async ({ agentId: requestedAgentId, serverId }) => {
      if (!callerAgentId) {
        throw new PaseoToolInputError("unsubscribe_agent requires an agent-scoped session");
      }
      const trimmed = requestedAgentId.trim();
      if (!trimmed) {
        throw new PaseoToolInputError("Agent ID cannot be empty");
      }
      const isRemote = Boolean(serverId && serverId !== options.serverId);
      const targetServerId = isRemote ? serverId! : null;
      let resolvedAgentId = trimmed;
      const existing = await agentSubscriptions().listBySubscriber(callerAgentId);
      const scoped = existing.filter((entry) => (entry.serverId ?? null) === targetServerId);
      const exactSub = scoped.find((entry) => entry.agentId === trimmed);
      if (exactSub) {
        resolvedAgentId = exactSub.agentId;
      } else {
        const lower = trimmed.toLowerCase();
        const prefixSubs = scoped.filter((entry) => entry.agentId.toLowerCase().startsWith(lower));
        if (prefixSubs.length === 1 && prefixSubs[0]) {
          resolvedAgentId = prefixSubs[0].agentId;
        } else if (prefixSubs.length > 1) {
          throw new PaseoToolInputError(
            `Agent ID prefix "${trimmed}" is ambiguous (${formatAmbiguousAgentMatches(prefixSubs.map((s) => s.agentId))}). Pass a longer prefix or the full agent UUID.`,
          );
        } else if (!isRemote) {
          resolvedAgentId = await resolveToolAgentId(trimmed);
        }
      }

      const unsubscribed = await agentSubscriptions().unsubscribe({
        subscriberAgentId: callerAgentId,
        targetAgentId: resolvedAgentId,
        targetServerId,
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          unsubscribed,
          agentId: resolvedAgentId,
          ...(targetServerId ? { serverId: targetServerId } : {}),
        }),
      };
    },
  );

  registerTool(
    "list_agent_subscriptions",
    {
      title: "List agent subscriptions",
      description:
        "List all active durable agent subscriptions owned by this agent across all hosts.",
      inputSchema: {},
      outputSchema: {
        subscriptions: z.array(
          z.object({
            agentId: z.string(),
            serverId: z.string().optional(),
            title: z.string().optional(),
            targetStatus: AgentStatusEnum.optional(),
            targetWaitingOn: z.number().int().nonnegative().optional(),
            boundToParent: z.boolean(),
            createdAt: z.string(),
          }),
        ),
      },
    },
    async () => {
      if (!callerAgentId) {
        throw new PaseoToolInputError("list_agent_subscriptions requires an agent-scoped session");
      }
      const subscriptions = await agentSubscriptions().listBySubscriber(callerAgentId);
      return {
        content: [],
        structuredContent: ensureValidJson({ subscriptions }),
      };
    },
  );

  // Match the WebSocket snapshot: idle agents can still own background work.
  function projectLiveAgent(agent: ManagedAgent) {
    return projectLiveAgentSnapshot({ agentManager, agentStorage, logger: childLogger }, agent);
  }

  function projectStoredAgent(record: StoredAgentRecord) {
    return projectStoredAgentSnapshot({ agentManager, providerSnapshotManager }, record);
  }

  registerTool(
    "get_agent_status",
    {
      title: "Get agent status",
      description:
        "Return the latest snapshot for an exact agent ID, including lifecycle state, capabilities, and pending permissions. A running agent should resolve itself from PASEO_AGENT_ID; list_agents intentionally omits internal worker agents.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        status: AgentStatusEnum,
        snapshot: AgentSnapshotPayloadSchema,
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const snapshot = agentManager.getAgent(agentId);
      if (snapshot) {
        const structuredSnapshot = await projectLiveAgent(snapshot);
        return {
          content: [],
          structuredContent: ensureValidJson({
            status: snapshot.lifecycle,
            snapshot: structuredSnapshot,
          }),
        };
      }

      const record = await agentStorage.get(agentId);
      if (!record || record.internal) {
        throw new PaseoToolInputError(`Agent ${agentId} not found`);
      }

      const structuredSnapshot = projectStoredAgent(record);
      return {
        content: [],
        structuredContent: ensureValidJson({
          status: structuredSnapshot.status,
          snapshot: structuredSnapshot,
        }),
      };
    },
  );

  registerAgentCheckpointTool({ callerAgentId, options, registerTool });

  registerTool(
    "list_agents",
    {
      title: "List agents",
      description:
        "List recent agents as compact summaries across the host. Supports search query, workspaceId, cwd, statuses, and labels filtering, bounded by limit (default 20, max 100).",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            "Search query ranked across title, ID, directory path, workspace name, branch, project name, and provider/model.",
          ),
        workspaceId: z.string().min(1).optional().describe("Filter to an exact workspace ID."),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe("Filter to exact or descendant directory path (expands leading ~)."),
        statuses: z.array(AgentStatusEnum).optional().describe("Filter by agent lifecycle status."),
        labels: z
          .record(z.string(), z.string())
          .optional()
          .describe("Filter by exact label key=value pairs."),
        includeArchived: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include archived agents (defaults to false)."),
        includeBackground: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "Include background agents and agents in background workspaces (defaults to false).",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .max(100)
          .optional()
          .default(20)
          .describe("Maximum number of agents to return (default 20, max 100)."),
      },
      outputSchema: {
        agents: z.array(AgentDiscoveryItemSchema),
        totalCount: z.number().int().nonnegative(),
        hasMore: z.boolean(),
      },
    },
    async ({
      query,
      workspaceId,
      cwd,
      statuses,
      labels,
      includeArchived = false,
      includeBackground = false,
      limit = 20,
    }) => {
      const result = await getAgentDirectory().queryAgents({
        query: query?.trim() || undefined,
        order: "attention",
        workspaceId: workspaceId?.trim() || undefined,
        cwd: cwd?.trim() || undefined,
        statuses,
        labels,
        includeArchived,
        includeBackground,
        limit,
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          agents: result.entries.map((entry) => toAgentMcpListItem(entry.agent)),
          totalCount: result.totalCount,
          hasMore: result.hasMore,
        }),
      };
    },
  );

  registerTool(
    "cancel_agent",
    {
      title: "Cancel agent run",
      description: "Abort the agent's current run but keep the agent alive for future tasks.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const { cancelled } = await cancelAgentRunCommand(
        { agentManager, agentStorage, logger: childLogger },
        agentId,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: cancelled }),
      };
    },
  );

  registerTool(
    "archive_agent",
    {
      title: "Archive agent",
      description:
        "Archive an agent (soft-delete). The agent is interrupted if running and removed from the active list.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await archiveAgentCommand(
        {
          agentManager,
          agentStorage,
          logger: childLogger,
        },
        agentId,
        callerAgentId ? { actorAgentId: callerAgentId } : undefined,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "kill_agent",
    {
      title: "Kill agent",
      description: "Terminate an agent session permanently.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await closeAgentCommand({ agentManager }, agentId);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  async function applyRuntimeSettings(
    agentId: string,
    settings: z.infer<typeof UpdateAgentSettingsInputSchema> | undefined,
  ): Promise<void> {
    if (!settings) return;
    const { modeId, model, thinkingOptionId, features } = settings;
    if (
      modeId === undefined &&
      model === undefined &&
      thinkingOptionId === undefined &&
      !features
    ) {
      return;
    }
    await loadAgentForSettings(agentId);
    if (modeId !== undefined) await agentManager.setAgentMode(agentId, modeId);
    if (model !== undefined) await agentManager.setAgentModel(agentId, model);
    if (thinkingOptionId !== undefined) {
      await agentManager.setAgentThinkingOption(agentId, thinkingOptionId);
    }
    if (features) await agentManager.setAgentOptions(agentId, features);
  }

  registerTool(
    "update_agent",
    {
      title: "Update agent",
      description: "Update an agent name, labels, and/or runtime settings.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        name: z.string().optional(),
        labels: z.record(z.string(), z.string()).optional().describe("Labels to set on the agent"),
        settings: UpdateAgentSettingsInputSchema.optional().describe(
          "Runtime settings to apply to the agent.",
        ),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId, name, labels, settings }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const labelError = validateAgentLabelUpdate(labels);
      if (labelError) {
        throw new Error(labelError);
      }
      callerPolicy.assertMutableLabels(labels);
      await callerPolicy.assertSelfWithinCeiling({
        agentId,
        modeId: settings?.modeId,
        featurePatch: settings?.features,
      });
      await applyRuntimeSettings(agentId, settings);

      if (name !== undefined || labels !== undefined) {
        const updateResult = await updateAgentCommand({ agentManager }, { agentId, name, labels });
        if (!updateResult.accepted) {
          throw new Error(updateResult.error ?? "Agent update was not accepted");
        }
      }

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "rename_workspace",
    {
      title: "Rename workspace",
      description:
        "Rename a workspace by setting its user-visible title. Omit workspaceId to rename your current workspace.",
      inputSchema: {
        workspaceId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Workspace id to rename. Omit to rename your current workspace."),
        title: z
          .string()
          .trim()
          .min(1, "title is required")
          .describe("New user-visible workspace title."),
      },
      outputSchema: {
        success: z.boolean(),
        workspaceId: z.string(),
        title: z.string(),
      },
    },
    async ({ workspaceId: requestedWorkspaceId, title }) => {
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is required to rename workspaces");
      }
      if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
        throw new Error("Workspace update emitter is required to rename workspaces");
      }

      const workspaceId = resolveWorkspaceIdForRename(requestedWorkspaceId);
      const existing = await options.workspaceRegistry.get(workspaceId);
      if (!existing) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
      }
      if (existing.archivedAt) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} is archived`);
      }

      await options.workspaceRegistry.upsert({
        ...existing,
        title,
        updatedAt: new Date().toISOString(),
      });
      await options.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);

      return {
        content: [],
        structuredContent: ensureValidJson({
          success: true,
          workspaceId,
          title,
        }),
      };
    },
  );

  registerTool(
    "update_workspace",
    {
      title: "Update workspace",
      description:
        "Update a workspace's title and/or structured metadata. Omit workspaceId to update your current workspace. Metadata is a top-level patch where keys replace their values and null removes a key. Common keys include issues (array of issue URLs or refs) and body/summary/notes; any JSON-serializable custom keys are allowed.",
      inputSchema: {
        workspaceId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Workspace id to update. Omit to update your current workspace."),
        title: z
          .string()
          .trim()
          .min(1, "title cannot be empty")
          .nullable()
          .optional()
          .describe(
            "New user-visible workspace title. Pass null to clear and revert to the derived name.",
          ),
        metadata: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Structured metadata patch (top-level keys replace; null removes a key). Common keys include issues (array of issue URLs or refs) and body/summary/notes; any JSON-serializable custom keys are allowed.",
          ),
      },
      outputSchema: WorkspaceAutomationSummarySchema.shape,
    },
    async ({ workspaceId: requestedWorkspaceId, title, metadata }) => {
      if (title === undefined && metadata === undefined) {
        throw new PaseoToolInputError("Specify at least one field to update: title or metadata");
      }
      if (!options.workspaceRegistry) {
        throw new Error("Workspace registry is required to update workspaces");
      }
      if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
        throw new Error("Workspace update emitter is required to update workspaces");
      }

      const validatedPatch =
        metadata !== undefined ? validateWorkspaceMetadataPatch(metadata) : undefined;
      const workspaceId = resolveWorkspaceIdForRename(requestedWorkspaceId);
      const updated = await options.workspaceRegistry.update(workspaceId, (existing) => {
        if (existing.archivedAt) {
          throw new PaseoToolInputError(`Workspace ${workspaceId} is archived`);
        }
        return {
          ...existing,
          ...(title !== undefined ? { title } : {}),
          ...(validatedPatch !== undefined
            ? { metadata: applyRecordPatch<JsonValue>(existing.metadata, validatedPatch) }
            : {}),
          updatedAt: new Date().toISOString(),
        };
      });
      if (!updated) {
        throw new PaseoToolInputError(`Workspace ${workspaceId} not found`);
      }
      await options.emitWorkspaceUpdatesForWorkspaceIds([workspaceId]);

      return {
        content: [],
        structuredContent: ensureValidJson(toWorkspaceAutomationSummary(updated)),
      };
    },
  );

  registerTool(
    "list_workspace_scripts",
    {
      title: "List workspace scripts",
      description:
        "List configured workspace scripts and their lifecycle, service port, active tunnel, health, and terminal ID.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID whose configured scripts to list."),
      },
      outputSchema: {
        scripts: z.array(WorkspaceScriptPayloadSchema),
      },
    },
    async ({ workspaceId }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          scripts: await workspaceScripts.list(workspaceId),
        }),
      };
    },
  );

  registerTool(
    "start_workspace_script",
    {
      title: "Start workspace script",
      description:
        "Start one configured workspace script through Paseo's managed workspace-script launcher.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID containing the configured script."),
        scriptName: z.string().min(1).describe("Configured paseo.json script name to start."),
      },
      outputSchema: {
        script: WorkspaceScriptPayloadSchema,
      },
    },
    async ({ workspaceId, scriptName }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          script: await workspaceScripts.launch({ workspaceId, scriptName }),
        }),
      };
    },
  );

  registerTool(
    "stop_workspace_script",
    {
      title: "Stop workspace script",
      description: "Stop a running workspace script through its supervised terminal lifecycle.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace ID containing the running script."),
        scriptName: z.string().min(1).describe("Configured paseo.json script name to stop."),
      },
      outputSchema: {
        script: WorkspaceScriptPayloadSchema,
      },
    },
    async ({ workspaceId, scriptName }) => {
      if (!workspaceScripts) {
        throw new Error("Workspace script management is not configured");
      }
      return {
        content: [],
        structuredContent: ensureValidJson({
          script: await workspaceScripts.stop({ workspaceId, scriptName }),
        }),
      };
    },
  );

  registerTool(
    "list_terminals",
    {
      title: "List terminals",
      description: "List terminals for a working directory or across all working directories.",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe("Optional working directory. Defaults to your current working directory."),
        all: z.boolean().optional().describe("List terminals across all working directories."),
      },
      outputSchema: {
        terminals: z.array(TerminalSummarySchema),
      },
    },
    async ({ cwd, all }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminals = all
        ? (
            await Promise.all(
              terminalManager.listDirectories().map(async (directory) =>
                (await terminalManager.getTerminals(directory)).map((terminal) => ({
                  id: terminal.id,
                  name: terminal.name,
                  cwd: terminal.cwd,
                })),
              ),
            )
          ).flat()
        : (await terminalManager.getTerminals(resolveScopedCwd(cwd, { required: true }))).map(
            (terminal) => ({
              id: terminal.id,
              name: terminal.name,
              cwd: terminal.cwd,
            }),
          );

      return {
        content: [],
        structuredContent: ensureValidJson({ terminals }),
      };
    },
  );

  registerTool(
    "create_terminal",
    {
      title: "Create terminal",
      description: "Create a terminal session for a working directory.",
      inputSchema: {
        cwd: z
          .string()
          .optional()
          .describe("Optional working directory. Defaults to your current working directory."),
        name: z.string().optional().describe("Optional terminal name."),
      },
      outputSchema: TerminalSummarySchema.shape,
    },
    async ({ cwd, name }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const resolvedCwd = resolveScopedCwd(cwd, { required: true });
      const workspaceId = await resolveTerminalWorkspaceId(resolvedCwd);

      const terminal = await terminalManager.createTerminal({
        origin: { source: "agent" },
        cwd: resolvedCwd,
        workspaceId,
        ...(name?.trim() ? { name: name.trim() } : {}),
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          id: terminal.id,
          name: terminal.name,
          cwd: terminal.cwd,
        }),
      };
    },
  );

  registerTool(
    "kill_terminal",
    {
      title: "Kill terminal",
      description: "Kill an existing terminal session.",
      inputSchema: {
        terminalId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ terminalId }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminal = terminalManager.getTerminal(terminalId);
      if (!terminal) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      terminal.kill();

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "capture_terminal",
    {
      title: "Capture terminal",
      description: "Capture plain-text terminal output lines from a terminal session.",
      inputSchema: {
        terminalId: z.string(),
        start: z.number().optional(),
        end: z.number().optional(),
        scrollback: z.boolean().optional(),
        stripAnsi: z.boolean().optional().default(true),
      },
      outputSchema: {
        terminalId: z.string(),
        lines: z.array(z.string()),
        totalLines: z.number().int().nonnegative(),
      },
    },
    async ({ terminalId, start, end, scrollback, stripAnsi = true }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      if (!terminalManager.getTerminal(terminalId)) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      const capture = await terminalManager.captureTerminal(terminalId, {
        start: scrollback ? 0 : start,
        end,
        stripAnsi,
      });

      return {
        content: [],
        structuredContent: ensureValidJson({
          terminalId,
          lines: capture.lines,
          totalLines: capture.totalLines,
        }),
      };
    },
  );

  registerTool(
    "send_terminal_keys",
    {
      title: "Send terminal keys",
      description:
        "Send text or a key token: Enter, Tab, Escape, Space, BSpace, Up, Down, Left, Right, Home, End, Insert, Delete, PageUp, PageDown, or F1-F12. Combine C- (Ctrl), M- (Alt), and S- (Shift) prefixes, e.g. C-r, S-Tab, or C-M-Left. Set literal=true to send the text unchanged.",
      inputSchema: {
        terminalId: z.string(),
        keys: z.string(),
        literal: z.boolean().optional(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ terminalId, keys, literal = false }) => {
      if (!terminalManager) {
        throw new Error("Terminal manager is not configured");
      }

      const terminal = terminalManager.getTerminal(terminalId);
      if (!terminal) {
        throw new PaseoToolInputError(`Terminal ${terminalId} not found`);
      }

      terminal.send({
        type: "input",
        data: resolveTerminalKeyToken({
          key: keys,
          literal,
          preamble: terminal.getReplayPreamble(),
        }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "create_schedule",
    {
      title: "Create schedule",
      description: "Create a recurring schedule that starts a new agent on a cron cadence.",
      inputSchema: z
        .object({
          prompt: z.string().trim().min(1, "prompt is required"),
          cron: z.string().trim().min(1, "cron is required"),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("IANA time zone for the cron cadence. For example: America/New_York."),
          name: z.string().optional(),
          provider: (scope === "agent" ? AgentProviderEnum.optional() : AgentProviderEnum).describe(
            "Provider, or provider/model (for example: codex or codex/gpt-5.4). Defaults to the caller's provider in an agent-scoped session.",
          ),
          cwd: z.string().optional(),
          isolation: z.enum(["local", "worktree"]).optional(),
          archiveOnFinish: z
            .boolean()
            .optional()
            .describe(
              "Archive each run's workspace and agent when the run ends. Defaults to true; pass false to keep them active.",
            ),
          maxRuns: z.number().int().positive().optional(),
          expiresIn: scheduleDurationInputSchema.optional(),
        })
        .superRefine(addScheduleCadenceIssue),
      outputSchema: ScheduleSummarySchema.shape,
    },
    async ({
      prompt,
      cron,
      timezone,
      name,
      provider,
      cwd,
      isolation,
      archiveOnFinish,
      maxRuns,
      expiresIn,
    }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const expiresAt = buildScheduleExpiry(expiresIn);
      const schedule = await scheduleService.createOrReplace({
        prompt: prompt.trim(),
        cadence: buildCronScheduleCadence({
          cron,
          ...(timezone !== undefined ? { timezone } : {}),
        }),
        target: resolveNewAgentScheduleTarget({ provider, cwd, isolation, archiveOnFinish }),
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(maxRuns === undefined ? {} : { maxRuns }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson(toScheduleSummary(schedule)),
      };
    },
  );

  if (options.changeRequestWatches) {
    const watches = options.changeRequestWatches;
    const inputSchema = {
      url: z
        .string()
        .trim()
        .min(1)
        .describe("URL of a pull request or merge request on a supported forge."),
    };
    registerTool(
      "subscribe_change_request",
      {
        title: "Watch change request",
        description:
          "Watch a pull request or merge request for check failures, passing checks, new comments, reviews, approvals, merge queue removals, and closure. Returns the current state and sends future updates after your current turn. While active, this watch keeps your status as waiting so subscribers are not notified until your watch ends; if you need to contact your parent or another agent before the watch finishes, call send_agent_prompt explicitly or call unsubscribe_change_request.",
        inputSchema,
        outputSchema: {
          url: z.string(),
          ...changeRequestStatusSchema.shape,
          subscribed: z.boolean(),
          stale: z
            .boolean()
            .describe("The last stored status is shown because a fresh read is pending or failed."),
        },
      },
      async ({ url }) => {
        if (!callerAgentId) {
          throw new PaseoToolInputError(
            "subscribe_change_request requires an agent-scoped session",
          );
        }
        resolveCallerAgent();
        return {
          content: [],
          structuredContent: ensureValidJson(await watches.subscribe(callerAgentId, url)),
        };
      },
    );
    registerTool(
      "unsubscribe_change_request",
      {
        title: "Stop watching change request",
        description: "Stop your watch and discard its unsent updates.",
        inputSchema,
        outputSchema: { url: z.string(), removed: z.boolean() },
      },
      async ({ url }) => {
        if (!callerAgentId) {
          throw new PaseoToolInputError(
            "unsubscribe_change_request requires an agent-scoped session",
          );
        }
        resolveCallerAgent();
        return {
          content: [],
          structuredContent: ensureValidJson(await watches.unsubscribe(callerAgentId, url)),
        };
      },
    );
  }

  registerTool(
    "create_heartbeat",
    {
      title: "Create heartbeat",
      description: "Create a recurring heartbeat that sends you a prompt on a cron cadence.",
      inputSchema: z
        .object({
          prompt: z.string().trim().min(1, "prompt is required"),
          cron: z.string().trim().min(1, "cron is required"),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("IANA time zone for the cron cadence. For example: America/New_York."),
          name: z.string().optional(),
          maxRuns: z.number().int().positive().optional(),
          expiresIn: scheduleDurationInputSchema.optional(),
        })
        .superRefine(addScheduleCadenceIssue),
      outputSchema: ScheduleSummarySchema.shape,
    },
    async ({ prompt, cron, timezone, name, maxRuns, expiresIn }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      if (!callerAgentId) {
        throw new PaseoToolInputError("create_heartbeat requires an agent-scoped session");
      }
      resolveCallerAgent();

      const expiresAt = buildScheduleExpiry(expiresIn);
      const schedule = await scheduleService.createOrReplace({
        prompt: prompt.trim(),
        cadence: buildCronScheduleCadence({
          cron,
          ...(timezone !== undefined ? { timezone } : {}),
        }),
        target: { type: "agent", agentId: callerAgentId },
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(maxRuns === undefined ? {} : { maxRuns }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });

      return {
        content: [],
        structuredContent: ensureValidJson(toScheduleSummary(schedule)),
      };
    },
  );

  registerTool(
    "delete_heartbeat",
    {
      title: "Delete heartbeat",
      description: "Delete one of your heartbeats.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: { success: z.boolean() },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      await requireCallerHeartbeat(id);
      await scheduleService.delete(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "list_schedules",
    {
      title: "List schedules",
      description: "List all schedules managed by the daemon.",
      inputSchema: {},
      outputSchema: {
        schedules: z.array(ScheduleSummarySchema),
      },
    },
    async () => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const schedules = (await scheduleService.list())
        .filter((schedule) => schedule.target.type === "new-agent")
        .map((schedule) => toScheduleSummary(schedule));
      return {
        content: [],
        structuredContent: ensureValidJson({ schedules }),
      };
    },
  );

  registerTool(
    "inspect_schedule",
    {
      title: "Inspect schedule",
      description: "Inspect a schedule and its run history.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: StoredScheduleSchema.shape,
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      const schedule = await requireScheduleTarget(id, "new-agent");
      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "pause_schedule",
    {
      title: "Pause schedule",
      description: "Pause an active schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      await runScheduleAction(() => scheduleService.pause(id));
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "resume_schedule",
    {
      title: "Resume schedule",
      description: "Resume a paused schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      await runScheduleAction(() => scheduleService.resume(id));
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "delete_schedule",
    {
      title: "Delete schedule",
      description: "Delete a schedule permanently.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      await scheduleService.delete(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerTool(
    "update_schedule",
    {
      title: "Update schedule",
      description:
        "Update an existing schedule. Only provided fields are changed; omitted fields remain unchanged.",
      inputSchema: z
        .object({
          id: z.string(),
          cron: z.string().optional().describe("New cron expression."),
          timezone: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe(
              "IANA time zone for cron cadence; requires cron. For example: America/New_York.",
            ),
          name: z.string().nullable().optional().describe("New name (null to clear)."),
          prompt: z.string().trim().min(1).optional().describe("New prompt text."),
          maxRuns: z
            .number()
            .int()
            .positive()
            .nullable()
            .optional()
            .describe("New max runs limit (null to clear)."),
          provider: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("New provider for new-agent target."),
          model: z
            .string()
            .trim()
            .min(1)
            .nullable()
            .optional()
            .describe("New model for new-agent target (null to clear)."),
          mode: z
            .string()
            .trim()
            .min(1)
            .nullable()
            .optional()
            .describe("New mode for new-agent target (null to clear)."),
          cwd: z.string().trim().min(1).optional().describe("New cwd for new-agent target."),
          archiveOnFinish: z
            .boolean()
            .optional()
            .describe("Archive the workspace and agent of later runs when each run ends."),
          expiresIn: scheduleDurationInputSchema
            .optional()
            .describe("New relative expiry duration (for example: 1h, 2d)."),
          clearExpires: z.boolean().optional().describe("Clear any schedule expiry."),
        })
        .passthrough()
        .superRefine(addScheduleCadenceIssue),
      outputSchema: StoredScheduleSchema.shape,
    },
    async (input) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(input.id, "new-agent");
      const schedule = await scheduleService.update(
        buildScheduleUpdateInput(input, () => resolveCallerAgent()?.cwd ?? process.cwd()),
      );

      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "schedule_logs",
    {
      title: "Schedule logs",
      description: "Get the run history (logs) for a schedule.",
      inputSchema: {
        id: z.string(),
      },
      outputSchema: {
        runs: z.array(ScheduleRunSchema),
      },
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }

      await requireScheduleTarget(id, "new-agent");
      const runs = await scheduleService.logs(id);
      return {
        content: [],
        structuredContent: ensureValidJson({ runs }),
      };
    },
  );

  registerTool(
    "run_schedule_once",
    {
      title: "Run schedule once",
      description: "Run a schedule immediately without changing its cron cadence.",
      inputSchema: { id: z.string().min(1) },
      outputSchema: StoredScheduleSchema.shape,
    },
    async ({ id }) => {
      if (!scheduleService) {
        throw new Error("Schedule service is not configured");
      }
      await requireScheduleTarget(id, "new-agent");
      const schedule = await runScheduleAction(() => scheduleService.runOnce(id));
      return {
        content: [],
        structuredContent: ensureValidJson(schedule),
      };
    },
  );

  registerTool(
    "list_providers",
    {
      title: "List providers",
      description: "List configured agent providers, availability, and their modes.",
      inputSchema: {},
      outputSchema: {
        providers: z.array(ProviderSummarySchema),
      },
    },
    async () => {
      const providers = (await providerSnapshotManager.listProviders({ wait: true })).map(
        toProviderSummary,
      );
      return {
        content: [],
        structuredContent: ensureValidJson({ providers }),
      };
    },
  );

  registerTool(
    "list_models",
    {
      title: "List models",
      description:
        "List models for an agent provider. For a role-bound Lead, this returns only Human-approved Peer delegation models.",
      inputSchema: {
        provider: AgentProviderEnum,
      },
      outputSchema: {
        provider: z.string(),
        models: z.array(AgentModelSchema),
      },
    },
    async ({ provider }) => {
      const discoveredModels = await providerSnapshotManager.listModels({
        provider,
        cwd: resolveCallerAgent()?.cwd,
        wait: true,
      });
      const allowedPeerRoutes = resolvePeerDelegationAllowedRoutes();
      const models =
        allowedPeerRoutes === undefined
          ? discoveredModels
          : discoveredModels.filter((model) =>
              allowedPeerRoutes.some(
                (route) => route.provider === provider && route.model === model.id,
              ),
            );
      return {
        content: [],
        structuredContent: ensureValidJson({
          provider,
          models,
        }),
      };
    },
  );

  registerTool(
    "list_profiles",
    {
      title: "List agent profiles",
      description:
        "List Agent Profiles available for repeated launches. " +
        "Callers without a role map a profile into create_agent: `provider` and `model` " +
        "combined as `provider/model` go to `provider`, `modeId` to `settings.modeId`, " +
        "`thinkingOptionId` to `settings.thinkingOptionId`, `systemPrompt` to " +
        "`settings.systemPrompt`, and `options` to `settings.features`. " +
        "A role-bound Lead sees only Human-approved Peer profiles plus providerPriority in " +
        "highest-first order and the optional defaultSubrole. Pass an exact profile id as " +
        "create_agent.launchProfileId when the task needs a specific route, or omit it to let " +
        "the daemon resolve the configured default subrole. Profile peerSubrole, notes, and " +
        "priority are routing guidance only; they cannot grant role, mutation, delegation, " +
        "plugin, or acceptance authority. " +
        "Returns an empty list when no eligible profiles are configured." +
        " When host usage reporting is enabled, " +
        "usage is keyed by report ID and matching profiles reference it in usageReportIds. " +
        "Factor usage, exhaustion, reset times and staleness into profile choice alongside notes.",
      inputSchema: {},
      outputSchema: {
        profiles: z.array(
          AgentProfileSchema.extend({ usageReportIds: z.array(z.string()).optional() }),
        ),
        usage: z.record(z.string(), CompactUsageReportSchema).optional(),
        providerPriority: z.array(z.string()).optional(),
        defaultSubrole: PeerSubroleSchema.nullable().optional(),
      },
    },
    async () => {
      const config = daemonConfigStore?.get();
      const allProfiles = config?.agentProfiles ?? [];
      const callerAgent = resolveCallerAgent();
      const profileIds = config?.peerDelegationProfileIds;
      let profiles = allProfiles;
      let providerPriority: string[] | undefined;
      let defaultSubrole: PeerSubrole | null | undefined;
      if (callerAgent?.roleBinding?.roleId === "lead" && profileIds !== undefined) {
        defaultSubrole = config?.peerDelegationDefaultSubrole;
        if (config?.peerDelegation?.enabled) {
          const selectedProfiles = selectPeerDelegationProfiles(allProfiles, profileIds);
          providerPriority = resolvePeerDelegationProviderPriority(
            allProfiles,
            profileIds,
            config.peerDelegationProviderPriority,
          );
          profiles = orderPeerDelegationProfiles(selectedProfiles, providerPriority);
        } else {
          profiles = [];
          providerPriority = [];
        }
      }
      const output: {
        usage?: Record<string, z.infer<typeof CompactUsageReportSchema>>;
        profiles: Array<AgentProfile & { usageReportIds?: string[] }>;
        providerPriority?: string[];
        defaultSubrole?: PeerSubrole | null;
      } = {
        profiles,
        ...(providerPriority !== undefined ? { providerPriority } : {}),
        ...(defaultSubrole !== undefined ? { defaultSubrole } : {}),
      };
      if (options.resolveTargetUsageReports && profiles.length) {
        try {
          const reports = await options.resolveTargetUsageReports(
            profiles.map(({ provider, model }) => ({ provider, model })),
          );
          const usage: Record<string, z.infer<typeof CompactUsageReportSchema>> = {};
          const matched = profiles.map((profile, index) => {
            const entries = reports[index] ?? [];
            for (const entry of entries) usage[entry.id] = projectCompactUsageReport(entry);
            return entries.length
              ? Object.assign({}, profile, { usageReportIds: entries.map((entry) => entry.id) })
              : profile;
          });
          if (Object.keys(usage).length) {
            output.usage = usage;
            output.profiles = matched;
          }
        } catch (error) {
          childLogger.warn({ err: error }, "Failed to resolve profile usage");
        }
      }
      return {
        content: [],
        structuredContent: ensureValidJson(JSON.parse(JSON.stringify(output))),
      };
    },
  );

  registerTool(
    "inspect_provider",
    {
      title: "Inspect provider",
      description:
        "Inspect compact provider capabilities for orchestration, including modes and draft feature settings. Use list_models for the full model list.",
      inputSchema: inspectProviderInputSchema,
      outputSchema: {
        provider: AgentProviderEnum,
        label: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
        enabled: z.boolean(),
        status: z.string(),
        modes: z.array(ProviderModeSchema).nullish(),
        selectedModel: z.string().nullable(),
        features: z.array(AgentFeatureSchema),
      },
    },
    async ({ provider, cwd, settings }) => {
      const resolvedProviderModel = resolveScheduleProviderAndModel({
        provider,
        defaultProvider: provider,
      });
      const providerId = resolvedProviderModel.provider;
      const resolvedCwd = resolveScopedCwd(cwd, { required: true });
      const entry = await providerSnapshotManager.getProvider({
        cwd: resolvedCwd,
        provider: providerId,
        wait: true,
      });
      const summary = toProviderSummary(entry);
      if (!entry.enabled) {
        throw new PaseoToolInputError(`Provider '${providerId}' is disabled`);
      }
      if (entry.status !== "ready") {
        throw new PaseoToolInputError(entry.error ?? `Provider '${providerId}' is unavailable`);
      }
      const selectedModel = settings?.model ?? resolvedProviderModel.model;
      const { controls, options: effectiveOptions } = await agentManager.listDraftControls({
        provider: providerId,
        cwd: resolvedCwd,
        ...(settings?.modeId ? { modeId: settings.modeId } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(settings?.thinkingOptionId ? { thinkingOptionId: settings.thinkingOptionId } : {}),
        ...(settings?.features ? { providerOptions: settings.features } : {}),
      });
      return {
        content: [],
        structuredContent: ensureValidJson({
          provider: providerId,
          label: summary.label,
          description: summary.description,
          enabled: summary.enabled,
          status: summary.status,
          modes: summary.modes,
          selectedModel: selectedModel ?? null,
          features: featuresFromControls({ controls, options: effectiveOptions }),
        }),
      };
    },
  );

  registerTool(
    "get_agent_activity",
    {
      title: "Get agent activity",
      description: "Return recent agent timeline entries as a curated summary.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        limit: z
          .number()
          .optional()
          .describe("Optional limit for number of activities to include (most recent first)."),
      },
      outputSchema: {
        agentId: z.string(),
        updateCount: z.number(),
        currentModeId: z.string().nullable(),
        content: z.string(),
      },
    },
    async ({ agentId: requestedAgentId, limit }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      const source = await loadAgentHistory(agentId, {
        agentManager,
        agentStorage,
        logger: childLogger,
      }).catch((error) => {
        if (error instanceof AgentNotFoundError) {
          throw new PaseoToolInputError(error.message);
        }
        throw error;
      });
      const timeline = await agentManager.getTimeline(agentId);
      const currentModeId =
        source.kind === "live"
          ? (agentManager.getAgent(agentId) ?? source.agent).currentModeId
          : (source.record.lastModeId ?? null);

      return {
        content: [],
        structuredContent: ensureValidJson({
          agentId,
          ...summarizeAgentActivity(timeline, limit),
          currentModeId: currentModeId ?? null,
        }),
      };
    },
  );

  registerTool(
    "set_agent_mode",
    {
      title: "Set agent session mode",
      description:
        "Switch the agent's session mode (plan, bypassPermissions, read-only, auto, etc.).",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        modeId: z.string(),
      },
      outputSchema: {
        success: z.boolean(),
        newMode: z.string(),
      },
    },
    async ({ agentId: requestedAgentId, modeId }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await callerPolicy.assertSelfWithinCeiling({ agentId, modeId });
      await loadAgentForSettings(agentId);
      const result = await setAgentModeCommand({ agentManager }, { agentId, modeId });
      return {
        content: [],
        structuredContent: ensureValidJson({
          success: true,
          newMode: result.modeId,
        }),
      };
    },
  );

  registerTool(
    "list_pending_permissions",
    {
      title: "List pending permissions",
      description:
        "Return all pending permission requests across all agents with the normalized payloads.",
      inputSchema: {},
      outputSchema: {
        permissions: z.array(
          z.object({
            agentId: z.string(),
            status: AgentStatusEnum,
            request: AgentPermissionRequestPayloadSchema,
          }),
        ),
      },
    },
    async () => {
      const visibleAgents: ManagedAgent[] = [];
      for (const agent of agentManager.listAgents()) {
        if (await callerPolicy.isDescendant({ agentId: agent.id, labels: agent.labels })) {
          visibleAgents.push(agent);
        }
      }
      const permissions = visibleAgents.flatMap((agent) => {
        const payload = toAgentPayload(agent);
        return payload.pendingPermissions.map((request) => ({
          agentId: agent.id,
          status: payload.status,
          request: sanitizePermissionRequest(request),
        }));
      });

      return {
        content: [],
        structuredContent: ensureValidJson({ permissions }),
      };
    },
  );

  registerTool(
    "respond_to_permission",
    {
      title: "Respond to permission",
      description:
        "Approve or deny a pending permission request with an AgentManager-compatible response payload.",
      inputSchema: {
        agentId: AGENT_ID_INPUT_SCHEMA,
        requestId: z.string(),
        response: AgentPermissionResponseSchema,
      },
      outputSchema: {
        success: z.boolean(),
      },
    },
    async ({ agentId: requestedAgentId, requestId, response }) => {
      const agentId = await resolveToolAgentId(requestedAgentId);
      await callerPolicy.assertDescendant({ agentId }, "respond to permissions for");
      await respondToAgentPermission({
        agentManager,
        agentId,
        requestId,
        response,
        logger: childLogger,
      });
      return {
        content: [],
        structuredContent: ensureValidJson({ success: true }),
      };
    },
  );

  registerPluginTools({
    agentManager,
    callerAgentId,
    scope,
    toolsEnabled,
    allowedPermissions: options.allowedPermissions,
    tools,
    builtinNames,
    policy: options.paseoToolPolicy,
  });
  return toCatalog();
}

interface ArchiveWorktreeCommandContext {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  terminalManager: TerminalManager | null;
  logger: Logger;
}

function archiveWorktreeDependencies(
  options: PaseoToolHostDependencies,
  context: ArchiveWorktreeCommandContext,
): ArchiveCommandDependencies {
  if (!options.github) {
    throw new Error("GitHub service is required to archive worktrees");
  }
  if (!options.workspaceGitService) {
    throw new Error("WorkspaceGitService is required to archive worktrees");
  }
  if (!options.archiveWorkspaceRecord) {
    throw new Error("Workspace registry archiver is required to archive worktrees");
  }
  if (!options.findWorkspaceIdForCwd) {
    throw new Error("Workspace resolver is required to archive worktrees");
  }
  if (!options.listActiveWorkspaces) {
    throw new Error("Active workspace lister is required to archive worktrees");
  }
  if (!options.emitWorkspaceUpdatesForWorkspaceIds) {
    throw new Error("Workspace update emitter is required to archive worktrees");
  }
  if (!options.markWorkspaceArchiving) {
    throw new Error("Workspace archiving marker is required to archive worktrees");
  }
  if (!options.clearWorkspaceArchiving) {
    throw new Error("Workspace archiving clearer is required to archive worktrees");
  }
  if (!options.assertWorkspaceAutomationAllowed) {
    throw new Error("Workspace automation gate is required to archive worktrees");
  }
  if (!options.isCheckoutUntrusted) {
    throw new Error("Checkout trust lookup is required to archive worktrees");
  }
  return {
    lifecycle: options.lifecycle ?? null,
    paseoHome: options.paseoHome,
    paseoWorktreesBaseRoot: options.worktreesRoot,
    worktreeManagers: options.worktreeManagers,
    workspaceArchiveOperations: options.workspaceArchiveOperations,
    assertWorkspaceAutomationAllowed: options.assertWorkspaceAutomationAllowed,
    isCheckoutUntrusted: options.isCheckoutUntrusted,
    github: options.github,
    workspaceGitService: options.workspaceGitService,
    projectConfigStore: options.projectConfigStore,
    agentManager: context.agentManager,
    agentStorage: context.agentStorage,
    findWorkspaceIdForCwd: options.findWorkspaceIdForCwd,
    ...(options.workspaceRegistry
      ? { getWorkspace: (workspaceId: string) => options.workspaceRegistry!.get(workspaceId) }
      : {}),
    listActiveWorkspaces: options.listActiveWorkspaces,
    archiveWorkspaceRecord: options.archiveWorkspaceRecord,
    emitWorkspaceUpdatesForWorkspaceIds: options.emitWorkspaceUpdatesForWorkspaceIds,
    markWorkspaceArchiving: options.markWorkspaceArchiving,
    clearWorkspaceArchiving: options.clearWorkspaceArchiving,
    killTerminalsForWorkspace: (workspaceId: string) =>
      killTerminalsForWorkspace(
        {
          terminalManager: context.terminalManager,
          sessionLogger: context.logger,
        },
        workspaceId,
      ),
    sessionLogger: context.logger,
  };
}

async function projectLiveAgentSnapshot(
  deps: { agentManager: AgentManager; agentStorage: AgentStorage; logger: Logger },
  agent: ManagedAgent,
) {
  const snapshot = await serializeSnapshotWithMetadata(
    deps.agentStorage,
    agent,
    deps.logger,
    await deps.agentManager.getContinuityTimeline(agent.id),
  );
  const backgroundWork = deps.agentManager.getAgentBackgroundWorkSummary(agent.id);
  return {
    ...snapshot,
    ...(backgroundWork ? { backgroundWork } : {}),
    waitingOn: deps.agentManager.getAgentWaitingOn(agent.id),
    localWaitingOn:
      typeof deps.agentManager.getAgentLocalWaitingOn === "function"
        ? deps.agentManager.getAgentLocalWaitingOn(agent.id)
        : deps.agentManager.getAgentWaitingOn(agent.id),
  };
}

function projectStoredAgentSnapshot(
  deps: { agentManager: AgentManager; providerSnapshotManager: ProviderSnapshotManager },
  record: StoredAgentRecord,
) {
  return buildStoredAgentPayload(
    record,
    new Set(deps.providerSnapshotManager.listRegisteredProviderIds()),
    (provider, own) => deps.agentManager.effectiveOptionsFor(provider, own),
    deps.agentManager.getAgentBackgroundWorkSummary(record.id),
    deps.agentManager.getAgentWaitingOn(record.id),
    typeof deps.agentManager.getAgentLocalWaitingOn === "function"
      ? deps.agentManager.getAgentLocalWaitingOn(record.id)
      : deps.agentManager.getAgentWaitingOn(record.id),
  );
}
