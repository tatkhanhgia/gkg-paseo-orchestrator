import { PASEO_ASSIGNMENT_CONTRACT_VERSION } from "@getpaseo/protocol/assignment-contract";
import type { AssignmentEnvelope } from "@getpaseo/protocol/assignment-contract";
import {
  PASEO_ROLE_CONTRACT_VERSION,
  PASEO_ROLE_IDS,
  type PaseoRoleId,
} from "@getpaseo/protocol/role-binding";
import type { PolicyOwner } from "@getpaseo/protocol/policy-owner";
import type {
  RoleProfileCatalog,
  RoleProfilePreferencesMap,
} from "@getpaseo/protocol/role-profile";

import {
  FOUNDATION_EXECUTION_PROFILE_IDS,
  getFoundationExecutionProfileDefinition,
  SLP_EXECUTION_PROFILE_POLICY,
  SLP_EXECUTION_PROFILE_POLICY_VERSION,
} from "./slp/execution-profiles.js";
import {
  type FoundationRoleDefinition,
  getFoundationRoleDefinition,
  getPreCouncilTriggerFoundationRoleDefinition,
} from "./slp/role-definitions.js";
import {
  materializeRoleBindingWithPolicy,
  type MaterializeRoleBindingInput,
  type PersistedRoleBinding,
} from "../../agent/role-binding.js";
import {
  buildRoleProfileCatalog,
  ROLE_DEFAULT_TOOLS,
  ROLE_PROFILE_POLICY_VERSION,
  ROLE_TOOL_CEILINGS,
} from "./slp/role-profiles.js";
import { buildFoundationSkillArtifactDescriptor } from "./slp/skill-policy.js";
import { buildHarnessPackageArtifactDescriptor } from "./slp/harness-package-policy.js";
import {
  BundledPolicyPackRegistry,
  type BundledPolicyPackGeneration,
} from "../bundled-policy-pack.js";
import { SLP_ROLE_BINDING_POLICY } from "./slp/role-binding-policy.js";
import {
  SLP_ROLE_INSTRUCTION_MANDATES,
  type SlpRoleInstructionMandates,
  withRoleInstructionMandates,
} from "./slp/role-instruction-mandates.js";
import { SLP_COUNCIL_POLICY, SLP_COUNCIL_POLICY_VERSION } from "./slp/council-policy.js";
import {
  SLP_COORDINATION_POLICY,
  SLP_COORDINATION_POLICY_VERSION,
} from "./slp/coordination-policy.js";
import { SLP_CHECKPOINT_POLICY, SLP_CHECKPOINT_POLICY_VERSION } from "./slp/checkpoint-policy.js";
import {
  SLP_ATTENTION_EVENT_POLICY,
  SLP_ATTENTION_POLICY_VERSION,
} from "./slp/attention-policy.js";
import {
  SLP_LIFECYCLE_ATTENTION_EVENT_POLICY,
  SLP_LIFECYCLE_ATTENTION_POLICY_VERSION,
} from "./slp/lifecycle-attention-policy.js";
import { SLP_FINISH_NOTIFICATION_POLICY_VERSION } from "./slp/finish-notification-policy.js";
import {
  RETAINED_SLP_GENERATIONS,
  registerRetainedSlpGeneration,
  retainedRoleTools,
  type RetainedSlpGeneration,
} from "./slp/retained-generations.js";
import type { AgentEventPolicy } from "../../agent/event-policy-runtime.js";
import type { TrustedPolicyContribution } from "../trusted-policy.js";
import type { RoleBindingPolicyContribution } from "../role-binding-policy.js";

export const SLP_BUNDLED_POLICY_VERSION = "1.4.0";

type PluginPolicyOwner = Extract<PolicyOwner, { kind: "plugin" }>;

export interface SlpBundledPolicyContribution extends TrustedPolicyContribution {
  roleBindingPolicy: RoleBindingPolicyContribution<string>;
  councilPolicy: typeof SLP_COUNCIL_POLICY;
  coordinationPolicy: typeof SLP_COORDINATION_POLICY;
  checkpointPolicy: typeof SLP_CHECKPOINT_POLICY;
  eventPolicies: readonly AgentEventPolicy[];
  executionProfilePolicy: typeof SLP_EXECUTION_PROFILE_POLICY;
  buildRoleProfileCatalog(preferences: RoleProfilePreferencesMap): RoleProfileCatalog;
  workspaceProtocolReadership(
    roleId: MaterializeRoleBindingInput["roleId"],
  ): "full" | "assignment-only" | "governance-only";
  preflightRoleBinding(input: {
    roleId: MaterializeRoleBindingInput["roleId"];
    executionProfileId?: MaterializeRoleBindingInput["executionProfileId"];
    assignment?: MaterializeRoleBindingInput["assignment"];
  }): AssignmentEnvelope;
  materializeRoleBinding(
    input: MaterializeRoleBindingInput,
    owner: PluginPolicyOwner,
  ): Promise<PersistedRoleBinding>;
}

