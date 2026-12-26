import { router, usePathname, type Href } from "expo-router";
import { useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { selectHostFeature } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  shownSidebarItems,
  useSidebarArrangement,
  type CoordinationSidebarItemId,
} from "@/sidebar-nav";
import {
  useActiveWorkspaceSelection,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import {
  buildHostCouncilsRoute,
  buildHostPortfoliosRoute,
  buildHostRoomsRoute,
  buildHostTopologyRoute,
  buildNewWorkspaceRoute,
} from "@/utils/host-routes";

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
}

const COORDINATION_ROUTES: Record<CoordinationSidebarItemId, (serverId: string) => Href> = {
  topology: buildHostTopologyRoute,
  portfolios: buildHostPortfoliosRoute,
  rooms: buildHostRoomsRoute,
  councils: buildHostCouncilsRoute,
};

/**
 * Foundation coordination surfaces are host-scoped. They target the last
 * navigated workspace's host, falling back to the first known host.
 */
export function SidebarCoordinationRow({
  id,
  onBeforeNavigate,
}: SidebarNavRowProps & { id: CoordinationSidebarItemId }) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const hosts = useHosts();
  const lastWorkspaceSelection = useLastWorkspaceSelection();
  const serverId = lastWorkspaceSelection?.serverId ?? hosts[0]?.serverId ?? null;
  const handlePress = useCallback(() => {
    if (!serverId) return;
    onBeforeNavigate?.();
    router.push(COORDINATION_ROUTES[id](serverId));
  }, [id, onBeforeNavigate, serverId]);

  return (
    <SidebarHeaderRow
      icon={builtinSidebarNavIcon(id)}
      label={t(builtinSidebarNavLabelKey(id))}
      onPress={handlePress}
      isActive={pathname.includes(`/${id}`)}
      testID={`sidebar-${id}`}
      variant="compact"
    />
  );
}

/** The top-level header rows the user keeps visible, in display order. */
export function useVisibleSidebarNavItems() {
  const { arrangement } = useSidebarArrangement("wide");
  return useMemo(() => shownSidebarItems(arrangement.header), [arrangement]);
}

/**
 * Top-level sidebar navigation (coordination surfaces and plugin items), ordered
 * and filtered by the user's `sidebarNavItems` preference. Renders nothing — not
 * even the group wrapper — when no item is visible.
 */
export function SidebarNavRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  const visibleItems = useVisibleSidebarNavItems();
  const groupRef = useRef<View | null>(null);

  if (visibleItems.length === 0) return null;

  return (
    <View ref={groupRef} collapsable={false} style={style}>
      {visibleItems.map((item) =>
        item.kind === "plugin" ? (
          <PluginSidebarItem
            key={item.key}
            group={item.group}
            section="header"
            fallbackAnchorRef={groupRef}
            onBeforeNavigate={onBeforeNavigate}
          />
        ) : (
          <SidebarCoordinationRow key={item.key} id={item.id} onBeforeNavigate={onBeforeNavigate} />
        ),
      )}
    </View>
  );
}

export function resolveOpenNewWorkspaceRoute(
  sessionState: ReturnType<typeof useSessionStore.getState>,
  serverId: string | null,
  workspaceId: string | null,
) {
  if (!serverId) {
    return buildNewWorkspaceRoute();
  }

  const activeWorkspace = selectWorkspace(sessionState, serverId, workspaceId);
  // The next workspace starts where the active one is: with no project when it has none.
  if (activeWorkspace?.projectId === null) {
    const noProject = selectHostFeature(sessionState, serverId, "projectlessWorkspaces");
    return buildNewWorkspaceRoute({ serverId, noProject });
  }
  if (!activeWorkspace?.projectId || !activeWorkspace.projectRootPath) {
    return buildNewWorkspaceRoute({ serverId });
  }
  const supportsWorkspaceMultiplicity = selectHostFeature(
    sessionState,
    serverId,
    "workspaceMultiplicity",
  );
  if (
    !supportsWorkspaceMultiplicity &&
    !canCreateWorktreeForProjectKind(activeWorkspace.projectKind)
  ) {
    return buildNewWorkspaceRoute({ serverId });
  }
  return buildNewWorkspaceRoute({
    serverId,
    sourceDirectory: activeWorkspace.projectRootPath,
    projectId: activeWorkspace.projectId,
  });
}

/**
 * Opens New workspace in the active workspace's project when its host can make another one, or
 * with no project when the active workspace has none.
 */
export function useOpenNewWorkspace(onBeforeNavigate?: () => void): () => void {
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const activeWorkspaceServerId = activeWorkspaceSelection?.serverId ?? null;
  const activeWorkspaceId = activeWorkspaceSelection?.workspaceId ?? null;

  return useCallback(() => {
    onBeforeNavigate?.();
    router.navigate(
      resolveOpenNewWorkspaceRoute(
        useSessionStore.getState(),
        activeWorkspaceServerId,
        activeWorkspaceId,
      ),
    );
  }, [activeWorkspaceId, activeWorkspaceServerId, onBeforeNavigate]);
}
