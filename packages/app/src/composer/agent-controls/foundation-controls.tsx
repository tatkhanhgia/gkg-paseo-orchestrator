/**
 * Foundation's composer controls, fed into the upstream toolbar and sheet as data: the role of a
 * draft or a role-bound agent, the assignment grants a draft picks, and the free-text external
 * access grant, which needs its own field.
 */
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import Settings2 from "lucide-react-native/icons/settings-2";
import UserRound from "lucide-react-native/icons/user-round";
import type { AgentFeature } from "@getpaseo/protocol/agent-types";
import type { PaseoRoleId } from "@getpaseo/protocol/role-binding";
import { getAgentFeatureIcon } from "@/agent-controls/icons";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Switch } from "@/components/ui/switch";
import type { ComposerControlItem } from "@/composer/agent-controls/composer-control";
import { AgentControlTrigger } from "@/composer/agent-controls/control";
import type { ComposerControlPresence } from "@/composer/agent-controls/layout";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useRoleProfiles } from "@/hooks/use-role-profiles";
import type { Agent } from "@/stores/session-store";
import { assignmentAuthorityLabel } from "@/workspace-protocol/assignment-authority";
import { resolveRoleOptions } from "@/workspace-protocol/legacy-role-options";
import { formatRoleBindingReceiptDescription } from "@/workspace-protocol/role-binding-receipt";

/**
 * A preset the Human curated on the host. `toggleValue` is the whole feature value to apply when
 * the row is switched, so this control never has to interpret what the preset means.
 */
export interface DraftAgentTextFeatureOption {
  id: string;
  label: string;
  description?: string;
  selected: boolean;
  toggleValue: string;
}

export interface DraftAgentTextFeature {
  type: "text";
  id: string;
  label: string;
  description: string;
  value: string;
  /** Toolbar text describing the current value. Falls back to `label` when absent. */
  summary?: string;
  /** Host-curated presets shown above the free-text box. Absent or empty renders text only. */
  options?: DraftAgentTextFeatureOption[];
}

export type FoundationSelectFeature = Extract<AgentFeature, { type: "select" }>;

export interface FoundationRoleOption {
  id: PaseoRoleId;
  label: string;
  description?: string;
}

export interface FoundationControlsModel {
  roleOptions?: ReadonlyArray<FoundationRoleOption>;
  selectedRole?: PaseoRoleId | null;
  /** Absent once the role is bound: the control then only describes it. */
  onSelectRole?: (roleId: PaseoRoleId) => void;
  features?: FoundationSelectFeature[];
  textFeatures?: DraftAgentTextFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  /** A role-bound agent keeps the model it launched with. */
  modelSelectionDisabled?: boolean;
}

export interface FoundationControlItems {
  role: ComposerControlItem[];
  features: ComposerControlItem[];
  textFeatures: DraftAgentTextFeature[];
  onSetFeature?: (featureId: string, value: unknown) => void;
  /** What the toolbar's width budget has to make room for. */
  presence: ComposerControlPresence["features"];
}

const EMPTY_TEXT_FEATURES: DraftAgentTextFeature[] = [];

