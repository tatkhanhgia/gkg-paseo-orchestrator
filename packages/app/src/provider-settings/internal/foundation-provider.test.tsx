/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";

const {
  theme,
  snapshotState,
  configState,
  patchConfigMock,
  refreshSnapshotMock,
  connectionStatusMock,
  hostRuntimeClientMock,
  hostFeatureState,
} = vi.hoisted(() => ({
  theme: {
    spacing: { 3: 12 },
    borderRadius: { sm: 4, md: 6, full: 999 },
    fontSize: { base: 15 },
    colors: { surface2: "#222", foregroundMuted: "#aaa" },
  },
  snapshotState: { entries: undefined as ProviderSnapshotEntry[] | undefined },
  configState: { config: null as MutableDaemonConfig | null },
  patchConfigMock: vi.fn(async () => undefined),
  refreshSnapshotMock: vi.fn(async () => {}),
  connectionStatusMock: vi.fn(async () => ({
    status: "unqualified" as "unqualified" | "qualified" | "stale",
  })),
  // Stable, as the real client is: the status hook re-reads whenever the client changes.
  hostRuntimeClientMock: {} as { getFoundationProviderConnectionStatus?: unknown },
  hostFeatureState: {
    providerRemoval: false,
    paseoToolPolicies: true,
    foundationCredentials: false,
    providerConnectionQualification: true,
  },
}));

interface Children {
  children?: React.ReactNode;
}

vi.mock("react-native", () => ({
  Platform: {
    OS: "web",
    select: (options: Record<string, unknown>) => options.web ?? options.default,
  },
  Alert: { alert: vi.fn() },
  View: ({ children, testID }: Children & { testID?: string }) =>
    React.createElement("div", { "data-testid": testID }, children),
  Text: ({ children, testID }: Children & { testID?: string }) =>
    React.createElement("span", { "data-testid": testID }, children),
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) =>
      typeof factory === "function" ? (factory as (t: typeof theme) => unknown)(theme) : factory,
  },
}));

vi.mock("lucide-react-native", () => ({ Plus: () => null }));
vi.mock("@/styles/settings", () => ({ settingsStyles: {} }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string | number>) =>
      (
        ({
          "settings.providers.providerDetails": "{{name}} provider details",
          "settings.providers.enableProvider": "Enable {{name}}",
          "settings.providers.statuses.disabled": "Disabled",
          "settings.providers.statuses.available": "Available",
          "settings.providers.statuses.connectionUnverified": "Configured · unverified",
          "settings.providers.statuses.connectionQualified": "Connection verified",
          "settings.providers.models.many": "{{count}} models",
          "settings.providers.updateErrorTitle": "Unable to update provider",
          "settings.providers.tools.updateRequired.title":
            "Update the host to configure Paseo tools",
          "settings.providers.tools.updateRequired.description":
            "Per-provider tool settings are unavailable on this host.",
        })[key] ?? key
      )
        .replaceAll("{{name}}", String(values?.name ?? ""))
        .replaceAll("{{count}}", String(values?.count ?? "")),
  }),
}));

vi.mock("@/components/settings", () => ({
  SettingsCard: ({ children }: Children) => React.createElement("div", null, children),
  SettingsSection: ({ children }: Children) => React.createElement("div", null, children),
  SettingsRow: ({ children }: Children) => React.createElement("div", null, children),
  SettingsAddRow: () => null,
  SettingsDetailRow: ({
    label,
    hint,
    control,
    accessibilityLabel,
    onPress,
    testID,
  }: {
    label: string;
    hint?: string;
    control?: React.ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
    testID?: string;
  }) =>
    React.createElement(
      "div",
      {
        role: "button",
        "aria-label": accessibilityLabel ?? label,
        "data-testid": testID,
        onClick: onPress,
      },
      label,
      React.createElement("span", null, hint),
      control,
    ),
}));

vi.mock("@/components/ui/switch", () => ({
  Switch: ({ value, onValueChange }: { value: boolean; onValueChange?: (next: boolean) => void }) =>
    React.createElement("div", {
      role: "switch",
      "aria-checked": value ? "true" : "false",
      onClick: (event: React.MouseEvent) => {
        event.stopPropagation();
        onValueChange?.(!value);
      },
    }),
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onPress, testID }: Children & { onPress?: () => void; testID?: string }) =>
    React.createElement(
      "button",
      { type: "button", "data-testid": testID, onClick: onPress },
      children,
    ),
}));

vi.mock("@/components/ui/alert", () => ({
  Alert: ({
    title,
    description,
    testID,
  }: {
    title?: string;
    description?: string;
    testID?: string;
  }) =>
    React.createElement("div", { "data-testid": testID }, `${title ?? ""} ${description ?? ""}`),
}));

vi.mock("@/components/ui/skeleton", () => ({
  SkeletonPulse: () => null,
  useSkeletonPulse: () => null,
}));

vi.mock("./add-provider-sheet", () => ({ AddProviderSheet: () => null }));
vi.mock("./provider-glyph", () => ({ ProviderGlyph: () => null }));

