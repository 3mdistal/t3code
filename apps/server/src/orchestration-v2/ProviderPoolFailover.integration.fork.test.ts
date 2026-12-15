import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { AstraPolicy, astraSelection, astraRefusal } from "../provider/AstraPolicy.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ScheduledTaskId,
  type ModelSelection,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  runPoolFailoverCommandId,
  ThreadId,
  EventId,
  TurnItemId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2StoredEvent,
  type ProviderPoolSettings,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { buildCodexTurnStartParams } from "./Adapters/CodexAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { ProviderPoolCatalog } from "./ProviderPoolCatalog.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { withProviderPools } from "../provider/providerPoolSnapshot.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("claudeAgent");
const first = ProviderInstanceId.make("claudeAgent");
const second = ProviderInstanceId.make("claudeAgent_work");
const poolId = ProviderInstanceId.make("pool_claudeAgent");
const projectId = ProjectId.make("project:pool-failover");
const model = "pool-model";
const minutes = (count: number) => count * 60_000;

interface PoolAdapterState {
  /** The next started turn fails with this reset time, whichever member starts it. */
  readonly failNextStart: string | null;
  readonly holdTurn: Deferred.Deferred<void> | null;
  readonly started: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly attemptId: string;
    readonly threadId: ThreadId | null;
    readonly prompt: string;
    readonly selection: ModelSelection;
    readonly mode: string;
  }>;
}

function makePoolAdapter(
  instanceId: ProviderInstanceId,
  state: Ref.Ref<PoolAdapterState>,
  kind = driver,
  background = false,
): ProviderAdapter.ProviderAdapter["Service"] {
  const driver = kind;
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const sessionScope = yield* Effect.scope;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
          model: sessionInput.modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        return {
          instanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadInput.threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${instanceId}:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              const prompt = input.message.text;
              const { failNextStart, holdTurn } = yield* Ref.getAndUpdate(state, (current) => ({
                ...current,
                failNextStart: null,
                started: [
                  ...current.started,
                  {
                    instanceId,
                    attemptId: input.attemptId,
                    threadId: input.providerThread.appThreadId,
                    prompt,
                    selection: input.modelSelection,
                    mode: input.runtimePolicy.runtimeMode,
                  },
                ],
              }));
              const providerTurnId = ProviderTurnId.make(`provider-turn:${input.attemptId}`);
              const occurredAt = yield* DateTime.now;
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: input.providerThread.id,
                  nodeId: input.rootNodeId,
                  runAttemptId: input.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${providerTurnId}`,
                    strength: "strong",
                  },
                  ordinal: input.providerTurnOrdinal,
                  status: "running",
                  startedAt: occurredAt,
                  completedAt: null,
                },
              });
              if (failNextStart !== null) {
                yield* Queue.offer(events, {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  runOrdinal: input.runOrdinal,
                  failureItemOrdinal: input.providerTurnOrdinal * 100 + 1,
                  status: "failed",
                  failure: {
                    class: "usage_limit",
                    message: "Usage limit reached.",
                    code: "api_error_429",
                    retryable: true,
                    resetAt: failNextStart,
                  },
                  threadDisposition: "reusable",
                });
                return;
              }
              const finish = Effect.gen(function* () {
                if (holdTurn !== null) yield* Deferred.await(holdTurn);
                const completedAt = yield* DateTime.now;
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: input.providerThread.id,
                    nodeId: input.rootNodeId,
                    runAttemptId: input.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${providerTurnId}`,
                      strength: "strong",
                    },
                    ordinal: input.providerTurnOrdinal,
                    status: "completed",
                    startedAt: occurredAt,
                    completedAt,
                  },
                });
                yield* Queue.offer(events, {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  runOrdinal: input.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                });
              });
              if (background) yield* finish.pipe(Effect.forkIn(sessionScope));
              else yield* finish;
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
}

const makeInstance = (
  adapter: ProviderAdapter.ProviderAdapter["Service"],
  continuationKey: string,
): ProviderInstance => ({
  instanceId: adapter.instanceId,
  driverKind: adapter.driver,
  continuationIdentity: { driverKind: adapter.driver, continuationKey },
  displayName: String(adapter.instanceId),
  enabled: true,
  // A session open checks the provider's version first; null refuses nothing.
  snapshot: {
    getSnapshot: Effect.succeed({ version: null }),
    refresh: Effect.succeed({ version: null }),
  } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: adapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
});

const makeProvider = (
  instanceId: ProviderInstanceId,
  displayName: string,
  groupKey: string,
  limitedUntil?: string,
): ServerProvider => ({
  instanceId,
  driver,
  displayName,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-19T00:00:00.000Z",
  continuation: { groupKey },
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...(limitedUntil === undefined ? {} : { limitedUntil }),
});

const poolSettings: ProviderPoolSettings = {
  [driver]: { enabled: true, memberInstanceIds: [first, second] },
};

const settings = {
  providerInstances: {
    [first]: { driver, enabled: true },
    [second]: { driver, enabled: true },
  },
  providerPools: poolSettings,
};

type PublishedRead = Effect.Effect<ReadonlyArray<ServerProvider>>;

const makeCatalog = (
  providers: Ref.Ref<ReadonlyArray<ServerProvider>>,
  providerPools: ProviderPoolSettings = poolSettings,
  recheck: (instanceId: ProviderInstanceId) => Effect.Effect<void> = () => Effect.void,
  /** When set, the next read of the published providers returns this instead, once. */
  nextRead: Ref.Ref<PublishedRead | null> | null = null,
) => {
  const published: PublishedRead = Ref.get(providers).pipe(
    Effect.map((members) => withProviderPools({ providers: members, providerPools })),
  );
  return Layer.succeed(ProviderPoolCatalog, {
    getPublishedProviders:
      nextRead === null
        ? published
        : Ref.getAndSet(nextRead, null).pipe(Effect.flatMap((read) => read ?? published)),
    markLimited: ({ instanceId, until }) =>
      Ref.update(providers, (members) =>
        members.map((member) =>
          member.instanceId === instanceId ? { ...member, limitedUntil: until } : member,
        ),
      ),
    recheck,
  });
};

const makeRegistry = (
  keys: { readonly first: string; readonly second: string },
  state: Ref.Ref<PoolAdapterState>,
  mixed = false,
) => {
  const instances = [
    makeInstance(makePoolAdapter(first, state, driver, mixed), keys.first),
    makeInstance(makePoolAdapter(second, state, driver, mixed), keys.second),
    ...(mixed
      ? [
          makeInstance(
            makePoolAdapter(
              ProviderInstanceId.make("codex"),
              state,
              ProviderDriverKind.make("codex"),
              true,
            ),
            "codex:test",
          ),
        ]
      : []),
  ];
  return ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
        listInstances: Effect.succeed(instances),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
  );
};

const createThread = (threadId: ThreadId, cwd: string, instanceId: ProviderInstanceId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Pool failover",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
    });
  });

