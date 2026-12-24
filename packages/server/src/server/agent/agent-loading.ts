import type { Logger } from "pino";

import type { AgentProvider } from "./agent-sdk-types.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import { withAgentAuthorityLock } from "./agent-authority-lock.js";
import { hasReleasedAgentWriteLease } from "./lead-handoffs.js";
import {
  buildConfigOverrides,
  extractAttention,
  extractTimestamps,
  isStoredAgentProviderAvailable,
  toAgentPersistenceHandle,
} from "../persistence-hooks.js";

export class AgentNotFoundError extends Error {
  constructor(agentId: string) {
    super(`Agent not found: ${agentId}`);
    this.name = "AgentNotFoundError";
  }
}

const pendingAgentInitializations = new Map<string, Promise<ManagedAgent>>();

export type AgentLoaderManager = Pick<
  AgentManager,
  "createAgentFromRecord" | "getAgent" | "getRegisteredProviderIds" | "resumeAgentFromPersistence"
> &
  Partial<
    Pick<
      AgentManager,
      "isAgentCloseInFlight" | "waitForAgentClose" | "reconcilePendingProviderSwitch"
    >
  >;

export interface EnsureAgentLoadedDeps {
  agentManager: AgentLoaderManager;
  agentStorage: AgentStorage;
  validProviders?: Iterable<AgentProvider>;
  purpose?: "history" | "interactive";
  logger: Logger;
}

/** The agent's history to read: from its runtime, or stored, with no provider session opened. */
export type AgentHistorySource =
  | { kind: "live"; agent: ManagedAgent }
  | { kind: "stored"; record: StoredAgentRecord };

export interface LoadAgentHistoryDeps extends EnsureAgentLoadedDeps {
  agentManager: AgentLoaderManager & Pick<AgentManager, "hasStoredHistory">;
}

/**
 * Resolves an agent for reading its history. A loaded agent is read live. A stored agent whose
 * history the timeline holds is read without resuming its provider, so it reads even when its
 * provider is no longer available. Otherwise the provider is resumed, which imports its history
 * and requires the provider.
 */
export async function loadAgentHistory(
  agentId: string,
  deps: LoadAgentHistoryDeps,
): Promise<AgentHistorySource> {
  const live = deps.agentManager.getAgent(agentId);
  if (live) return { kind: "live", agent: live };
  await deps.agentManager.reconcilePendingProviderSwitch?.(agentId);
  const record = await deps.agentStorage.get(agentId);
  if (!record) throw new AgentNotFoundError(agentId);
  if (await deps.agentManager.hasStoredHistory(agentId)) {
    return { kind: "stored", record };
  }
  return { kind: "live", agent: await ensureAgentLoaded(agentId, deps) };
}

async function requireLoadableRecord(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
): Promise<StoredAgentRecord> {
  const record = await deps.agentStorage.get(agentId);
  if (!record) {
    throw new AgentNotFoundError(agentId);
  }
  const validProviders = deps.validProviders ?? deps.agentManager.getRegisteredProviderIds();
  if (!isStoredAgentProviderAvailable(record, validProviders)) {
    throw new Error(`Agent ${agentId} references unavailable provider '${record.provider}'`);
  }
  return record;
}

export async function ensureUnarchivedAgentLoaded(
  agentId: string,
  deps: EnsureAgentLoadedDeps & {
    agentManager: AgentLoaderManager & Pick<AgentManager, "closeAgent">;
  },
): Promise<ManagedAgent> {
  const record = await deps.agentStorage.get(agentId);
  if (record?.archivedAt) {
    throw new Error(`Agent is archived: ${agentId}`);
  }

  const agent = await ensureAgentLoaded(agentId, deps);
  // An archive queued behind the shared resume runs in the same lifecycle lane; let it
  // land before deciding, so a joined load cannot return a runtime archived meanwhile.
  await deps.agentManager.waitForAgentClose?.(agentId);
  const latestRecord = await deps.agentStorage.get(agentId);
  if (latestRecord?.archivedAt) {
    await deps.agentManager.closeAgent(agentId).catch((error: unknown) => {
      deps.logger.warn({ err: error, agentId }, "Failed to close concurrently archived agent");
    });
    throw new Error(`Agent is archived: ${agentId}`);
  }

  return agent;
}

