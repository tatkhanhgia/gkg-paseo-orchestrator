import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { UserComposerAttachment } from "@/attachments/types";
import type { TextReplacement } from "@/composer/types";
import type { DraftAgentControlsProps, DraftAgentTextFeature } from "@/composer/agent-controls";
import type { ExternalEffectCatalogEntry } from "@getpaseo/protocol/external-effect-catalog";
import type { DraftCommandTarget } from "@/agent-commands";
import {
  useAgentFormState,
  type CreateAgentInitialValues,
  type UseAgentFormStateResult,
} from "@/hooks/use-agent-form-state";
import { useDraftProviderOptions } from "@/hooks/use-draft-provider-options";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useRoleProfiles } from "@/hooks/use-role-profiles";
import {
  buildExternalEffectOptions,
  parseExternalEffects,
  summarizeExternalEffects,
} from "@/composer/draft/external-effects";
import {
  buildDraftAgentControls,
  resolveDraftKey,
  type DraftKeyInput,
} from "@/composer/draft/input-draft-core";
import {
  buildDraftCommandTarget,
  resolveEffectiveComposerModeId,
  resolveEffectiveComposerModelId,
  resolveEffectiveComposerThinkingOptionId,
  type ProviderSelectionState,
} from "@/provider-selection/provider-selection";
import { findThinkingOptionReplacement } from "@/provider-selection/resolve-agent-form";
import { useDraftStore, type DraftInput } from "@/stores/draft-store";
import {
  isProviderRoleBindingSupportedForRole,
  type PaseoRoleId,
} from "@getpaseo/protocol/role-binding";
import {
  assignmentExternalEffectBoundaryFor,
  isAssignmentEffectAllowedForRole,
  type AssignmentEffectClass,
} from "@getpaseo/protocol/assignment-contract";
import type { AgentFeature } from "@getpaseo/protocol/agent-types";
import { useShallow } from "zustand/shallow";
import type { ComposerTextSource } from "@/composer/text-source";
import { isWeb } from "@/constants/platform";
import {
  isRoleSelectionAvailable,
  resolvePinnedModeSelection,
  resolveRequiredModeIdForRoleBinding,
} from "@/composer/draft/effective-agent-modes";
import {
  defaultAssignmentEffectForRole,
  ordinaryAssignmentAuthorityOptionsForRole,
} from "@/workspace-protocol/assignment-authority";
import { resolveRoleOptions } from "@/workspace-protocol/legacy-role-options";

/** Stable identity keeps the feature memo from re-running on every render of a catalog-less host. */
const EMPTY_EXTERNAL_EFFECT_CATALOG: readonly ExternalEffectCatalogEntry[] = [];

function useExternalEffectCatalog(serverId: string | null): readonly ExternalEffectCatalogEntry[] {
  const { config } = useDaemonConfig(serverId);
  return config?.externalEffectCatalog ?? EMPTY_EXTERNAL_EFFECT_CATALOG;
}

const ASSIGNMENT_EFFECT_FEATURE_ID = "foundation_assignment_effect";
const BEADS_ISSUE_GRANT_FEATURE_ID = "foundation_beads_issue_grant";
const EXTERNAL_EFFECTS_GRANT_FEATURE_ID = "foundation_external_effects_grant";

export function resolveRolePinnedModeTransition(input: {
  selectedMode: string;
  requiredModeId: string | null;
  rememberedModeId: string | undefined;
  modeOptionIds: readonly string[];
}): {
  rememberModeId?: string;
  applyModeId?: string;
  clearRememberedMode: boolean;
} {
  const selectedMode = input.selectedMode.trim();
  const requiredModeId = input.requiredModeId?.trim() ?? "";
  const rememberedModeId = input.rememberedModeId?.trim() ?? "";

  if (requiredModeId) {
    if (selectedMode === requiredModeId) {
      return { clearRememberedMode: false };
    }
    return {
      ...(selectedMode ? { rememberModeId: selectedMode } : {}),
      applyModeId: requiredModeId,
      clearRememberedMode: false,
    };
  }

  if (!rememberedModeId) {
    return { clearRememberedMode: false };
  }
  if (input.modeOptionIds.length === 0) {
    return { clearRememberedMode: false };
  }
  if (!input.modeOptionIds.includes(rememberedModeId)) {
    return { clearRememberedMode: true };
  }
  return {
    ...(selectedMode !== rememberedModeId ? { applyModeId: rememberedModeId } : {}),
    clearRememberedMode: true,
  };
}