interface CanonicalSlpArtifactOverrides {
  /** Reproduces a generation that shipped with older role definitions. */
  getRoleDefinition?: (roleId: PaseoRoleId) => FoundationRoleDefinition;
  /** `null` reproduces a generation that shipped before the mandate table existed. */
  roleInstructionMandates?: SlpRoleInstructionMandates | null;
  /** Reproduces a generation that shipped with fewer role tools. */
  roleTools?: typeof retainedRoleTools;
}

function canonicalSlpArtifactBytes(overrides: CanonicalSlpArtifactOverrides = {}): string {
  const roleInstructionMandates =
    overrides.roleInstructionMandates === null
      ? undefined
      : (overrides.roleInstructionMandates ?? SLP_ROLE_INSTRUCTION_MANDATES);
  const roleTools = overrides.roleTools;
  return JSON.stringify({
    manifest: { id: "slp", abiVersion: 1, policyVersion: SLP_BUNDLED_POLICY_VERSION },
    roleContractVersion: PASEO_ROLE_CONTRACT_VERSION,
    assignmentContractVersion: PASEO_ASSIGNMENT_CONTRACT_VERSION,
    roles: PASEO_ROLE_IDS.map((roleId) =>
      (overrides.getRoleDefinition ?? getFoundationRoleDefinition)(roleId),
    ),
    executionProfiles: FOUNDATION_EXECUTION_PROFILE_IDS.map((profileId) =>
      getFoundationExecutionProfileDefinition(profileId),
    ),
    roleToolCeilings: roleTools ? roleTools(ROLE_TOOL_CEILINGS) : ROLE_TOOL_CEILINGS,
    roleDefaultTools: roleTools ? roleTools(ROLE_DEFAULT_TOOLS) : ROLE_DEFAULT_TOOLS,
    roleProfilePolicyVersion: ROLE_PROFILE_POLICY_VERSION,
    executionProfilePolicyVersion: SLP_EXECUTION_PROFILE_POLICY_VERSION,
    councilPolicyVersion: SLP_COUNCIL_POLICY_VERSION,
    coordinationPolicyVersion: SLP_COORDINATION_POLICY_VERSION,
    attentionPolicyVersion: SLP_ATTENTION_POLICY_VERSION,
    checkpointPolicyVersion: SLP_CHECKPOINT_POLICY_VERSION,
    lifecycleAttentionPolicyVersion: SLP_LIFECYCLE_ATTENTION_POLICY_VERSION,
    finishNotificationPolicyVersion: SLP_FINISH_NOTIFICATION_POLICY_VERSION,
    skills: buildFoundationSkillArtifactDescriptor(),
    harness: buildHarnessPackageArtifactDescriptor(),
    // Last and omitted when undefined, so historical generations recompute their exact bytes.
    roleInstructionMandates,
  });
}

/** Current source reduced to what a retained generation shipped. See `RETAINED_SLP_GENERATIONS`. */
function retainedSlpArtifactBytes(retained: RetainedSlpGeneration): string {
  return canonicalSlpArtifactBytes({
    roleTools: retainedRoleTools,
    ...(retained.withCouncilTrigger
      ? {}
      : { getRoleDefinition: getPreCouncilTriggerFoundationRoleDefinition }),
    ...(retained.withRoleInstructionMandates ? {} : { roleInstructionMandates: null }),
  });
}

function retainedSlpRoleBindingPolicy(
  retained: RetainedSlpGeneration,
): RoleBindingPolicyContribution<string> {
  const policy = retained.withCouncilTrigger
    ? SLP_ROLE_BINDING_POLICY
    : {
        ...SLP_ROLE_BINDING_POLICY,
        getRoleDefinition: getPreCouncilTriggerFoundationRoleDefinition,
      };
  return retained.withRoleInstructionMandates
    ? withRoleInstructionMandates(policy, SLP_ROLE_INSTRUCTION_MANDATES)
    : policy;
}

export interface CreateSlpBundledPolicyRegistryOptions {
  registry?: BundledPolicyPackRegistry<SlpBundledPolicyContribution>;
}

export function createDefaultSlpBundledPolicyRegistry(
  options: CreateSlpBundledPolicyRegistryOptions = {},
): BundledPolicyPackRegistry<SlpBundledPolicyContribution> {
  return populateSlpBundledPolicyRegistry(options, false);
}