vi.mock("@/components/provider-installation", () => ({
  useProviderInstallation: () => ({
    state: { status: "unsupported" },
    updates: { status: "unsupported" },
    action: null,
  }),
}));

vi.mock("@/components/provider-connection-sheet", () => ({
  ProviderConnectionSheet: ({ mode }: { mode: string }) =>
    React.createElement("div", {
      "data-testid": "provider-connection-sheet",
      "data-mode": mode,
    }),
}));

vi.mock("@/screens/settings/paseo-tools-policy-sheet", () => ({
  PaseoToolsPolicySheet: ({ providerId, visible }: { providerId: string; visible: boolean }) =>
    React.createElement("div", {
      "data-testid": "paseo-tools-policy-sheet",
      "data-provider-id": providerId,
      "data-visible": visible ? "true" : "false",
    }),
}));

vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({
    entries: snapshotState.entries,
    isLoading: false,
    refresh: refreshSnapshotMock,
  }),
}));

vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({ config: configState.config, patchConfig: patchConfigMock }),
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeIsConnected: () => true,
  useHostRuntimeClient: () => hostRuntimeClientMock,
}));

vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (_serverId: string, feature: keyof typeof hostFeatureState) =>
    hostFeatureState[feature],
  selectHostFeature: () => false,
}));

vi.mock("@/stores/session-store", () => ({ useSessionStore: { getState: () => ({}) } }));
vi.mock("@/contexts/toast-api-context", () => ({ useToast: () => ({ error: vi.fn() }) }));
vi.mock("@/utils/confirm-dialog", () => ({ confirmDialog: vi.fn(async () => true) }));

import { FoundationProviderDetailSettings } from "./foundation-provider";
import { ProviderList } from "./provider-list";

const openProviderMock = vi.fn();

