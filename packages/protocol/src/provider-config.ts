import { z } from "zod";
import type { AgentProvider } from "./agent-types.js";
import { AgentProviderSchema } from "./provider-manifest.js";
import {
  ProviderNativeRoleBindingConfigSchema,
  isProviderRoleBindingSupportedForRole,
  type ProviderRoleBindingSupport,
} from "./role-binding.js";

const ProviderCommandDefaultSchema = z.object({
  mode: z.literal("default"),
});

const ProviderCommandAppendSchema = z.object({
  mode: z.literal("append"),
  args: z.array(z.string()).optional(),
});

const ProviderCommandReplaceSchema = z.object({
  mode: z.literal("replace"),
  argv: z.array(z.string().min(1)).min(1),
});

export const ProviderCommandSchema = z.discriminatedUnion("mode", [
  ProviderCommandDefaultSchema,
  ProviderCommandAppendSchema,
  ProviderCommandReplaceSchema,
]);

export const ProviderRuntimeSettingsSchema = z.object({
  command: ProviderCommandSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
});

export const ProviderPaseoToolsPolicySchema = z
  .object({
    enabled: z.boolean().optional(),
    allowedTools: z.array(z.string()).optional(),
    disabledTools: z.array(z.string()).optional(),
  })
  .superRefine((policy, ctx) => {
    if (policy.allowedTools !== undefined && policy.disabledTools !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["allowedTools"],
        message: "allowedTools and disabledTools are mutually exclusive.",
      });
    }
  });

const ProviderProfileThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
});

export const ProviderProfileModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(ProviderProfileThinkingOptionSchema).optional(),
});

export const ProviderOverrideSchema = z.object({
  extends: z.string().optional(),
  label: z.string().optional(),
  description: z.string().optional(),
  command: z.array(z.string().min(1)).min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  // COMPAT(providerParams): added in v0.10.0, remove after 2027-03-30 once configs use options.
  params: z.record(z.string(), z.unknown()).optional(),
  models: z.array(ProviderProfileModelSchema).optional(),
  additionalModels: z.array(ProviderProfileModelSchema).optional(),
  shownModels: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  paseoTools: ProviderPaseoToolsPolicySchema.optional(),
  roleBinding: ProviderNativeRoleBindingConfigSchema.optional(),
  credentialRef: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/u)
    .optional(),
  enabled: z.boolean().optional(),
  order: z.number().optional(),
});

const BUILTIN_PROVIDER_IDS = [
  "claude",
  "codex",
  "copilot",
  "opencode",
  "pi",
  "omp",
  "gemini-antigravity",
] as const;
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export const ProviderOverridesSchema = z
  .record(z.string(), ProviderOverrideSchema)
  .superRefine((providers, ctx) => {
    const builtinProviderIdSet = new Set<string>(BUILTIN_PROVIDER_IDS);
    const validExtendsValues = new Set<string>([...BUILTIN_PROVIDER_IDS, "acp"]);

    for (const [providerId, provider] of Object.entries(providers)) {
      if (!PROVIDER_ID_PATTERN.test(providerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId],
          message: `Provider ID "${providerId}" must match ${PROVIDER_ID_PATTERN}.`,
        });
      }

      const isBuiltinProvider = builtinProviderIdSet.has(providerId);
      // Config loads before plugin registration. An entry without extends is an override;
      // registry construction decides whether its provider exists. Configurable plugin IDs
      // use this existing config alphabet; dots/underscores remain registration-only.
      if (!isBuiltinProvider && provider.extends && !provider.label) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "label"],
          message: `Custom provider "${providerId}" must declare label.`,
        });
      }

      if (provider.extends && !validExtendsValues.has(provider.extends)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "extends"],
          message: `Provider "${providerId}" extends unknown provider "${provider.extends}".`,
        });
      }

      if (provider.extends === "acp" && !provider.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "command"],
          message: `Provider "${providerId}" extending "acp" must declare command.`,
        });
      }

      if (provider.roleBinding && provider.extends !== "acp") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "roleBinding"],
          message: `Provider "${providerId}" may declare roleBinding only when it extends "acp".`,
        });
      }
    }
  });

export const AgentProviderRuntimeSettingsMapSchema = z
  .record(z.string(), ProviderRuntimeSettingsSchema)
  .superRefine((providers, ctx) => {
    for (const providerId of Object.keys(providers)) {
      const parsedProviderId = AgentProviderSchema.safeParse(providerId);
      if (!parsedProviderId.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId],
          message: `Invalid agent provider "${providerId}".`,
        });
      }
    }
  });

export type ProviderCommand = z.infer<typeof ProviderCommandSchema>;
export type ProviderRuntimeSettings = z.infer<typeof ProviderRuntimeSettingsSchema>;
export type ProviderPaseoToolsPolicy = z.infer<typeof ProviderPaseoToolsPolicySchema>;
export type ProviderProfileModel = z.infer<typeof ProviderProfileModelSchema>;
export type ProviderOverride = z.infer<typeof ProviderOverrideSchema>;
export type ProviderOverrides = z.infer<typeof ProviderOverridesSchema>;
export type AgentProviderRuntimeSettingsMap = Partial<
  Record<AgentProvider, ProviderRuntimeSettings>
>;

const PASEO_SUPPORTED_PROVIDER_IDS = new Set([
  "claude",
  "codex",
  "cursor",
  "gemini-antigravity",
  "pi",
]);

/**
 * Product support policy. Paseo currently exposes the native Claude, Codex,
 * Cursor, Antigravity and Pi routes, plus user-defined routes derived from Codex.
 * Other adapters remain in source for compatibility and development fixtures,
 * but cannot be enabled in the shipped runtime. Being on this list only lifts the
 * hard block; a provider whose definition sets enabledByDefault: false (such as Pi)
 * still needs providers.<id>.enabled = true in daemon config before it resolves enabled.
 */
export function isPaseoSupportedProvider(
  providerId: string,
  override?: Pick<ProviderOverride, "extends">,
): boolean {
  return (
    PASEO_SUPPORTED_PROVIDER_IDS.has(providerId) ||
    (!BUILTIN_PROVIDER_IDS.includes(providerId as (typeof BUILTIN_PROVIDER_IDS)[number]) &&
      override?.extends === "codex")
  );
}

/** A plugin launch hook admits Peer only and never qualifies a no-write seat. */
export function isPeerDelegationProviderAdmitted(input: {
  providerId: string;
  override?: Pick<ProviderOverride, "extends">;
  roleBinding?: ProviderRoleBindingSupport | null;
}): boolean {
  const { providerId, override, roleBinding } = input;
  return (
    isPaseoSupportedProvider(providerId, override) ||
    (roleBinding?.status === "supported" &&
      roleBinding.injectionMethod === "plugin-role-launch-hook" &&
      isProviderRoleBindingSupportedForRole(roleBinding, "peer"))
  );
}
