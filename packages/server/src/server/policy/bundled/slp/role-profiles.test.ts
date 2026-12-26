import { describe, expect, test } from "vitest";

import {
  ROLE_PROFILE_POLICY_VERSION,
  ROLE_TOOL_CEILINGS,
  materializeRoleProfileBindingReceipt,
} from "./role-profiles.js";

describe("SLP role-profile checkpoint admission", () => {
  test("admits get_agent_checkpoint in every role ceiling", () => {
    expect(ROLE_PROFILE_POLICY_VERSION).toBe("2");
    for (const roleId of ["lead", "peer", "supervisor"] as const) {
      expect(ROLE_TOOL_CEILINGS[roleId]).toContain("get_agent_checkpoint");
    }
  });

  test("keeps checkpoint admission inside the selected role ceiling", () => {
    for (const roleId of ["lead", "peer", "supervisor"] as const) {
      const receipt = materializeRoleProfileBindingReceipt(roleId, {
        allowedTools: ["get_agent_checkpoint", "beads_status", "beads_get", "beads_prime"],
      });
      expect(receipt.allowedTools).toContain("get_agent_checkpoint");
      expect(receipt.allowedTools.every((tool) => ROLE_TOOL_CEILINGS[roleId].includes(tool))).toBe(
        true,
      );
    }
  });

  test("lets a Lead subscribe, a Supervisor only once enabled, and a Peer never", () => {
    const agentTools = ["subscribe_agent", "unsubscribe_agent", "list_agent_subscriptions"];
    const changeRequestTools = ["subscribe_change_request", "unsubscribe_change_request"];
    const subscriptionTools = new Set([...agentTools, ...changeRequestTools]);
    const granted = (roleId: "lead" | "peer" | "supervisor") =>
      materializeRoleProfileBindingReceipt(roleId, undefined).allowedTools.filter((tool) =>
        subscriptionTools.has(tool),
      );

    expect(granted("lead")).toEqual([...agentTools, ...changeRequestTools]);
    expect(granted("supervisor")).toEqual([]);
    expect(granted("peer")).toEqual([]);

    const mandatory = ["beads_status", "beads_get", "beads_prime"];
    expect(
      materializeRoleProfileBindingReceipt("supervisor", {
        allowedTools: [...mandatory, ...agentTools],
      }).allowedTools,
    ).toEqual(expect.arrayContaining(agentTools));
    for (const [roleId, tool] of [
      ["supervisor", "subscribe_change_request"],
      ["peer", "subscribe_agent"],
    ] as const) {
      expect(() =>
        materializeRoleProfileBindingReceipt(roleId, { allowedTools: [...mandatory, tool] }),
      ).toThrow("outside the Foundation ceiling");
    }
  });
});