export async function ensureAgentLoaded(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
): Promise<ManagedAgent> {
  for (;;) {
    const inflight = pendingAgentInitializations.get(agentId);
    if (inflight) {
      return inflight;
    }

    await deps.agentManager.waitForAgentClose?.(agentId);
    const reservation = await withAgentAuthorityLock(agentId, async () =>
      reserveAgentInitialization(agentId, deps),
    );
    if (reservation.kind === "retry") continue;
    return reservation.promise;
  }
}

async function reserveAgentInitialization(
  agentId: string,
  deps: EnsureAgentLoadedDeps,
): Promise<{ kind: "load"; promise: Promise<ManagedAgent> } | { kind: "retry" }> {
  if (deps.agentManager.isAgentCloseInFlight?.(agentId)) {
    return { kind: "retry" };
  }

  const authoritativeRecord = await deps.agentStorage.get(agentId);
  if (deps.agentManager.isAgentCloseInFlight?.(agentId)) {
    return { kind: "retry" };
  }
  if (hasReleasedAgentWriteLease(authoritativeRecord)) {
    throw new Error(`agent_write_lease_released_runtime_closed: ${agentId}`);
  }
  const existing = deps.agentManager.getAgent(agentId);
  if (!authoritativeRecord) {
    if (existing) {
      return { kind: "load", promise: Promise.resolve(existing) };
    }
    throw new AgentNotFoundError(agentId);
  }

  const inflight = pendingAgentInitializations.get(agentId);
  if (inflight) {
    return { kind: "load", promise: inflight };
  }

  if (existing) {
    return { kind: "load", promise: Promise.resolve(existing) };
  }

  const initPromise = (async () => {
    // A pending provider switch settles first, so the record read afterwards names the
    // provider that owns the conversation. The write lease is rechecked on that record.
    await deps.agentManager.reconcilePendingProviderSwitch?.(agentId);
    const record = await requireLoadableRecord(agentId, deps);
    if (hasReleasedAgentWriteLease(record)) {
      throw new Error(`agent_write_lease_released_runtime_closed: ${agentId}`);
    }
    const validProviders = deps.validProviders ?? deps.agentManager.getRegisteredProviderIds();
    const handle = toAgentPersistenceHandle(validProviders, record.persistence);

    let snapshot: ManagedAgent;
    if (handle) {
      snapshot = await deps.agentManager.resumeAgentFromPersistence(
        handle,
        buildConfigOverrides(record),
        agentId,
        {
          ...extractTimestamps(record),
          attention: extractAttention(record),
          roleBinding: record.launchContract ? undefined : record.roleBinding,
          launchContract: record.launchContract,
          launchProfile: record.launchProfile,
          approveProjectResources: !record.archivedAt,
        },
        deps.purpose ? { purpose: deps.purpose } : undefined,
      );
      deps.logger.info({ agentId, provider: record.provider }, "Agent resumed from persistence");
    } else {
      // No provider handle to resume: this starts the agent's first session rather than
      // bringing one back, so it stamps activity and carries no stored attention. Records
      // without a handle never got far enough to accumulate either. The manager rereads the
      // record inside the agent's lane, so a write that lands after this read is not lost.
      snapshot = await deps.agentManager.createAgentFromRecord(agentId, deps.purpose);
      deps.logger.info({ agentId, provider: record.provider }, "Agent created from stored config");
    }

    return deps.agentManager.getAgent(agentId) ?? snapshot;
  })();

  pendingAgentInitializations.set(agentId, initPromise);
  void initPromise
    .finally(() => {
      const current = pendingAgentInitializations.get(agentId);
      if (current === initPromise) {
        pendingAgentInitializations.delete(agentId);
      }
    })
    .catch(() => undefined);
  return { kind: "load", promise: initPromise };
}

export function hasPendingAgentInitialization(agentId: string): boolean {
  return pendingAgentInitializations.has(agentId);
}
