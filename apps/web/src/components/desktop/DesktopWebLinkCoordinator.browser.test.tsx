import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type * as EffectType from "effect/Effect";
import { AsyncResult, type Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";

const state = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  routeParams: {} as Record<string, string>,
  preview: vi.fn(),
  openLink: vi.fn(async () => undefined),
  navigate: vi.fn(async (): Promise<void> => undefined),
  openScratchProject: vi.fn(async () => null),
  confirm: vi.fn(async (_message: string) => true),
  connectPairing: vi.fn(async (_input: { pairingUrl: string }) => ({ _tag: "Success" })),
  localEnvironmentDisabled: false,
  // fork: thread links. Each saved machine with its name and connection, the thread lists, and
  // what each connected machine answers when asked for a thread by ID.
  environments: [] as Array<{
    environmentId: string;
    environmentLabel: string;
    connectionState: string;
  }>,
  threadRefs: [] as Array<{ environmentId: string; threadId: string }>,
  catalogLoaded: true,
  hidingAnywhere: false,
  hiddenKeys: new Set<string>() as ReadonlySet<string>,
  // What each machine's server answers, in turn, when asked for `environmentId/threadId`; the last
  // answer repeats. No script answers 404. "hang" never answers.
  snapshots: new Map<string, Array<ServerAnswer>>(),
  loads: [] as string[],
  interrupted: [] as string[],
  routeListeners: new Set<(event: { pathChanged: boolean }) => void>(),
  deliver: undefined as ((url: string) => void) | undefined,
}));

type ServerAnswer =
  | "hang"
  | "missing"
  | "unavailable"
  | {
      archivedAt?: string | null;
      delegatedFrom?: { environmentId: string; threadId: string };
    };

