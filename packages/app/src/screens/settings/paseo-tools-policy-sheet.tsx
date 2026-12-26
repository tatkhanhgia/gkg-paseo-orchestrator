import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import {
  PASEO_TOOL_MANIFEST,
  type PaseoToolManifestEntry,
} from "@getpaseo/protocol/paseo-tool-manifest";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { StyleSheet } from "react-native-unistyles";

interface PaseoToolGroup {
  name: string;
  tools: readonly PaseoToolManifestEntry[];
}

interface PaseoToolsPolicySheetProps {
  providerId: string;
  providerLabel: string;
  config: MutableDaemonConfig | null;
  visible: boolean;
  onClose: () => void;
  onDismiss: () => void;
  patchConfig: (patch: MutableDaemonConfigPatch) => Promise<MutableDaemonConfig | undefined>;
}

interface PaseoToolRowProps {
  tool: PaseoToolManifestEntry;
  isEnabled: boolean;
  disabled: boolean;
  onChange: (tool: PaseoToolManifestEntry, enabled: boolean) => void;
}

const EMPTY_DISABLED_TOOLS: string[] = [];
const EMPTY_ALLOWED_TOOLS: string[] = [];

function isBrowserTool(tool: PaseoToolManifestEntry): boolean {
  return tool.browser === true;
}

function toolMatchesQuery(tool: PaseoToolManifestEntry, query: string): boolean {
  return [tool.id, tool.label, tool.description].some((value) =>
    value.toLocaleLowerCase().includes(query),
  );
}

function groupTools(tools: readonly PaseoToolManifestEntry[]): PaseoToolGroup[] {
  const groups = new Map<string, PaseoToolManifestEntry[]>();
  for (const tool of tools) {
    const group = groups.get(tool.group);
    if (group) group.push(tool);
    else groups.set(tool.group, [tool]);
  }
  return Array.from(groups, ([name, group]) => ({ name, tools: group }));
}

const TOOL_GROUPS = groupTools(PASEO_TOOL_MANIFEST);

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function PaseoToolRow({ tool, isEnabled, disabled, onChange }: PaseoToolRowProps) {
  const { t } = useTranslation();
  const handleValueChange = useCallback(
    (enabled: boolean) => onChange(tool, enabled),
    [onChange, tool],
  );

  return (
    <SettingsRow label={tool.label} hint={tool.description}>
      <Switch
        value={isEnabled}
        onValueChange={handleValueChange}
        disabled={disabled}
        accessibilityLabel={t("settings.providers.tools.toolAccessibilityLabel", {
          name: tool.label,
        })}
        testID={`paseo-tool-${tool.id}-switch`}
      />
    </SettingsRow>
  );
}

