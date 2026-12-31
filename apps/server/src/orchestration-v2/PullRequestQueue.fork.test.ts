import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { attentionTestLayer, modelSelection } from "./testkit/DelegatedAttention.fork.testkit.ts";

it.effect.each(["cleanup", "cancel", "stop", "resume"] as const)(
  "distinguishes the cause of a queued pull request cancellation: %s",
  (cause) =>
    Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("watch-cause");
      const key = { host: "github.com", repository: "example/repo", number: 7 };
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start"),
        threadId,
        messageId: MessageId.make("working"),
        text: "Check this change",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* engine.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("watch"),
        threadId,
        ...key,
        watching: true,
        link: { url: "https://github.com/example/repo/pull/7", source: "agent" },
      });
      const watch = (yield* engine.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(watch);
      yield* engine.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("server:pr-watch:update"),
        threadId,
        ...key,
        startedAt: watch.startedAt,
        watch: { ...watch, headSha: "abc123", wakes: 1 },
        wake: {
          messageId: MessageId.make("wake"),
          text: "Checks failed",
          notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Failed" },
        },
      });
      const [active, alert] = (yield* engine.getThreadProjection(threadId)).runs;
      assert.isDefined(active);
      assert.isDefined(alert);
      assert.equal(alert.status, "queued");
      yield* engine.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("unwatch"),
        threadId,
        ...key,
        watching: false,
      });
      if (cause === "stop" || cause === "resume") {
        yield* engine.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop"),
          threadId,
        });
        const stopped = yield* engine.getThreadProjection(threadId);
        assert.isTrue(stopped.turnItems.some((item) => item.type === "run_interrupt_request"));
        assert.isTrue(stopped.runs[1]?.queueHeld);
        assert.isUndefined(stopped.runs[1]?.queueCancellationReason);
      }
      const cleanup = cause === "cleanup" || cause === "resume";
      if (cleanup) {
        const now = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        const status = cause === "resume" ? "interrupted" : "completed";
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:ended"),
              type: "run.updated",
              threadId,
              runId: active.id,
              occurredAt: now,
              payload: { ...active, status, completedAt: now },
            },
          ],
        });
        yield* engine.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("next"),
          threadId,
        });
      } else {
        yield* engine.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel"),
          threadId,
          runId: alert.id,
        });
      }
      const { runs, turnItems } = yield* engine.getThreadProjection(threadId);
      assert.equal(
        turnItems.some((item) => item.type === "run_interrupt_request" && item.runId === active.id),
        cause === "stop" || cause === "resume",
      );
      const ended = runs.find((r) => r.id === alert.id);
      assert.isDefined(ended);
      assert.equal(ended.status, "cancelled");
      assert.isNull(ended.startedAt);
      assert.equal(ended.queueCancellationReason, cleanup ? "stale-pull-request-watch" : undefined);
    }).pipe(Effect.provide(attentionTestLayer), Effect.scoped),
);