// One connected primary environment that can read pull requests. Its project list and
// discovery flag start empty so a test can deliver links before they arrive.
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useRouter: (() => ({
    navigate: state.navigate,
    state: { matches: [{ params: state.routeParams }] },
    subscribe: (_event: string, listener: (event: { pathChanged: boolean }) => void) => {
      state.routeListeners.add(listener);
      return () => state.routeListeners.delete(listener);
    },
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  readPrimaryEnvironmentId: () => "local" as EnvironmentId,
  usePrimaryEnvironmentId: () => "local" as EnvironmentId,
  usePrimaryEnvironment: (() =>
    state.localEnvironmentDisabled
      ? null
      : {
          environmentId: "local",
          connection: { phase: "connected" },
          serverConfig: {},
        }) as never,
}));
vi.mock(import("../../localEnvironment"), () => ({
  isLocalEnvironmentDisabled: () => state.localEnvironmentDisabled,
}));
vi.mock(import("../../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const capabilities = { pullRequests: true, threadPullRequests: true };
  return {
    ...(await original()),
    environmentServerConfigsAtom: Atom.make(
      new Map([["local", { environment: { capabilities } }]]),
    ) as never,
  };
});
vi.mock(import("../../state/shell"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    allReachableShellsLiveAtom: Atom.make(false).pipe(Atom.keepAlive),
  };
});
// fork: thread links read the machines, the thread lists and each machine's thread detail.
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const environmentsAtom = Atom.make(() => state.environments);
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      environmentsAtom,
      connectedEnvironmentIdsAtom: Atom.make(() =>
        state.environments
          .filter((entry) => entry.connectionState === "connected")
          .map((entry) => entry.environmentId),
      ),
    } as never,
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadRefsAtom: Atom.make(() => state.threadRefs),
      anyEnvironmentHidingAtom: Atom.make(() => state.hidingAnywhere),
      hiddenThreadKeysAtom: Atom.make(() => state.hiddenKeys),
    } as never,
  };
});
vi.mock(import("../../connection/catalog"), async (original) => {
  const actual = await original();
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogAtom: Atom.make(() =>
        state.catalogLoaded ? AsyncResult.success({}) : AsyncResult.initial(true),
      ),
    } as never,
  };
});
// fork: thread links run the real lookup (threadLinkLookup.ts) against a stand-in for each
// machine's server: the environment registry and the thread snapshot loader the thread page uses.
vi.mock(import("./threadLinkLookup"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Option = await import("effect/Option");
  const SubscriptionRef = await import("effect/SubscriptionRef");
  const { EnvironmentRegistry, EnvironmentSupervisor } =
    await import("@t3tools/client-runtime/connection");
  const { ThreadSnapshotLoader } = await import("@t3tools/client-runtime/state/threads");
  const registry = {
    run: (environmentId: string, effect: EffectType.Effect<unknown>) =>
      Effect.flatMap(SubscriptionRef.make(Option.some({ environmentId })), (prepared) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, {
          prepared,
        } as never),
      ),
  };
  const answer = (key: string, next: ServerAnswer): EffectType.Effect<unknown> => {
    if (next === "hang") {
      return Effect.never.pipe(
        Effect.onInterrupt(() => Effect.sync(() => state.interrupted.push(key))),
      );
    }
    if (next === "missing" || next === "unavailable") return Effect.succeed({ _tag: next });
    return Effect.succeed({
      _tag: "present",
      snapshot: {
        snapshotSequence: 1,
        projection: {
          thread: {
            archivedAt: next.archivedAt ?? null,
            deletedAt: null,
            delegatedFrom: next.delegatedFrom,
            lineage: { parentThreadId: null },
          },
        },
      },
    });
  };
  const loader = {
    load: (prepared: { environmentId: string }, threadId: string) =>
      Effect.suspend(() => {
        const key = `${prepared.environmentId}/${threadId}`;
        state.loads.push(key);
        const script = state.snapshots.get(key) ?? ["missing"];
        return answer(key, (script.length > 1 ? script.shift() : script[0]) ?? "missing");
      }),
  };
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry)(registry as never),
      Layer.succeed(ThreadSnapshotLoader)(loader as never),
    ),
  );
  const family = Atom.family((key: string) => {
    const [environmentId, threadId] = key.split("|") as [never, never];
    return runtime
      .atom(actual.lookUpThreadInEnvironment(environmentId, threadId))
      .pipe(Atom.setIdleTTL(0));
  });
  return {
    ...actual,
    // Shortened so the tests that wait them out stay quick.
    THREAD_LINK_LIST_WAIT_MS: 300 as never,
    THREAD_LINK_LOOKUP_WAIT_MS: 1_000 as never,
    threadLinkLookupAtom: ((environmentId: string, threadId: string) =>
      family(`${environmentId}|${threadId}`)) as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  readProjects: () => state.projects,
  readThreadShell: (ref: { threadId: string }) =>
    ref.threadId === "thread" ? ({ projectId: "effect", worktreePath: null } as never) : null,
  readProject: () => state.projects[0] ?? null,
}));
vi.mock(import("../../hooks/useScratchProject"), async (original) => ({
  ...(await original()),
  useScratchProject: (() => ({
    scratchEnvironmentId: () => "local",
    openScratchProject: state.openScratchProject,
  })) as never,
}));

vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => state.preview,
}));
vi.mock("../../browser/useOpenLink", () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("../../confirmDialog"), async (original) => ({
  ...(await original()),
  requestConfirmDialog: state.confirm,
}));
vi.mock(import("../../connection/onboarding"), async (original) => ({
  ...(await original()),
  connectPairing: "connectPairing" as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: unknown, options: never) =>
      command === "connectPairing"
        ? state.connectPairing
        : actual.useAtomCommand(command as never, options)) as never,
  };
});