export interface BeadsIssueGrantOption {
  id: string;
  label: string;
}

const NO_METADATA: Record<string, JsonValue> = {};

type AttachmentUpdater =
  | UserComposerAttachment[]
  | ((prev: UserComposerAttachment[]) => UserComposerAttachment[]);

interface AgentInputDraftComposerOptions {
  initialServerId: string | null;
  initialValues?: CreateAgentInitialValues;
  initialProviderOptions?: Record<string, unknown>;
  /** Which composer a plugin's `useComposer()` reports. */
  context?: "draft" | "new-workspace";
  isVisible?: boolean;
  lockedWorkingDir?: string;
  beadsIssueOptions?: readonly BeadsIssueGrantOption[];
  initialRoleId?: PaseoRoleId | null;
  initialAssignmentEffect?: AssignmentEffectClass;
  initialBeadsIssueIds?: readonly string[];
}

interface UseAgentInputDraftInput {
  draftKey: DraftKeyInput;
  composer?: AgentInputDraftComposerOptions;
}

function resolveInitialRoleState(composerOptions: AgentInputDraftComposerOptions | null): {
  roleId: PaseoRoleId | null;
  assignmentEffect: AssignmentEffectClass;
  beadsIssueIds: readonly string[] | undefined;
} {
  const initialRole = composerOptions?.initialRoleId;
  const initialEffect =
    composerOptions?.initialAssignmentEffect ??
    (initialRole ? defaultAssignmentEffectForRole(initialRole) : "read-only");
  return {
    roleId: initialRole ?? null,
    assignmentEffect:
      initialRole && isAssignmentEffectAllowedForRole(initialRole, initialEffect)
        ? initialEffect
        : "read-only",
    beadsIssueIds: composerOptions?.initialBeadsIssueIds,
  };
}

type DraftComposerState = UseAgentFormStateResult & {
  workingDir: string;
  effectiveModeId: string;
  effectiveModelId: string;
  effectiveThinkingOptionId: string;
  providerOptions: Record<string, unknown> | undefined;
  /** What plugins set on the agent this draft creates. */
  metadata: Record<string, JsonValue>;
  agentControls: DraftAgentControlsProps;
  commandDraft: DraftCommandTarget;
  selectedRole: PaseoRoleId | null;
  setRoleFromUser: (roleId: PaseoRoleId) => void;
  selectedAssignmentEffect: AssignmentEffectClass;
  selectedBeadsIssueIds: string[];
  selectedExternalEffects: string[];
};

export interface AgentInputDraft {
  textSource: ComposerTextSource;
  editText: (text: string) => void;
  replaceText: (text: string) => void;
  restoreIfEmpty: (draft: DraftInput) => boolean;
  textReplacement: TextReplacement;
  attachments: UserComposerAttachment[];
  setAttachments: (updater: AttachmentUpdater) => void;
  getRevision: () => number;
  clear: (lifecycle: "sent" | "abandoned") => void;
  isHydrated: boolean;
  attachmentFocusRequestId: number;
  composerState: DraftComposerState | null;
}

