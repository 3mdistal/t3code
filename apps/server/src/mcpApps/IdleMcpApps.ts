// fork: see FORK.md, "App views open in idle threads".
import {
  ProviderSessionId,
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RcMap from "effect/RcMap";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ResourceLimits from "../resourceLimits/ResourceLimits.ts";

/** Long enough for the approval between an app's tool check and its call to reuse one process. */
const IDLE_TIME_TO_LIVE = "60 seconds";
const MAX_PROCESSES = 4;
/** A request that never answers would keep its process open. */
const REQUEST_TIMEOUT = "5 minutes";

class IdleThread extends Data.Class<{
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
}> {}

export interface IdleMcpApp {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly mcpApps: ProviderAdapter.ProviderAdapterV2McpApps;
}

/** Runs an app's requests for a thread whose provider has stopped. The default never starts one. */
export class IdleMcpApps extends Context.Reference<{
  readonly find: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  }) => Effect.Effect<IdleMcpApp | undefined>;
}>("t3/mcpApps/IdleMcpApps", { defaultValue: () => ({ find: () => Effect.undefined }) }) {}

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const runtimePolicies = yield* RuntimePolicy.RuntimePolicyV2;
  const limits = yield* ResourceLimits.ResourceLimits;
  const scope = yield* Effect.scope;

  const read = Effect.fn("IdleMcpApps.read")(function* (idle: IdleThread) {
    const { thread, providerThreads } = yield* threadManagement.getThreadRecords(idle.threadId, [
      "providerThreads",
    ]);
    const providerThread = providerThreads.find(({ id }) => id === idle.providerThreadId);
    if (providerThread === undefined) return undefined;
    const instanceId = providerThread.providerInstanceId;
    const metadata = yield* adapters.getMetadata?.(instanceId) ?? Effect.undefined;
    if (metadata?.enabled === false) return undefined;
    const adapter = yield* adapters.get(instanceId);
    return adapter.servesIdleMcpApps === true ? { thread, providerThread, adapter } : undefined;
  });

  const stop = (idle: IdleThread): Effect.Effect<void> => RcMap.invalidate(processes, idle);

  const processes = yield* RcMap.make({
    capacity: MAX_PROCESSES,
    idleTimeToLive: IDLE_TIME_TO_LIVE,
    lookup: Effect.fn("IdleMcpApps.start")(function* (idle: IdleThread) {
      const found = yield* read(idle);
      if (found === undefined) return undefined;
      const { thread, providerThread, adapter } = found;
      const instanceId = providerThread.providerInstanceId;
      // No turn runs, so the model only has to be one this instance's CLI starts with.
      const modelSelection: ModelSelection =
        thread.modelSelection.instanceId === instanceId
          ? thread.modelSelection
          : { instanceId, model: "default" };
      const runtimePolicy = yield* runtimePolicies.resolve({ thread, modelSelection });
      const session = yield* adapter.openSession({
        threadId: idle.threadId,
        providerSessionId: ProviderSessionId.make(`idle-mcp-app-${providerThread.id}`),
        modelSelection,
        runtimePolicy,
        idleMcpApps: true,
      });
      // Forked outside this process's scope, which stopping it closes.
      yield* (adapter.retired ?? Effect.never).pipe(
        Effect.andThen(Effect.forkIn(stop(idle), scope)),
        Effect.forkScoped,
      );
      return session.mcpApps;
    }),
  });

  const find = Effect.fn("IdleMcpApps.find")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
    }) {
      if ((yield* limits.status)?.state === "critical") return undefined;
      const idle = new IdleThread(input);
      const found = yield* read(idle);
      if (found === undefined) return undefined;
      const { adapter, providerThread } = found;
      const stopped = new ProviderAdapter.ProviderAdapterSessionStoppedError({
        driver: adapter.driver,
      });
      const use = <A>(
        run: (
          apps: ProviderAdapter.ProviderAdapterV2McpApps,
        ) => Effect.Effect<A, ProviderAdapter.ProviderAdapterV2Error>,
      ) =>
        RcMap.get(processes, idle).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("mcp-apps.idle-start-failed", { threadId: input.threadId, cause }),
          ),
          Effect.mapError(() => stopped),
          Effect.flatMap((apps) => (apps === undefined ? Effect.fail(stopped) : run(apps))),
          Effect.timeoutOrElse({
            duration: REQUEST_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: adapter.driver,
                  detail: "The app's request took too long.",
                }),
              ),
          }),
          // RcMap keeps a failed start, and a dead process keeps failing.
          Effect.tapError(() => stop(idle)),
          Effect.scoped,
        );
      return {
        providerThread,
        mcpApps: {
          listTools: (call) => use((apps) => apps.listTools(call)),
          callTool: (call) => use((apps) => apps.callTool(call)),
          readResource: (call) => use((apps) => apps.readResource(call)),
        },
      } satisfies IdleMcpApp;
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("mcp-apps.idle-lookup-failed", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      ),
  );

  return { find };
});

export const layer = Layer.effect(IdleMcpApps, make);
