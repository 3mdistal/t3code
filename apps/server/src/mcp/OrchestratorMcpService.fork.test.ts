import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type Project,
  type ScheduledTask,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { withProviderPools } from "../provider/providerPoolSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model: string;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-13T00:00:00.000Z",
    models: [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getPublishedProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapter["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (subagents: ReadonlyArray<unknown>): OrchestrationV2ThreadProjection => {
    const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
    return {
      thread: {
        id: parentThreadId,
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      subagents,
    } as unknown as OrchestrationV2ThreadProjection;
  };

  const childProjection = {
    thread: { id: childThreadId, title: "Child" },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect(
    "delegates a driverKind target to the driver's pool and lists the pool over its members",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const codex = ProviderDriverKind.make("codex");
        const workInstanceId = ProviderInstanceId.make("codex_work");
        const poolInstanceId = ProviderInstanceId.make("pool_codex");
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: codex,
          providerInstanceId: workInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        let delegated = false;
        const member = (instanceId: ProviderInstanceId) => ({
          ...providerSnapshot({ instanceId, driver: codex, model: "gpt-5.4" }),
          pool: { role: "member" as const, poolInstanceId },
        });
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(delegated ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    delegated = true;
                  }),
                ),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: task },
                    },
                  ],
                } as never),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            member(codexInstanceId),
            member(workInstanceId),
            {
              ...providerSnapshot({ instanceId: poolInstanceId, driver: codex, model: "gpt-5.4" }),
              pool: {
                role: "pool" as const,
                memberInstanceIds: [codexInstanceId, workInstanceId],
                droppedModels: [],
              },
            },
          ]),
          adapterRegistryLayer([codexInstanceId, workInstanceId]),
          Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          assert.deepEqual(
            capabilities.providers.map((provider) => provider.providerInstanceId),
            [poolInstanceId],
          );
          const result = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: codex },
            mode: "async",
            clientRequestId: "delegate-pool-driver-1",
          });
          assert.equal(result.status, "running");
          const request = (yield* Ref.get(dispatched))[0] as {
            modelSelection: { instanceId: string; model: string };
          };
          assert.equal(request.modelSelection.instanceId, poolInstanceId);
          assert.equal(request.modelSelection.model, "gpt-5.4");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("delegates to a pool whose accounts work again once rechecked", () =>
    Effect.gen(function* () {
      const codex = ProviderDriverKind.make("codex");
      const workInstanceId = ProviderInstanceId.make("codex_work");
      const poolInstanceId = ProviderInstanceId.make("pool_codex");
      const account = (instanceId: ProviderInstanceId, installed: boolean): ServerProvider => ({
        ...providerSnapshot({ instanceId, driver: codex, model: "gpt-5.4" }),
        installed,
        status: installed ? "ready" : "error",
      });
      const accounts = yield* Ref.make([
        account(codexInstanceId, false),
        account(workInstanceId, false),
      ]);
      const commands: Array<unknown> = [];
      const task = {
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned",
        childThreadId,
        providerInstanceId: workInstanceId,
        model: "gpt-5.4",
        status: "running",
        result: null,
      };
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(commands.length > 0 ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getPublishedProviders: Ref.get(accounts).pipe(
            Effect.map((providers) =>
              withProviderPools({
                providers,
                providerPools: {
                  [codex]: { enabled: true, memberInstanceIds: [codexInstanceId, workInstanceId] },
                },
              }),
            ),
          ),
          // As in the registry, a refresh answers with the accounts alone.
          refreshInstance: () =>
            Ref.updateAndGet(accounts, () => [
              account(codexInstanceId, true),
              account(workInstanceId, true),
            ]),
        }),
        adapterRegistryLayer([codexInstanceId, workInstanceId]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      const result = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.flatMap((service) =>
          service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: poolInstanceId },
            mode: "async",
            clientRequestId: "delegate-pool-recheck",
          }),
        ),
        Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))),
      );
      assert.equal(result.status, "running");
      assert.lengthOf(commands, 1);
    }),
  );

  it.effect("a local worktree task starts from this thread's commit and refuses baseRef", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Fix the bug.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: projectId,
              title: "Project",
              workspaceRoot: "/repo",
            } as unknown as Project),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        // A local task never reaches the linked-environment path.
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const layerService = OrchestratorMcpService.layer.pipe(
        Layer.provide(
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(false),
          }),
        ),
        Layer.provide(
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolveCommit: () => Effect.succeed({ commitSha: "parent-commit" } as never),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const refused = yield* service
          .delegateTask(scope, { task: "Fix the bug.", isolation: "worktree", baseRef: "main" })
          .pipe(Effect.flip);
        assert.equal(refused.code, "invalid_request");
        assert.include(refused.message, "omit baseRef");
        assert.lengthOf(yield* Ref.get(dispatched), 0);

        yield* service.delegateTask(scope, {
          task: "Fix the bug.",
          isolation: "worktree",
          clientRequestId: "local-worktree",
        });
        const [request] = (yield* Ref.get(dispatched)) as ReadonlyArray<{
          workspaceStrategy?: unknown;
        }>;
        assert.deepEqual(request?.workspaceStrategy, {
          type: "worktree",
          baseRef: "parent-commit",
          startFromOrigin: false,
        });
      }).pipe(Effect.provide(layerService.pipe(Layer.provide(layerDependencies))));
    }),
  );
});

describe("OrchestratorMcpService scheduled task list", () => {
  it.effect("says why a scheduled task's last run failed", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:scheduled-reason");
      const task = (id: string, overrides: Partial<ScheduledTask>): ScheduledTask => ({
        id: ScheduledTaskId.make(id),
        title: "Blog radar",
        prompt: "Look for new posts.",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "20:00", weekdays: [0] },
        projectId,
        threadId: null,
        sendMode: "queue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
        nextRunAt: "2026-12-07T01:00:00.000Z",
        lastRunAt: null,
        lastRunStatus: "never",
        lastRunError: null,
        runCount: 0,
        ...overrides,
      });
      const missed = "Missed a scheduled run because the server was not running at that time.";
      const tasks = [
        task("scheduled-task:missed", { lastRunStatus: "failed", lastRunError: missed }),
        task("scheduled-task:fine", { lastRunStatus: "succeeded" }),
      ];
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:scheduled-reason"),
        requestNamespace: "client:scheduled-reason",
        thread: undefined,
        client: { sessionId: "scheduled-reason", label: "Claude Code", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getPublishedProviders: Effect.succeed([]),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () => Effect.succeed({ tasks, timeZone: "America/New_York" }),
        }),
      );

      const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.flatMap((service) => service.listScheduledTasks(scope, { projectId })),
        Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))),
      );
      assert.deepEqual(
        listed.tasks.map((summary) => [summary.lastRunStatus, summary.lastRunError]),
        [
          ["failed", missed],
          ["succeeded", undefined],
        ],
      );
      assert.notProperty(listed.tasks[1], "lastRunError");
    }),
  );
});
