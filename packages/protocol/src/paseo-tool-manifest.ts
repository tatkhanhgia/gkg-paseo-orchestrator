/**
 * Declarative metadata for the Paseo tools exposed to agents. This is shared
 * UI metadata, not a wire contract; tool IDs intentionally remain open
 * strings in provider configuration.
 */

export type PaseoToolManifestGroup =
  | "Workspaces"
  | "Agents"
  | "Terminals"
  | "Schedules"
  | "Change requests"
  | "Providers"
  | "Rooms"
  | "Issues"
  | "Browser";

export interface PaseoToolManifestEntry {
  id: string;
  label: string;
  description: string;
  group: PaseoToolManifestGroup;
  browser?: boolean;
}

export const PASEO_TOOL_MANIFEST = [
  {
    id: "list_hosts",
    label: "List hosts",
    description: "Discover this host and registered destination hosts for fleet tools.",
    group: "Workspaces",
  },
  {
    id: "create_workspace",
    label: "Create workspace",
    description:
      "Create a workspace using an existing local checkout or a new Paseo-managed worktree.",
    group: "Workspaces",
  },
  {
    id: "list_workspaces",
    label: "List workspaces",
    description: "List active workspaces.",
    group: "Workspaces",
  },
  {
    id: "inspect_workspace",
    label: "Inspect workspace",
    description: "Inspect one active workspace, including metadata, branches, labels, and status.",
    group: "Workspaces",
  },
  {
    id: "archive_workspace",
    label: "Archive workspace",
    description: "Archive a workspace and everything it owns.",
    group: "Workspaces",
  },
  {
    id: "rename_workspace",
    label: "Rename workspace",
    description:
      "Rename a workspace by setting its user-visible title. Omit workspaceId to rename your current workspace.",
    group: "Workspaces",
  },
  {
    id: "update_workspace",
    label: "Update workspace",
    description: "Update a workspace title or structured metadata.",
    group: "Workspaces",
  },
  {
    id: "list_workspace_scripts",
    label: "List workspace scripts",
    description:
      "List configured workspace scripts and their lifecycle, service port, proxy URL, health, and terminal ID.",
    group: "Workspaces",
  },
  {
    id: "start_workspace_script",
    label: "Start workspace script",
    description:
      "Start one configured workspace script through Paseo's managed workspace-script launcher.",
    group: "Workspaces",
  },
  {
    id: "stop_workspace_script",
    label: "Stop workspace script",
    description: "Stop a running workspace script through its supervised terminal lifecycle.",
    group: "Workspaces",
  },
  {
    id: "list_profiles",
    label: "List allowed agent profiles",
    description:
      "List Human-approved Agent Profiles, routing subroles, the generic Peer default, and highest-first provider priority available for Lead-to-Peer delegation and other repeated launches.",
    group: "Agents",
  },
  {
    id: "create_agent",
    label: "Create agent",
    description:
      "Create an agent. A role-bound Lead creating a Peer should call list_profiles, then pass launchProfileId or omit it to use the Human-configured default Peer subrole. Other agent-scoped creation can inherit the caller route; top-level creation requires provider/model and an initial prompt.",
    group: "Agents",
  },
  {
    id: "send_agent_prompt",
    label: "Send agent prompt",
    description:
      "Send a task to a running agent. Agent-scoped callers run in background by default; top-level callers wait by default.",
    group: "Agents",
  },
  {
    id: "signal_agent",
    label: "Signal Lead",
    description:
      "Send a durable advisory handoff or detach recommendation without interrupting the Lead's active run.",
    group: "Agents",
  },
  {
    id: "ask_attention_question",
    label: "Ask attention question",
    description:
      "Ask a role-bound Lead or Peer one evidence-backed open question at a safe boundary without transferring authority.",
    group: "Agents",
  },
  {
    id: "prepare_lead_handoff",
    label: "Prepare Lead handoff",
    description: "Persist a complete adjacent-Lead handoff packet without transferring authority.",
    group: "Agents",
  },
  {
    id: "transition_lead_handoff",
    label: "Transition Lead handoff",
    description:
      "Record explicit authorization, successor acknowledgement, rejection, or predecessor release; final release closes the predecessor runtime but retains its durable record.",
    group: "Agents",
  },
  {
    id: "resolve_agent_signal",
    label: "Resolve agent signal",
    description:
      "Acknowledge, defer, decline, or complete one of your coordination signals or bundled attention receipts.",
    group: "Agents",
  },
  {
    id: "get_agent_status",
    label: "Get agent status",
    description:
      "Return the latest snapshot for an agent, including lifecycle state, capabilities, and pending permissions.",
    group: "Agents",
  },
  {
    id: "list_agents",
    label: "List agents",
    description: "List recent agents as compact metadata.",
    group: "Agents",
  },
  {
    id: "cancel_agent",
    label: "Cancel agent run",
    description: "Abort the agent's current run but keep the agent alive for future tasks.",
    group: "Agents",
  },
  {
    id: "archive_agent",
    label: "Archive agent",
    description:
      "Archive an agent (soft-delete). The agent is interrupted if running and removed from the active list.",
    group: "Agents",
  },
  {
    id: "kill_agent",
    label: "Kill agent",
    description: "Terminate an agent session permanently.",
    group: "Agents",
  },
  {
    id: "update_agent",
    label: "Update agent",
    description: "Update an agent name, labels, and/or runtime settings.",
    group: "Agents",
  },
  {
    id: "get_agent_activity",
    label: "Get agent activity",
    description: "Return recent agent timeline entries as a curated summary.",
    group: "Agents",
  },
  {
    id: "subscribe_agent",
    label: "Subscribe to agent",
    description: "Get notified when another agent settles, errors, needs input, or closes.",
    group: "Agents",
  },
  {
    id: "unsubscribe_agent",
    label: "Unsubscribe from agent",
    description: "Stop receiving notifications about another agent.",
    group: "Agents",
  },
  {
    id: "list_agent_subscriptions",
    label: "List agent subscriptions",
    description: "List the agents you are subscribed to.",
    group: "Agents",
  },
  {
    id: "set_agent_mode",
    label: "Set agent session mode",
    description:
      "Switch the agent's session mode (plan, bypassPermissions, read-only, auto, etc.).",
    group: "Agents",
  },
  {
    id: "list_pending_permissions",
    label: "List pending permissions",
    description:
      "Return all pending permission requests across all agents with the normalized payloads.",
    group: "Agents",
  },
  {
    id: "respond_to_permission",
    label: "Respond to permission",
    description:
      "Approve or deny a pending permission request with an AgentManager-compatible response payload.",
    group: "Agents",
  },
  {
    id: "list_terminals",
    label: "List terminals",
    description: "List terminals for a working directory or across all working directories.",
    group: "Terminals",
  },
  {
    id: "create_terminal",
    label: "Create terminal",
    description: "Create a terminal session for a working directory.",
    group: "Terminals",
  },
  {
    id: "kill_terminal",
    label: "Kill terminal",
    description: "Kill an existing terminal session.",
    group: "Terminals",
  },
  {
    id: "capture_terminal",
    label: "Capture terminal",
    description: "Capture plain-text terminal output lines from a terminal session.",
    group: "Terminals",
  },
  {
    id: "send_terminal_keys",
    label: "Send terminal keys",
    description: "Send literal text or special key tokens to a terminal session.",
    group: "Terminals",
  },
  {
    id: "create_room",
    label: "Create room",
    description: "Create a Paseo room for bounded agent coordination.",
    group: "Rooms",
  },
  {
    id: "start_council",
    label: "Start council",
    description: "Create a Lead-owned Council room and return canonical Peer seat launch labels.",
    group: "Rooms",
  },
  {
    id: "record_council_seat",
    label: "Record council seat",
    description:
      "Record one direct Council Peer seat after validating its terminal lifecycle and authored Room report receipt.",
    group: "Rooms",
  },
  {
    id: "read_room",
    label: "Read room",
    description: "Read recent messages from a Paseo room by name or ID.",
    group: "Rooms",
  },
  {
    id: "post_room",
    label: "Post room message",
    description:
      "Post to a Paseo room as the calling agent, optionally replying to a message or mentioning another agent.",
    group: "Rooms",
  },
  {
    id: "beads_status",
    label: "Inspect Beads Central",
    description: "Check the mandatory Beads Central service and pinned API/runtime versions.",
    group: "Issues",
  },
  {
    id: "beads_ready",
    label: "List ready issues",
    description: "List unblocked issues for the current Paseo project.",
    group: "Issues",
  },
  {
    id: "beads_list",
    label: "List issues",
    description: "Query the durable issue graph for the current Paseo project.",
    group: "Issues",
  },
  {
    id: "beads_get",
    label: "Inspect issue",
    description:
      "Read one durable issue, with a bounded checkpoint view and omitted-narrative digests.",
    group: "Issues",
  },
  {
    id: "beads_create",
    label: "Create issue",
    description: "Create a durable issue within the caller's assignment authority.",
    group: "Issues",
  },
  {
    id: "beads_claim",
    label: "Claim issue",
    description: "Atomically claim an issue as the calling Paseo agent.",
    group: "Issues",
  },
  {
    id: "beads_update",
    label: "Update issue",
    description: "Update an issue within the caller's assignment and ownership boundary.",
    group: "Issues",
  },
  {
    id: "beads_close",
    label: "Close issue",
    description: "Record Lead-owned issue closure with an evidence-based reason.",
    group: "Issues",
  },
  {
    id: "beads_add_dependency",
    label: "Add issue dependency",
    description: "Add one typed dependency edge to the current project graph.",
    group: "Issues",
  },
  {
    id: "beads_prime",
    label: "Read Beads context",
    description: "Read compact no-git workflow guidance for the current project graph.",
    group: "Issues",
  },
  {
    id: "create_schedule",
    label: "Create schedule",
    description: "Create a recurring schedule that starts a new agent on a cron cadence.",
    group: "Schedules",
  },
  {
    id: "create_heartbeat",
    label: "Create heartbeat",
    description: "Create a recurring heartbeat that sends you a prompt on a cron cadence.",
    group: "Schedules",
  },
  {
    id: "delete_heartbeat",
    label: "Delete heartbeat",
    description: "Delete one of your heartbeats.",
    group: "Schedules",
  },
  {
    id: "list_schedules",
    label: "List schedules",
    description: "List all schedules managed by the daemon.",
    group: "Schedules",
  },
  {
    id: "inspect_schedule",
    label: "Inspect schedule",
    description: "Inspect a schedule and its run history.",
    group: "Schedules",
  },
  {
    id: "pause_schedule",
    label: "Pause schedule",
    description: "Pause an active schedule.",
    group: "Schedules",
  },
  {
    id: "resume_schedule",
    label: "Resume schedule",
    description: "Resume a paused schedule.",
    group: "Schedules",
  },
  {
    id: "delete_schedule",
    label: "Delete schedule",
    description: "Delete a schedule permanently.",
    group: "Schedules",
  },
  {
    id: "update_schedule",
    label: "Update schedule",
    description:
      "Update an existing schedule. Only provided fields are changed; omitted fields remain unchanged.",
    group: "Schedules",
  },
  {
    id: "schedule_logs",
    label: "Schedule logs",
    description: "Get the run history (logs) for a schedule.",
    group: "Schedules",
  },
  {
    id: "run_schedule_once",
    label: "Run schedule once",
    description: "Run a schedule immediately without changing its cron cadence.",
    group: "Schedules",
  },
  {
    id: "subscribe_change_request",
    label: "Watch change request",
    description: "Watch a pull or merge request for checks, comments, reviews, and closure.",
    group: "Change requests",
  },
  {
    id: "unsubscribe_change_request",
    label: "Stop watching change request",
    description: "Stop your watch and discard its unsent updates.",
    group: "Change requests",
  },
  {
    id: "list_providers",
    label: "List providers",
    description: "List configured agent providers, availability, and their modes.",
    group: "Providers",
  },
  {
    id: "list_models",
    label: "List models",
    description: "List models for an agent provider.",
    group: "Providers",
  },
  {
    id: "inspect_provider",
    label: "Inspect provider",
    description:
      "Inspect compact provider capabilities for orchestration, including modes and draft feature settings. Use list_models for the full model list.",
    group: "Providers",
  },
  {
    id: "browser_list_tabs",
    label: "List browser tabs",
    description:
      "List open Paseo browser tabs for this agent's workspace across connected browser automation hosts. Use returned browserId values with tab-scoped tools.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_new_tab",
    label: "Create browser tab",
    description:
      "Create a new Paseo browser tab in this agent's workspace on the most recently connected browser automation host, opened in the background without switching the user's view. Pass an http(s) URL or a scheme-less host URL, which is treated as http; the returned browserId is used by tab-scoped tools.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_snapshot",
    label: "Snapshot browser page",
    description:
      "Return a model-readable snapshot of a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_click",
    label: "Click browser element",
    description:
      "Click an element in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_fill",
    label: "Fill browser element",
    description:
      "Fill an input-like element in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_wait",
    label: "Wait for browser condition",
    description:
      "Wait until a Paseo browser tab contains text or reaches a URL fragment. Use browserId from browser_new_tab or browser_list_tabs; waits up to 5s by default on the browser host.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_type",
    label: "Type into browser",
    description:
      "Type text into an element, or into the focused element when ref is omitted. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_keypress",
    label: "Press browser key",
    description:
      "Dispatch a keypress to an element, or to the focused element when ref is omitted. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_navigate",
    label: "Navigate browser",
    description:
      "Navigate a Paseo browser tab to a URL. Use browserId from browser_new_tab or browser_list_tabs; pass an http(s) URL or a scheme-less host URL, which is treated as http.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_back",
    label: "Browser back",
    description:
      "Go back in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_forward",
    label: "Browser forward",
    description:
      "Go forward in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_reload",
    label: "Browser reload",
    description:
      "Reload a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_screenshot",
    label: "Capture browser screenshot",
    description:
      "Capture a PNG screenshot of a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs. Set fullPage to true to capture the full page.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_upload",
    label: "Upload files in browser",
    description:
      "Set workspace files on a file input in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_hover",
    label: "Hover browser element",
    description:
      "Hover an element in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_select",
    label: "Select browser option",
    description:
      "Set a select element in a Paseo browser tab to a value. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_drag",
    label: "Drag browser element",
    description:
      "Drag one element onto another in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; refs come from the latest browser_snapshot of the same tab and expire when the page changes.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_logs",
    label: "Read browser logs",
    description:
      "Read recent console messages and browser performance network entries for a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; maxEntries defaults to 50.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_evaluate",
    label: "Evaluate browser JavaScript",
    description:
      "Evaluate a JavaScript function in a Paseo browser tab. Use browserId from browser_new_tab or browser_list_tabs; when ref is provided, refs come from the latest browser_snapshot and the resolved element is passed as the first argument.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_scroll",
    label: "Scroll browser",
    description:
      "Scroll a Paseo browser tab by deltaX/deltaY CSS pixels. Use browserId from browser_new_tab or browser_list_tabs; optional ref comes from the latest browser_snapshot and centers the wheel input over that element.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_resize",
    label: "Resize browser viewport",
    description:
      "Resize a Paseo browser tab's resident webview viewport. Use browserId from browser_new_tab or browser_list_tabs.",
    group: "Browser",
    browser: true,
  },
  {
    id: "browser_close_tab",
    label: "Close browser tab",
    description:
      "Close a Paseo browser tab, remove its resident webview, and unregister it from the browser automation host. Use browserId from browser_new_tab or browser_list_tabs.",
    group: "Browser",
    browser: true,
  },
] as const satisfies readonly PaseoToolManifestEntry[];