const claudeEntry: ProviderSnapshotEntry = {
  provider: "claude",
  status: "ready",
  enabled: true,
  label: "Claude",
  description: "Claude Code",
  defaultModeId: null,
  modes: [],
  models: [
    { provider: "claude", id: "claude-opus-4-7", label: "Claude Opus 4.7" },
    { provider: "claude", id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { provider: "claude", id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  ],
};

const disabledCodexEntry: ProviderSnapshotEntry = {
  provider: "codex",
  status: "unavailable",
  enabled: false,
  label: "Codex",
  description: "OpenAI Codex",
  defaultModeId: null,
  modes: [],
};

const customCodexEntry: ProviderSnapshotEntry = {
  ...claudeEntry,
  provider: "codex-proxy",
  label: "Codex proxy",
  source: "custom",
  models: [{ provider: "codex-proxy", id: "custom-model", label: "Custom model", isDefault: true }],
};

function makeConfig(providers: MutableDaemonConfig["providers"] = {}): MutableDaemonConfig {
  return {
    relay: { enabled: false },
    mcp: { injectIntoAgents: false },
    browserTools: { enabled: false },
    beadsCentral: { endpoint: "http://127.0.0.1:8080", credentialRef: "beads-central" },
    providers,
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
  };
}

const customCodexConfig = () =>
  makeConfig({
    "codex-proxy": {
      extends: "codex",
      credentialRef: "shared-proxy-key",
      env: { OPENAI_BASE_URL: "https://proxy.example/v1" },
    },
  });

describe("Foundation provider settings", () => {
  let root: Root | null = null;
  let container: HTMLElement | null = null;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    snapshotState.entries = undefined;
    configState.config = null;
    hostFeatureState.paseoToolPolicies = true;
    hostFeatureState.foundationCredentials = false;
    patchConfigMock.mockReset();
    patchConfigMock.mockResolvedValue(undefined);
    refreshSnapshotMock.mockReset();
    refreshSnapshotMock.mockResolvedValue(undefined);
    openProviderMock.mockReset();
    connectionStatusMock.mockReset();
    connectionStatusMock.mockResolvedValue({ status: "unqualified" });
    hostRuntimeClientMock.getFoundationProviderConnectionStatus = connectionStatusMock;
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
  });

  function renderList(): void {
    act(() => {
      root?.render(<ProviderList serverId="server-1" onOpenProvider={openProviderMock} />);
    });
  }

  function renderDetail(entry: ProviderSnapshotEntry): void {
    act(() => {
      root?.render(
        <FoundationProviderDetailSettings serverId="server-1" entry={entry} label={entry.label!} />,
      );
    });
  }

  function find(selector: string): HTMLElement | null {
    return container?.querySelector<HTMLElement>(selector) ?? null;
  }

  function findRow(name: string): HTMLElement {
    const row = find(`[role="button"][aria-label="${name} provider details"]`);
    if (!row) throw new Error(`Expected a row for ${name}`);
    return row;
  }

  function click(element: HTMLElement | null): void {
    element?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  }

  it("lists providers in snapshot order under their server labels", () => {
    snapshotState.entries = [claudeEntry, disabledCodexEntry];
    configState.config = makeConfig({ codex: { enabled: false } });

    renderList();

    const rows = Array.from(container?.querySelectorAll('[aria-label$="provider details"]') ?? []);
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Claude provider details",
      "Codex provider details",
    ]);
    expect(findRow("Codex").textContent).toContain("Disabled");
  });

  it("shows only supported providers and custom Codex routes", async () => {
    snapshotState.entries = [
      claudeEntry,
      { ...claudeEntry, provider: "opencode", label: "OpenCode" },
      { ...claudeEntry, provider: "devin", label: "Devin CLI", source: "custom" },
      { ...claudeEntry, provider: "cursor", label: "Cursor", source: "custom" },
      customCodexEntry,
    ];
    configState.config = makeConfig({
      devin: { extends: "acp" },
      cursor: { extends: "acp" },
      "codex-proxy": { extends: "codex" },
    });

    renderList();
    await act(async () => Promise.resolve());

    expect(findRow("Claude")).toBeTruthy();
    expect(findRow("Cursor")).toBeTruthy();
    expect(findRow("Codex proxy")).toBeTruthy();
    expect(container?.textContent).not.toContain("OpenCode");
    expect(container?.textContent).not.toContain("Devin CLI");
  });

  it("does not present an unverified custom endpoint as available", async () => {
    snapshotState.entries = [customCodexEntry];
    configState.config = customCodexConfig();

    renderList();
    await act(async () => Promise.resolve());

    const row = findRow("Codex proxy");
    expect(row.textContent).toContain("Configured · unverified");
    expect(row.textContent).not.toContain("Available");
    expect(row.textContent).not.toContain("models");
  });

  it("presents a custom endpoint as verified after a matching qualification receipt", async () => {
    connectionStatusMock.mockResolvedValue({ status: "qualified" });
    snapshotState.entries = [customCodexEntry];
    configState.config = customCodexConfig();

    renderList();
    await act(async () => Promise.resolve());

    expect(connectionStatusMock).toHaveBeenCalledWith("codex-proxy", "custom-model");
    expect(findRow("Codex proxy").textContent).toContain("Connection verified");
  });

  it("opens a disabled provider's detail from its row", () => {
    snapshotState.entries = [disabledCodexEntry];
    configState.config = makeConfig({ codex: { enabled: false } });

    renderList();
    act(() => click(findRow("Codex")));

    expect(openProviderMock).toHaveBeenCalledWith("codex");
  });

  it("saves the Enabled switch and re-reads the provider", async () => {
    snapshotState.entries = [claudeEntry];
    configState.config = makeConfig();

    renderList();
    await act(async () => click(findRow("Claude").querySelector('[role="switch"]')));

    expect(patchConfigMock).toHaveBeenCalledWith({ providers: { claude: { enabled: false } } });
    expect(refreshSnapshotMock).toHaveBeenCalledWith(["claude"]);
  });

  it("shows the requested switch position while the daemon persists it", async () => {
    let resolvePatch: (() => void) | undefined;
    patchConfigMock.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          resolvePatch = () => resolve(undefined);
        }),
    );
    snapshotState.entries = [claudeEntry];
    configState.config = makeConfig();

    renderList();
    const toggle = findRow("Claude").querySelector<HTMLElement>('[role="switch"]');
    act(() => click(toggle));

    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    await act(async () => resolvePatch?.());
  });

  it("restores the switch and says why on the row when saving fails", async () => {
    patchConfigMock.mockRejectedValue(new Error("daemon rejected provider update"));
    snapshotState.entries = [claudeEntry];
    configState.config = makeConfig();

    renderList();
    const toggle = findRow("Claude").querySelector<HTMLElement>('[role="switch"]');
    await act(async () => click(toggle));

    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(findRow("Claude").textContent).toContain(
      "Unable to update provider: daemon rejected provider update",
    );
  });

  it("opens the Paseo tool policy from the provider's detail", () => {
    configState.config = makeConfig();

    renderDetail(claudeEntry);
    act(() => click(find('[data-testid="provider-configure-tools-claude"]')));

    const sheet = find('[data-testid="paseo-tools-policy-sheet"]');
    expect(sheet?.getAttribute("data-provider-id")).toBe("claude");
    expect(sheet?.getAttribute("data-visible")).toBe("true");
  });

  it("hides tool policy controls and requests a host update when unsupported", () => {
    hostFeatureState.paseoToolPolicies = false;
    snapshotState.entries = [claudeEntry];
    configState.config = makeConfig();

    renderDetail(claudeEntry);
    expect(find('[data-testid="provider-configure-tools-claude"]')).toBeNull();

    renderList();
    expect(find('[data-testid="provider-tools-update-required"]')?.textContent).toBe(
      "Update the host to configure Paseo tools Per-provider tool settings are unavailable on this host.",
    );
  });

  it("opens the custom Codex provider form only when the host advertises support", () => {
    snapshotState.entries = [];
    configState.config = makeConfig();

    renderList();
    expect(find('[data-testid="add-openai-compatible-provider"]')).toBeNull();

    hostFeatureState.foundationCredentials = true;
    renderList();
    act(() => click(find('[data-testid="add-openai-compatible-provider"]')));

    expect(find('[data-testid="provider-connection-sheet"]')?.getAttribute("data-mode")).toBe(
      "create",
    );
  });
});