import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { allReachableShellsLiveAtom } from "../../state/shell";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../../diffPanelStore";
import {
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { toastManager } from "../ui/toast";
import { DesktopWebLinkCoordinator } from "./DesktopWebLinkCoordinator";

const discoverySettled = allReachableShellsLiveAtom as Atom.Writable<boolean>;
const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("effect");
const project = {
  id: projectId,
  workspaceRoot: "/workspace/effect",
  environmentId,
  repositoryIdentity: {
    provider: "github",
    displayName: "Effect-TS/effect",
    canonicalKey: "github.com/effect-ts/effect",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/Effect-TS/effect.git",
    },
  },
} as EnvironmentProject;
const pullRequestUrl = "https://github.com/Effect-TS/effect/pull/9339";
const pullRequestView = {
  to: "/pull-requests",
  search: {
    involvement: "all",
    state: "all",
    repository: "effect-ts/effect",
    number: 9339,
    selectedHost: "github.com",
    selectedProjectId: projectId,
    selectedEnvironmentId: environmentId,
  },
};

const pairingUrl = "https://vps.example.com/pair#token=ABC123";
const pairLink = `t3code://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`;

function setup() {
  vi.clearAllMocks();
  state.confirm.mockResolvedValue(true);
  state.localEnvironmentDisabled = false;
  state.projects = [];
  state.routeParams = {};
  state.preview
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] }));
  useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  appAtomRegistry.set(discoverySettled, false);
  state.environments = [];
  state.threadRefs = [];
  state.catalogLoaded = true;
  state.hidingAnywhere = false;
  state.hiddenKeys = new Set();
  state.snapshots = new Map();
  state.loads = [];
  state.interrupted = [];
  state.routeListeners.clear();
  state.deliver = undefined;
}

/** Mounts the coordinator behind a desktop bridge that hands over `urls` once the renderer is ready. */
async function mount(...urls: string[]) {
  await using stack = new AsyncDisposableStack();
  stack.use(
    stubGlobal("desktopBridge", {
      getClientSettings: async () => null,
      webLinks: {
        onOpen: (listener: (url: string) => void) => {
          state.deliver = listener;
          return () => undefined;
        },
        setReady: async (ready: boolean) => {
          if (ready) for (const url of urls.splice(0)) state.deliver?.(url);
        },
      },
    }),
  );
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <DesktopWebLinkCoordinator />
      </AppAtomRegistryProvider>,
    ),
  );
  return stack.move();
}

it("holds a launch PR link until project discovery settles, then opens the PR view", async () => {
  setup();
  await using _coordinator = await mount(pullRequestUrl);
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.openScratchProject).not.toHaveBeenCalled();

  state.projects = [project];
  const navigated = new Promise<void>((resolve) => {
    state.navigate.mockImplementationOnce(async () => resolve());
  });
  await act(async () => {
    appAtomRegistry.set(discoverySettled, true);
    await navigated;
  });
  expect(state.navigate).toHaveBeenCalledExactlyOnceWith(pullRequestView);
  expect(state.openScratchProject).not.toHaveBeenCalled();
});

const sha = "a".repeat(40);
const commitUrl = `https://github.com/Effect-TS/effect/pull/9339/commits/${sha}`;
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread"));

it.each([
  ["github.com", "pull/9339/commits"],
  ["code.example.com:8443", "commit"],
])("opens a %s/%s commit in the active thread's Diff pane after discovery", async (host, path) => {
  setup();
  state.routeParams = { environmentId: "local", threadId: "thread" };
  await using _coordinator = await mount(`https://${host}/Effect-TS/effect/${path}/${sha}`);
  expect(state.preview).not.toHaveBeenCalled();

  state.projects = [
    {
      ...project,
      repositoryIdentity: {
        ...project.repositoryIdentity,
        canonicalKey: `${host}/effect-ts/effect`,
        locator: {
          ...project.repositoryIdentity?.locator,
          remoteUrl: `https://${host}/Effect-TS/effect.git`,
        },
      },
    } as EnvironmentProject,
  ];
  await act(async () => appAtomRegistry.set(discoverySettled, true));
  await vi.waitFor(() => {
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, threadRef)).toBe(
      "diff",
    );
  });
  expect(
    selectThreadDiffPanelSelection(useDiffPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({ kind: "commit", sha });
  expect(state.preview).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: expect.objectContaining({ cwd: "/workspace/effect", commitSha: sha }),
  });
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.openLink).not.toHaveBeenCalled();
});