export function PaseoToolsPolicySheet({
  providerId,
  providerLabel,
  config,
  visible,
  onClose,
  onDismiss,
  patchConfig,
}: PaseoToolsPolicySheetProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const policy = config?.providers[providerId]?.paseoTools;
  const globalToolsEnabled = config?.mcp.injectIntoAgents !== false;
  const browserToolsEnabled = config?.browserTools.enabled === true;
  const usesAllowlist = policy?.allowedTools !== undefined;
  const allowedTools = policy?.allowedTools ?? EMPTY_ALLOWED_TOOLS;
  const disabledTools = policy?.disabledTools ?? EMPTY_DISABLED_TOOLS;
  const allowedToolSet = useMemo(() => new Set(allowedTools), [allowedTools]);
  const disabledToolSet = useMemo(() => new Set(disabledTools), [disabledTools]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleGroups = useMemo(() => {
    if (!normalizedQuery) return TOOL_GROUPS;
    return TOOL_GROUPS.flatMap((group) => {
      if (group.name.toLocaleLowerCase().includes(normalizedQuery)) return [group];
      const tools = group.tools.filter((tool) => toolMatchesQuery(tool, normalizedQuery));
      return tools.length > 0 ? [{ ...group, tools }] : [];
    });
  }, [normalizedQuery]);
  const controlsDisabled = !globalToolsEnabled || pendingAction !== null;

  const updatePolicy = useCallback(
    async (
      action: string,
      nextPolicy: { enabled?: boolean; allowedTools?: string[]; disabledTools?: string[] },
    ) => {
      setPendingAction(action);
      setError(null);
      try {
        const result = await patchConfig({
          providers: { [providerId]: { paseoTools: nextPolicy } },
        });
        if (!result) throw new Error(t("workspace.terminal.hostDisconnected"));
      } catch (updateError) {
        setError(getErrorMessage(updateError));
      } finally {
        setPendingAction(null);
      }
    },
    [patchConfig, providerId, t],
  );

  const handleMasterChange = useCallback(
    (enabled: boolean) =>
      void updatePolicy("master", {
        enabled,
        ...(usesAllowlist ? { allowedTools } : { disabledTools }),
      }),
    [allowedTools, disabledTools, updatePolicy, usesAllowlist],
  );
  const handleToolChange = useCallback(
    (tool: PaseoToolManifestEntry, enabled: boolean) => {
      if (usesAllowlist) {
        const nextAllowedTools = enabled
          ? [...allowedTools, tool.id]
          : allowedTools.filter((toolId) => toolId !== tool.id);
        void updatePolicy(tool.id, { allowedTools: nextAllowedTools });
        return;
      }
      const nextDisabledTools = enabled
        ? disabledTools.filter((toolId) => toolId !== tool.id)
        : [...disabledTools, tool.id];
      void updatePolicy(tool.id, { disabledTools: nextDisabledTools });
    },
    [allowedTools, disabledTools, updatePolicy, usesAllowlist],
  );
  const handleBulkChange = useCallback(
    (enabled: boolean) => {
      const editableTools = PASEO_TOOL_MANIFEST.filter(
        (tool) => browserToolsEnabled || !isBrowserTool(tool),
      );
      const editableToolIds = new Set<string>(editableTools.map((tool) => tool.id));
      if (usesAllowlist) {
        const nextAllowedTools = enabled
          ? [
              ...allowedTools,
              ...editableTools
                .filter((tool) => !allowedToolSet.has(tool.id))
                .map((tool) => tool.id),
            ]
          : allowedTools.filter((toolId) => !editableToolIds.has(toolId));
        void updatePolicy(enabled ? "enable-all" : "disable-all", {
          allowedTools: nextAllowedTools,
        });
        return;
      }
      const nextDisabledTools = enabled
        ? disabledTools.filter((toolId) => !editableToolIds.has(toolId))
        : [
            ...disabledTools,
            ...editableTools.filter((tool) => !disabledToolSet.has(tool.id)).map((tool) => tool.id),
          ];
      void updatePolicy(enabled ? "enable-all" : "disable-all", {
        disabledTools: nextDisabledTools,
      });
    },
    [
      allowedToolSet,
      allowedTools,
      browserToolsEnabled,
      disabledToolSet,
      disabledTools,
      updatePolicy,
      usesAllowlist,
    ],
  );
  const handleEnableAll = useCallback(() => handleBulkChange(true), [handleBulkChange]);
  const handleDisableAll = useCallback(() => handleBulkChange(false), [handleBulkChange]);
  const header = useMemo<SheetHeader>(
    () => ({
      title: t("settings.providers.tools.title", { name: providerLabel }),
      search: {
        onChange: setQuery,
        resetKey: providerId,
        placeholder: t("settings.providers.tools.searchPlaceholder"),
        autoFocus: true,
        testID: "paseo-tools-policy-search",
      },
    }),
    [providerId, providerLabel, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      onDismiss={onDismiss}
      testID="paseo-tools-policy-sheet"
      snapPoints={["70%", "92%"]}
    >
      {!globalToolsEnabled ? (
        <Alert
          variant="warning"
          title={t("settings.providers.tools.globalOverride.title")}
          description={t("settings.providers.tools.globalOverride.description")}
          testID="paseo-tools-global-override"
        />
      ) : null}
      {error ? (
        <Alert
          variant="error"
          title={t("settings.providers.tools.updateErrorTitle")}
          description={error}
          testID="paseo-tools-policy-error"
        />
      ) : null}
      <SettingsCard>
        <SettingsRow
          label={t("settings.providers.tools.master.title")}
          hint={t("settings.providers.tools.master.hint")}
        >
          <Switch
            value={policy?.enabled !== false}
            onValueChange={handleMasterChange}
            disabled={controlsDisabled}
            accessibilityLabel={t("settings.providers.tools.master.accessibilityLabel", {
              name: providerLabel,
            })}
            testID="paseo-tools-master-switch"
          />
        </SettingsRow>
      </SettingsCard>
      <View style={styles.bulkActions}>
        <Button
          variant="outline"
          size="sm"
          onPress={handleEnableAll}
          disabled={controlsDisabled}
          testID="paseo-tools-enable-all"
        >
          {t("settings.providers.tools.enableAll")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onPress={handleDisableAll}
          disabled={controlsDisabled}
          testID="paseo-tools-disable-all"
        >
          {t("settings.providers.tools.disableAll")}
        </Button>
      </View>
      {!browserToolsEnabled ? (
        <Alert
          variant="info"
          title={t("settings.providers.tools.browserUnavailable.title")}
          description={t("settings.providers.tools.browserUnavailable.description")}
          testID="paseo-tools-browser-unavailable"
        />
      ) : null}
      {visibleGroups.map((group) => (
        <View key={group.name} style={styles.group} testID={`paseo-tools-group-${group.name}`}>
          <Text style={styles.groupTitle} accessibilityRole="header">
            {group.name}
          </Text>
          <SettingsCard>
            {group.tools.map((tool) => (
              <PaseoToolRow
                key={tool.id}
                tool={tool}
                isEnabled={
                  usesAllowlist ? allowedToolSet.has(tool.id) : !disabledToolSet.has(tool.id)
                }
                disabled={controlsDisabled || (isBrowserTool(tool) && !browserToolsEnabled)}
                onChange={handleToolChange}
              />
            ))}
          </SettingsCard>
        </View>
      ))}
      {visibleGroups.length === 0 ? (
        <Text style={styles.empty} testID="paseo-tools-empty">
          {t("settings.providers.tools.noSearchMatches")}
        </Text>
      ) : null}
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  bulkActions: {
    flexDirection: "row",
    gap: theme.spacing[2],
    justifyContent: "flex-end",
  },
  group: {
    gap: theme.spacing[2],
  },
  groupTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.medium,
    marginLeft: theme.spacing[1],
  },
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingVertical: theme.spacing[6],
    textAlign: "center",
  },
}));
