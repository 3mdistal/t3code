// fork: limits. The orchestrator's admission step at the places a run can start; see FORK.md.
import type {
  CommandId,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  hersToRun,
  isBufferedWake,
  pauseOrder,
  pauseOrderNotice,
  type Provenance,
  withResumes,
} from "./policy.ts";
import { liveState, ResourceLimits } from "./ResourceLimits.ts";

type RunUpdated = Omit<Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }>, "id">;
type TurnItemUpdated = Omit<
  Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>,
  "id"
>;

/** A run the limits hold: it waits in its thread's queue, with a notice saying why. */
export interface LimitsHold {
  readonly run: RunUpdated;
  readonly notice: TurnItemUpdated;
}

type Projection = Pick<OrchestrationV2ThreadProjection, "thread" | "runs">;

const nextQueuePosition = (projection: Pick<OrchestrationV2ThreadProjection, "runs">) =>
  Math.max(
    0,
    ...projection.runs
      .filter((candidate) => candidate.status === "queued")
      .map((candidate) => candidate.queuePosition ?? candidate.ordinal),
  ) + 1;

/** Built once with the orchestrator; harnesses without the limits admit everything. */
export const makeLimitsAdmission = Effect.gen(function* () {
  const resourceLimits = yield* ResourceLimits;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStoreV2;

  const admit = (thread: Projection["thread"], message: Provenance, writtenAt?: number) =>
    resourceLimits
      .admit({ thread, message, ...(writtenAt === undefined ? {} : { writtenAt }) })
      .pipe(Effect.map((admission) => (admission.admitted ? undefined : admission.notice)));

  /**
   * Alice's "pause all", "stop all" or "resume all", typed as a whole message in any thread. It sets the switch
   * and returns the notice for that thread; the caller starts nothing from it. Undefined for any other message,
   * and where the machine has no limits, so there the words are an ordinary message.
   */
  const pauseOrderMessage = Effect.fn("LimitsAdmission.pauseOrderMessage")(function* (
    message: Provenance & { readonly text: string; readonly attachments: ReadonlyArray<unknown> },
  ) {
    const order = pauseOrder(message);
    if (order === null) return undefined;
    const { supported, saved, wasPaused } = yield* resourceLimits.setPause(order);
    if (!supported) return undefined;
    return pauseOrderNotice(order, { saved, wasPaused, at: yield* Clock.currentTimeMillis });
  });

  const noticeEvent = (
    run: OrchestrationV2Run,
    message: string,
    ordinal: number,
    now: DateTime.Utc,
  ): TurnItemUpdated => ({
    type: "turn-item.updated",
    threadId: run.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: {
      id: idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "limits-hold" }),
      threadId: run.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "system_notice",
      message,
    },
  });

  const hold = Effect.fn("LimitsAdmission.hold")(function* <E>(
    run: OrchestrationV2Run,
    payload: OrchestrationV2Run,
    message: string,
    ordinal: Effect.Effect<number, E>,
  ) {
    const now = yield* DateTime.now;
    return {
      run: {
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload,
      },
      notice: noticeEvent(run, message, yield* ordinal, now),
    } satisfies LimitsHold;
  });

  /**
   * A message that would start a run with nothing to queue behind. Runs queued behind another,
   * forks and merge-backs, and runs that prepare a workspace first are decided elsewhere.
   */
  const newRunNotice = Effect.fn("LimitsAdmission.newRunNotice")(function* (input: {
    readonly projection: Projection;
    readonly message: Provenance;
    readonly mode: string;
    readonly skip: boolean;
  }) {
    if (input.skip) return undefined;
    if (input.mode !== "start_immediately" && input.mode !== "queue_after_active") return undefined;
    return yield* admit(input.projection.thread, input.message);
  });

  /**
   * The next queued run, when the queue would start it on its own. A queue with a message Alice
   * sent herself is hers to run, and someone choosing to start the queue admits it.
   */
  const holdQueuedRun = Effect.fn("LimitsAdmission.holdQueuedRun")(function* <E>(input: {
    readonly admitted: boolean | undefined;
    readonly projection: Projection & Pick<OrchestrationV2ThreadProjection, "messages">;
    readonly run: OrchestrationV2Run;
    readonly ordinal: Effect.Effect<number, E>;
  }) {
    const { projection, run } = input;
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    // A buffered wake's turn already started here, queued or not, so it runs here even on a moved thread.
    if (message !== undefined && isBufferedWake(message)) return undefined;
    // A thread that continues on a linked machine, or is moving there, runs nothing here, Resume included.
    const moved = yield* resourceLimits.movedHold(projection.thread.id);
    if (moved !== undefined)
      return yield* hold(run, { ...run, queueHeld: true }, moved, input.ordinal);
    if (input.admitted === true || message === undefined) return undefined;
    const snapshot = yield* resourceLimits.read;
    // Her Resume started the first run itself. The rest of that queue starts on its own only with room for it, so a
    // resumed queue doesn't keep starting as memory or CPU runs out.
    const roomy = liveState(snapshot, yield* Clock.currentTimeMillis) === "ok";
    // While every agent is paused, only what she has typed or resumed since counts, and what's ahead of it goes first.
    const alicesQueue = projection.runs.some(
      (candidate) =>
        candidate.status === "queued" &&
        hersToRun(
          projection.messages.find((item) => item.id === candidate.userMessageId),
          roomy ? snapshot.resumed.get(candidate.id)?.at : undefined,
          snapshot.pause,
        ),
    );
    if (alicesQueue) return undefined;
    const notice = yield* admit(
      projection.thread,
      message,
      DateTime.toEpochMillis(message.createdAt),
    );
    if (notice === undefined) return undefined;
    return yield* hold(run, { ...run, queueHeld: true }, notice, input.ordinal);
  });

  /** A run whose workspace is ready, which would start now. A held one goes to the queue instead. */
  const holdPreparedRun = Effect.fn("LimitsAdmission.holdPreparedRun")(function* <E>(input: {
    readonly projection: Projection;
    readonly quotaHold: string | undefined;
    readonly run: OrchestrationV2Run;
    readonly ordinal: Effect.Effect<number, E>;
  }) {
    const { projection, run } = input;
    const message = yield* projectionStore
      .getRunMessage(projection.thread.id, run.id)
      .pipe(Effect.orElseSucceed(() => undefined));
    const notice =
      input.quotaHold ??
      (message === undefined
        ? undefined
        : yield* admit(projection.thread, message, DateTime.toEpochMillis(message.createdAt)));
    if (notice === undefined) return undefined;
    return yield* hold(
      run,
      { ...run, status: "queued", queueHeld: true, queuePosition: nextQueuePosition(projection) },
      notice,
      input.ordinal,
    );
  });

  /**
   * Resume or Send now: the queued runs it released count as hers from when T3 accepted it (`hersToRun`), so the rest
   * of the queue isn't held behind the first while there's room, and Stop now's sweep leaves them alone unless it's
   * asked for again after. The governor's releases dispatch the same command under its own `limits:` IDs, and stay
   * the agents'. A replayed command records again, in case its first try stopped short of it.
   */
  const startedByHand = Effect.fn("LimitsAdmission.startedByHand")(function* (
    commandId: CommandId,
    events: ReadonlyArray<OrchestrationV2StoredEvent>,
    acceptedAt: DateTime.Utc,
  ) {
    if (commandId.startsWith("limits:")) return;
    const runs = events.flatMap(({ event }) =>
      event.type === "run.updated" && event.payload.status === "queued"
        ? [{ runId: event.payload.id, threadId: event.payload.threadId }]
        : [],
    );
    if (runs.length === 0) return;
    const at = DateTime.toEpochMillis(acceptedAt);
    yield* resourceLimits.update((snapshot) => ({
      ...snapshot,
      resumed: withResumes(snapshot.resumed, runs, at),
    }));
  });

  return {
    pauseOrderMessage,
    newRunNotice,
    noticeEvent,
    holdQueuedRun,
    holdPreparedRun,
    startedByHand,
  };
});
