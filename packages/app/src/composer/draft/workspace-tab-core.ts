import { resolveSubmissionReadiness } from "@/provider-selection/provider-selection";
import type { AssignmentEffectClass } from "@getpaseo/protocol/assignment-contract";
import type { PaseoRoleId } from "@getpaseo/protocol/role-binding";
import type { WorkspaceDraftTabSetup } from "@/workspace-tabs/model";

export interface WorkspaceDraftAutoSubmitConfig {
  provider: string;
  model: string | null;
}

export function claimDraftAutoSubmit(
  claim: { current: string | null },
  submitKey: string,
): boolean {
  if (claim.current === submitKey) return false;
  claim.current = submitKey;
  return true;
}

export interface WorkspaceDraftRoleContext {
  roleId: PaseoRoleId | null;
  assignmentEffect: AssignmentEffectClass;
  beadsIssueIds: readonly string[];
  externalEffects: readonly string[];
}

export function resolveWorkspaceDraftRoleContext(input: {
  autoSubmitContext: WorkspaceDraftRoleContext | null;
  composerContext: WorkspaceDraftRoleContext;
}): WorkspaceDraftRoleContext {
  return input.autoSubmitContext ?? input.composerContext;
}

export function shouldAllowEmptyDraftText(input: {
  allowsEmptyAutoSubmit: boolean;
  attachments: readonly unknown[];
}): boolean {
  return input.allowsEmptyAutoSubmit || input.attachments.length > 0;
}

export function validateDraftSubmission(input: {
  text: string;
  allowsEmptyAutoSubmit: boolean;
  composerState: {
    providerDefinitions: unknown[];
    selectedProvider: string | null;
    isModelLoading: boolean;
    effectiveModelId: string | null;
    availableModels: unknown[];
  };
  autoSubmitConfig: WorkspaceDraftAutoSubmitConfig | null;
  workspaceDirectory: string | null;
  isConnected: boolean;
}): string | null {
  const {
    text,
    allowsEmptyAutoSubmit,
    composerState,
    autoSubmitConfig,
    workspaceDirectory,
    isConnected,
  } = input;
  const readiness = resolveSubmissionReadiness({
    text,
    allowsEmptyAutoSubmit,
    providerCount: composerState.providerDefinitions.length,
    selection: {
      provider: composerState.selectedProvider,
      modelId: composerState.effectiveModelId ?? "",
      availableModels: composerState.availableModels,
      isModelLoading: composerState.isModelLoading,
    },
    autoSubmitConfig,
    workspaceDirectory,
    isConnected,
  });
  return readiness.ok ? null : (readiness.reason ?? null);
}

export function resolveDraftWorkingDirectory(input: {
  workspaceDirectory: string | null;
  initialSetup: WorkspaceDraftTabSetup | null;
}): string | null {
  if (input.initialSetup) {
    return input.initialSetup.cwd;
  }
  return input.workspaceDirectory;
}
