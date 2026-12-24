import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { Logger } from "pino";

import {
  isReceiptOnlyBarrier,
  resolveFinishNotificationContent,
  type FinishNotificationCouncilSeatLookup,
  type FinishNotificationReason,
} from "../policy/bundled/slp/finish-notification-policy.js";
import type { AgentPromptSource } from "./agent-messages/index.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import { hasReleasedAgentWriteLease } from "./lead-handoffs.js";

type NotificationSource = Extract<AgentPromptSource, { kind: "agent-notification" }>;

/** The messages the daemon writes on its own, which a recipient may lose the right to hear. */
type ScreenedSource = Extract<
  AgentPromptSource,
  { kind: "agent-notification" | "change-request-update" }
>;

/**
 * The fork's say over one daemon message, asked at enqueue and again at delivery because a
 * recipient's authority can change while the message waits. Null refuses the message for good; a
 * throw is a transient failure and the message is retried.
 */
export type ScreenNotification = (input: {
  recipientId: string;
  messageId: string;
  source: ScreenedSource;
  text: string;
}) => Promise<string | null>;

export interface BellPolicy {
  /**
   * Throws when the subscriber may not watch the target. A role-bound watch exists only while the
   * parent relation does, so the caller stores it as `boundToParent`.
   */
  assertMaySubscribe(input: {
    subscriberAgentId: string;
    targetAgentId: string;
    /** Null for this host. */
    targetServerId: string | null;
  }): Promise<{ parentBound: boolean }>;
  screen: ScreenNotification;
}

const notificationReasons: Record<NotificationSource["event"], FinishNotificationReason> = {
  finished: "finished",
  errored: "errored",
  "permission-required": "needs permission",
  closed: "was closed",
};

/** Why nothing may be delivered to this agent any more, or null while it still may. */
function recipientRefusal(record: StoredAgentRecord | null): string | null {
  if (!record || record.archivedAt || record.internal) return "recipient-unavailable";
  if (hasReleasedAgentWriteLease(record)) return "recipient-write-lease-released";
  const assignment =
    record.roleBinding?.assignmentContract?.receipt ?? record.roleBinding?.assignment;
  if (!assignment?.expiresAt) return null;
  const expiresAt = Date.parse(assignment.expiresAt);
  if (!Number.isFinite(expiresAt)) return "recipient-assignment-expiry-unreadable";
  return expiresAt <= Date.now() ? "recipient-assignment-expired" : null;
}

/** Why a role-bound agent may not hear about this local agent, or null while it may. */
function childRefusal(
  target: StoredAgentRecord,
  parentAgentId: string,
  serverId: string,
): string | null {
  const parent = getParentAddressFromLabels(target.labels, serverId);
  if (parent?.agentId !== parentAgentId || parent.serverId !== serverId) return "not-its-child";
  return hasReleasedAgentWriteLease(target) ? "child-write-lease-released" : null;
}

/** The permission request id that `agent-subscriptions` puts in the message id. */
function permissionRequestOf(messageId: string) {
  const marker = ":permission:";
  const at = messageId.indexOf(marker);
  if (at === -1) return undefined;
  // The barrier projection reads the request id and nothing else.
  const id = messageId.slice(at + marker.length);
  return { id, provider: "", kind: "", name: "", description: null, input: null };
}

export function createBellPolicy(dependencies: {
  agentStorage: Pick<AgentStorage, "get">;
  resolveCouncilSeatProjection: (
    childAgentId: string,
  ) => Promise<FinishNotificationCouncilSeatLookup>;
  serverId: string;
  logger: Logger;
}): BellPolicy {
  const { agentStorage, serverId, logger } = dependencies;

  async function councilSeat(agentId: string): Promise<FinishNotificationCouncilSeatLookup> {
    try {
      return await dependencies.resolveCouncilSeatProjection(agentId);
    } catch (error) {
      logger.warn({ err: error, targetAgentId: agentId }, "Council seat status is unreadable");
      return { status: "unknown" };
    }
  }

  return {
    async assertMaySubscribe({ subscriberAgentId, targetAgentId, targetServerId }) {
      const subscriber = await agentStorage.get(subscriberAgentId);
      if (!subscriber?.roleBinding) return { parentBound: false };
      let refusal = recipientRefusal(subscriber);
      if (!refusal && targetServerId) refusal = "not-on-this-host";
      if (!refusal) {
        const target = await agentStorage.get(targetAgentId);
        refusal = target ? childRefusal(target, subscriberAgentId, serverId) : "target-unavailable";
      }
      if (refusal) {
        throw new Error(
          `A role-bound agent may watch only its own direct child on this host (${refusal}: ${targetAgentId})`,
        );
      }
      return { parentBound: true };
    },

    async screen({ recipientId, messageId, source, text }) {
      function refuse(reason: string): null {
        logger.warn({ recipientId, messageId, source, reason }, "Dropping daemon message");
        return null;
      }

      const recipient = await agentStorage.get(recipientId);
      const refusal = recipientRefusal(recipient);
      if (refusal) return refuse(refusal);
      // A change request update reports on no agent, so only its recipient can refuse it.
      if (source.kind === "change-request-update") return text;
      // A receipt for the recipient's own undelivered message says nothing about a child's work.
      if (messageId.startsWith("undelivered:")) return text;

      const local = !source.serverId || source.serverId === serverId;
      if (recipient?.roleBinding) {
        if (!local) return refuse("not-on-this-host");
        const target = await agentStorage.get(source.agentId);
        // A deleted child has no record left to check; its closing notice carries status only.
        if (!target && source.event !== "closed") return refuse("target-unavailable");
        const childReason = target ? childRefusal(target, recipientId, serverId) : null;
        if (childReason) return refuse(childReason);
      } else if (local) {
        // Without a role it may watch any agent, but a child of its own that released its write
        // lease is as silent to it as to a role-bound parent.
        const target = await agentStorage.get(source.agentId);
        const childReason = target ? childRefusal(target, recipientId, serverId) : null;
        if (childReason === "child-write-lease-released") return refuse(childReason);
      }
      // Closing notices are a status line without the agent's words or requests.
      if (source.event === "closed") return text;

      // Another host's Council seats cannot be read from here, so they count as unreadable.
      const seat: FinishNotificationCouncilSeatLookup = local
        ? await councilSeat(source.agentId)
        : { status: "unknown" };
      if (!isReceiptOnlyBarrier(seat)) return text;

      return resolveFinishNotificationContent({
        childAgentId: source.agentId,
        title: source.title ?? source.agentId,
        reason: notificationReasons[source.event],
        lastAssistantMessage: null,
        permissionRequest: permissionRequestOf(messageId),
        councilSeat: seat,
      });
    },
  };
}
