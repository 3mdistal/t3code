// fork: a turn the provider started on its own counts as a run of its thread; see FORK.md.
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import {
  assertLiveCaller,
  type Caller,
  readSelfStartedRun,
  readSelfStartedWake,
} from "./threadAccess.ts";

const threadId = ThreadId.make("thread:self-started");
const codex = ProviderInstanceId.make("codex");
const endedRunId = RunId.make("run:self-started-ended");
const wakeRunId = RunId.make("run:self-started-wake");
const userRunId = RunId.make("run:self-started-user");
const wakeMessageId = MessageId.make("message:self-started-wake");
const userMessageId = MessageId.make("message:self-started-user");

// The wake ClaudeAdapterV2 buffers while the CLI goes on with the session.
const bufferedWake = (id: MessageId = wakeMessageId) => ({
  id,
  createdBy: "agent",
  creationSource: "provider",
  notification: { source: { kind: "background_task" }, outcome: "updated", summary: "CI ended" },
});
const userMessage = { id: userMessageId, createdBy: "user", creationSource: "client" };

// A queued run already has its root node, pending until the run starts.
const run = (input: Partial<OrchestrationV2Run> & Pick<OrchestrationV2Run, "id">) =>
  ({
    threadId,
    ordinal: 2,
    status: "queued",
    providerInstanceId: codex,
    userMessageId: wakeMessageId,
    rootNodeId: NodeId.make(`node:${input.id}`),
    completedAt: null,
    ...input,
  }) as OrchestrationV2Run;

// The run that started the background command, which ended before Claude's own turn began.
const endedRun = run({
  id: endedRunId,
  ordinal: 1,
  status: "completed",
  userMessageId: MessageId.make("message:self-started-start"),
});
const wakeRun = run({ id: wakeRunId });

// A thread whose last run ended and whose next run is queued.
const queuedShell = (input: Partial<OrchestrationV2ThreadShell> = {}) => ({
  ...liveThreadShell(threadId, { activeRunId: null }),
  status: "queued" as const,
  ...input,
});

// Serves records as the projection store does: runs by id or status, messages by id. Each shell
// read takes the next of `shells`, and the last one stays.
const threadsWith = (records: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<{ readonly id: MessageId }>;
  readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
}) => {
  const reads: Array<ReadonlyArray<string>> = [];
  const shells = [...(records.shells ?? [])];
  const threads = {
    getThreadShell: (_threadId: ThreadId) =>
      Effect.succeed((shells.length > 1 ? shells.shift() : shells[0]) ?? null),
    getThreadRecords: (
      _threadId: ThreadId,
      kinds: ReadonlyArray<string>,
      filter: ProjectionRecordFilter = {},
    ) => {
      reads.push(kinds);
      return Effect.succeed({
        runs: records.runs.filter(
          (entry) =>
            (filter.runStatuses === undefined || filter.runStatuses.includes(entry.status)) &&
            (filter.runIds === undefined || filter.runIds.includes(entry.id)),
        ),
        messages: records.messages.filter(
          (entry) => filter.messageIds === undefined || filter.messageIds.includes(entry.id),
        ),
      } as unknown as OrchestrationV2ThreadProjection);
    },
  } as unknown as ThreadManagement.ThreadManagementService["Service"];
  return { threads, reads };
};