export function useFoundationControlItems(
  model: FoundationControlsModel | undefined,
): FoundationControlItems {
  const { t } = useTranslation();
  const roleOptions = model?.roleOptions;
  const selectedRole = model?.selectedRole ?? null;
  const onSelectRole = model?.onSelectRole;
  const features = model?.features;
  const textFeatures = model?.textFeatures ?? EMPTY_TEXT_FEATURES;
  const onSetFeature = model?.onSetFeature;

  const role = useMemo<ComposerControlItem[]>(() => {
    if (!roleOptions?.length) return [];
    return [
      {
        id: "role",
        type: "select",
        title: t("agentControls.role.title"),
        icon: UserRound,
        value: selectedRole,
        valueLabel: t("agentControls.role.fallback"),
        choices: roleOptions.map((option) => ({
          value: option.id,
          label: option.label,
          description: option.description,
        })),
        onChange: (roleId) => onSelectRole?.(roleId as PaseoRoleId),
        accessibilityLabel: t(
          onSelectRole ? "agentControls.role.select" : "agentControls.role.title",
        ),
        testID: "agent-role-selector",
        showCaret: true,
      },
    ];
  }, [onSelectRole, roleOptions, selectedRole, t]);

  const featureItems = useMemo<ComposerControlItem[]>(
    () =>
      (features ?? []).map((feature) => ({
        id: `feature-${feature.id}`,
        type: "select",
        title: feature.label,
        icon: getAgentFeatureIcon(feature.icon),
        value: feature.value,
        choices: feature.options.map((option) => ({
          value: option.id,
          label: option.label,
          description: option.description,
        })),
        tooltip: feature.tooltip ?? feature.label,
        onChange: (value) => onSetFeature?.(feature.id, value),
        testID: `agent-feature-${feature.id}`,
      })),
    [features, onSetFeature],
  );

  const presence = useMemo<ComposerControlPresence["features"]>(
    () => [
      ...[...role, ...featureItems].map((item) => ({
        type: "select" as const,
        label: toToolbarLabel(item),
      })),
      ...(textFeatures.length > 0
        ? [{ type: "select" as const, label: describeTextFeatures(textFeatures, "").value }]
        : []),
    ],
    [featureItems, role, textFeatures],
  );

  return useMemo(
    () => ({ role, features: featureItems, textFeatures, onSetFeature, presence }),
    [featureItems, onSetFeature, presence, role, textFeatures],
  );
}

function toToolbarLabel(item: ComposerControlItem): string {
  if (item.type !== "select") return item.title;
  return item.choices.find((choice) => choice.value === item.value)?.label ?? item.title;
}

/** The bound role of a live agent, described by the receipt the daemon issued at launch. */
export function useBoundRoleModel(
  serverId: string,
  agent: Pick<Agent, "launchContract" | "roleBinding"> | null,
): FoundationControlsModel {
  const launchContract = agent?.launchContract;
  const roleBinding = agent?.roleBinding;
  const roleProfiles = useRoleProfiles(serverId);
  const descriptors = useMemo(
    () => resolveRoleOptions(roleProfiles.catalog, roleProfiles.supported),
    [roleProfiles.catalog, roleProfiles.supported],
  );
  const roleId = launchContract?.roleId;
  return useMemo(
    () => ({
      roleOptions: descriptors
        .filter((role) => role.id === roleId)
        .map((role) => ({
          id: role.id,
          label: roleBinding?.assignment
            ? `${role.label} · ${assignmentAuthorityLabel(role.id, roleBinding.assignment.effectClass)}`
            : role.label,
          description: roleBinding
            ? formatRoleBindingReceiptDescription(role.description, roleBinding)
            : role.description,
        })),
      selectedRole: roleId,
      modelSelectionDisabled: Boolean(launchContract),
    }),
    [descriptors, launchContract, roleBinding, roleId],
  );
}

/** Toolbar chip text for the text features. A lone feature names itself. */
function describeTextFeatures(
  features: DraftAgentTextFeature[],
  fallbackLabel: string,
): { label: string; value: string } {
  const single = features.length === 1 ? features[0] : undefined;
  if (!single) return { label: fallbackLabel, value: fallbackLabel };
  return { label: single.label, value: single.summary ?? single.label };
}