it("opens a PR commit the workspace lacks in the thread's PR panel", async () => {
  setup();
  state.routeParams = { environmentId: "local", threadId: "thread" };
  state.projects = [project];
  state.preview.mockResolvedValueOnce(AsyncResult.success({ sources: [] }));
  appAtomRegistry.set(discoverySettled, true);
  await using _coordinator = await mount(commitUrl);
  await vi.waitFor(() =>
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
    ).toMatchObject({ kind: "pull-request", repository: "effect-ts/effect", number: 9339 }),
  );
  expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
  expect(state.openLink).not.toHaveBeenCalled();
});

it("opens a plain commit the workspace lacks like any other delivered link", async () => {
  setup();
  state.routeParams = { environmentId: "local", threadId: "thread" };
  state.projects = [project];
  state.preview.mockResolvedValueOnce(AsyncResult.success({ sources: [] }));
  appAtomRegistry.set(discoverySettled, true);
  const plainCommitUrl = `https://github.com/Effect-TS/effect/commit/${sha}`;
  await using _coordinator = await mount(plainCommitUrl);
  await vi.waitFor(() => expect(state.openScratchProject).toHaveBeenCalledOnce());
  // Handing it to the OS browser would loop when T3 Code is the default browser.
  expect(state.openLink).not.toHaveBeenCalled();
  expect(useDiffPanelStore.getState().byThreadKey).toEqual({});
  expect(useRightPanelStore.getState().byThreadKey).toEqual({});
});

it("adds the backend from a pairing link after the user confirms its host", async () => {
  setup();
  await using _coordinator = await mount(pairLink);
  await vi.waitFor(() =>
    expect(state.connectPairing).toHaveBeenCalledExactlyOnceWith({ pairingUrl }),
  );
  expect(state.confirm).toHaveBeenCalledExactlyOnceWith(
    "Add the backend at https://vps.example.com?",
  );
  expect(state.navigate).not.toHaveBeenCalled();
});

it("does not spend the pairing token when the user declines", async () => {
  setup();
  const otherPairingUrl = "https://other.example.com/pair#token=XYZ789";
  state.confirm.mockResolvedValueOnce(false);
  await using _coordinator = await mount(
    pairLink,
    `t3code://pair?pairingUrl=${encodeURIComponent(otherPairingUrl)}`,
  );
  await vi.waitFor(() => expect(state.connectPairing).toHaveBeenCalled());
  expect(state.confirm).toHaveBeenCalledTimes(2);
  expect(state.connectPairing).toHaveBeenCalledExactlyOnceWith({ pairingUrl: otherPairingUrl });
});

it("skips a repeat of a pairing link that already paired", async () => {
  setup();
  const otherPairingUrl = "https://other.example.com/pair#token=XYZ789";
  await using _coordinator = await mount(
    pairLink,
    pairLink,
    `t3code://pair?pairingUrl=${encodeURIComponent(otherPairingUrl)}`,
  );
  await vi.waitFor(() =>
    expect(state.connectPairing).toHaveBeenLastCalledWith({ pairingUrl: otherPairingUrl }),
  );
  expect(state.confirm).toHaveBeenCalledTimes(2);
  expect(state.connectPairing.mock.calls).toEqual([
    [{ pairingUrl }],
    [{ pairingUrl: otherPairingUrl }],
  ]);
});

it("pairs with Local environment disabled, where there is no primary environment to wait for", async () => {
  setup();
  state.localEnvironmentDisabled = true;
  await using _coordinator = await mount(pairLink);
  await vi.waitFor(() =>
    expect(state.connectPairing).toHaveBeenCalledExactlyOnceWith({ pairingUrl }),
  );
});

