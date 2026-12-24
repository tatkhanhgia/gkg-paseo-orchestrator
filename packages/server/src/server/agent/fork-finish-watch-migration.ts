import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { Logger } from "pino";

import type { AgentSubscriptionStore } from "./agent-subscriptions/index.js";
import type { AgentStorage } from "./agent-storage.js";
import type { BellPolicy } from "./bell-policy.js";

// COMPAT(forkFinishWatches): added in v0.13.2, remove after 2027-06-30.
/**
 * One-time move of the retired finish bell's watches into agent subscriptions. A parent that asked
 * to hear about its own child keeps hearing about it: sending a prompt no longer subscribes, and an
 * agent bound under an older policy generation has no `subscribe_agent` to call. Every other watch
 * followed a single run and is dropped. Clearing the watches is what makes this run once, so a later
 * unsubscribe stays in force.
 */
export async function migrateForkFinishWatches(dependencies: {
  agentStorage: Pick<AgentStorage, "listAll" | "upsert">;
  store: Pick<AgentSubscriptionStore, "upsert">;
  bellPolicy: BellPolicy;
  serverId: string;
  logger: Logger;
}): Promise<void> {
  const { agentStorage, store, bellPolicy, serverId, logger } = dependencies;
  const records = await agentStorage.listAll();
  const watched = records.filter((record) => record.finishNotificationWatches !== undefined);
  if (watched.length === 0) return;

  for (const child of watched) {
    const { finishNotificationWatches: watches = [], ...rest } = child;
    const parent = getParentAddressFromLabels(child.labels, serverId);
    const askedByParent =
      parent?.serverId === serverId &&
      watches.some(
        (watch) => watch.requireParentOwnership && watch.callerAgentId === parent.agentId,
      );
    if (parent && askedByParent && !child.archivedAt && !child.internal) {
      const edge = { subscriberAgentId: parent.agentId, targetAgentId: child.id };
      const refusal = await bellPolicy
        .assertMaySubscribe({ ...edge, targetServerId: null })
        .then(() => null)
        .catch((error: unknown) => error);
      if (refusal) {
        logger.warn({ ...edge, err: refusal }, "Not carrying a finish watch over");
      } else {
        await store.upsert({
          ...edge,
          targetServerId: null,
          boundToParent: true,
          // Turns that settled before the upgrade were the old bell's to report. An errored child
          // with no mark at all would otherwise be announced again.
          lastNotifiedTurnId:
            child.lastSettledTurnId ?? (child.lastStatus === "error" ? "before-upgrade" : null),
        });
      }
    }
    await agentStorage.upsert(rest);
  }

  const undelivered = records.flatMap((record) =>
    (record.finishNotificationDeliveries ?? [])
      .filter((delivery) => !delivery.deliveredAt && !delivery.droppedAt)
      .map((delivery) => `${delivery.childAgentId}->${record.id}`),
  );
  if (undelivered.length > 0) {
    logger.warn({ undelivered }, "Finish notifications queued by the old bell were not delivered");
  }
}