const sendMessage = (threadId: ThreadId, key: string, instanceId?: ProviderInstanceId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}:${key}`),
      threadId,
      messageId: MessageId.make(`${threadId}:${key}:message`),
      text: key,
      attachments: [],
      ...(instanceId === undefined ? {} : { modelSelection: { instanceId, model } }),
      dispatchMode: { type: "start_immediately" },
    });
  });

const awaitEvent = (
  threadId: ThreadId,
  matches: (event: OrchestrationV2StoredEvent["event"]) => boolean,
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    return yield* eventSink
      .stream({ threadId, afterSequence: yield* eventSink.latestSequence({ threadId }) })
      .pipe(
        Stream.filter((stored) => matches(stored.event)),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
  });

/** Live time that the test can move forward, so it reaches a usage reset without waiting for it. */
const makeAdvancingClock = (clock: Clock.Clock) => {
  let offsetMs = 0;
  const offsetNanos = () => BigInt(offsetMs) * 1_000_000n;
  return {
    clock: {
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + offsetMs,
      currentTimeMillis: Effect.map(clock.currentTimeMillis, (ms) => ms + offsetMs),
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + offsetNanos(),
      currentTimeNanos: Effect.map(clock.currentTimeNanos, (nanos) => nanos + offsetNanos()),
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) => clock.sleep(duration),
    } satisfies Clock.Clock,
    advance: (ms: number) =>
      Effect.sync(() => {
        offsetMs += ms;
      }),
  };
};

/**
 * A run's turn-end checkpoint capture repeats its `completed` update, so a wait for a later run that
 * starts before the capture commits names that run's ordinal.
 */
const awaitRunStatus = (
  threadId: ThreadId,
  status: "completed" | "failed" | "running",
  ordinal?: number,
) =>
  awaitEvent(
    threadId,
    (event) =>
      event.type === "run.updated" &&
      event.payload.status === status &&
      (ordinal === undefined || event.payload.ordinal === ordinal),
  );

/** The adapter records the start, and reads its fault, before the turn reports running. */
const awaitProviderTurnRunning = (threadId: ThreadId) =>
  awaitEvent(
    threadId,
    (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
  );

it.live("moves a limited Claude turn to the other account with a summary handoff", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("pool-failover-claude");
      const threadId = ThreadId.make("thread:pool-failover-claude");
      const resetAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + minutes(30)),
      );
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: resetAt,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Claude - Work", "claude:home:second"),
      ]);
      const result = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(threadId, cwd, poolId);
        const firstCompleted = yield* awaitRunStatus(threadId, "completed");
        const hold = yield* Deferred.make<void>();
        yield* Ref.update(state, (current) => ({ ...current, holdTurn: hold }));
        yield* sendMessage(threadId, "first");
        const running = yield* awaitRunStatus(threadId, "running");
        yield* Fiber.join(running);
        yield* sendMessage(threadId, "second");
        yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(firstCompleted);
        const secondCompleted = yield* awaitRunStatus(threadId, "completed", 2);
        yield* Ref.update(state, (current) => ({ ...current, holdTurn: null }));
        yield* Fiber.join(secondCompleted);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const failedAttemptId = projection.attempts[0]!.id;
        const replay = yield* orchestrator.dispatch({
          type: "run.pool-failover",
          commandId: runPoolFailoverCommandId(failedAttemptId),
          threadId,
          runId: projection.runs[0]!.id,
          attemptId: failedAttemptId,
          failure: {
            class: "usage_limit",
            message: "Usage limit reached.",
            code: "api_error_429",
            retryable: true,
            resetAt,
          },
        });
        yield* worker.drain();
        return {
          projection: yield* orchestrator.getThreadProjection(threadId),
          replayedEvents: replay.storedEvents.length,
          started: (yield* Ref.get(state)).started,
          members: yield* Ref.get(providers),
        };
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "pool-failover-claude" },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            { settings, poolCatalog: makeCatalog(providers) },
          ),
        ),
      );

      const { projection, started } = result;
      const [firstRun, secondRun] = projection.runs;
      assert.lengthOf(projection.runs, 2);
      assert.equal(firstRun?.status, "completed");
      const attempts = projection.attempts.filter((attempt) => attempt.runId === firstRun?.id);
      assert.deepEqual(
        attempts.map((attempt) => [attempt.status, attempt.reason]),
        [
          ["failed", "initial"],
          ["completed", "provider_recovery"],
        ],
      );
      const [limited, recovered] = attempts;
      assert.notEqual(limited?.providerInstanceId, recovered?.providerInstanceId);
      assert.equal(firstRun?.providerInstanceId, recovered?.providerInstanceId);
      assert.equal(projection.thread.providerInstanceId, recovered?.providerInstanceId);

      const handoff = projection.contextHandoffs.find(
        (candidate) => candidate.targetRunId === firstRun?.id,
      );
      assert.equal(handoff?.strategy, "full_thread_summary");
      assert.isFalse(handoff?.history?.messages.some((message) => message.kind === "error"));
      assert.lengthOf(
        projection.messages.filter((message) => message.runId === firstRun?.id),
        1,
      );
      assert.deepEqual(
        started.map((turn) => turn.instanceId),
        [limited?.providerInstanceId, recovered?.providerInstanceId, recovered?.providerInstanceId],
      );
      assert.isTrue(started[1]?.prompt.includes("first"));
      assert.isTrue(started[1]?.prompt.includes("Context handoff"));
      assert.isTrue(started[1]?.prompt.includes(`t3_thread_read({threadId:"${threadId}"`));

      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      const limitedName = result.members.find(
        (member) => member.instanceId === limited?.providerInstanceId,
      )?.displayName;
      const recoveredName = result.members.find(
        (member) => member.instanceId === recovered?.providerInstanceId,
      )?.displayName;
      assert.equal(
        notice?.type === "system_notice" ? notice.message : null,
        `${limitedName} reached its usage limit. Continuing on ${recoveredName}.`,
      );
      assert.equal(
        result.members.find((member) => member.instanceId === limited?.providerInstanceId)
          ?.limitedUntil,
        resetAt,
      );

      assert.equal(secondRun?.status, "completed");
      assert.equal(secondRun?.providerInstanceId, recovered?.providerInstanceId);
      assert.lengthOf(projection.attempts, 3);
      assert.isAbove(result.replayedEvents, 0);
    }),
  ),
);

it.live("moves a limited shared-home turn to the other account with a native resume", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("pool-failover-shared");
      const threadId = ThreadId.make("thread:pool-failover-shared");
      const resetAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + minutes(30)),
      );
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: null,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Codex", "codex:home:shared"),
        makeProvider(second, "Codex 2", "codex:home:shared"),
      ]);
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(threadId, cwd, poolId);
        const warmed = yield* awaitRunStatus(threadId, "completed");
        yield* sendMessage(threadId, "warm");
        yield* Fiber.join(warmed);
        yield* worker.drain();
        yield* Ref.update(state, (current) => ({ ...current, failNextStart: resetAt }));
        const completed = yield* awaitRunStatus(threadId, "completed");
        yield* sendMessage(threadId, "limited");
        yield* Fiber.join(completed);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "pool-failover-shared" },
            makeRegistry({ first: "codex:home:shared", second: "codex:home:shared" }, state),
            { settings, poolCatalog: makeCatalog(providers) },
          ),
        ),
      );

      const run = projection.runs[1];
      assert.equal(run?.status, "completed");
      const attempts = projection.attempts.filter((attempt) => attempt.runId === run?.id);
      assert.deepEqual(
        attempts.map((attempt) => attempt.status),
        ["failed", "completed"],
      );
      assert.notEqual(attempts[0]?.providerInstanceId, attempts[1]?.providerInstanceId);
      assert.lengthOf(projection.contextHandoffs, 0);
      const resumed = projection.providerThreads.find(
        (candidate) => candidate.id === run?.providerThreadId,
      );
      assert.equal(resumed?.providerInstanceId, attempts[1]?.providerInstanceId);
      assert.equal(
        resumed?.nativeThreadRef?.nativeId,
        `native-thread:${attempts[0]?.providerInstanceId}:${threadId}`,
      );
    }),
  ),
);

it.live.each([
  {
    name: "fails the run with the pool's earliest reset when every account is cooling",
    key: "pool-failover-cooling",
    broken: false,
    afterFailover: "pool",
  },
  {
    name: "counts a broken account's reset once a recheck finds it cooling",
    key: "pool-failover-cooling-recheck",
    broken: true,
    afterFailover: "pool",
  },
  {
    name: "keeps the failure's own reset when the pool is gone after the failover",
    key: "pool-failover-cooling-gone",
    broken: false,
    afterFailover: "gone",
  },
  {
    name: "keeps the failure's own reset when the pool can't be read after the failover",
    key: "pool-failover-cooling-unreadable",
    broken: false,
    afterFailover: "unreadable",
  },
] as const)("$name", ({ key, broken, afterFailover }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(key);
      const threadId = ThreadId.make(`thread:${key}`);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const failureResetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + minutes(30)));
      const siblingResetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + minutes(10)));
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: failureResetAt,
        holdTurn: null,
        started: [],
      });
      const sibling = makeProvider(second, "Claude - Work", "claude:home:second", siblingResetAt);
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Claude", "claude:home:first"),
        broken ? { ...sibling, installed: false, status: "error" } : sibling,
      ]);
      const recheck = () =>
        Ref.update(providers, (members) =>
          members.map((member) => (member.instanceId === second ? sibling : member)),
        );
      // The failover reads the pool once more after its command lands, to find the earliest reset.
      const nextRead = yield* Ref.make<PublishedRead | null>(null);
      const readAfterFailover: PublishedRead | null =
        afterFailover === "gone"
          ? Ref.get(providers)
          : afterFailover === "unreadable"
            ? Effect.die("provider catalog closed")
            : null;
      const { projection, shell } = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(threadId, cwd, poolId);
        const failed = yield* awaitRunStatus(threadId, "failed");
        yield* sendMessage(threadId, "limited");
        yield* Fiber.join(failed);
        yield* worker.drain();
        return {
          projection: yield* orchestrator.getThreadProjection(threadId),
          shell: yield* orchestrator.getThreadShell(threadId),
        };
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: key },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            {
              settings,
              poolCatalog: makeCatalog(providers, poolSettings, recheck, nextRead),
              poolFailoverDispatch: (dispatch) => (command) =>
                dispatch(command).pipe(Effect.tap(() => Ref.set(nextRead, readAfterFailover))),
            },
          ),
        ),
      );
      const resetAt = afterFailover === "pool" ? siblingResetAt : failureResetAt;

      assert.equal(projection.runs[0]?.providerInstanceId, first);
      assert.equal(projection.runs[0]?.status, "failed");
      assert.lengthOf(projection.attempts, 1);
      const error = projection.turnItems.find((item) => item.type === "error");
      assert.equal(error?.type === "error" ? error.failure.resetAt : null, resetAt);
      const notice = projection.turnItems.find((item) => item.type === "system_notice");
      assert.match(
        notice?.type === "system_notice" ? notice.message : "",
        /^Every account in the .+ pool is unavailable\. Limited: Claude until .+; Claude - Work until .+\.$/,
      );
      assert.equal(shell?.usageLimitResetAt, resetAt);
      const armed = limitRecoveryCommand(shell!, true, nowMs);
      assert.equal(armed?.type, "thread.metadata.update");
      assert.equal(
        armed?.type === "thread.metadata.update" ? armed.limitRecovery?.resetAt : null,
        resetAt,
      );
      // The replacement read was used, not left waiting for a read that never came.
      assert.isNull(yield* Ref.get(nextRead));
    }),
  ),
);

it.live("resumes a limited thread on the account whose limit resets first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("pool-failover-resume");
      const threadId = ThreadId.make("thread:pool-failover-resume");
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const failureResetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + minutes(30)));
      const siblingResetAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + minutes(10)));
      const afterSiblingReset = minutes(11);
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: failureResetAt,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Claude - Work", "claude:home:second", siblingResetAt),
      ]);
      const time = makeAdvancingClock(yield* Clock.Clock);
      const { projection, started, waiting } = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(threadId, cwd, poolId);
        const failed = yield* awaitRunStatus(threadId, "failed");
        yield* sendMessage(threadId, "limited");
        yield* Fiber.join(failed);
        yield* worker.drain();
        const failedShell = (yield* orchestrator.getThreadShell(threadId))!;
        yield* orchestrator.dispatch(limitRecoveryCommand(failedShell, true, nowMs)!);
        const armed = (yield* orchestrator.getThreadShell(threadId))!;
        const waiting = limitRecoveryCommand(armed, true, nowMs);
        const resume = limitRecoveryCommand(armed, true, nowMs + afterSiblingReset);
        const resumed = yield* awaitRunStatus(threadId, "completed");
        yield* time.advance(afterSiblingReset);
        yield* orchestrator.dispatch(resume!);
        yield* Fiber.join(resumed);
        yield* worker.drain();
        return {
          projection: yield* orchestrator.getThreadProjection(threadId),
          started: (yield* Ref.get(state)).started,
          waiting,
        };
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "pool-failover-resume" },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            { settings, poolCatalog: makeCatalog(providers) },
          ),
        ),
        Effect.provideService(Clock.Clock, time.clock),
      );

      assert.isNull(waiting);
      const [limitedRun, resumedRun] = projection.runs;
      assert.equal(limitedRun?.status, "failed");
      assert.equal(limitedRun?.providerInstanceId, first);
      assert.equal(resumedRun?.status, "completed");
      assert.equal(resumedRun?.providerInstanceId, second);
      assert.equal(projection.thread.providerInstanceId, second);
      assert.deepEqual(
        started.map((turn) => turn.instanceId),
        [first, second],
      );
      assert.isTrue(started[1]?.prompt.includes("Context handoff"));
      assert.isTrue(started[1]?.prompt.includes(`t3_thread_read({threadId:"${threadId}"`));
    }),
  ),
);

it.live("routes a selection naming a cooling account to its healthy sibling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("pool-failover-cooling-member");
      const threadId = ThreadId.make("thread:pool-failover-cooling-member");
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: null,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(
          first,
          "Claude",
          "claude:home:first",
          DateTime.formatIso(
            DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + minutes(10)),
          ),
        ),
        makeProvider(second, "Claude - Work", "claude:home:second"),
      ]);
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(threadId, cwd, first);
        const completed = yield* awaitRunStatus(threadId, "completed");
        yield* sendMessage(threadId, "hello", first);
        yield* Fiber.join(completed);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "pool-failover-cooling-member" },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            { settings, poolCatalog: makeCatalog(providers) },
          ),
        ),
      );
      assert.equal(projection.thread.providerInstanceId, second);
      assert.equal(projection.runs[0]?.providerInstanceId, second);
      assert.equal(projection.runs[0]?.status, "completed");
    }),
  ),
);

it.live("starts a queued run on its pinned account when no pool member is eligible", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("pool-failover-queued-exhausted");
      const threadId = ThreadId.make("thread:pool-failover-queued-exhausted");
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: null,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Claude - Work", "claude:home:second"),
      ]);
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(threadId, cwd, poolId);
        const firstCompleted = yield* awaitRunStatus(threadId, "completed");
        const hold = yield* Deferred.make<void>();
        yield* Ref.update(state, (current) => ({ ...current, holdTurn: hold }));
        yield* sendMessage(threadId, "first");
        const running = yield* awaitRunStatus(threadId, "running");
        yield* Fiber.join(running);
        yield* sendMessage(threadId, "queued");
        yield* Ref.update(providers, (members) =>
          members.map((member) => ({ ...member, auth: { status: "unauthenticated" as const } })),
        );
        yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(firstCompleted);
        const queuedCompleted = yield* awaitRunStatus(threadId, "completed", 2);
        yield* Ref.update(state, (current) => ({ ...current, holdTurn: null }));
        yield* Fiber.join(queuedCompleted);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "pool-failover-queued-exhausted" },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            { settings, poolCatalog: makeCatalog(providers) },
          ),
        ),
      );

      const [firstRun, queuedRun] = projection.runs;
      assert.equal(queuedRun?.status, "completed");
      assert.equal(queuedRun?.providerInstanceId, firstRun?.providerInstanceId);
    }),
  ),
);

// Claude Code replaced its own file on t3-cloud on Nov 10, and T3 checked the accounts in between.
it.live.each([
  { name: "opens a thread on a pool whose accounts work again", fixed: true },
  { name: "checks a pool's broken accounts before refusing a thread", fixed: false },
])("$name", ({ fixed }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const key = fixed ? "pool-recheck-fixed" : "pool-recheck-broken";
      const cwd = yield* checkpointWorkspace(key);
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: null,
        holdTurn: null,
        started: [],
      });
      const working = [
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Claude - Work", "claude:home:second"),
      ];
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>(
        working.map((member) => ({
          ...member,
          installed: false,
          version: null,
          status: "error",
          auth: { status: "unknown" },
        })),
      );
      const rechecked = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
      const recheck = (instanceId: ProviderInstanceId) =>
        Ref.update(rechecked, (all) => [...all, instanceId]).pipe(
          Effect.andThen(
            fixed
              ? Ref.update(providers, (members) =>
                  members.map((member) =>
                    member.instanceId === instanceId
                      ? (working.find((candidate) => candidate.instanceId === instanceId) ?? member)
                      : member,
                  ),
                )
              : Effect.void,
          ),
        );
      const result = yield* createThread(ThreadId.make(`thread:${key}`), cwd, poolId).pipe(
        Effect.result,
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: key },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            { settings, poolCatalog: makeCatalog(providers, poolSettings, recheck) },
          ),
        ),
      );

      const refused =
        "Every account in the Claude pool is unavailable. Unavailable: Claude, Claude - Work.";
      assert.equal(
        result._tag === "Failure" && result.failure._tag === "OrchestratorDispatchError"
          ? result.failure.cause
          : result._tag,
        fixed ? "Success" : refused,
      );
      assert.sameMembers([...(yield* Ref.get(rechecked))], [first, second]);
    }),
  ),
);

it.live("refuses a pool whose every member the project turned off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("pool-failover-disabled");
      const threadId = ThreadId.make("thread:pool-failover-disabled");
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: null,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Claude - Work", "claude:home:second"),
      ]);
      const error = yield* createThread(threadId, cwd, poolId).pipe(
        Effect.flip,
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "pool-failover-disabled" },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            {
              settings: {
                ...settings,
                projectSettingsOverrides: {
                  [projectId]: {
                    providerInstances: {
                      [first]: { enabled: false },
                      [second]: { enabled: false },
                    },
                  },
                },
              },
              poolCatalog: makeCatalog(providers),
            },
          ),
        ),
      );
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(
        error._tag === "OrchestratorDispatchError" ? error.cause : null,
        "Every account in the Claude pool is unavailable. Off for this project: Claude, Claude - Work.",
      );
    }),
  ),
);

const limitBehindQueue = (input: {
  readonly name: string;
  readonly pooled: boolean;
  readonly failoverDispatches: Ref.Ref<number>;
}) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(input.name);
    const threadId = ThreadId.make(`thread:${input.name}`);
    const resetAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + minutes(30)),
    );
    const state = yield* Ref.make<PoolAdapterState>({
      failNextStart: null,
      holdTurn: null,
      started: [],
    });
    const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
      makeProvider(first, "Claude", "claude:home:first"),
      makeProvider(second, "Claude - Work", "claude:home:second"),
    ]);
    const { projection, shell } = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* createThread(threadId, cwd, input.pooled ? poolId : first);
      const hold = yield* Deferred.make<void>();
      yield* Ref.update(state, (current) => ({ ...current, holdTurn: hold }));
      const running = yield* awaitProviderTurnRunning(threadId);
      yield* sendMessage(threadId, "first");
      yield* Fiber.join(running);
      yield* sendMessage(threadId, "limited");
      yield* sendMessage(threadId, "queued");
      yield* Ref.update(state, (current) => ({ ...current, failNextStart: resetAt }));
      const failed = yield* awaitRunStatus(threadId, "failed");
      const queuedCompleted = yield* awaitRunStatus(threadId, "completed", 3);
      yield* Deferred.succeed(hold, undefined);
      yield* Fiber.join(failed);
      yield* worker.drain();
      // The queue starts in a reaction to the failed run, so wait for the one that should move.
      if (input.pooled) yield* Fiber.join(queuedCompleted);
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        shell: yield* orchestrator.getThreadShell(threadId),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: input.name },
          makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
          {
            settings: input.pooled ? settings : { ...settings, providerPools: {} },
            poolCatalog: makeCatalog(providers, input.pooled ? poolSettings : {}),
            poolFailoverDispatch: (dispatch) => (command) =>
              command.type === "run.pool-failover"
                ? Ref.update(input.failoverDispatches, (count) => count + 1).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new Orchestrator.OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: "Simulated failover dispatch failure.",
                        }),
                      ),
                    ),
                  )
                : dispatch(command),
          },
        ),
      ),
    );
    const limitedRun = projection.runs[1];
    const members = yield* Ref.get(providers);
    const error = projection.turnItems.find((item) => item.type === "error");
    return {
      resetAt,
      runs: projection.runs.map((run) => [run.status, run.providerInstanceId]),
      limitedRunAttempts: projection.attempts.filter((attempt) => attempt.runId === limitedRun?.id)
        .length,
      errorResetAt: error?.type === "error" ? error.failure.resetAt : null,
      shellResetAt: shell?.usageLimitResetAt ?? null,
      cooldown: members.find((member) => member.instanceId === limitedRun?.providerInstanceId)
        ?.limitedUntil,
    };
  });

it.live(
  "fails a pooled run like an unpooled one when the failover dispatch fails, but not its queue",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pooledDispatches = yield* Ref.make(0);
        const unpooledDispatches = yield* Ref.make(0);
        const { resetAt: pooledResetAt, ...pooled } = yield* limitBehindQueue({
          name: "pool-failover-dispatch-fails",
          pooled: true,
          failoverDispatches: pooledDispatches,
        });
        const { resetAt: unpooledResetAt, ...unpooled } = yield* limitBehindQueue({
          name: "pool-failover-dispatch-fails-unpooled",
          pooled: false,
          failoverDispatches: unpooledDispatches,
        });

        assert.equal(yield* Ref.get(pooledDispatches), 1);
        assert.equal(yield* Ref.get(unpooledDispatches), 0);
        // With a healthy sibling the pool has no earliest reset, so the run keeps its own. The queued
        // message still moves to that sibling, and its turn clears the thread's limit.
        assert.deepEqual(pooled, {
          runs: [
            ["completed", first],
            ["failed", first],
            ["completed", second],
          ],
          limitedRunAttempts: 1,
          errorResetAt: pooledResetAt,
          shellResetAt: null,
          cooldown: pooledResetAt,
        });
        assert.deepEqual(unpooled, {
          runs: [
            ["completed", first],
            ["failed", first],
            ["queued", first],
          ],
          limitedRunAttempts: 1,
          errorResetAt: unpooledResetAt,
          shellResetAt: unpooledResetAt,
          cooldown: unpooledResetAt,
        });
      }),
    ),
);

it.live("fails a delegated child over before its parent hears of the limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("pool-failover-delegated");
      const parentThreadId = ThreadId.make("thread:pool-failover-delegated");
      const resetAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + minutes(30)),
      );
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: null,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Claude - Work", "claude:home:second"),
      ]);
      const result = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* createThread(parentThreadId, cwd, poolId);
        const hold = yield* Deferred.make<void>();
        yield* Ref.update(state, (current) => ({ ...current, holdTurn: hold }));
        const parentRunning = yield* awaitProviderTurnRunning(parentThreadId);
        yield* sendMessage(parentThreadId, "parent");
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
        const parentEvents = yield* Ref.make<ReadonlyArray<OrchestrationV2StoredEvent["event"]>>(
          [],
        );
        const delivered = yield* eventSink
          .stream({
            threadId: parentThreadId,
            afterSequence: yield* eventSink.latestSequence({ threadId: parentThreadId }),
          })
          .pipe(
            Stream.tap((stored) => Ref.update(parentEvents, (events) => [...events, stored.event])),
            Stream.takeUntil(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.status === "completed" &&
                stored.event.payload.userMessageId !== parentRun.userMessageId,
            ),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* Ref.update(state, (current) => ({ ...current, failNextStart: resetAt }));
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "child task",
          modelSelection: { instanceId: poolId, model },
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* Deferred.succeed(hold, undefined);
        yield* Fiber.join(delivered);
        yield* worker.drain();
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childThreadId = parent.subagents.find(
          (task) => task.prompt === "child task",
        )?.childThreadId;
        return {
          parent,
          child: yield* orchestrator.getThreadProjection(childThreadId!),
          subagentStatuses: (yield* Ref.get(parentEvents)).flatMap((event) =>
            event.type === "subagent.updated" ? [event.payload.status] : [],
          ),
        };
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "pool-failover-delegated" },
            makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
            // The continuation worker dispatches the parent's completion delivery.
            { settings, poolCatalog: makeCatalog(providers) },
          ),
        ),
      );

      const childRun = result.child.runs[0];
      assert.lengthOf(result.child.runs, 1);
      assert.equal(childRun?.status, "completed");
      const attempts = result.child.attempts.filter((attempt) => attempt.runId === childRun?.id);
      assert.deepEqual(
        attempts.map((attempt) => [attempt.status, attempt.reason]),
        [
          ["failed", "initial"],
          ["completed", "provider_recovery"],
        ],
      );
      assert.notEqual(attempts[0]?.providerInstanceId, attempts[1]?.providerInstanceId);

      assert.notInclude(result.subagentStatuses, "failed");
      assert.equal(result.subagentStatuses.at(-1), "completed");
      const task = result.parent.subagents.find((candidate) => candidate.prompt === "child task");
      assert.equal(task?.status, "completed");
      assert.lengthOf(
        result.parent.messages.filter((message) => message.delegatedCompletion !== undefined),
        1,
      );
    }),
  ),
);

it.live("leaves a crash between the cooldown and the failover to restart recovery", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(yield* fs.makeTempDirectoryScoped({ prefix: "t3-pool-crash-" }), "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      const cwd = yield* checkpointWorkspace("pool-failover-crash");
      const threadId = ThreadId.make("thread:pool-failover-crash");
      const resetAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) + minutes(30)),
      );
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: resetAt,
        holdTurn: null,
        started: [],
      });
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Claude - Work", "claude:home:second"),
      ]);
      const layerRuntime = (
        name: string,
        options: Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2],
      ) =>
        ProviderReplayHarness.layerWithRegistry(
          { name },
          makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
          { databaseLayer, settings, poolCatalog: makeCatalog(providers), ...options },
        );
      const failoverReached = yield* Deferred.make<void>();
      const crashed = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* createThread(threadId, cwd, poolId);
        yield* sendMessage(threadId, "limited");
        yield* Deferred.await(failoverReached);
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          layerRuntime("pool-failover-crash", {
            // The process dies here: the cooldown is published, the command never lands.
            poolFailoverDispatch: (dispatch) => (command) =>
              command.type === "run.pool-failover"
                ? Deferred.succeed(failoverReached, undefined).pipe(Effect.andThen(Effect.never))
                : dispatch(command),
          }),
        ),
      );
      const restarted = yield* Effect.gen(function* () {
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        return yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      }).pipe(
        Effect.provide(layerRuntime("pool-failover-crash-restart", { recoverOnStartup: true })),
      );

      assert.deepEqual(
        crashed.runs.map((run) => run.status),
        ["running"],
      );
      const limitError = crashed.turnItems.find((item) => item.type === "error");
      assert.equal(limitError?.type === "error" ? limitError.failure.class : null, "usage_limit");
      assert.equal(
        (yield* Ref.get(providers)).find(
          (member) => member.instanceId === crashed.runs[0]?.providerInstanceId,
        )?.limitedUntil,
        resetAt,
      );
      // Startup recovery settles the run before any scheduled sweep can see it.
      assert.deepEqual(
        restarted.runs.map((run) => run.status),
        ["cancelled"],
      );
      assert.deepEqual(
        restarted.attempts.map((attempt) => attempt.status),
        ["cancelled"],
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("retries a pooled restart after its catalog becomes available", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pool-restart-" });
      const snapshotPath = path.join(tempDir, "restart.sqlite");
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(tempDir, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      const restartDatabase = SqlitePersistence.layerFromPath(snapshotPath).pipe(
        Layer.provide(NodeServices.layer),
      );
      const cwd = yield* checkpointWorkspace("pool-restart");
      const threadId = ThreadId.make("thread:pool-restart");
      const hold = yield* Deferred.make<void>();
      const state = yield* Ref.make<PoolAdapterState>({
        failNextStart: null,
        holdTurn: hold,
        started: [],
      });
      const members = [
        makeProvider(first, "Claude", "claude:home:first"),
        makeProvider(second, "Work", "claude:home:second"),
      ];
      const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>(members);
      const runtime = (name: string, recoverOnStartup = false) =>
        ProviderReplayHarness.layerWithRegistry(
          { name },
          makeRegistry({ first: "claude:home:first", second: "claude:home:second" }, state),
          {
            databaseLayer: recoverOnStartup ? restartDatabase : databaseLayer,
            settings,
            poolCatalog: recoverOnStartup
              ? Layer.succeed(ProviderPoolCatalog, {
                  getPublishedProviders: Ref.getAndSet(providers, members).pipe(
                    Effect.map((current) =>
                      withProviderPools({ providers: current, providerPools: poolSettings }),
                    ),
                  ),
                  markLimited: () => Effect.void,
                  recheck: () => Effect.void,
                })
              : makeCatalog(providers),
            continueThreadsAfterServerUpdate: true,
            recoverOnStartup,
          },
        );
      const original = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* createThread(threadId, cwd, first);
        const running = yield* awaitProviderTurnRunning(threadId);
        yield* sendMessage(threadId, "work", first);
        yield* Fiber.join(running);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`VACUUM INTO ${snapshotPath}`;
        return (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      }).pipe(Effect.provide(Layer.merge(runtime("pool-restart-before"), databaseLayer)));
      yield* Ref.set(
        providers,
        members.map((member) => ({ ...member, installed: false })),
      );
      yield* Ref.update(state, (current) => ({ ...current, holdTurn: null }));
      const result = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const effectId = `effect:restart-continuation:${original.id}`;
        yield* outbox.awaitSettled(effectId);
        return {
          projection: yield* orchestrator.getThreadProjection(threadId),
          effect: yield* outbox.get(effectId),
        };
      }).pipe(
        Effect.provide(
          runtime("pool-restart-after", true).pipe(
            Layer.provideMerge(EffectOutbox.layer.pipe(Layer.provide(restartDatabase))),
          ),
        ),
      );
      assert.equal(Option.getOrThrow(result.effect).status, "succeeded");
      assert.equal(result.projection.runs.length, 2);
      assert.equal(result.projection.runs[1]?.restartContinuationOfRunId, original.id);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["crash", "shutdown"] as const)(
  "continues six Claude and Codex threads after $0 before draining their queues",
  (trigger) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-six-restart-" });
        const snapshotPath = path.join(dir, "restart.sqlite");
        const database = SqlitePersistence.layerFromPath(path.join(dir, "before.sqlite")).pipe(
          Layer.provide(NodeServices.layer),
        );
        const restartDatabase = SqlitePersistence.layerFromPath(snapshotPath).pipe(
          Layer.provide(NodeServices.layer),
        );
        const cwd = yield* checkpointWorkspace("six-restart");
        const hold = yield* Deferred.make<void>();
        const state = yield* Ref.make<PoolAdapterState>({
          failNextStart: null,
          holdTurn: hold,
          started: [],
        });
        const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider(first, "Claude", "claude:first"),
          makeProvider(second, "Work", "claude:second"),
        ]);
        const idleId = ThreadId.make("thread:six-restart:idle");
        const ids = Array.from({ length: 6 }, (_, i) => ThreadId.make(`thread:six-restart:${i}`));
        const runtime = (recoverOnStartup: boolean) =>
          ProviderReplayHarness.layerWithRegistry(
            { name: "six-restart" },
            makeRegistry({ first: "claude:first", second: "claude:second" }, state, true),
            {
              databaseLayer: recoverOnStartup ? restartDatabase : database,
              settings,
              poolCatalog: makeCatalog(providers),
              continueThreadsAfterServerUpdate: true,
              recoverOnStartup,
              runEffectWorker: recoverOnStartup || trigger === "crash",
            },
          );
        const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer, EffectOutbox.layer);
        const recoveryLayer = ProviderRuntimeRecovery.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              stores,
              EventSink.layer.pipe(Layer.provide(stores)),
              IdAllocator.layer,
              ServerSettings.layerTest({ ...settings, continueThreadsAfterServerUpdate: true }),
            ),
          ),
          Layer.provide(database),
        );
        yield* Effect.gen(function* () {
          const daemon =
            trigger === "shutdown"
              ? yield* EffectWorker.runDaemon.pipe(Effect.forkScoped)
              : undefined;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* createThread(idleId, cwd, first);
          for (const [index, id] of ids.entries()) {
            const member = index % 2 === 0 ? first : ProviderInstanceId.make("codex");
            yield* createThread(id, cwd, member);
            const running = yield* awaitProviderTurnRunning(id);
            yield* sendMessage(id, "original", member);
            yield* Fiber.join(running);
          }
          for (const text of ["queued-one", "queued-two"])
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              messageId: MessageId.make(text),
              threadId: ids[0]!,
              text,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "queue_after_active" },
            });
          const sink = yield* EventSink.EventSinkV2;
          for (const [index, id] of ids.entries()) {
            const projection = yield* orchestrator.getThreadProjection(id);
            const run = projection.runs[0]!;
            const item = projection.turnItems[0]!;
            const occurredAt = yield* DateTime.now;
            if (index % 3 === 0)
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`tool:${id}`),
                    type: "turn-item.updated",
                    threadId: id,
                    runId: run.id,
                    occurredAt,
                    payload: {
                      ...item,
                      providerThreadId: run.providerThreadId,
                      id: TurnItemId.make(`tool:${id}`),
                      type: "dynamic_tool",
                      toolName: "test-tool",
                      input: {},
                      status: "running",
                      completedAt: null,
                    },
                  },
                ],
              });
            if (index % 3 === 1)
              yield* sink.write({
                events: [
                  {
                    id: EventId.make(`stream:${id}`),
                    type: "message.updated",
                    threadId: id,
                    runId: run.id,
                    occurredAt,
                    payload: {
                      ...projection.messages[0]!,
                      id: MessageId.make(`stream:${id}`),
                      role: "assistant",
                      text: "Partial answer",
                      streaming: true,
                    },
                  },
                ],
              });
          }
          if (daemon !== undefined) {
            yield* Fiber.interrupt(daemon);
            const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use((recovery) =>
              recovery.prepareForShutdown.pipe(
                Effect.andThen(sessions.shutdown),
                Effect.andThen(recovery.reconcile("shutdown")),
              ),
            ).pipe(Effect.provide(recoveryLayer));
          }
          const sql = yield* SqlClient.SqlClient;
          const pending = yield* sql<{
            readonly effect_type: string;
            readonly status: string;
            readonly effect_id: string;
          }>`SELECT effect_type, status, effect_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'provider-runtime.continue'`;
          if (trigger === "shutdown") assert.lengthOf(pending, 6);
          yield* sql`VACUUM INTO ${snapshotPath}`;
        }).pipe(Effect.provide(Layer.merge(runtime(false), database)));
        yield* Ref.update(state, (current) => ({ ...current, started: [], holdTurn: null }));
        const restored = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          for (const id of ids)
            yield* sink.stream({ threadId: id, afterSequence: 0 }).pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.status === "completed" &&
                  stored.event.payload.restartContinuationOfRunId !== undefined,
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          yield* sink.stream({ threadId: ids[0]!, afterSequence: 0 }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.status === "completed" &&
                stored.event.payload.userMessageId === "queued-two",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          assert.isEmpty((yield* orchestrator.getThreadProjection(idleId)).runs);
          return yield* Effect.forEach(ids, (id) => orchestrator.getThreadProjection(id));
        }).pipe(Effect.provide(runtime(true)));
        for (const projection of restored) {
          assert.equal(
            projection.runs.filter((run) => run.restartContinuationOfRunId !== undefined).length,
            1,
          );
          assert.isFalse(projection.runs.some((run) => run.status === "queued"));
        }
        const started = (yield* Ref.get(state)).started;
        assert.equal(started.length, 8);
        const prompts = started
          .filter((entry) => entry.threadId === ids[0])
          .map((entry) => entry.prompt);
        // Upstream's continuation prompt goes on to warn about half-finished commands.
        assert.isTrue(prompts[0]?.startsWith("Continue where you left off."));
        assert.deepEqual(prompts.slice(1), ["queued-one", "queued-two"]);
        assert.deepEqual(
          new Set(
            started.map((entry) =>
              entry.instanceId.startsWith("claudeAgent") ? "claudeAgent" : entry.instanceId,
            ),
          ),
          new Set(["claudeAgent", "codex"]),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const codex = ProviderInstanceId.make("codex");
const astra = astraSelection(codex);
const astraProviderAt = (now: number): ServerProvider => ({
  ...makeProvider(codex, "Codex", "codex:test"),
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  usageLimits: codexRateLimitsToLimits({
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    snapshot: {
      limitId: "codex",
      planType: "pro",
      primary: {
        usedPercent: 28,
        windowDurationMins: 300,
        resetsAt: Math.floor((now + minutes(125)) / 1000),
      },
      secondary: {
        usedPercent: 47,
        windowDurationMins: 10080,
        resetsAt: Math.floor((now + minutes(4320)) / 1000),
      },
    },
  }),
  driver: ProviderDriverKind.make("codex"),
  models: [
    {
      slug: "gpt-6.3-astra",
      name: "Astra",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [{ id: "high", label: "High" }],
          },
        ],
      },
    },
  ],
});

it.live(
  "keeps the same Astra recovery command retryable until a fresh reading and delivers once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:astra-reset");
        const cwd = yield* checkpointWorkspace("astra-reset");
        const time = makeAdvancingClock(yield* Clock.Clock);
        const now = yield* Clock.currentTimeMillis;
        const state = yield* Ref.make<PoolAdapterState>({
          failNextStart: DateTime.formatIso(DateTime.makeUnsafe(now + minutes(10))),
          holdTurn: null,
          started: [],
        });
        const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([astraProviderAt(now)]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* createThread(threadId, cwd, codex);
          const failed = yield* awaitRunStatus(threadId, "failed");
          yield* sendMessage(threadId, "limited");
          yield* Fiber.join(failed);
          yield* worker.drain();
          const shell = (yield* orchestrator.getThreadShell(threadId))!;
          yield* orchestrator.dispatch(limitRecoveryCommand(shell, true, now)!);
          yield* time.advance(minutes(11));
          const command = () =>
            Effect.gen(function* () {
              const armed = (yield* orchestrator.getThreadShell(threadId))!;
              return limitRecoveryCommand(armed, true, yield* Clock.currentTimeMillis)!;
            });
          const resume = yield* command();
          const refusal = yield* orchestrator.dispatch(resume).pipe(Effect.flip);
          assert.include(String(refusal.cause), "quota");
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
          assert.deepEqual(yield* command(), resume);
          yield* Ref.set(providers, [astraProviderAt(yield* Clock.currentTimeMillis)]);
          const completed = yield* awaitRunStatus(threadId, "completed");
          yield* orchestrator.dispatch(resume);
          yield* Fiber.join(completed);
          yield* worker.drain();
          yield* orchestrator.dispatch(resume);
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).runs.map((r) => r.status),
            ["failed", "completed"],
          );
          assert.lengthOf((yield* Ref.get(state)).started, 2);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "astra-reset" },
              makeRegistry({ first: "claude:first", second: "claude:second" }, state, true),
              {
                settings: { ...settings, providerPools: {} },
                poolCatalog: makeCatalog(providers, {}),
              },
            ).pipe(Layer.provide(Layer.succeed(AstraPolicy, astra))),
          ),
          Effect.provideService(Clock.Clock, time.clock),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "routes a saved thread, queued schedule and delegated child once under the deployment policy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-astra-" });
        const cwd = yield* checkpointWorkspace("astra-policy");
        const threadId = ThreadId.make("thread:astra-policy");
        const hold = yield* Deferred.make<void>();
        const state = yield* Ref.make<PoolAdapterState>({
          failNextStart: null,
          holdTurn: null,
          started: [],
        });
        const astraProvider = astraProviderAt(yield* Clock.currentTimeMillis);
        const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider(first, "Claude", "claude:first"),
          astraProvider,
        ]);
        const runtime = (policy?: ModelSelection) =>
          ProviderReplayHarness.layerWithRegistry(
            { name: "astra-policy" },
            makeRegistry({ first: "claude:first", second: "claude:second" }, state, true),
            {
              settings: { ...settings, providerPools: {} },
              poolCatalog: makeCatalog(providers, {}),
              databaseLayer: SqlitePersistence.layerFromPath(path.join(dir, "state.sqlite")).pipe(
                Layer.provide(NodeServices.layer),
              ),
            },
          ).pipe(Layer.provide(Layer.succeed(AstraPolicy, policy)));
        const history = ["first Claude turn", "second Claude turn", "third Claude turn"];
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* createThread(threadId, cwd, first);
          for (const prompt of history) {
            const completed = yield* awaitRunStatus(threadId, "completed");
            yield* sendMessage(threadId, prompt);
            yield* Fiber.join(completed);
            yield* worker.drain();
          }
        }).pipe(Effect.provide(runtime()));
        yield* Ref.update(state, (current) => ({ ...current, holdTurn: hold, started: [] }));
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).thread.providerInstanceId,
            first,
          );
          const running = yield* awaitProviderTurnRunning(threadId);
          yield* sendMessage(threadId, "resume");
          yield* Fiber.join(running);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const parent = projection.runs.at(-1)!;
          const handoff = projection.contextHandoffs.find((item) => item.targetRunId === parent.id);
          assert.deepEqual(
            handoff?.history?.messages.map((message) => message.text),
            history,
          );
          yield* Ref.update(state, (current) => ({ ...current, holdTurn: null }));
          const command = {
            type: "message.dispatch" as const,
            threadId,
            commandId: CommandId.make("schedule"),
            messageId: MessageId.make("scheduled-message"),
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:test"),
            createdBy: "user" as const,
            creationSource: "web" as const,
            text: "scheduled",
            attachments: [],
            dispatchMode: { type: "queue_after_active" as const },
          };
          yield* orchestrator.dispatch(command);
          yield* orchestrator.dispatch(command);
          // A child settling after its parent legitimately wakes it with another turn.
          const childCompleted = yield* awaitEvent(
            threadId,
            (event) => event.type === "subagent.updated" && event.payload.status === "completed",
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: threadId,
            parentRunId: parent.id,
            parentNodeId: parent.rootNodeId!,
            task: "child",
            modelSelection: {
              instanceId: poolId,
              model,
              options: [{ id: "fastMode", value: true }],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            completionWake: "settled_only",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* Fiber.join(childCompleted);
          const scheduled = yield* awaitEvent(
            threadId,
            (event) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === command.messageId &&
              event.payload.status === "completed",
          );
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(scheduled);
          yield* worker.drain();
          const started = (yield* Ref.get(state)).started;
          assert.lengthOf(started, 3);
          for (const turn of started) assert.deepEqual(turn.selection, astra);
          assert.equal(
            started.find((turn) => turn.threadId !== threadId)?.mode,
            "approval-required",
          );
          assert.deepEqual(
            started
              .filter((turn) => turn.threadId === threadId)
              .map((turn) => turn.prompt.split("\n").at(-1)),
            ["resume", "scheduled"],
          );
          yield* Ref.set(providers, [
            { ...astraProvider, limitedUntil: "2099-01-01T00:00:00.000Z" },
          ]);
          yield* sendMessage(threadId, "blocked", first);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 3);
          const blocked = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(blocked.runs.at(-1)?.status, "queued");
          assert.isTrue(blocked.runs.at(-1)?.queueHeld);
          assert.isTrue(
            blocked.turnItems.some(
              (item) => item.type === "system_notice" && item.message.includes("quota"),
            ),
          );
        }).pipe(Effect.provide(runtime(astra)));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "keeps the native import and holds sends and steers until the pinned quota is readable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:astra-import");
        const cwd = yield* checkpointWorkspace("astra-import");
        const hold = yield* Deferred.make<void>();
        const state = yield* Ref.make<PoolAdapterState>({
          failNextStart: null,
          holdTurn: hold,
          started: [],
        });
        const ready = astraProviderAt(yield* Clock.currentTimeMillis);
        const unknown = { ...ready, usageLimits: undefined };
        const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([unknown]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const ref = { driver, nativeId: "native-claude", strength: "strong" } as const;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("astra-import"),
            threadId,
            projectId,
            title: "Native import",
            modelSelection: { instanceId: first, model },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
            importedNativeThread: { ref },
          });
          const imported = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(imported.thread.providerInstanceId, first);
          const native = imported.providerThreads[0]!;
          assert.equal(native.driver, driver);
          assert.equal(native.providerInstanceId, first);
          assert.deepEqual(native.nativeThreadRef, ref);
          assert.equal(
            native.id,
            IdAllocator.derive.providerThread({
              driver,
              providerInstanceId: first,
              nativeThreadId: ref.nativeId,
            }),
          );
          yield* sendMessage(threadId, "first message");
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          assert.isTrue(queued.queueHeld);
          assert.equal(queued.status, "queued");
          for (const type of ["queue.resume", "queued-run.start"] as const) {
            const refused = yield* orchestrator
              .dispatch({
                type,
                commandId: CommandId.make(type),
                threadId,
                runId: queued.id,
              })
              .pipe(Effect.flip);
            assert.include(String(refused.cause), "quota");
          }
          assert.isEmpty((yield* Ref.get(state)).started);
          yield* Ref.set(providers, [ready]);
          const running = yield* awaitProviderTurnRunning(threadId);
          yield* orchestrator.dispatch({
            type: "queued-run.start",
            commandId: CommandId.make("admit"),
            threadId,
            runId: queued.id,
          });
          yield* Fiber.join(running);
          yield* Ref.set(providers, [unknown]);
          const messageId = MessageId.make("astra-steer");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("astra-steer"),
            threadId,
            messageId,
            createdBy: "user",
            creationSource: "web",
            text: "follow up",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: queued.id },
          });
          yield* worker.drain();
          const steered = yield* orchestrator.getThreadProjection(threadId);
          const followUp = steered.runs.find((run) => run.userMessageId === messageId);
          assert.equal(followUp?.status, "queued");
          assert.isTrue(followUp?.queueHeld);
          const completed = yield* awaitRunStatus(threadId, "completed", 1);
          yield* Deferred.succeed(hold, undefined);
          yield* Fiber.join(completed);
          yield* worker.drain();
          assert.lengthOf((yield* Ref.get(state)).started, 1);
          yield* Ref.set(providers, [ready]);
          const delivered = yield* awaitRunStatus(threadId, "completed", 2);
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume"),
            threadId,
          });
          yield* Fiber.join(delivered);
          yield* worker.drain();
          const started = (yield* Ref.get(state)).started;
          assert.deepEqual(
            started.map((turn) => turn.prompt),
            ["first message", "follow up"],
          );
          for (const turn of started) assert.deepEqual(turn.selection, astra);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "astra-import" },
              makeRegistry({ first: "claude:first", second: "claude:second" }, state, true),
              {
                settings: {
                  ...settings,
                  providerPools: {},
                  projectSettingsOverrides: {
                    [projectId]: { providerInstances: { [first]: { enabled: false } } },
                  },
                },
                poolCatalog: makeCatalog(providers, {}),
              },
            ).pipe(Layer.provide(Layer.succeed(AstraPolicy, astra))),
          ),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("uses High and Standard on the wire and rejects an unverified Astra catalog", () =>
  Effect.gen(function* () {
    const astraProvider = astraProviderAt(0);
    const params = yield* buildCodexTurnStartParams({
      hasT3Mcp: true,
      nativeSubagents: false,
      nativeThreadId: "native-astra",
      codexInput: [{ type: "text", text: "test" }],
      runtimePolicy: { runtimeMode: "approval-required", interactionMode: "plan", cwd: null },
      modelSelection: astra,
    });
    const instructions = params.additionalContext?.t3_code_orchestration_01?.value;
    assert.include(instructions, "delegate_task");
    assert.notInclude(instructions, "spawn_agent");
    assert.equal(params.model, "gpt-6.3-astra");
    assert.equal(params.effort, "high");
    assert.equal(params.serviceTier, "default");
    assert.equal(params.approvalsReviewer, "user");
    assert.deepEqual(params.collaborationMode, {
      mode: "plan",
      settings: { model: "gpt-6.3-astra", reasoning_effort: "high" },
    });
    assert.isUndefined(astraRefusal(astra, [astraProvider], 0));
    const usage = astraProvider.usageLimits!;
    const primary = usage.windows.find((window) => window.id === "primary")!;
    const weekly = usage.windows.find((window) => window.id === "secondary")!;
    for (const usageLimits of [
      undefined,
      { ...usage, unavailable: { reason: "probeFailed" as const } },
      { ...usage, unavailable: { reason: "unsupported" as const } },
      { ...usage, needsUsageAccess: true as const },
      { ...usage, zeroSpendCap: true },
      { ...usage, windows: [] },
      { ...usage, checkedAt: "invalid" },
      { ...usage, checkedAt: DateTime.formatIso(DateTime.makeUnsafe(-minutes(6))) },
      { ...usage, checkedAt: DateTime.formatIso(DateTime.makeUnsafe(minutes(1))) },
      { ...usage, windows: [weekly] },
      { ...usage, windows: [{ ...primary, modelIds: ["another-model"] }] },
      { ...usage, windows: [{ ...primary, usedPercent: Number.NaN }] },
      { ...usage, windows: [{ ...primary, resetsAt: undefined }] },
      { ...usage, windows: [{ ...primary, resetsAt: usage.checkedAt }] },
      { ...usage, windows: [primary, { ...weekly, usedPercent: 100 }] },
    ]) {
      assert.include(astraRefusal(astra, [{ ...astraProvider, usageLimits }], 0), "quota");
    }
    for (const blocked of [
      { ...astraProvider, driver },
      { ...astraProvider, modelsRetained: true as const },
      { ...astraProvider, models: [{ ...astraProvider.models[0]!, isCustom: true }] },
      { ...astraProvider, models: [{ ...astraProvider.models[0]!, capabilities: null }] },
      { ...astraProvider, auth: { status: "unknown" as const } },
    ])
      assert.isString(astraRefusal(astra, [blocked], 0));
  }),
);
