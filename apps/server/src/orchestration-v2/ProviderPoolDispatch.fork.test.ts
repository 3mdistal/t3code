import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";

import { withProviderPools } from "../provider/providerPoolSnapshot.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderPoolCatalog } from "./ProviderPoolCatalog.ts";
import { makePoolRouting } from "./ProviderPoolDispatch.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const account = ProviderInstanceId.make("claudeAgent");
const triedAccount = ProviderInstanceId.make("claudeAgent_tried");
const poolId = ProviderInstanceId.make("pool_claudeAgent");
const providerPools = { [driver]: { enabled: true, memberInstanceIds: [account, triedAccount] } };

const working: ServerProvider = {
  instanceId: account,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-14T00:00:00.000Z",
  models: [{ slug: "claude", name: "Claude", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};
const broken: ServerProvider = { ...working, installed: false, status: "error" };
/** A pool needs two accounts; by default the other was tried already, so it is never checked. */
const tried: ServerProvider = { ...broken, instanceId: triedAccount };
const limited: ServerProvider = {
  ...working,
  instanceId: triedAccount,
  limitedUntil: "2026-12-14T01:00:00.000Z",
};

/** Routing over a broken account, whose check fixes it once the gate opens. */
const makeHarnessWith = Effect.fnUntraced(function* (other: ServerProvider) {
  const published = yield* Ref.make(broken);
  const checks = yield* Ref.make(0);
  const gate = yield* Deferred.make<void>();
  const routing = yield* makePoolRouting.pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          providerInstances: {
            [account]: { driver, enabled: true },
            [triedAccount]: { driver, enabled: true },
          },
          providerPools,
        }),
        Layer.succeed(ProviderPoolCatalog, {
          getPublishedProviders: Ref.get(published).pipe(
            Effect.map((provider) =>
              withProviderPools({ providers: [provider, other], providerPools }),
            ),
          ),
          markLimited: () => Effect.void,
          recheck: () =>
            Ref.update(checks, (count) => count + 1).pipe(
              Effect.andThen(Deferred.await(gate)),
              Effect.andThen(Ref.set(published, working)),
            ),
        }),
      ),
    ),
  );
  const routed = routing.resolveRouting({
    selection: { instanceId: poolId, model: "claude" },
    current: null,
    threadId: ThreadId.make("thread:recheck"),
    projectId: ProjectId.make("project:recheck"),
    excluded: new Set(other === tried ? [triedAccount] : []),
  });
  const route = routed.pipe(Effect.map((result) => result.type));
  return { published, checks, openGate: Deferred.succeed(gate, undefined), route, routed };
});
const makeHarness = makeHarnessWith(tried);

describe("makePoolRouting with no account free to start", () => {
  it.effect("shares one check between turns refused together", () =>
    Effect.gen(function* () {
      const { checks, openGate, route } = yield* makeHarness;
      const routes = yield* Effect.all([route, route], { concurrency: 2 }).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* openGate;
      assert.deepEqual(yield* Fiber.join(routes), ["routed", "routed"]);
      assert.equal(yield* Ref.get(checks), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("shares one check between turns that look for it in the same step", () =>
    Effect.gen(function* () {
      const { checks, openGate, route } = yield* makeHarness;
      // Both turns give way after every step, so neither finishes joining or starting first.
      const routes = yield* Effect.all([route, route], { concurrency: 2 }).pipe(
        Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
        Effect.forkChild,
      );
      // Enough steps for both to be waiting on the check before it ends.
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 500 }));
      yield* openGate;
      assert.deepEqual(yield* Fiber.join(routes), ["routed", "routed"]);
      assert.equal(yield* Ref.get(checks), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("checks a broken account when the others are out of usage", () =>
    Effect.gen(function* () {
      const { checks, openGate, routed } = yield* makeHarnessWith(limited);
      yield* TestClock.setTime(Date.parse("2026-12-14T00:00:00.000Z"));
      yield* openGate;
      const result = yield* routed;
      assert.equal(result.type === "routed" ? result.selection.instanceId : null, account);
      assert.equal(result.type === "routed" ? result.decision.type : null, "member");
      assert.equal(yield* Ref.get(checks), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("checks nothing when every account works and is only out of usage", () =>
    Effect.gen(function* () {
      const { checks, published, routed } = yield* makeHarnessWith(limited);
      yield* TestClock.setTime(Date.parse("2026-12-14T00:00:00.000Z"));
      yield* Ref.set(published, { ...limited, instanceId: account });
      const result = yield* routed;
      assert.equal(result.type === "routed" ? result.decision.type : null, "all_limited");
      assert.equal(yield* Ref.get(checks), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("stops waiting for a slow check after 30 seconds and lets it finish", () =>
    Effect.gen(function* () {
      const { checks, openGate, route } = yield* makeHarness;
      const refused = yield* route.pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* Fiber.join(refused), "no_eligible_member");

      // The next turn joins the check still running.
      const next = yield* route.pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* openGate;
      assert.equal(yield* Fiber.join(next), "routed");
      assert.equal(yield* Ref.get(checks), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("checks again when an account breaks right after it recovered", () =>
    Effect.gen(function* () {
      const { checks, openGate, published, route } = yield* makeHarness;
      yield* openGate;
      assert.equal(yield* route, "routed");
      yield* Ref.set(published, broken);
      assert.equal(yield* route, "routed");
      assert.equal(yield* Ref.get(checks), 2);
    }).pipe(Effect.scoped),
  );
});