const scope = {
  environmentId: EnvironmentId.make("environment:self-started"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "self-started",
  thread: { threadId, providerSessionId: "session:self-started", providerInstanceId: codex },
  client: undefined,
} as unknown as McpInvocationScope;

const callerOf = (
  caller: OrchestrationV2ThreadShell,
  threads: ThreadManagement.ThreadManagementService["Service"],
) =>
  ({
    scope,
    threads,
    caller,
    limits: { runtimeMode: "full-access", interactionMode: "default" },
  }) as Caller;

describe("readSelfStartedWake", () => {
  it.effect("is the queued run that answers the provider's own turn", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({ runs: [endedRun, wakeRun], messages: [bufferedWake()] });
      assert.strictEqual(yield* readSelfStartedWake(threads, queuedShell(), codex), wakeRun);
    }),
  );

  it.effect("takes the first wake in queue order", () =>
    Effect.gen(function* () {
      const laterMessageId = MessageId.make("message:self-started-later");
      const later = run({
        id: RunId.make("run:self-started-later"),
        queuePosition: 2,
        userMessageId: laterMessageId,
      });
      const first = run({ id: wakeRunId, ordinal: 3, queuePosition: 1 });
      const { threads } = threadsWith({
        runs: [endedRun, later, first],
        messages: [bufferedWake(laterMessageId), bufferedWake()],
      });
      assert.strictEqual(yield* readSelfStartedWake(threads, queuedShell(), codex), first);
    }),
  );

  it.effect("passes over a queued message the user sent", () =>
    Effect.gen(function* () {
      const user = run({ id: userRunId, queuePosition: 1, userMessageId });
      const wake = run({ id: wakeRunId, ordinal: 3, queuePosition: 2 });
      const { threads } = threadsWith({
        runs: [endedRun, user, wake],
        messages: [userMessage, bufferedWake()],
      });
      assert.strictEqual(yield* readSelfStartedWake(threads, queuedShell(), codex), wake);
    }),
  );

  it.effect("is none for a queued message the user sent", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({
        runs: [endedRun, run({ id: userRunId, userMessageId })],
        messages: [userMessage],
      });
      assert.isUndefined(yield* readSelfStartedWake(threads, queuedShell(), codex));
    }),
  );

  it.effect("is none for a wake queued for another provider", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({
        runs: [
          endedRun,
          run({ id: wakeRunId, providerInstanceId: ProviderInstanceId.make("claude") }),
        ],
        messages: [bufferedWake()],
      });
      assert.isUndefined(yield* readSelfStartedWake(threads, queuedShell(), codex));
    }),
  );

  it.effect("is none once the wake's run was cancelled", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({
        runs: [endedRun, { ...wakeRun, status: "cancelled" }],
        messages: [bufferedWake()],
      });
      assert.isUndefined(yield* readSelfStartedWake(threads, queuedShell(), codex));
    }),
  );

  it.effect("reads nothing unless the thread's latest run is queued", () =>
    Effect.gen(function* () {
      const { threads, reads } = threadsWith({
        runs: [endedRun, wakeRun],
        messages: [bufferedWake()],
      });
      for (const shell of [
        queuedShell({ status: "completed" }),
        queuedShell({ status: "interrupted" }),
        queuedShell({ activeRunId: RunId.make("run:self-started-live") }),
        queuedShell({ archivedAt: queuedShell().createdAt }),
        queuedShell({ providerInstanceId: ProviderInstanceId.make("claude") }),
      ]) {
        assert.isUndefined(yield* readSelfStartedWake(threads, shell, codex));
      }
      assert.deepStrictEqual(reads, []);
    }),
  );
});

describe("readSelfStartedRun", () => {
  it.effect("is the wake while it waits", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({
        runs: [endedRun, wakeRun],
        messages: [bufferedWake()],
        shells: [queuedShell()],
      });
      assert.strictEqual(yield* readSelfStartedRun(threads, threadId, codex), wakeRun);
    }),
  );

  it.effect("is the wake once it started, even after the shell read it queued", () =>
    Effect.gen(function* () {
      const started = { ...wakeRun, status: "running" as const };
      const { threads } = threadsWith({
        runs: [endedRun, started],
        messages: [bufferedWake()],
        shells: [queuedShell(), queuedShell({ activeRunId: wakeRunId, status: "running" })],
      });
      assert.strictEqual(yield* readSelfStartedRun(threads, threadId, codex), started);
    }),
  );

  it.effect("is none for another provider's active run", () =>
    Effect.gen(function* () {
      const other = run({
        id: RunId.make("run:self-started-other"),
        status: "running",
        providerInstanceId: ProviderInstanceId.make("claude"),
      });
      const { threads } = threadsWith({
        runs: [endedRun, other],
        messages: [],
        shells: [queuedShell({ activeRunId: other.id, status: "running" })],
      });
      assert.isUndefined(yield* readSelfStartedRun(threads, threadId, codex));
    }),
  );
});

describe("assertLiveCaller", () => {
  it.effect("lets a live run act without reading its records", () =>
    Effect.gen(function* () {
      const { threads, reads } = threadsWith({ runs: [], messages: [] });
      yield* assertLiveCaller(callerOf(liveThreadShell(threadId), threads));
      assert.deepStrictEqual(reads, []);
    }),
  );

  it.effect("lets the provider act in a turn it started on its own", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({ runs: [endedRun, wakeRun], messages: [bufferedWake()] });
      yield* assertLiveCaller(callerOf(queuedShell(), threads));
    }),
  );

  it.effect("still refuses a caller whose run ended", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({ runs: [], messages: [] });
      const failure = yield* assertLiveCaller(
        callerOf(queuedShell({ status: "completed" }), threads),
      ).pipe(Effect.flip);
      assert.strictEqual(failure.code, "parent_not_active");
    }),
  );

  it.effect("still refuses a caller whose only queued run answers the user", () =>
    Effect.gen(function* () {
      const { threads } = threadsWith({
        runs: [endedRun, run({ id: userRunId, userMessageId })],
        messages: [userMessage],
      });
      const failure = yield* assertLiveCaller(callerOf(queuedShell(), threads)).pipe(Effect.flip);
      assert.strictEqual(failure.code, "parent_not_active");
    }),
  );
});
