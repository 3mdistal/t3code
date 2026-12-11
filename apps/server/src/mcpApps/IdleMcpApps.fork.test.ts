// fork: see FORK.md, "App views open in idle threads".
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type McpAppRequestError,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudeAdapterV2 from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ResourceLimits from "../resourceLimits/ResourceLimits.ts";
import * as IdleMcpApps from "./IdleMcpApps.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const threadId = ThreadId.make("thread-idle-app");
const itemId = TurnItemId.make("item-idle-app");
const providerThreadId = ProviderThreadId.make("provider-thread-idle-app");
const instanceId = ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID;
const settings = Schema.decodeSync(ClaudeSettings)({});
const target = { threadId, itemId };
const refresh = { ...target, name: "refresh", arguments: { city: "Paris" } };

const APP_TOOLS = [
  {
    name: "show",
    inputSchema: { type: "object" },
    _meta: { ui: { resourceUri: "ui://weather/app" } },
  },
  { name: "refresh", inputSchema: { type: "object" }, _meta: { ui: { visibility: ["app"] } } },
  { name: "model_only", inputSchema: { type: "object" }, _meta: { ui: { visibility: ["model"] } } },
];

type Runner = ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerShape;
type Session = ClaudeAdapterV2.ClaudeAgentSdkQuerySession;

const makeProcesses = (overrides: Partial<Session> = {}) => {
  const opened: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOptions> = [];
  const threadIds: Array<ThreadId> = [];
  const called: Array<unknown> = [];
  const closed: Array<number> = [];
  const unused = () => Effect.die("an idle app process only answers MCP requests");
  const runner: Runner = {
    allocateSessionId: Effect.succeed("idle-app-session"),
    open: (input) =>
      Effect.sync(() => {
        const process = opened.push(input.options);
        threadIds.push(input.threadId);
        return {
          messages: Stream.never,
          offer: unused,
          setModel: unused,
          applyFlagSettings: unused,
          setPermissionMode: unused,
          renameSession: unused,
          backgroundTasks: unused,
          mcpServerStatus: Effect.succeed([
            { name: "weather", status: "connected", tools: APP_TOOLS },
          ]) as Session["mcpServerStatus"],
          readMcpResource: unused,
          mcpAuthenticate: unused,
          mcpSubmitOAuthCallbackUrl: unused,
          reconnectMcpServer: unused,
          callMcpTool: (call) =>
            Effect.sync(() => {
              called.push(call);
              return { content: [{ type: "text", text: "sunny" }] };
            }),
          listPermissionRules: Effect.succeed([]),
          stopTask: unused,
          interrupt: Effect.void,
          close: Effect.sync(() => void closed.push(process)),
          ...overrides,
        };
      }),
    forkSession: unused,
    subagentLaunchToolUseId: () => Effect.succeed(null),
    subagentModel: () => Effect.succeed(null),
    assertComplete: Effect.void,
  };
  return { runner, opened, threadIds, called, closed };
};

