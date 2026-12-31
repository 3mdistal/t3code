// fork: limits, see FORK.md.
import { limitsHoldNoticeId, MessageId, RunId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import { canResumeThread, deriveResumableRunId } from "./threadExecution.ts";

const now = DateTime.makeUnsafe("2026-12-14T19:28:00.000Z");

const run = (id: string, ordinal: number, status: "interrupted" | "queued") => ({
  id: RunId.make(id),
  threadId: v2Projection.thread.id,
  ordinal,
  providerInstanceId: v2Projection.thread.providerInstanceId,
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message-${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  ...(status === "queued" ? { queueHeld: true } : {}),
  requestedAt: now,
  startedAt: status === "queued" ? null : now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

const item = (runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId: v2Projection.thread.id,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const notice = (runId: RunId, id: string, ordinal = 2) => ({
  ...item(runId, id, ordinal),
  type: "system_notice" as const,
  message: "Held at 7:28 PM because all agents were paused.",
});

const stop = (runId: RunId, ordinal: number) => ({
  ...item(runId, `stop-${ordinal}`, ordinal),
  type: "run_interrupt_request" as const,
  message: "Stop requested.",
});

describe("Resume on held work", () => {
  const stopped = run("stopped", 1, "interrupted");
  const held = run("held", 2, "queued");
  const stoppedWithHeldQueue = (
    turnItems: ReadonlyArray<ReturnType<typeof notice> | ReturnType<typeof stop>>,
  ) => ({ ...v2Projection, runs: [stopped, held], turnItems }) as unknown as typeof v2Projection;

  it("starts what the limits or a pause hold instead of continuing the stopped turn", () => {
    const projection = stoppedWithHeldQueue([
      stop(stopped.id, 1),
      notice(held.id, limitsHoldNoticeId(held.id), 2),
    ]);
    expect(deriveResumableRunId(projection, null)).toBeNull();
    expect(canResumeThread(projection, null, true)).toBe(true);
  });

  it("continues the stopped turn when only a Stop holds the queue", () => {
    const projection = stoppedWithHeldQueue([notice(held.id, "turn-item:other-notice")]);
    expect(deriveResumableRunId(projection, null)).toBe(stopped.id);
  });

  it("continues the turn Alice stopped after the limits released the queue behind it", () => {
    const projection = stoppedWithHeldQueue([
      notice(held.id, limitsHoldNoticeId(held.id), 1),
      stop(stopped.id, 2),
    ]);
    expect(deriveResumableRunId(projection, null)).toBe(stopped.id);
  });
});
