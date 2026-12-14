import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderFailure,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { withProviderPools } from "../provider/providerPoolSnapshot.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProviderPoolCatalog } from "./ProviderPoolCatalog.ts";
import * as ProviderPoolFailover from "./ProviderPoolFailover.ts";
import { limitCooldownUntilMs } from "./ProviderPoolRouting.ts";

const nowMs = Date.parse("2026-10-20T12:00:00.000Z");
const futureResetAt = "2026-10-20T12:10:00.000Z";
const pastResetAt = "2026-10-20T11:50:00.000Z";

const failure = (code: "rateLimitExceeded" | "usageLimitExceeded" | null, resetAt?: string) =>
  ({
    class: "usage_limit",
    message: "Provider limit reached",
    code,
    retryable: null,
    ...(resetAt === undefined ? {} : { resetAt }),
  }) satisfies OrchestrationV2ProviderFailure;

describe("limitCooldownUntilMs", () => {
  it.each(["rateLimitExceeded", "usageLimitExceeded"] as const)(
    "uses a future reset for %s",
    (code) => {
      assert.strictEqual(
        limitCooldownUntilMs(failure(code, futureResetAt), nowMs),
        Date.parse(futureResetAt),
      );
    },
  );

  it.each([pastResetAt, undefined])(
    "uses a one-minute cooldown for a rate-limit burst with reset %s",
    (resetAt) => {
      assert.strictEqual(
        limitCooldownUntilMs(failure("rateLimitExceeded", resetAt), nowMs),
        nowMs + 60_000,
      );
    },
  );

  it.each(["usageLimitExceeded", null] as const)(
    "uses the default cooldown for code %s without a future reset",
    (code) => {
      assert.strictEqual(limitCooldownUntilMs(failure(code), nowMs), nowMs + 15 * 60_000);
    },
  );
});

const driver = ProviderDriverKind.make("claudeAgent");
const limitedAccount = ProviderInstanceId.make("claudeAgent");
const siblingAccount = ProviderInstanceId.make("claudeAgent_work");
const providerPools = {
  [driver]: { enabled: true, memberInstanceIds: [limitedAccount, siblingAccount] },
};
const siblingResetAt = "2026-10-20T12:05:00.000Z";
const account = (instanceId: ProviderInstanceId, limitedUntil: string): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-20T11:00:00.000Z",
  models: [{ slug: "claude", name: "Claude", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  limitedUntil,
});
const pooled = withProviderPools({
  providers: [account(limitedAccount, futureResetAt), account(siblingAccount, siblingResetAt)],
  providerPools,
});

describe("onUsageLimit", () => {
  it.effect.each([
    {
      name: "waits for the pool's earliest reset",
      afterFailover: Effect.succeed(pooled),
      resetAt: siblingResetAt,
    },
    {
      name: "keeps the failure's own reset when the pool is gone after the failover",
      afterFailover: Effect.succeed([account(limitedAccount, futureResetAt)]),
      resetAt: futureResetAt,
    },
    {
      name: "keeps the failure's own reset when the pool can't be read after the failover",
      afterFailover: Effect.die("registry closed"),
      resetAt: futureResetAt,
    },
  ])("$name", ({ afterFailover, resetAt }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const published = yield* Ref.make<Effect.Effect<ReadonlyArray<ServerProvider>>>(
        Effect.succeed(pooled),
      );
      const resolution = yield* Effect.gen(function* () {
        const hook = yield* ProviderPoolFailover.ProviderUsageLimitHook;
        return yield* hook.onUsageLimit({
          threadId: ThreadId.make("thread:limited"),
          runId: RunId.make("run:limited"),
          attemptId: RunAttemptId.make("attempt:limited"),
          providerInstanceId: limitedAccount,
          failure: failure("usageLimitExceeded", futureResetAt),
        });
      }).pipe(
        Effect.provide(
          ProviderPoolFailover.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({
                  providerInstances: {
                    [limitedAccount]: { driver, enabled: true },
                    [siblingAccount]: { driver, enabled: true },
                  },
                  providerPools,
                }),
                Layer.succeed(ProviderPoolCatalog, {
                  getPublishedProviders: Effect.flatten(Ref.get(published)),
                  markLimited: () => Effect.void,
                  recheck: () => Effect.void,
                }),
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: () =>
                    Ref.set(published, afterFailover).pipe(Effect.as({ sequence: 1 } as never)),
                }),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: { projectId: ProjectId.make("project:limited") },
                      runs: [],
                    } as never),
                }),
              ),
            ),
          ),
        ),
      );
      assert.deepEqual(resolution, { type: "finalize", resetAt });
    }),
  );
});