function useBeadsIssueGrantControl(
  selectedRole: PaseoRoleId | null,
  issueOptions: readonly BeadsIssueGrantOption[] | undefined,
  initialIssueIds: readonly string[] | undefined,
) {
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(() => {
    const initialIssueId = initialIssueIds?.[0]?.trim() ?? "";
    return initialIssueId || null;
  });
  const feature = useMemo<Extract<AgentFeature, { type: "select" }> | null>(
    () =>
      selectedRole === "peer"
        ? {
            type: "select",
            id: BEADS_ISSUE_GRANT_FEATURE_ID,
            label: "Peer issue grant",
            description: "Exact durable Beads issue leased to this Peer assignment.",
            value: selectedIssueId,
            options: [...(issueOptions ?? [])],
          }
        : null,
    [issueOptions, selectedIssueId, selectedRole],
  );

  useEffect(() => {
    if (selectedRole !== "peer") {
      setSelectedIssueId(null);
      return;
    }
  }, [selectedRole]);

  const setFromFeatureValue = useCallback(
    (value: unknown) => {
      const issueId = typeof value === "string" ? value.trim() : "";
      setSelectedIssueId(issueOptions?.some((option) => option.id === issueId) ? issueId : null);
    },
    [issueOptions],
  );

  return {
    feature,
    selectedIssueIds: selectedIssueId ? [selectedIssueId] : [],
    setFromFeatureValue,
  };
}

function useExternalEffectsGrantControl(
  selectedRole: PaseoRoleId | null,
  selectedAssignmentEffect: AssignmentEffectClass,
  catalog: readonly ExternalEffectCatalogEntry[],
) {
  const [value, setValue] = useState("");
  const isAvailable = selectedRole
    ? assignmentExternalEffectBoundaryFor(selectedRole, selectedAssignmentEffect).mode === "bounded"
    : false;
  const selectedExternalEffects = useMemo(() => parseExternalEffects(value), [value]);
  const feature = useMemo<DraftAgentTextFeature | null>(
    () =>
      isAvailable
        ? {
            type: "text",
            id: EXTERNAL_EFFECTS_GRANT_FEATURE_ID,
            label: "External access",
            description:
              "Outside-workspace resources this assignment may touch (DB, API, service). One per line.",
            value,
            summary: summarizeExternalEffects(selectedExternalEffects),
            options: buildExternalEffectOptions(catalog, value),
          }
        : null,
    [catalog, isAvailable, selectedExternalEffects, value],
  );

  const setFromFeatureValue = useCallback((nextValue: unknown) => {
    setValue(typeof nextValue === "string" ? nextValue : "");
  }, []);
  const clear = useCallback(() => setValue(""), []);

  return { feature, selectedExternalEffects, setFromFeatureValue, clear };
}