/** Active-generation role-binding policy: the retained-qualified base plus the mandate table. */
const SLP_MANDATED_ROLE_BINDING_POLICY = withRoleInstructionMandates(
  SLP_ROLE_BINDING_POLICY,
  SLP_ROLE_INSTRUCTION_MANDATES,
);

export function buildDefaultSlpBundledPolicyContribution(
  roleBindingPolicy: RoleBindingPolicyContribution<string> = SLP_MANDATED_ROLE_BINDING_POLICY,
): SlpBundledPolicyContribution {
  return {
    roleBindingPolicy,
    councilPolicy: SLP_COUNCIL_POLICY,
    coordinationPolicy: SLP_COORDINATION_POLICY,
    checkpointPolicy: SLP_CHECKPOINT_POLICY,
    eventPolicies: [SLP_ATTENTION_EVENT_POLICY, SLP_LIFECYCLE_ATTENTION_EVENT_POLICY],
    executionProfilePolicy: SLP_EXECUTION_PROFILE_POLICY,
    buildRoleProfileCatalog,
    workspaceProtocolReadership: (roleId) => roleBindingPolicy.workspaceProtocolReadership(roleId),
    preflightRoleBinding: (input) => {
      const executionProfileId = input.executionProfileId
        ? SLP_EXECUTION_PROFILE_POLICY.parseId(input.executionProfileId)
        : undefined;
      return roleBindingPolicy.preflight({
        roleId: input.roleId,
        assignment: input.assignment,
        ...(executionProfileId ? { executionProfileId } : {}),
      });
    },
    materializeRoleBinding: (input, owner) =>
      materializeRoleBindingWithPolicy(
        {
          ...input,
          policyOwner: owner,
          ...(input.executionProfileId
            ? {
                executionProfileId: SLP_EXECUTION_PROFILE_POLICY.parseId(input.executionProfileId),
              }
            : {}),
        },
        roleBindingPolicy,
      ),
  };
}

function registerDefaultSlpGeneration(
  registry: BundledPolicyPackRegistry<SlpBundledPolicyContribution>,
): BundledPolicyPackGeneration<SlpBundledPolicyContribution> {
  const generation: BundledPolicyPackGeneration<SlpBundledPolicyContribution> =
    registry.registerGeneration({
      manifest: {
        id: "slp",
        abiVersion: 1,
        policyVersion: SLP_BUNDLED_POLICY_VERSION,
      },
      artifactBytes: canonicalSlpArtifactBytes(),
      contribution: buildDefaultSlpBundledPolicyContribution(),
    });
  return generation;
}

function populateSlpBundledPolicyRegistry(
  options: CreateSlpBundledPolicyRegistryOptions,
  failClosedActive: boolean,
): BundledPolicyPackRegistry<SlpBundledPolicyContribution> {
  const registry =
    options.registry ?? new BundledPolicyPackRegistry<SlpBundledPolicyContribution>();
  let activeGeneration: BundledPolicyPackGeneration<SlpBundledPolicyContribution> | undefined;
  try {
    activeGeneration = registerDefaultSlpGeneration(registry);
  } catch (error) {
    registry.recordLoadFailure("slp", error);
    if (!failClosedActive) throw error;
  }
  if (activeGeneration) {
    try {
      registry.activate(activeGeneration.owner);
    } catch (error) {
      registry.recordLoadFailure("slp", error);
      if (!failClosedActive) throw error;
    }
  }
  // Register (never activate) the retained prior generations so a resume bound to one can still
  // resolvePinned. Failure here must never block or replace current-generation activation
  // above; a retained-generation failure only means that one specific old owner keeps failing
  // closed, which is the behavior for any generation this module does not retain.
  for (const retained of RETAINED_SLP_GENERATIONS) {
    registerRetainedSlpGeneration(registry, {
      policyVersion: SLP_BUNDLED_POLICY_VERSION,
      retained,
      buildArtifactBytes: () => retainedSlpArtifactBytes(retained),
      buildRoleBindingPolicy: () => retainedSlpRoleBindingPolicy(retained),
      buildContribution: buildDefaultSlpBundledPolicyContribution,
    });
  }
  return registry;
}

/** Ordinary non-SLP Paseo remains available while active SLP admission fails closed. */
export function createFailClosedSlpBundledPolicyRegistry(
  options: CreateSlpBundledPolicyRegistryOptions = {},
): BundledPolicyPackRegistry<SlpBundledPolicyContribution> {
  return populateSlpBundledPolicyRegistry(options, true);
}
