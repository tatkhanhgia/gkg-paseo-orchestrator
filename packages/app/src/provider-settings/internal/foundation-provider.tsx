/**
 * Foundation's own provider settings, grafted onto the list and detail: which providers are
 * supported, custom Codex endpoints with their credential and connection verification, per-provider
 * Paseo tools, and role binding support.
 */
import { useCallback, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { isPaseoSupportedProvider } from "@getpaseo/protocol/provider-config";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { ProviderConnectionSheet } from "@/components/provider-connection-sheet";
import {
  SettingsCard,
  SettingsDetailRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useFoundationProviderConnectionStatus } from "@/providers/use-foundation-provider-connection-status";
import { useHostFeature } from "@/runtime/host-features";
import { PaseoToolsPolicySheet } from "@/screens/settings/paseo-tools-policy-sheet";
import { settingsStyles } from "@/styles/settings";
import { buildProviderDefinitions } from "@/utils/provider-definitions";
import type { ProviderEntry } from "./provider-config";
import { applyConnectionQualification, type RowSummary } from "./row-summary";

export function buildSupportedProviderDefinitions(
  entries: ProviderEntry[] | undefined,
  providers: MutableDaemonConfig["providers"] | undefined,
) {
  return buildProviderDefinitions(entries).filter((definition) =>
    isPaseoSupportedProvider(definition.id, providers?.[definition.id]),
  );
}

/** A custom Codex endpoint is not "available" until a connection test has verified it. */
export function useQualifiedRowSummary(
  serverId: string,
  entry: ProviderEntry,
  summary: RowSummary,
): RowSummary {
  const { config } = useDaemonConfig(serverId);
  const supportsQualification = useHostFeature(serverId, "providerConnectionQualification");
  const required =
    entry.source === "custom" && config?.providers?.[entry.provider]?.extends === "codex";
  const qualification = useFoundationProviderConnectionStatus({
    serverId,
    provider: entry.provider,
    model: readQualificationModel(entry),
    enabled: required && supportsQualification,
    refreshKey: entry.fetchedAt,
  });
  return applyConnectionQualification(summary, required ? qualification : null);
}

function readQualificationModel(entry: ProviderEntry): string | null {
  return entry.models?.find((model) => model.isDefault)?.id ?? entry.models?.[0]?.id ?? null;
}

/** Below the provider list: the host update notice and the way to add a custom Codex endpoint. */
export function FoundationProviderListExtras({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const supportsToolPolicies = useHostFeature(serverId, "paseoToolPolicies");
  const supportsCredentials = useHostFeature(serverId, "foundationCredentials");
  const supportsQualification = useHostFeature(serverId, "providerConnectionQualification");
  const { refresh } = useProvidersSnapshot(serverId);
  const [adding, setAdding] = useState(false);
  const openAdd = useCallback(() => setAdding(true), []);
  const closeAdd = useCallback(() => setAdding(false), []);
  const handleSaved = useCallback(async (providerId: string) => refresh([providerId]), [refresh]);

  return (
    <>
      {supportsToolPolicies ? null : (
        <View style={settingsStyles.section}>
          <Alert
            variant="info"
            title={t("settings.providers.tools.updateRequired.title")}
            description={t("settings.providers.tools.updateRequired.description")}
            testID="provider-tools-update-required"
          />
        </View>
      )}
      {supportsCredentials ? (
        <SettingsSection title={t("settings.providers.connection.openAICompatible")}>
          <SettingsCard>
            <SettingsRow
              label={t("settings.providers.connection.openAICompatible")}
              hint={t("settings.providers.connection.openAICompatibleHint")}
            >
              <Button
                variant="outline"
                size="sm"
                onPress={openAdd}
                testID="add-openai-compatible-provider"
              >
                {t("settings.providers.connection.add")}
              </Button>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      ) : null}
      {adding ? (
        <ProviderConnectionSheet
          key={`${serverId}:new-openai-compatible-provider`}
          mode="create"
          provider=""
          providerLabel=""
          modelId=""
          serverId={serverId}
          baseUrl=""
          credentialRef={null}
          canTestConnection={supportsQualification}
          onClose={closeAdd}
          onSaved={handleSaved}
        />
      ) : null}
    </>
  );
}

function RoleBindingStatus({ roleBinding }: { roleBinding: ProviderEntry["roleBinding"] }) {
  const { t } = useTranslation();
  if (!roleBinding || roleBinding.status === "unsupported") return null;
  const notice = roleBinding.notice ? `\n${roleBinding.notice}` : "";
  return (
    <View style={settingsStyles.section}>
      <Alert
        variant="success"
        title={t("agentControls.role.title")}
        description={`${roleBinding.injectionMethod} · implementation-supported${notice}`}
        testID="provider-role-binding-status"
      />
    </View>
  );
}

function ProviderConnectionEditSheet({
  serverId,
  entry,
  label,
  providerConfig,
  canTestConnection,
  onClose,
  onSaved,
}: {
  serverId: string;
  entry: ProviderEntry;
  label: string;
  providerConfig: MutableDaemonConfig["providers"][string] | undefined;
  canTestConnection: boolean;
  onClose: () => void;
  onSaved: ComponentProps<typeof ProviderConnectionSheet>["onSaved"];
}) {
  const env = providerConfig?.env;
  return (
    <ProviderConnectionSheet
      mode="edit"
      provider={entry.provider}
      providerLabel={label}
      modelId={readQualificationModel(entry) ?? ""}
      serverId={serverId}
      baseUrl={env?.OPENAI_BASE_URL ?? env?.PASEO_CLIPROXY_BASE_URL ?? ""}
      credentialRef={providerConfig?.credentialRef ?? null}
      canTestConnection={canTestConnection}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}

/** In a provider's detail: role binding support, its custom connection and its Paseo tools. */
export function FoundationProviderDetailSettings({
  serverId,
  entry,
  label,
}: {
  serverId: string;
  entry: ProviderEntry;
  label: string;
}) {
  const { t } = useTranslation();
  const provider = entry.provider;
  const supportsToolPolicies = useHostFeature(serverId, "paseoToolPolicies");
  const supportsCredentials = useHostFeature(serverId, "foundationCredentials");
  const supportsQualification = useHostFeature(serverId, "providerConnectionQualification");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { refresh } = useProvidersSnapshot(serverId);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [toolsMounted, setToolsMounted] = useState(false);
  const [toolsVisible, setToolsVisible] = useState(false);
  const openConnection = useCallback(() => setConnectionOpen(true), []);
  const closeConnection = useCallback(() => setConnectionOpen(false), []);
  const handleConnectionSaved = useCallback(() => refresh([provider]), [provider, refresh]);
  const openTools = useCallback(() => {
    setToolsMounted(true);
    setToolsVisible(true);
  }, []);
  const closeTools = useCallback(() => setToolsVisible(false), []);
  const dismissTools = useCallback(() => setToolsMounted(false), []);

  const providerConfig = config?.providers?.[provider];
  const canConfigureConnection =
    supportsCredentials && entry.source === "custom" && providerConfig?.extends === "codex";

  return (
    <>
      <RoleBindingStatus roleBinding={entry.roleBinding} />
      {canConfigureConnection || supportsToolPolicies ? (
        <View style={settingsStyles.section}>
          <SettingsCard>
            {canConfigureConnection ? (
              <SettingsDetailRow
                label={t("settings.providers.connection.button")}
                onPress={openConnection}
                testID={`provider-connection-${provider}`}
              />
            ) : null}
            {supportsToolPolicies ? (
              <SettingsDetailRow
                label={t("settings.providers.actions.configureTools")}
                onPress={openTools}
                testID={`provider-configure-tools-${provider}`}
              />
            ) : null}
          </SettingsCard>
        </View>
      ) : null}
      {connectionOpen ? (
        <ProviderConnectionEditSheet
          key={`${serverId}:${provider}:connection`}
          serverId={serverId}
          entry={entry}
          label={label}
          providerConfig={providerConfig}
          canTestConnection={supportsQualification}
          onClose={closeConnection}
          onSaved={handleConnectionSaved}
        />
      ) : null}
      {supportsToolPolicies && toolsMounted ? (
        <PaseoToolsPolicySheet
          providerId={provider}
          providerLabel={label}
          config={config}
          visible={toolsVisible}
          onClose={closeTools}
          onDismiss={dismissTools}
          patchConfig={patchConfig}
        />
      ) : null}
    </>
  );
}