export function useAgentInputDraft(input: UseAgentInputDraftInput): AgentInputDraft {
  const { t } = useTranslation();
  const composerOptions = input.composer ?? null;
  const initialRoleState = resolveInitialRoleState(composerOptions);
  const workingDir = composerOptions?.lockedWorkingDir?.trim() || "";
  const formState = useAgentFormState({
    workingDir,
    serverId: composerOptions?.initialServerId ?? null,
    initialValues: composerOptions?.initialValues,
    isVisible: composerOptions?.isVisible ?? false,
    isCreateFlow: true,
  });
  const roleProfiles = useRoleProfiles(formState.selectedServerId);
  const externalEffectCatalog = useExternalEffectCatalog(formState.selectedServerId);
  const draftKey = useMemo(
    () =>
      resolveDraftKey({
        draftKey: input.draftKey,
        selectedServerId: formState.selectedServerId,
      }),
    [formState.selectedServerId, input.draftKey],
  );
  const attachments = useDraftStore(
    useShallow((state) =>
      state.drafts[draftKey]?.lifecycle === "active"
        ? (state.drafts[draftKey].input.attachments ?? [])
        : [],
    ),
  );
  const textSource = useMemo<ComposerTextSource>(
    () => ({
      getSnapshot: () => {
        const record = useDraftStore.getState().drafts[draftKey];
        return record?.lifecycle === "active" ? record.input.text : "";
      },
      subscribe: (listener) =>
        useDraftStore.subscribe((state, previous) => {
          if (
            state.drafts[draftKey]?.input.text !== previous.drafts[draftKey]?.input.text ||
            state.drafts[draftKey]?.lifecycle !== previous.drafts[draftKey]?.lifecycle
          )
            listener();
        }),
    }),
    [draftKey],
  );
  const attachmentFocusRequestId = useDraftStore(
    (state) => state.attachmentFocusRequestByDraftKey[draftKey] ?? 0,
  );
  const [hydratedDraftKey, setHydratedDraftKey] = useState<string | null>(null);
  const [selectedRole, setSelectedRole] = useState<PaseoRoleId | null>(initialRoleState.roleId);
  const [selectedAssignmentEffect, setSelectedAssignmentEffect] = useState<AssignmentEffectClass>(
    initialRoleState.assignmentEffect,
  );
  const rolePinnedModeRestoreByProviderRef = useRef(new Map<string, string>());
  const beadsIssueGrant = useBeadsIssueGrantControl(
    selectedRole,
    composerOptions?.beadsIssueOptions,
    initialRoleState.beadsIssueIds,
  );
  const externalEffectsGrant = useExternalEffectsGrantControl(
    selectedRole,
    selectedAssignmentEffect,
    externalEffectCatalog,
  );
  const isHydrated = hydratedDraftKey === draftKey;
  const textReplacementRevisionRef = useRef(0);
  const [textReplacement, setTextReplacement] = useState<TextReplacement>(() => ({
    kind: "initial",
    key: `${draftKey}:0`,
    text: textSource.getSnapshot(),
  }));

  const publishTextReplacement = useCallback(
    (kind: "hydrated" | "replace", nextText: string) => {
      textReplacementRevisionRef.current += 1;
      setTextReplacement({
        kind,
        key: `${draftKey}:${textReplacementRevisionRef.current}`,
        text: nextText,
      });
    },
    [draftKey],
  );

  const saveDraft = useCallback(
    (update: (draft: DraftInput) => DraftInput) =>
      useDraftStore.getState().updateDraftInput({ draftKey, update }),
    [draftKey],
  );

  // Text another module put in the draft (a plugin writing to a composer that is not on screen)
  // reaches the input the way a rewind restore does.
  const replacementRequest = useDraftStore(
    (state) => state.textReplacementRequestByDraftKey[draftKey] ?? 0,
  );
  const shownReplacementRequestRef = useRef({ draftKey, request: replacementRequest });
  useEffect(() => {
    const shown = shownReplacementRequestRef.current;
    if (shown.draftKey === draftKey && shown.request === replacementRequest) return;
    shownReplacementRequestRef.current = { draftKey, request: replacementRequest };
    publishTextReplacement("replace", textSource.getSnapshot());
  }, [draftKey, publishTextReplacement, replacementRequest, textSource]);

  const editText = useCallback(
    (nextText: string) => {
      if (isWeb) {
        useDraftStore.getState().stageDraftText({ draftKey, text: nextText });
      } else {
        useDraftStore.getState().editDraftText({ draftKey, text: nextText });
      }
    },
    [draftKey],
  );

  const replaceText = useCallback(
    (nextText: string) => {
      useDraftStore.getState().editDraftText({ draftKey, text: nextText });
      publishTextReplacement("replace", nextText);
    },
    [draftKey, publishTextReplacement],
  );

  const restoreIfEmpty = useCallback(
    (draft: DraftInput) => {
      if (!useDraftStore.getState().restoreDraftInputIfEmpty({ draftKey, draft })) return false;
      if (draft.text.length > 0) publishTextReplacement("replace", draft.text);
      return true;
    },
    [draftKey, publishTextReplacement],
  );

  const setAttachments = useCallback(
    (updater: AttachmentUpdater) => {
      saveDraft((current) => ({
        ...current,
        attachments: typeof updater === "function" ? updater(current.attachments) : updater,
      }));
    },
    [saveDraft],
  );

  const metadata = useDraftStore((state) => state.metadataByDraftKey[draftKey] ?? NO_METADATA);
  const setMetadata = useCallback(
    (patch: Record<string, JsonValue>) =>
      useDraftStore.getState().patchDraftMetadata({ draftKey, patch }),
    [draftKey],
  );

  const getRevision = useCallback(
    () => useDraftStore.getState().getDraftRevision(draftKey),
    [draftKey],
  );

  const clear = useCallback(
    (lifecycle: "sent" | "abandoned") => {
      useDraftStore.getState().clearDraftInput({ draftKey, lifecycle });
      if (lifecycle === "sent") useDraftStore.getState().clearDraftMetadata({ draftKey });
    },
    [draftKey],
  );

  useEffect(() => {
    const flush = () => useDraftStore.getState().flushDraftText(draftKey);
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    const canListenForPageHide =
      isWeb && typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (isWeb && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", flushWhenHidden);
    }
    if (canListenForPageHide) {
      window.addEventListener("pagehide", flush);
    }
    return () => {
      if (isWeb && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", flushWhenHidden);
      }
      if (canListenForPageHide) {
        window.removeEventListener("pagehide", flush);
      }
      flush();
    };
  }, [draftKey]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await useDraftStore.getState().hydrateDraftInput({ draftKey });
      if (!cancelled) {
        const hydratedText = useDraftStore.getState().getDraftInput(draftKey)?.text ?? "";
        publishTextReplacement("hydrated", hydratedText);
        setHydratedDraftKey(draftKey);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [draftKey, publishTextReplacement]);

  const providerSelection = useMemo<ProviderSelectionState>(
    () => ({
      provider: formState.selectedProvider,
      modelId: formState.selectedModel,
      modeId: formState.selectedMode,
      thinkingOptionId: formState.selectedThinkingOptionId,
      availableModels: formState.availableModels,
      modeOptions: formState.modeOptions,
    }),
    [
      formState.availableModels,
      formState.modeOptions,
      formState.selectedMode,
      formState.selectedModel,
      formState.selectedProvider,
      formState.selectedThinkingOptionId,
    ],
  );

  const effectiveModeId = useMemo(
    () => resolveEffectiveComposerModeId(providerSelection, formState.isModelLoading),
    [formState.isModelLoading, providerSelection],
  );

  const effectiveModelId = useMemo(
    () => resolveEffectiveComposerModelId(providerSelection),
    [providerSelection],
  );

  const effectiveThinkingOptionId = useMemo(
    () => resolveEffectiveComposerThinkingOptionId(providerSelection, effectiveModelId),
    [effectiveModelId, providerSelection],
  );

  const allProviderEntries = formState.allProviderEntries;
  const selectedProvider = formState.selectedProvider;
  const setModeFromUser = formState.setModeFromUser;
  const setProviderAndModelFromUser = formState.setProviderAndModelFromUser;
  const setProviderAndModelForRole = formState.setProviderAndModelForRole;
  useEffect(() => {
    if (!selectedRole) {
      return;
    }
    const entries = allProviderEntries ?? [];
    if (!entries.some((entry) => entry.roleBinding !== undefined)) {
      return;
    }
    const selectedEntry = entries.find((entry) => entry.provider === selectedProvider);
    if (isProviderRoleBindingSupportedForRole(selectedEntry?.roleBinding, selectedRole)) {
      const requiredModeId = resolveRequiredModeIdForRoleBinding(
        selectedAssignmentEffect,
        selectedEntry?.roleBinding,
      );
      if (selectedProvider) {
        const transition = resolveRolePinnedModeTransition({
          selectedMode: formState.selectedMode,
          requiredModeId,
          rememberedModeId: rolePinnedModeRestoreByProviderRef.current.get(selectedProvider),
          modeOptionIds: formState.modeOptions.map((mode) => mode.id),
        });
        if (transition.rememberModeId) {
          rolePinnedModeRestoreByProviderRef.current.set(
            selectedProvider,
            transition.rememberModeId,
          );
        }
        if (transition.clearRememberedMode) {
          rolePinnedModeRestoreByProviderRef.current.delete(selectedProvider);
        }
        if (transition.applyModeId) {
          if (requiredModeId) {
            setProviderAndModelForRole(
              selectedProvider,
              formState.selectedModel,
              transition.applyModeId,
            );
          } else {
            setModeFromUser(transition.applyModeId);
          }
        }
      }
      return;
    }
    const compatible = entries.find(
      (entry) =>
        entry.enabled !== false &&
        entry.status === "ready" &&
        isProviderRoleBindingSupportedForRole(entry.roleBinding, selectedRole),
    );
    if (compatible) {
      const requiredModeId = resolveRequiredModeIdForRoleBinding(
        selectedAssignmentEffect,
        compatible.roleBinding,
      );
      if (requiredModeId) {
        setProviderAndModelForRole(compatible.provider, "", requiredModeId);
      } else {
        setProviderAndModelFromUser(compatible.provider, "");
      }
    }
  }, [
    allProviderEntries,
    formState.selectedMode,
    formState.selectedModel,
    formState.modeOptions,
    selectedAssignmentEffect,
    selectedProvider,
    selectedRole,
    setModeFromUser,
    setProviderAndModelForRole,
    setProviderAndModelFromUser,
  ]);

  const {
    optionControls: draftOptionControls,
    options: draftOptions,
    shownOptions: draftShownOptions,
    setOption: setDraftOption,
    retainLegacyUltracode,
    applyProfile: applyProfileOptions,
  } = useDraftProviderOptions({
    serverId: formState.selectedServerId,
    provider: formState.selectedProvider,
    getProvider: formState.getSelectedProvider,
    cwd: workingDir,
    modeId: formState.selectedMode,
    modelId: effectiveModelId,
    thinkingOptionId: effectiveThinkingOptionId,
    initialOptions: composerOptions?.initialProviderOptions,
  });
  const assignmentEffectFeature = useMemo<Extract<AgentFeature, { type: "select" }> | null>(
    () =>
      selectedRole
        ? {
            type: "select",
            id: ASSIGNMENT_EFFECT_FEATURE_ID,
            label: "Assignment authority",
            description: "What this role may do for this assignment. Fixed after launch.",
            value: selectedAssignmentEffect,
            options: [...ordinaryAssignmentAuthorityOptionsForRole(selectedRole)],
          }
        : null,
    [selectedAssignmentEffect, selectedRole],
  );
  const setRoleAndNormalizeEffect = useCallback(
    (roleId: PaseoRoleId) => {
      setSelectedRole(roleId);
      const shouldResetEffect =
        roleId !== selectedRole ||
        !isAssignmentEffectAllowedForRole(roleId, selectedAssignmentEffect);
      const nextEffect = shouldResetEffect
        ? defaultAssignmentEffectForRole(roleId)
        : selectedAssignmentEffect;
      if (shouldResetEffect) {
        setSelectedAssignmentEffect(nextEffect);
      }
      if (assignmentExternalEffectBoundaryFor(roleId, nextEffect).mode === "denied") {
        externalEffectsGrant.clear();
      }
    },
    [externalEffectsGrant, selectedAssignmentEffect, selectedRole],
  );
  const setAgentControlFeature = useCallback(
    (featureId: string, value: unknown) => {
      if (featureId === ASSIGNMENT_EFFECT_FEATURE_ID) {
        const selected = selectedRole
          ? ordinaryAssignmentAuthorityOptionsForRole(selectedRole).find(
              (option) => option.id === value,
            )
          : undefined;
        if (
          selectedRole &&
          selected &&
          isAssignmentEffectAllowedForRole(selectedRole, selected.id)
        ) {
          setSelectedAssignmentEffect(selected.id);
          if (assignmentExternalEffectBoundaryFor(selectedRole, selected.id).mode === "denied") {
            externalEffectsGrant.clear();
          }
        }
        return;
      }
      if (featureId === BEADS_ISSUE_GRANT_FEATURE_ID) {
        beadsIssueGrant.setFromFeatureValue(value);
        return;
      }
      if (featureId === EXTERNAL_EFFECTS_GRANT_FEATURE_ID) {
        externalEffectsGrant.setFromFeatureValue(value);
        return;
      }
    },
    [beadsIssueGrant, externalEffectsGrant, selectedRole],
  );

  const applyDraftAgentProfile = useCallback(
    (profile: Parameters<typeof formState.applyProfileFromUser>[0]) => {
      formState.applyProfileFromUser(profile);
      applyProfileOptions({ provider: profile.provider, options: profile.options });
    },
    [applyProfileOptions, formState],
  );
  const setDraftThinking = useCallback(
    (thinkingOptionId: string) =>
      formState.setThinkingOptionFromUser(thinkingOptionId, retainLegacyUltracode()),
    [formState, retainLegacyUltracode],
  );

  const commandDraft = useMemo(
    () =>
      buildDraftCommandTarget({
        selection: providerSelection,
        cwd: workingDir,
        effectiveModelId,
        effectiveThinkingOptionId,
        providerOptions: draftOptions,
      }),
    [effectiveModelId, effectiveThinkingOptionId, draftOptions, providerSelection, workingDir],
  );

  // Hoisted above the composerState memo so the same lock state can both gate
  // `setModeFromUser` (suppressing a contradictory selection outright) and shape
  // the returned mode options/selection in the same render pass.
  const roleOptions = useMemo(
    () => resolveRoleOptions(roleProfiles.catalog, roleProfiles.supported),
    [roleProfiles.catalog, roleProfiles.supported],
  );
  const roleSelectionAvailable = isRoleSelectionAvailable(
    formState.allProviderEntries,
    roleOptions.length,
  );
  const requiredNoWriteModeIdForSelection = useMemo(() => {
    if (!roleSelectionAvailable || !selectedRole) return null;
    const entry = formState.allProviderEntries?.find(
      (candidate) => candidate.provider === formState.selectedProvider,
    );
    return resolveRequiredModeIdForRoleBinding(selectedAssignmentEffect, entry?.roleBinding);
  }, [
    roleSelectionAvailable,
    selectedRole,
    selectedAssignmentEffect,
    formState.allProviderEntries,
    formState.selectedProvider,
  ]);
  const guardedSetModeFromUser = useCallback(
    (modeId: string) => {
      // A locked assignment offers exactly one mode; reject anything else outright
      // instead of forwarding a contradictory choice the daemon will overrule anyway.
      if (requiredNoWriteModeIdForSelection && modeId !== requiredNoWriteModeIdForSelection) {
        return;
      }
      setModeFromUser(modeId);
    },
    [requiredNoWriteModeIdForSelection, setModeFromUser],
  );

  const composerState = useMemo<DraftComposerState | null>(() => {
    if (!composerOptions) {
      return null;
    }

    const compatibleProviderIds = new Set(
      (formState.allProviderEntries ?? [])
        .filter((entry) => isProviderRoleBindingSupportedForRole(entry.roleBinding, selectedRole))
        .map((entry) => entry.provider),
    );
    const roleAwareFormState =
      roleSelectionAvailable && selectedRole
        ? {
            ...formState,
            providerDefinitions: formState.providerDefinitions.filter((definition) =>
              compatibleProviderIds.has(definition.id),
            ),
            modelSelectorProviders: formState.modelSelectorProviders.filter((provider) =>
              compatibleProviderIds.has(provider.id),
            ),
          }
        : formState;

    // Narrow the offered modes to what the daemon will actually allow once this
    // no-write role binding launches, so the picker never shows a mode that is
    // certain to be rejected (UX-03). When the provider's declared modes do not
    // include the pinned id, show one explicit locked entry rather than falling
    // back to the full (forbidden) list, and project the selection to match it
    // immediately so modeOptions/selectedMode never disagree on this render.
    const pinnedSelection = resolvePinnedModeSelection(
      roleAwareFormState.modeOptions,
      requiredNoWriteModeIdForSelection,
      t,
    );
    // COMPAT(claudeUltracodePreference): added in v0.17.0, remove after 2027-05-18.
    const draftForm = {
      ...roleAwareFormState,
      modeOptions: pinnedSelection?.modeOptions ?? roleAwareFormState.modeOptions,
      selectedMode: pinnedSelection?.selectedMode ?? roleAwareFormState.selectedMode,
      setModeFromUser: guardedSetModeFromUser,
      selectedThinkingOptionId:
        findThinkingOptionReplacement(
          formState.availableThinkingOptions,
          formState.selectedThinkingOptionId,
        ) ?? formState.selectedThinkingOptionId,
      setThinkingOptionFromUser: setDraftThinking,
    };
    const foundationFeatures = roleSelectionAvailable
      ? [assignmentEffectFeature, beadsIssueGrant.feature].filter((feature) => feature !== null)
      : [];
    return {
      ...draftForm,
      workingDir,
      effectiveModeId,
      effectiveModelId,
      effectiveThinkingOptionId,
      providerOptions: draftOptions,
      metadata,
      agentControls: {
        ...buildDraftAgentControls({
          formState: draftForm,
          effectiveModelId,
          optionControls: draftOptionControls,
          options: draftShownOptions,
          onSetOption: setDraftOption,
          onApplyAgentProfile: applyDraftAgentProfile,
          context: composerOptions.context ?? "draft",
          metadata,
          onSetMetadata: setMetadata,
          roleOptions: roleSelectionAvailable ? roleOptions : [],
          selectedRole: roleSelectionAvailable ? selectedRole : null,
          onSelectRole: setRoleAndNormalizeEffect,
          modeLockReason: pinnedSelection?.lockReason,
        }),
        features: foundationFeatures.length > 0 ? foundationFeatures : undefined,
        onSetFeature: setAgentControlFeature,
        draftTextFeatures:
          roleSelectionAvailable && externalEffectsGrant.feature
            ? [externalEffectsGrant.feature]
            : undefined,
      },
      commandDraft,
      selectedRole: roleSelectionAvailable ? selectedRole : null,
      setRoleFromUser: setRoleAndNormalizeEffect,
      selectedAssignmentEffect,
      selectedBeadsIssueIds: beadsIssueGrant.selectedIssueIds,
      selectedExternalEffects: externalEffectsGrant.selectedExternalEffects,
    };
  }, [
    commandDraft,
    composerOptions,
    effectiveModeId,
    effectiveModelId,
    effectiveThinkingOptionId,
    draftOptionControls,
    draftOptions,
    draftShownOptions,
    setDraftOption,
    setDraftThinking,
    assignmentEffectFeature,
    beadsIssueGrant,
    externalEffectsGrant,
    applyDraftAgentProfile,
    formState,
    guardedSetModeFromUser,
    requiredNoWriteModeIdForSelection,
    roleOptions,
    roleSelectionAvailable,
    selectedRole,
    selectedAssignmentEffect,
    setAgentControlFeature,
    setRoleAndNormalizeEffect,
    t,
    metadata,
    setMetadata,
    workingDir,
  ]);

  return {
    textSource,
    editText,
    replaceText,
    restoreIfEmpty,
    textReplacement,
    attachments,
    setAttachments,
    getRevision,
    clear,
    isHydrated,
    attachmentFocusRequestId,
    composerState,
  };
}

export const __private__ = {
  resolveDraftKey,
  resolveEffectiveComposerModeId,
  resolveEffectiveComposerModelId,
  resolveEffectiveComposerThinkingOptionId,
  buildDraftCommandTarget,
  buildDraftAgentControls,
};
