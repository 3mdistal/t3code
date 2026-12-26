// fork: exercise cache writes with a real registry and one controlled Codex instance. See FORK.md.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { markForkSyncUsage } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { resolveProviderStatusCachePath } from "./providerStatusCache.ts";

const buildRegistryOverSnapshot = Effect.fn("buildRegistryOverSnapshot")(function* (
  snapshot: Ref.Ref<ServerProvider>,
  streamChanges: Stream.Stream<ServerProvider>,
) {
  const driver = ProviderDriverKind.make("codex");
  const instance = {
    instanceId: ProviderInstanceId.make("codex"),
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider: driver, packageName: null }),
        ),
      getSnapshot: Ref.get(snapshot),
      refresh: Ref.get(snapshot),
      streamChanges,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;
  const layerInstanceRegistry = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === instance.instanceId ? instance : undefined),
    listInstances: Effect.succeed([instance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });
  const unused = () => Effect.die("Unexpected provider mutation");
  return yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(
        Layer.succeed(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, {
          reconcile: unused,
          reloadSecrets: unused,
          rebuild: unused,
          applySecret: unused,
        }),
      ),
      Layer.provide(layerInstanceRegistry),
      Layer.provide(ModelManifest.layerTest),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(ProviderLatestVersions.layer),
      Layer.provide(Layer.succeed(HostProcess.Environment, { SHELL: "/usr/bin/true" })),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-fork-sync-registry-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
});

it.effect("persists revoked fork evidence even when the displayed quota is unchanged", () =>
  Effect.gen(function* () {
    const base = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-06-10T00:00:00.000Z",
      version: "1.0.0",
      models: [],
      slashCommands: [],
      skills: [],
    } as const satisfies ServerProvider;
    const usageLimits = { checkedAt: base.checkedAt, windows: [] };
    markForkSyncUsage(usageLimits, "fixture", null);
    const snapshot = yield* Ref.make<ServerProvider>(base);
    const changes = yield* PubSub.unbounded<ServerProvider>();
    const services = yield* buildRegistryOverSnapshot(snapshot, Stream.fromPubSub(changes));
    yield* Effect.gen(function* () {
      const registry = yield* ProviderRegistry.ProviderRegistry;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* resolveProviderStatusCachePath({
        cacheDir: config.providerStatusCacheDir,
        instanceId: base.instanceId,
      });
      yield* Ref.set(snapshot, { ...base, usageLimits });
      yield* registry.refreshInstance(base.instanceId);
      assert.isDefined(JSON.parse(yield* fs.readFileString(filePath)).forkSync);
      yield* Ref.set(snapshot, { ...base, usageLimits: { ...usageLimits } });
      yield* registry.refreshInstance(base.instanceId);
      assert.isUndefined(JSON.parse(yield* fs.readFileString(filePath)).forkSync);

      // A queued snapshot can reach the registry after a direct usage refresh.
      const older = { ...usageLimits, checkedAt: "2026-05-31T23:59:59.000Z" };
      markForkSyncUsage(older, "older", null);
      const stale = { ...base, checkedAt: older.checkedAt, usageLimits: older };
      const persisted = yield* registry.streamChanges.pipe(
        Stream.filter((providers) =>
          providers.some((provider) => provider.checkedAt === stale.checkedAt),
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* PubSub.publish(changes, stale);
      yield* Fiber.join(persisted);
      assert.isUndefined(JSON.parse(yield* fs.readFileString(filePath)).forkSync);
    }).pipe(Effect.provide(services));
  }),
);
