import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import { forkSyncEvidence } from "@t3tools/provider-core/server/usageLimits";
import { astraLaunch } from "../../../../scripts/fork/syncAstra.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { astraSelection, astraUsageReadable } from "./AstraPolicy.ts";
import { codexRateLimitsToUpdate } from "./codexUsageLimits.ts";
import { applyCodexModelCatalog } from "./codexModelCatalog.ts";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import { readProviderStatusCache, writeProviderStatusCache } from "./providerStatusCache.ts";
import {
  type CodexAppServerProviderSnapshot,
  checkCodexProviderStatus,
  makePendingCodexProvider,
  mapCodexModelCapabilities,
} from "./CodexProvider.ts";

const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});

// fork: control the two catalog reads independently of the models cache timestamp. See FORK.md.
function makeFakeCodexAppServers(responses: Record<string, unknown>) {
  const startupWork = {
    holdRelist: false,
    firstList: Deferred.makeUnsafe<void>(),
    releaseList: Deferred.makeUnsafe<void>(),
    relist: Deferred.makeUnsafe<void>(),
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const stop = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      if (command._tag === "StandardCommand" && command.command === "pgrep") yield* stop;
      let lists = 0;
      const respond = (id: unknown, result: unknown) =>
        Queue.offer(output, new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_001),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => stop,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => {
              const frame = JSON.parse(line) as { readonly id?: number; readonly method: string };
              if (frame.id === undefined) return Effect.void;
              if (frame.method !== "model/list") return respond(frame.id, responses[frame.method]);
              const relist = ++lists > 1;
              return Deferred.succeed(
                relist ? startupWork.relist : startupWork.firstList,
                undefined,
              ).pipe(
                Effect.andThen(relist ? Effect.void : Deferred.await(startupWork.releaseList)),
                Effect.andThen(
                  relist && startupWork.holdRelist
                    ? Effect.void
                    : respond(frame.id, responses[frame.method]),
                ),
              );
            },
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, startupWork };
}