it("holds a launch PR link with Local environment disabled until discovery settles", async () => {
  setup();
  state.localEnvironmentDisabled = true;
  await using _coordinator = await mount(pullRequestUrl);
  expect(state.navigate).not.toHaveBeenCalled();
  expect(state.openScratchProject).not.toHaveBeenCalled();

  state.projects = [project];
  const navigated = new Promise<void>((resolve) => {
    state.navigate.mockImplementationOnce(async () => resolve());
  });
  await act(async () => {
    appAtomRegistry.set(discoverySettled, true);
    await navigated;
  });
  expect(state.navigate).toHaveBeenCalledExactlyOnceWith(pullRequestView);
  expect(state.openScratchProject).not.toHaveBeenCalled();
});

// fork: `t3-thread://` links (see FORK.md). Most cases have discovery settled, so they don't wait
// for the lists.
describe("thread links", () => {
  const threadId = "mcp:fe526ea4-41b3-400a-9999-6fb7349ecf49";
  const v1Link = `t3-thread://v1/${threadId}`;
  const mac = {
    environmentId: "local",
    environmentLabel: "teenylilmac",
    connectionState: "connected",
  };
  const pc = { environmentId: "pc", environmentLabel: "teenylilpc", connectionState: "error" };
  const onMac = `local/${threadId}`;
  const onPc = `pc/${threadId}`;
  const opened = (environmentId: string, id = threadId) => ({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId: id },
  });

  function setupThreadLink(environments: (typeof state)["environments"]) {
    setup();
    state.environments = environments;
    appAtomRegistry.set(discoverySettled, true);
  }

  /** Spies on toasts: `result()` is the message a link ended with; `looking` its loading toast. */
  function watchToasts() {
    const add = vi.spyOn(toastManager, "add");
    const update = vi.spyOn(toastManager, "update");
    const close = vi.spyOn(toastManager, "close");
    const lookingIndex = () =>
      add.mock.calls.findIndex(([toast]) => toast.title === "Looking for the thread…");
    return {
      lookingShown: () => lookingIndex() !== -1,
      lookingClosed: () => {
        const id = add.mock.results[lookingIndex()]?.value;
        return id !== undefined && close.mock.calls.some(([closed]) => closed === id);
      },
      result: () =>
        update.mock.calls.at(-1)?.[1] ??
        add.mock.calls.find(([toast]) => toast.type !== "loading")?.[0],
      [Symbol.dispose]() {
        add.mockRestore();
        update.mockRestore();
        close.mockRestore();
      },
    };
  }

  async function openAndReadToast(url: string, toasts: ReturnType<typeof watchToasts>) {
    await using _coordinator = await mount(url);
    await vi.waitFor(() => expect(toasts.result()).toBeDefined(), { timeout: 3_000 });
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.openScratchProject).not.toHaveBeenCalled();
    return toasts.result();
  }

  it("opens a v1 link's thread on the connected machine that lists it, without asking", async () => {
    setupThreadLink([mac, { ...pc, connectionState: "connected" }]);
    state.threadRefs = [{ environmentId: "pc", threadId }];
    using toasts = watchToasts();
    await using _coordinator = await mount(v1Link);
    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledExactlyOnceWith(opened("pc")));
    expect(state.loads).toEqual([]);
    expect(toasts.lookingShown()).toBe(false);
  });

  it("opens an unlisted thread a connected machine has, closing the loading toast", async () => {
    setupThreadLink([mac]);
    state.snapshots.set(onMac, [{}]);
    using toasts = watchToasts();
    await using _coordinator = await mount(v1Link);
    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledExactlyOnceWith(opened("local")));
    expect(toasts.lookingShown()).toBe(true);
    expect(toasts.lookingClosed()).toBe(true);
    expect(toasts.result()).toBeUndefined();
  });

  it("asks again after a 404 and opens a thread created in the meantime", async () => {
    setupThreadLink([mac]);
    state.snapshots.set(onMac, ["missing", {}]);
    await using _coordinator = await mount(v1Link);
    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledExactlyOnceWith(opened("local")));
    expect(state.loads).toEqual([onMac, onMac]);
  });

  it("says the thread wasn't found only once every machine has 404'd twice", async () => {
    setupThreadLink([mac, { ...pc, connectionState: "connected" }]);
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      type: "error",
      title: "Thread not found",
    });
    expect(state.loads.toSorted()).toEqual([onMac, onMac, onPc, onPc]);
  });

  it("names the machine T3 couldn't reach and stays put", async () => {
    setupThreadLink([mac, pc]);
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      type: "error",
      title: "Could not open the thread",
      description: "The thread may be on teenylilpc. T3 couldn't check there.",
    });
  });

  it("names a connected machine that doesn't answer in time, and drops its request", async () => {
    setupThreadLink([mac, { ...pc, connectionState: "connected" }]);
    state.snapshots.set(onPc, ["hang"]);
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      description: "The thread may be on teenylilpc. T3 couldn't check there.",
    });
    await vi.waitFor(() => expect(state.interrupted).toEqual([onPc]));
  });

  it("opens the thread on the first machine that has it, without waiting for a slow one", async () => {
    setupThreadLink([mac, { ...pc, connectionState: "connected" }]);
    state.snapshots.set(onMac, ["hang"]);
    state.snapshots.set(onPc, [{}]);
    await using _coordinator = await mount(v1Link);
    // Well inside the 1 s lookup wait the slow machine would otherwise run out.
    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledExactlyOnceWith(opened("pc")), {
      timeout: 500,
    });
    await vi.waitFor(() => expect(state.interrupted).toEqual([onMac]));
  });

  it("says which machine has the thread archived", async () => {
    setupThreadLink([mac, pc]);
    state.snapshots.set(onMac, [{ archivedAt: "2026-12-01T00:00:00Z" }]);
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      title: "Could not open the thread",
      description: "It's archived on teenylilmac. Unarchive it in Settings › Archive to open it.",
    });
  });

  it("asks the server afresh each time, so a thread archived since it last opened says so", async () => {
    setupThreadLink([mac]);
    state.snapshots.set(onMac, [{}, { archivedAt: "2026-12-01T00:00:00Z" }]);
    using toasts = watchToasts();
    await using _coordinator = await mount(v1Link);
    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledExactlyOnceWith(opened("local")));
    await act(async () => state.deliver?.(v1Link));
    await vi.waitFor(() =>
      expect(toasts.result()).toMatchObject({
        description: "It's archived on teenylilmac. Unarchive it in Settings › Archive to open it.",
      }),
    );
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.loads).toEqual([onMac, onMac]);
  });

  it("drops a lookup when the user moves to another page meanwhile", async () => {
    setupThreadLink([mac]);
    state.snapshots.set(onMac, ["hang"]);
    using toasts = watchToasts();
    await using _coordinator = await mount(v1Link);
    await vi.waitFor(() => expect(state.loads).toEqual([onMac]));
    await act(async () => {
      for (const listener of state.routeListeners) listener({ pathChanged: true });
    });
    await vi.waitFor(() => expect(toasts.lookingClosed()).toBe(true));
    await vi.waitFor(() => expect(state.interrupted).toEqual([onMac]));
    // The link has finished: it stopped watching the route without opening or reporting anything.
    await vi.waitFor(() => expect(state.routeListeners.size).toBe(0));
    expect(state.navigate).not.toHaveBeenCalled();
    expect(toasts.result()).toBeUndefined();
  });

  it("drops a lookup when the coordinator unmounts meanwhile", async () => {
    setupThreadLink([mac]);
    state.snapshots.set(onMac, ["hang"]);
    using toasts = watchToasts();
    {
      await using _coordinator = await mount(v1Link);
      await vi.waitFor(() => expect(state.loads).toEqual([onMac]));
    }
    await vi.waitFor(() => expect(toasts.lookingClosed()).toBe(true));
    await vi.waitFor(() => expect(state.interrupted).toEqual([onMac]));
    await vi.waitFor(() => expect(state.routeListeners.size).toBe(0));
    expect(state.navigate).not.toHaveBeenCalled();
    expect(toasts.result()).toBeUndefined();
  });

  it("lets the next link go at once instead of waiting behind a slow lookup", async () => {
    setupThreadLink([mac, { ...pc, connectionState: "connected" }]);
    state.snapshots.set(onMac, ["hang"]);
    state.snapshots.set(onPc, ["hang"]);
    state.threadRefs = [{ environmentId: "pc", threadId: "listed" }];
    using toasts = watchToasts();
    await using _coordinator = await mount(v1Link);
    await vi.waitFor(() => expect(state.loads.length).toBe(2));
    await act(async () => state.deliver?.("t3-thread://v1/listed"));
    await vi.waitFor(
      () => expect(state.navigate).toHaveBeenCalledExactlyOnceWith(opened("pc", "listed")),
      { timeout: 500 },
    );
    await vi.waitFor(() => expect(state.interrupted.toSorted()).toEqual([onMac, onPc]));
    expect(toasts.lookingClosed()).toBe(true);
    expect(toasts.result()).toBeUndefined();
  });

  it("says a listed thread the tag filter hides is hidden, instead of opening it", async () => {
    setupThreadLink([mac]);
    state.threadRefs = [{ environmentId: "local", threadId }];
    state.hidingAnywhere = true;
    state.hiddenKeys = new Set([threadKey(scopeThreadRef(environmentId, ThreadId.make(threadId)))]);
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      title: "Could not open the thread",
      description: "It's hidden by the tag filter.",
    });
    expect(state.loads).toEqual([]);
  });

  it("while the tag filter is on, opens an unlisted thread only under a visible listed parent", async () => {
    setupThreadLink([mac]);
    state.hidingAnywhere = true;
    state.snapshots.set(onMac, [{ delegatedFrom: { environmentId: "local", threadId: "parent" } }]);
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      description: "It's hidden by the tag filter.",
    });

    state.threadRefs = [{ environmentId: "local", threadId: "parent" }];
    await using _coordinator = await mount(v1Link);
    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledExactlyOnceWith(opened("local")));
  });

  it("says T3 is still loading its machines instead of 'not found' at an empty startup", async () => {
    setup();
    state.catalogLoaded = false;
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      title: "Could not open the thread",
      description: "T3 is still loading its machines. Try the link again in a moment.",
    });
    expect(toasts.lookingShown()).toBe(true);
    expect(state.loads).toEqual([]);
  });

  it("names a machine still connecting at startup instead of saying 'not found'", async () => {
    setup();
    state.environments = [mac, { ...pc, connectionState: "connecting" }];
    using toasts = watchToasts();
    expect(await openAndReadToast(v1Link, toasts)).toMatchObject({
      description: "The thread may be on teenylilpc. T3 couldn't check there.",
    });
    expect(state.loads).toEqual([onMac, onMac]);
  });

  it("still says it can't open a v2 link to a machine that isn't connected", async () => {
    setupThreadLink([mac, pc]);
    using toasts = watchToasts();
    expect(await openAndReadToast(`t3-thread://v2/pc/${threadId}`, toasts)).toMatchObject({
      title: "Could not open the link",
      description: "No connected environment has this thread.",
    });
  });

  it("asks a v2 link's own machine for a thread its list doesn't have", async () => {
    setupThreadLink([mac, { ...pc, connectionState: "connected" }]);
    using toasts = watchToasts();
    expect(await openAndReadToast(`t3-thread://v2/pc/${threadId}`, toasts)).toMatchObject({
      title: "Thread not found",
    });
    expect(state.loads).toEqual([onPc, onPc]);
  });
});
