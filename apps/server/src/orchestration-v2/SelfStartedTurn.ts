// fork: a turn the provider starts on its own, as Claude does when a background command finishes,
// runs before T3 starts the queued run that answers it. See FORK.md.
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  ProviderInstanceId,
} from "@t3tools/contracts";

import { isBufferedProviderNotification } from "./NotificationMailbox.ts";

/** A thread's queued runs, which is all a self-started turn reads. */
export const selfStartedTurnRunsFilter = { runStatuses: ["queued"] } as const;

/** The shell's status is its latest run's, so only a thread with no live run and a queued one can be in such a turn. */
export const mayBeInSelfStartedTurn = (
  shell: Pick<
    OrchestrationV2ThreadShell,
    "archivedAt" | "activeRunId" | "providerInstanceId" | "status"
  > | null,
  providerInstanceId: ProviderInstanceId | undefined,
) =>
  shell !== null &&
  shell.archivedAt === null &&
  shell.activeRunId === null &&
  shell.status === "queued" &&
  shell.providerInstanceId === providerInstanceId;

/** The provider's queued runs, first in queue order; each answers the message its `userMessageId` names. */
export const queuedRunsOf = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerInstanceId: ProviderInstanceId,
) =>
  runs
    .filter((run) => run.status === "queued" && run.providerInstanceId === providerInstanceId)
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
    );

/**
 * The first of `queuedRunsOf` that answers a turn the provider started on its own. A queued run's
 * root node already exists, pending, so the turn's tasks and threads join this run, and once it
 * starts it is simply the thread's active run.
 */
export const selfStartedWake = (
  queued: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "id" | "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
    >
  >,
) =>
  queued.find((run) =>
    messages.some(
      (message) => message.id === run.userMessageId && isBufferedProviderNotification(message),
    ),
  );