it.effect(
  "only an original direct Codex probe with a known policy can attest included usage for fork sync",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      yield* fs.writeFileString(path.join(home, "auth.json"), "fixture");
      const pin = astraSelection(ProviderInstanceId.make("codex"));
      const primary = { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1_800_000_000 };
      const rateLimits = { planType: "promax", primary };
      const read = {
        accountId: "personal",
        ordinaryUsageAllowed: true,
        rateLimits,
        rateLimitResetCredits: { availableCount: 1 },
      };
      const model = {
        id: pin.model,
        model: pin.model,
        displayName: "Astra",
        description: "",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
        additionalSpeedTiers: ["fast"],
      } as const;
      const snapshot = {
        account: {
          requiresOpenaiAuth: true,
          account: { type: "chatgpt", planType: "promax", email: "fixture@example.invalid" },
        },
        directHome: home,
        catalogRefreshed: true,
        nativeUsage: true,
        rateLimits: read,
        version: "1.0.0",
        skills: [],
        models: [
          {
            slug: pin.model,
            name: "Astra",
            isCustom: false,
            capabilities: mapCodexModelCapabilities(model),
          },
        ],
      } satisfies CodexAppServerProviderSnapshot;
      const context = { home, pin, usageAccess: Effect.succeed(true) };
      const now = Date.parse("2026-12-01T10:00:00.000Z");
      yield* TestClock.setTime(now);
      using _now = vi.spyOn(Date, "now").mockReturnValue(now);
      const check = (
        overrides: Partial<CodexAppServerProviderSnapshot>,
        launch: typeof context | undefined,
        env: NodeJS.ProcessEnv = {},
      ) =>
        checkCodexProviderStatus(
          defaultCodexSettings,
          () => Effect.succeed({ ...snapshot, ...overrides }),
          env,
          undefined,
          launch,
        );
      const userdata = path.join(home, "userdata");
      yield* fs.makeDirectory(userdata);
      yield* fs.makeDirectory(path.join(home, "caches"));
      const filePath = path.join(home, "caches", "codex.json");
      const settings = path.join(userdata, "settings.json");
      yield* fs.writeFileString(
        settings,
        JSON.stringify({
          providerInstances: { codex: { driver: "codex", usageAccess: "allowed" } },
        }),
      );
      yield* fs.utimes(settings, 1, 1);
      const runtime = yield* makePersistedServerRuntimeState({
        config: { host: undefined, privateNetworkOnly: false, devUrl: undefined },
        port: 3773,
        managedPolicy: null,
      });
      yield* fs.writeFileString(
        path.join(userdata, "server-runtime.json"),
        JSON.stringify(runtime),
      );
      using db = new NodeSqlite.DatabaseSync(path.join(userdata, "statev2.sqlite"));
      db.exec(
        "CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT, default_thread_env_mode TEXT)",
      );
      db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL, NULL)").run(
        "project-1",
        home,
      );
      const responses = {
        initialize: {
          codexHome: home,
          platformFamily: "unix",
          platformOs: "linux",
          userAgent: "codex/1.0.0",
        },
        "account/read": snapshot.account,
        "config/read": { config: { model_provider: "openai" }, origins: {} },
        "account/rateLimits/read": read,
        "skills/list": { data: [] },
        "model/list": { data: [model] },
      };
      const layout = yield* resolveCodexHomeLayout({ ...defaultCodexSettings, homePath: home });
      const stamp = withInstanceIdentity({
        driverKind: ProviderDriverKind.make("codex"),
        instanceId: pin.instanceId,
        displayName: undefined,
        accentColor: undefined,
        continuationGroupKey: layout.continuationKey,
      });
      const env = { CODEX_HOME: home, T3CODE_HOME: home };
      const host = ProviderHost.ProviderHost.of({
        paths: {
          cwd: home,
          baseDir: home,
          stateDir: userdata,
          providerStatusCacheDir: path.dirname(filePath),
          attachmentsDir: path.join(userdata, "attachments"),
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(false),
        resolveAttachmentPath: () => null,
        credentials: () => Effect.die("unexpected credential access"),
        compatibility: () => Effect.undefined,
      });
      const probeCatalog = Effect.fn("test.probeCatalog")(function* (
        policy: typeof pin | null,
        mode: "fresh" | "stale" | "timeout",
      ) {
        yield* TestClock.setTime(now);
        const { spawner, startupWork } = makeFakeCodexAppServers(responses);
        startupWork.holdRelist = mode === "timeout";
        const cache = path.join(home, "models_cache.json");
        yield* fs.writeFileString(
          cache,
          JSON.stringify({ fetched_at: DateTime.formatIso(DateTime.makeUnsafe(now - 1)) }),
        );
        const fiber = yield* checkCodexProviderStatus(
          defaultCodexSettings,
          undefined,
          env,
          undefined,
          { ...context, pin: policy },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* Deferred.await(startupWork.firstList);
        yield* TestClock.adjust("1 millis");
        if (mode !== "stale") {
          yield* fs.writeFileString(
            cache,
            JSON.stringify({ fetched_at: DateTime.formatIso(yield* DateTime.now) }),
          );
        }
        yield* Deferred.succeed(startupWork.releaseList, undefined);
        if (mode === "stale") yield* TestClock.adjust("3 seconds");
        if (mode === "timeout") {
          yield* Deferred.await(startupWork.relist);
          yield* TestClock.adjust("20 seconds");
        }
        return yield* Fiber.join(fiber);
      });
      for (const mode of ["stale", "timeout"] as const) {
        const fallback = yield* probeCatalog(null, mode);
        assert.equal(fallback.status, "ready");
        assert.equal(fallback.models[0]?.slug, pin.model);
        assert.isUndefined(forkSyncEvidence(fallback.usageLimits), mode);
      }
      for (const policy of [pin, null]) {
        const status = yield* probeCatalog(policy, "fresh");
        const managed = yield* makeManagedServerProvider({
          resolveMaintenance: () => Effect.die("unexpected maintenance"),
          getSettings: Effect.succeed(defaultCodexSettings),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: (settings) => makePendingCodexProvider(settings).pipe(Effect.map(stamp)),
          checkProvider: Effect.succeed(stamp(applyCodexModelCatalog(status, undefined))),
          ...(policy ? { requireCurrentUsage: astraUsageReadable } : {}),
          refreshInterval: 0,
        }).pipe(Effect.provideService(ProviderHost.ProviderHost, host));
        const provider = Option.getOrThrow(yield* Stream.runHead(managed.streamChanges));
        yield* writeProviderStatusCache({ filePath, provider });
        const cached = JSON.parse(yield* fs.readFileString(filePath));
        assert.deepStrictEqual(cached.forkSync, forkSyncEvidence(status.usageLimits));
        assert.strictEqual(cached.forkSync?.pin, policy?.instanceId ?? null);
        assert.isFalse(JSON.stringify(provider).includes("forkSync"));
        const reloaded = yield* readProviderStatusCache(filePath);
        assert.isDefined(reloaded);
        assert.isUndefined(forkSyncEvidence(reloaded?.usageLimits));
        assert.isUndefined(forkSyncEvidence({ ...status.usageLimits }));
        assert.deepStrictEqual(astraLaunch("project-1", env), {
          args: [
            "project-1",
            "-",
            "--base-dir",
            home,
            "--provider",
            "codex",
            "--model",
            "gpt-6.3-astra",
            "--option",
            "reasoningEffort=high",
            "--option",
            "serviceTier=default",
          ],
        });
      }
      assert.isUndefined(forkSyncEvidence((yield* check({}, undefined)).usageLimits));
      for (const other of [
        { ...pin, model: "different" },
        { ...pin, options: [] },
      ]) {
        assert.isUndefined(
          forkSyncEvidence((yield* check({}, { ...context, pin: other })).usageLimits),
        );
      }
      assert.isUndefined(
        forkSyncEvidence(
          (yield* check(
            {},
            { ...context, pin: astraSelection(ProviderInstanceId.make("codex_collectors")) },
          )).usageLimits,
        ),
      );
      assert.isUndefined(
        forkSyncEvidence(
          (yield* check({}, { ...context, usageAccess: Effect.succeed(false) })).usageLimits,
        ),
      );
      assert.isUndefined(
        forkSyncEvidence(
          (yield* check({}, context, { OPENAI_BASE_URL: "https://example.invalid" })).usageLimits,
        ),
      );
      for (const change of [
        { directHome: "different" },
        { catalogRefreshed: undefined },
        { models: [] },
        { rateLimits: { rateLimits, accountId: "personal" } },
        { rateLimits: { ...read, ordinaryUsageAllowed: null } },
        { rateLimits: { ...read, ordinaryUsageAllowed: false } },
        { rateLimits: { ...read, accountId: null } },
        {
          rateLimits: {
            ...read,
            rateLimitsByLimitId: { codex: { ...rateLimits, spendControlReached: true } },
          },
        },
        {
          rateLimits: {
            ...read,
            rateLimitsByLimitId: {
              codex: rateLimits,
              extra: { ...rateLimits, normalModelSlug: pin.model },
            },
          },
        },
        ...[
          { planType: "business" },
          { spendControlReached: true },
          { credits: { hasCredits: true, unlimited: false } },
          { primary: { ...primary, usedPercent: -1 } },
          { primary: { ...primary, windowDurationMins: null } },
          { secondary: { ...primary, usedPercent: 100 } },
        ].map((bad) => ({ rateLimits: { ...read, rateLimits: { ...rateLimits, ...bad } } })),
      ]) {
        assert.isUndefined(forkSyncEvidence((yield* check(change, context)).usageLimits));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("ignores an unchanged allowance without a new limit signal", () => {
  const previous = { primary: { usedPercent: 42, windowDurationMins: 300 } };
  expect(codexRateLimitsToUpdate(previous, previous)).toBeUndefined();
});