/** The toolbar trigger and sheet for the text features, when the toolbar has room for it. */
export function DraftTextFeatureControls({
  features,
  disabled,
  open,
  onOpen,
  onClose,
  onSetFeature,
}: {
  features: DraftAgentTextFeature[];
  disabled: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onSetFeature?: (featureId: string, value: unknown) => void;
}) {
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(() => ({ title: t("agentControls.features.title") }), [t]);
  if (features.length === 0) return null;
  const { label, value } = describeTextFeatures(features, t("agentControls.features.title"));
  return (
    <>
      <AgentControlTrigger
        icon={Settings2}
        surface="toolbar"
        label={label}
        value={value}
        disabled={disabled}
        open={open}
        onPress={onOpen}
        accessibilityLabel={`${label}: ${value}`}
        testID="agent-controls-text-features"
      />
      <AdaptiveModalSheet
        header={header}
        visible={open}
        onClose={onClose}
        testID="agent-text-features-sheet"
      >
        <DraftTextFeatureFields
          features={features}
          disabled={disabled}
          onSetFeature={onSetFeature}
        />
      </AdaptiveModalSheet>
    </>
  );
}

export function DraftTextFeatureFields({
  features,
  disabled,
  onSetFeature,
}: {
  features: DraftAgentTextFeature[];
  disabled: boolean;
  onSetFeature?: (featureId: string, value: unknown) => void;
}) {
  return features.map((feature) => (
    <DraftTextFeatureField
      key={`feature-${feature.id}`}
      feature={feature}
      disabled={disabled}
      onSetFeature={onSetFeature}
    />
  ));
}

function DraftTextFeatureOptionRow({
  featureId,
  option,
  disabled,
  onSetFeature,
}: {
  featureId: string;
  option: DraftAgentTextFeatureOption;
  disabled: boolean;
  onSetFeature?: (featureId: string, value: unknown) => void;
}) {
  const handleValueChange = useCallback(
    () => onSetFeature?.(featureId, option.toggleValue),
    [featureId, onSetFeature, option.toggleValue],
  );

  return (
    <View style={styles.optionRow} testID={`agent-feature-${featureId}-${option.id}`}>
      <View style={styles.optionText}>
        <Text style={styles.optionLabel}>{option.label}</Text>
        {option.description ? (
          <Text style={styles.optionHint} numberOfLines={2}>
            {option.description}
          </Text>
        ) : null}
      </View>
      <Switch
        value={option.selected}
        onValueChange={handleValueChange}
        disabled={disabled}
        accessibilityLabel={option.label}
        testID={`agent-feature-${featureId}-${option.id}-switch`}
      />
    </View>
  );
}

function DraftTextFeatureField({
  feature,
  disabled,
  onSetFeature,
}: {
  feature: DraftAgentTextFeature;
  disabled: boolean;
  onSetFeature?: (featureId: string, value: unknown) => void;
}) {
  const isCompact = useIsCompactFormFactor();
  const setValue = useCallback(
    (value: string) => onSetFeature?.(feature.id, value),
    [feature.id, onSetFeature],
  );

  return (
    <Field label={feature.label} hint={feature.description} testID={`agent-feature-${feature.id}`}>
      {feature.options?.length ? (
        <View style={styles.options}>
          {feature.options.map((option) => (
            <DraftTextFeatureOptionRow
              key={`${feature.id}-${option.id}`}
              featureId={feature.id}
              option={option}
              disabled={disabled}
              onSetFeature={onSetFeature}
            />
          ))}
        </View>
      ) : null}
      <FormTextInput
        size={isCompact ? "md" : "sm"}
        initialValue={feature.value}
        resetKey={feature.id}
        onChangeText={setValue}
        editable={!disabled}
        accessibilityLabel={feature.label}
        testID={`agent-feature-${feature.id}-input`}
        style={styles.multilineInput}
        multiline
        numberOfLines={4}
        textAlignVertical="top"
      />
    </Field>
  );
}

const styles = StyleSheet.create((theme) => ({
  multilineInput: {
    minHeight: 96,
  },
  options: {
    gap: theme.spacing[1],
    paddingBottom: theme.spacing[2],
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  optionText: {
    flex: 1,
    minWidth: 0,
  },
  optionLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  optionHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.xs,
  },
}));