const testLayer = (
  runner: Runner,
  options: {
    readonly live?: ProviderAdapter.ProviderAdapterV2McpApps;
    readonly idleSupport?: false;
    readonly memory?: "critical";
    readonly enabled?: () => boolean;
    readonly retired?: Effect.Effect<void>;
  } = {},
) => {
  const registry = Layer.effect(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { servesIdleMcpApps, ...made } = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
        instanceId,
        settings,
        environment: {},
        attachmentsDir: "/attachments",
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: runner,
      });
      const adapter = options.retired === undefined ? made : { ...made, retired: options.retired };
      const capabilities = yield* made.getCapabilities();
      return ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        getMetadata: () =>
          Effect.succeed({
            driver: made.driver,
            continuationKey: instanceId,
            enabled: options.enabled?.() ?? true,
            capabilities,
          }),
        get: () =>
          Effect.succeed(
            options.idleSupport === false || servesIdleMcpApps === undefined
              ? adapter
              : { ...adapter, servesIdleMcpApps },
          ),
        list: () => Effect.succeed([instanceId]),
      });
    }),
  );
  const limits = Layer.effect(
    ResourceLimits.ResourceLimits,
    Effect.map(ResourceLimits.ResourceLimits, (defaults) => ({
      ...defaults,
      status: Effect.succeed({ state: options.memory ?? "ok" } as never),
    })),
  );
  return McpAppRequests.layer.pipe(
    Layer.provide(IdleMcpApps.layer),
    Layer.provide(
      Layer.mergeAll(
        registry,
        limits,
        Layer.mock(McpAppModelContext.McpAppModelContext)({}),
        Layer.mock(Orchestrator.OrchestratorV2)({
          getTurnItem: () =>
            Effect.succeed({
              id: itemId,
              threadId,
              providerThreadId,
              type: "dynamic_tool",
              toolName: "weather.show",
              output: {
                t3McpApp: {
                  attachmentId: "idle-app-00000000-0000-0000-0000-000000000000-html",
                  server: "weather",
                  tool: "show",
                  resourceUri: "ui://weather/app",
                },
              },
            } as never),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { modelSelection: { instanceId, model: "claude-sonnet-5" } },
              providerThreads: [
                {
                  id: providerThreadId,
                  providerInstanceId: instanceId,
                  providerSessionId: ProviderSessionId.make("provider-session-idle-app"),
                  nativeThreadRef: { nativeId: "native-idle-app" },
                },
              ],
            } as never),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () =>
            Effect.succeed(
              ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: "/workspace",
              }),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () =>
            Effect.succeed(
              options.live === undefined
                ? Option.none()
                : Option.some({ mcpApps: options.live } as never),
            ),
        }),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
};

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("App views in an idle thread", () => {
  it.effect("run on one Claude that gets no prompt and then closes", () => {
    const { runner, opened, threadIds, called, closed } = makeProcesses();
    return Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      // Showing a view asks about its tool; only a view about to use one may start Claude.
      assert.equal(
        yield* reason(requests.toolInfo({ ...target, name: "show" })),
        "session-stopped",
      );
      assert.lengthOf(opened, 0);

      const info = yield* requests.toolInfo({ ...target, name: "refresh", forCall: true });
      assert.include(info, { callable: true, readOnly: false });
      const result = yield* requests.callTool(refresh);
      assert.deepEqual(result, { content: [{ type: "text", text: "sunny" }] });
      assert.deepEqual(called, [{ tool: "mcp__weather__refresh", arguments: { city: "Paris" } }]);
      assert.lengthOf(opened, 1);
      assert.deepInclude(opened[0], { tools: [], persistSession: false, cwd: "/workspace" });
      assert.deepInclude(opened[0]?.settings, { disableAllHooks: true });
      assert.notProperty(opened[0], "resume");
      // A process registered as the thread's own would take over its memory scope and task list.
      assert.notInclude(threadIds, threadId);

      assert.deepEqual(closed, []);
      yield* TestClock.adjust("61 seconds");
      assert.deepEqual(closed, [1]);
    }).pipe(Effect.provide(testLayer(runner)));
  });

  it.effect("keep hidden tools and Claude's deny rules", () => {
    const { runner, called } = makeProcesses({
      listPermissionRules: Effect.succeed([{ behavior: "deny", rule: "mcp__weather__refresh" }]),
    });
    return Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.equal(
        yield* reason(requests.callTool({ ...refresh, name: "model_only" })),
        "tool-not-callable",
      );
      assert.equal(yield* reason(requests.callTool(refresh)), "request-failed");
      assert.deepEqual(called, []);
    }).pipe(Effect.provide(testLayer(runner)));
  });

  it.effect("refuse a Claude whose tools say nothing about app views", () => {
    const { runner, called } = makeProcesses({
      mcpServerStatus: Effect.succeed([
        {
          name: "weather",
          status: "connected",
          tools: APP_TOOLS.map(({ name, inputSchema }) => ({ name, inputSchema })),
        },
      ]) as Session["mcpServerStatus"],
    });
    return Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.equal(yield* reason(requests.callTool(refresh)), "request-failed");
      assert.deepEqual(called, []);
    }).pipe(Effect.provide(testLayer(runner)));
  });

  it.effect("start a new Claude after one fails", () => {
    const { runner, opened, closed } = makeProcesses({
      callMcpTool: () =>
        Effect.fail(
          new ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError({
            method: "callMcpTool",
            cause: new Error("exited"),
          }),
        ),
    });
    return Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.equal(yield* reason(requests.callTool(refresh)), "request-failed");
      assert.deepEqual(closed, [1]);
      assert.equal(yield* reason(requests.callTool(refresh)), "request-failed");
      assert.lengthOf(opened, 2);
    }).pipe(Effect.provide(testLayer(runner)));
  });

  it.effect("close a Claude whose app never answers", () => {
    const { runner, closed } = makeProcesses({ callMcpTool: () => Effect.never });
    return Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      const call = yield* Effect.forkChild(reason(requests.callTool(refresh)));
      yield* TestClock.adjust("4 minutes");
      assert.deepEqual(closed, []);
      yield* TestClock.adjust("2 minutes");
      assert.equal(yield* Fiber.join(call), "request-failed");
      assert.deepEqual(closed, [1]);
    }).pipe(Effect.provide(testLayer(runner)));
  });

  it.effect("close Claude once its account is changed or turned off", () =>
    Effect.gen(function* () {
      const { runner, opened, closed } = makeProcesses();
      const retired = yield* Deferred.make<void>();
      let enabled = true;
      yield* Effect.gen(function* () {
        const requests = yield* McpAppRequests.McpAppRequests;
        yield* requests.callTool(refresh);
        assert.deepEqual(closed, []);
        enabled = false;
        yield* Deferred.succeed(retired, undefined);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100, until: () => closed.length > 0 }));
        assert.deepEqual(closed, [1]);
        assert.equal(yield* reason(requests.callTool(refresh)), "session-stopped");
        assert.lengthOf(opened, 1);
      }).pipe(
        Effect.provide(
          testLayer(runner, { enabled: () => enabled, retired: Deferred.await(retired) }),
        ),
      );
    }),
  );

  it.effect("use the thread's running session when it has one", () => {
    const { runner, opened } = makeProcesses();
    const live: ProviderAdapter.ProviderAdapterV2McpApps = {
      listTools: () => Effect.succeed(APP_TOOLS),
      callTool: () => Effect.succeed({ content: [{ type: "text", text: "live" }] }),
      readResource: () => Effect.succeed({ contents: [] }),
    };
    return Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      const result = yield* requests.callTool(refresh);
      assert.deepEqual(result, { content: [{ type: "text", text: "live" }] });
      assert.lengthOf(opened, 0);
    }).pipe(Effect.provide(testLayer(runner, { live })));
  });

  it.effect.each([
    { case: "its provider can't serve one idle", options: { idleSupport: false } as const },
    { case: "memory is critical", options: { memory: "critical" } as const },
  ])("stay stopped when $case", ({ options }) => {
    const { runner, opened } = makeProcesses();
    return Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.equal(yield* reason(requests.callTool(refresh)), "session-stopped");
      assert.lengthOf(opened, 0);
    }).pipe(Effect.provide(testLayer(runner, options)));
  });
});
