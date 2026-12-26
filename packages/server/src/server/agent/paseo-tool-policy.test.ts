import { describe, expect, test } from "vitest";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

import { isPaseoToolEnabled, resolvePaseoToolPolicy } from "./paseo-tool-policy.js";
import { applyRolePaseoToolPolicy } from "./role-binding.js";

describe("Paseo tool policy", () => {
  test("defaults to all Paseo tools and resolves only the exact provider ID", () => {
    const customPolicy = {
      enabled: true,
      disabledTools: ["list_agents"],
    } satisfies ProviderPaseoToolsPolicy;

    expect(
      resolvePaseoToolPolicy("custom-claude", {
        claude: { paseoTools: { enabled: false } },
        "custom-claude": { paseoTools: customPolicy },
      }),
    ).toBe(customPolicy);
    expect(resolvePaseoToolPolicy("other-custom", { claude: { paseoTools: customPolicy } })).toBe(
      undefined,
    );
    expect(isPaseoToolEnabled(undefined, "list_agents")).toBe(true);
  });

  test("applies the provider gate and sparse disabled tools without filtering speak", () => {
    expect(isPaseoToolEnabled({ enabled: false }, "list_agents")).toBe(false);
    expect(isPaseoToolEnabled({ enabled: false }, "speak")).toBe(true);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "list_agents"),
    ).toBe(false);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "create_agent"),
    ).toBe(true);
    expect(isPaseoToolEnabled({ disabledTools: ["plugin_echo"] }, "plugin_echo")).toBe(false);
    expect(isPaseoToolEnabled({ disabledTools: ["plugin_echo"] }, "plugin_other")).toBe(true);
  });

  test("denies absent and unknown tools when an allowlist is present", () => {
    const policy = { allowedTools: ["list_agents"] } satisfies ProviderPaseoToolsPolicy;

    expect(isPaseoToolEnabled(policy, "list_agents")).toBe(true);
    expect(isPaseoToolEnabled(policy, "create_agent")).toBe(false);
    expect(isPaseoToolEnabled(policy, "future_tool")).toBe(false);
    expect(isPaseoToolEnabled(policy, "speak")).toBe(true);
  });

  test.each(["list_hosts", "inspect_workspace", "update_workspace"])(
    "keeps %s away from role agents and lets users disable it",
    (tool) => {
      for (const roleId of ["lead", "peer", "supervisor"] as const) {
        const granted = applyRolePaseoToolPolicy(roleId, { allowedTools: [tool] });
        expect(isPaseoToolEnabled(granted, tool)).toBe(false);
      }
      expect(isPaseoToolEnabled({ disabledTools: [tool] }, tool)).toBe(false);
    },
  );

  test.each(["subscribe_change_request", "unsubscribe_change_request"])(
    "grants %s to Leads only and lets users disable it",
    (tool) => {
      const grantedTo = (["lead", "peer", "supervisor"] as const).filter((roleId) =>
        isPaseoToolEnabled(applyRolePaseoToolPolicy(roleId, { allowedTools: [tool] }), tool),
      );
      expect(grantedTo).toEqual(["lead"]);
      expect(isPaseoToolEnabled({ disabledTools: [tool] }, tool)).toBe(false);
    },
  );
});
