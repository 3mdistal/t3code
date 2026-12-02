import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { promptLinkAppPath, readThreadLink, type ThreadLink } from "@t3tools/shared/promptLinks";
import { readPairingAppLink, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { type RouterHistory, useRouter } from "@tanstack/react-router";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import * as Stream from "effect/Stream";
import { useMessages, useGT, useLocale } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { openFileInPreview, openUrlInPreview } from "../../browser/openFileInPreview";
import { isPreviewAvailableFor } from "../../browser/previewRuntime";
import { requestConfirmDialog } from "../../confirmDialog";
import { environmentCatalog } from "../../connection/catalog";
import { connectPairing } from "../../connection/onboarding";
import { isLocalEnvironmentDisabled } from "../../localEnvironment";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useClientSettings } from "../../hooks/useSettings";
import { useOpenChangeRequestLink } from "../../lib/openPullRequestLink";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../../threadRoutes";
import { assetEnvironment } from "../../state/assets";
import { readProject, readThreadShell } from "../../state/entities";
import {
  readPrimaryEnvironmentId,
  useEnvironmentHttpBaseUrl,
  usePrimaryEnvironment,
} from "../../state/environments";
import { environmentSummaries } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { previewEnvironment } from "../../state/preview";
import { allReachableShellsLiveAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  THREAD_LINK_LIST_WAIT_MS,
  THREAD_LINK_LOOKUP_WAIT_MS,
  threadLinkLookupAtom,
} from "./threadLinkLookup";
import {
  hiddenByTagFilter,
  type KnownThreads,
  type TagFilterView,
  type ThreadLookup,
  threadLinkTarget,
  type UnlistedThreadInput,
  type UnlistedThreadOutcome,
  unlistedThreadOutcome,
  UNKNOWN_THREAD_LOOKUP,
} from "./threadLinkTarget";

/** A link handed over by the OS is a plain click: nothing about it asks for the browser. */
const externalClick = {
  preventDefault() {},
  stopPropagation() {},
  metaKey: false,
  ctrlKey: false,
};

/**
 * Resolves once every reachable environment has reported its projects or settled offline, or as
 * soon as `signal` aborts, which also drops the subscription.
 */
const projectsSettled = (signal?: AbortSignal): Promise<void> =>
  Effect.runPromise(
    AtomRegistry.toStream(appAtomRegistry, allReachableShellsLiveAtom).pipe(
      Stream.filter((settled) => settled),
      Stream.runHead,
      Effect.asVoid,
    ),
    { signal },
  ).catch(() => undefined);

/** Resolves after `ms`, or as soon as `signal` aborts, and clears its timer either way. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * fork: one connected machine's answer for a thread link, from a fresh request to its server
 * (see threadLinkLookup.ts). No answer within the wait, or a cancelled wait, is "unknown".
 */
const lookUpThread = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  signal: AbortSignal,
): Promise<ThreadLookup> =>
  Effect.runPromise(
    AtomRegistry.toStream(appAtomRegistry, threadLinkLookupAtom(environmentId, threadId)).pipe(
      Stream.filter((result) => !AsyncResult.isInitial(result)),
      Stream.map((result) =>
        AsyncResult.isSuccess(result) ? result.value : UNKNOWN_THREAD_LOOKUP,
      ),
      Stream.runHead,
      Effect.map(Option.getOrElse(() => UNKNOWN_THREAD_LOOKUP)),
      Effect.timeoutOrElse({
        duration: Duration.millis(THREAD_LINK_LOOKUP_WAIT_MS),
        orElse: () => Effect.succeed(UNKNOWN_THREAD_LOOKUP),
      }),
    ),
    { signal },
  ).catch(() => UNKNOWN_THREAD_LOOKUP);

/**
 * fork: waits for thread lists that are still loading, up to THREAD_LINK_LIST_WAIT_MS, or until
 * discovery settles when `untilDiscovery`. Whichever ends first ends the wait, and the other is
 * released with it, as both are when `signal` aborts.
 */
const waitForLists = async (signal: AbortSignal, untilDiscovery: boolean) => {
  const race = new AbortController();
  const stop = () => race.abort();
  signal.addEventListener("abort", stop, { once: true });
  await Promise.race([
    sleep(THREAD_LINK_LIST_WAIT_MS, race.signal),
    ...(untilDiscovery ? [projectsSettled(race.signal)] : []),
  ]);
  race.abort();
  signal.removeEventListener("abort", stop);
};

type ToastOptions = Parameters<typeof toastManager.add>[0];

/**
 * fork: a thread link's loading toast, shown at most once. `report` turns it into the link's
 * result, or adds the result as a new toast if it never showed or Alice dismissed it (an update to
 * a closed toast is dropped); `close` drops it if it's still loading.
 */
function lookingToast(title: string) {
  let shown = false;
  let id: string | null = null;
  return {
    show: () => {
      if (shown) return;
      shown = true;
      const added = toastManager.add({
        type: "loading",
        title,
        onClose: () => {
          if (id === added) id = null;
        },
      });
      id = added;
    },
    report: (toast: ToastOptions) => {
      if (id === null) toastManager.add(toast);
      else toastManager.update(id, toast);
      id = null;
    },
    close: () => {
      if (id !== null) toastManager.close(id);
      id = null;
    },
  };
}

/**
 * fork: the saved machines, and whether that list itself has finished loading. The catalog starts
 * as a Success that isn't ready yet, so only `isReady` says it has loaded.
 */
const readRoster = () => {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogAtom);
  return {
    environments: appAtomRegistry.get(environmentSummaries.environmentsAtom),
    catalogReady: AsyncResult.isSuccess(catalog) && catalog.value.isReady,
  };
};

/** fork: what the thread route's tag-filter check reads (ThreadRouteView.tsx). */
const readTagFilterView = (): TagFilterView => {
  const listed = new Set(
    appAtomRegistry.get(environmentThreadShells.threadRefsAtom).map(threadKey),
  );
  return {
    hidingAnywhere: appAtomRegistry.get(environmentThreadShells.anyEnvironmentHidingAtom),
    hiddenKeys: appAtomRegistry.get(environmentThreadShells.hiddenThreadKeysAtom),
    isListed: (key) => listed.has(key),
  };
};

const readKnownThreads = (): KnownThreads => ({
  threadRefs: appAtomRegistry.get(environmentThreadShells.threadRefsAtom),
  primaryEnvironmentId: readPrimaryEnvironmentId(),
  connectedEnvironmentIds: appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
});

function routeThreadRef(routeParams: Record<string, string | undefined>): ScopedThreadRef | null {
  const target = resolveThreadRouteTarget(routeParams);
  if (target === null) return null;
  if (target.kind === "server") return target.threadRef;
  const session = useComposerDraftStore.getState().getDraftSession(target.draftId);
  if (!session || session.promotedTo) return null;
  return scopeThreadRef(session.environmentId, session.threadId);
}

/**
 * fork: calls `onLeave` when the route moves to another path, except for the app's own launch
 * redirects. The index route's new draft and a server welcome's bootstrap thread both replace `/`
 * (`_chat.index.tsx`, `__root.tsx`), where Electron opens the app, so a link delivered at launch
 * outlives them; Alice's own navigations push, or start somewhere other than `/`.
 */
const watchForLeaving = (history: RouterHistory, onLeave: () => void) => {
  let pathname = history.location.pathname;
  return history.subscribe(({ location, action }) => {
    const from = pathname;
    pathname = location.pathname;
    if (pathname === from || (action.type === "REPLACE" && from === "/")) return;
    onLeave();
  });
};

/**
 * HTML files are served by this machine's environment, so only its threads can
 * take them.
 */
function threadShowingBrowser(
  threadRef: ScopedThreadRef | null,
  fileEnvironmentId: EnvironmentId | null,
): ScopedThreadRef | null {
  if (threadRef === null || !isPreviewAvailableFor(threadRef.environmentId)) return null;
  if (fileEnvironmentId !== null && threadRef.environmentId !== fileEnvironmentId) return null;
  const surface = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  return surface?.kind === "preview" ? threadRef : null;
}

export function DesktopWebLinkCoordinator() {
  const m = useMessages();
  const router = useRouter();
  const gt = useGT();
  const locale = useLocale();
  const primaryEnvironment = usePrimaryEnvironment();
  const openPullRequestsInApp = useClientSettings((settings) => settings.pullRequestLinksOpenInApp);
  const openChangeRequest = useOpenChangeRequestLink();
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openThread = useNewThreadHandler();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const connectPairingEnvironment = useAtomCommand(connectPairing, { reportFailure: false });
  const httpBaseUrl = useEnvironmentHttpBaseUrl(primaryEnvironment?.environmentId ?? null);
  const queueRef = useRef(Promise.resolve());
  const pairedUrlsRef = useRef(new Set<string>());
  // fork: aborts when the link subscription ends (unmount), and the thread link being looked up.
  const lifetimeRef = useRef<AbortController | null>(null);
  const pendingThreadLinkRef = useRef<AbortController | null>(null);
  const webLinks = window.desktopBridge?.webLinks;
  // A sync IPC read; the setting only changes across a relaunch.
  const [localEnvironmentDisabled] = useState(isLocalEnvironmentDisabled);
  // With Local environment disabled there is no primary to wait for, so links run against the
  // saved remote environments instead of waiting forever.
  const ready =
    webLinks !== undefined &&
    (localEnvironmentDisabled ||
      (primaryEnvironment?.connection.phase === "connected" &&
        primaryEnvironment.serverConfig !== null));

  const failureToast = (description: string) =>
    stackedThreadToast({ type: "error", title: gt`Could not open the link`, description });
  const reportFailure = (url: string, description = url) =>
    toastManager.add(failureToast(description));

  const reportPairingFailure = (error: unknown) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not add backend`,
        description: thrownErrorMessage(error, m) ?? gt`Failed to add backend.`,
      }),
    );

  // Any page can open a pairing link, so the user confirms the host before its one-time token is spent.
  const pairFromLink = async (pairingUrl: string) => {
    // A repeated click would only ask again and then fail on the spent one-time token.
    if (pairedUrlsRef.current.has(pairingUrl)) return;
    // The origin keeps the scheme visible, so a plain HTTP backend is not mistaken for HTTPS.
    let origin: string;
    try {
      origin = new URL(resolveRemotePairingTarget({ pairingUrl }).httpBaseUrl).origin;
    } catch (error) {
      reportPairingFailure(error);
      return;
    }
    const confirmed = (await requestConfirmDialog(gt`Add the backend at ${{ origin }}?`)) ?? false;
    if (!confirmed) return;
    const result = await connectPairingEnvironment({ pairingUrl });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) reportPairingFailure(squashAtomCommandFailure(result));
      return;
    }
    pairedUrlsRef.current.add(pairingUrl);
    toastManager.add({
      type: "success",
      title: gt`Backend added`,
      description: gt`The environment is saved and will reconnect on app startup.`,
    });
  };

  const startThread = async (
    url: string,
    activeEnvironmentId: EnvironmentId | null,
  ): Promise<ScopedThreadRef | null> => {
    const environmentId =
      activeEnvironmentId !== null && scratchWorkspaceRootFor(activeEnvironmentId) !== null
        ? activeEnvironmentId
        : scratchEnvironmentId(primaryEnvironment?.environmentId ?? null);
    if (environmentId === null) {
      reportFailure(url);
      return null;
    }
    const project = await openScratchProject(environmentId, gt`Could not open the link`);
    if (!project) return null;
    const opened = await openThread(scopeProjectRef(project.environmentId, project.id));
    if (!opened) {
      reportFailure(url);
      return null;
    }
    const threadRef = scopeThreadRef(project.environmentId, opened.threadId);
    useRightPanelStore.getState().requestMaximize(threadRef);
    return threadRef;
  };

  // fork: asks the connected machines for a thread no list has (only the link's own machine for a
  // v2 link). The first machine that has it wins, preferring this one only among answers already
  // in; otherwise every answer is in, or the wait ran out, before it says why (see FORK.md).
  // Resolves to `null` if the link was cancelled first.
  const findUnlistedThread = (
    threadId: ThreadId,
    onlyEnvironmentId: EnvironmentId | null,
    signal: AbortSignal,
  ): Promise<UnlistedThreadOutcome | null> =>
    new Promise((resolve) => {
      const asked = readRoster().environments.filter(
        (entry) =>
          entry.connectionState === "connected" &&
          (onlyEnvironmentId === null || entry.environmentId === onlyEnvironmentId),
      );
      const lookups: Array<UnlistedThreadInput["lookups"][number]> = [];
      // Ending the lookup releases every request still out.
      const lookupScope = new AbortController();
      let settled = false;
      const finish = (outcome: UnlistedThreadOutcome | null) => {
        if (settled) return;
        settled = true;
        lookupScope.abort();
        signal.removeEventListener("abort", cancel);
        resolve(outcome);
      };
      const cancel = () => finish(null);
      // The roster is read again here: a machine can connect, or the list load, while others answer.
      const outcome = () => {
        const roster = readRoster();
        return unlistedThreadOutcome({
          threadId,
          primaryEnvironmentId: readPrimaryEnvironmentId(),
          linkEnvironmentId: onlyEnvironmentId,
          lookups,
          machines: roster.environments.map((entry) => ({
            environmentId: entry.environmentId,
            label: entry.environmentLabel,
          })),
          listedOn: readKnownThreads()
            .threadRefs.filter((ref) => ref.threadId === threadId)
            .map((ref) => ref.environmentId),
          catalogReady: roster.catalogReady,
        });
      };
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      if (asked.length === 0) return finish(outcome());
      for (const entry of asked) {
        void lookUpThread(entry.environmentId, threadId, lookupScope.signal).then((lookup) => {
          if (settled) return;
          lookups.push({
            environmentId: entry.environmentId,
            label: entry.environmentLabel,
            lookup,
          });
          if (lookup.kind === "found" || lookups.length === asked.length) finish(outcome());
        });
      }
    });

  const unlistedThreadToast = (outcome: Exclude<UnlistedThreadOutcome, { kind: "open" }>) => {
    const failed = (description: string) =>
      stackedThreadToast({ type: "error", title: gt`Could not open the thread`, description });
    switch (outcome.kind) {
      case "archived":
        return failed(
          gt`It's archived on ${{ machine: outcome.label }}. Unarchive it in Settings › Archive to open it.`,
        );
      case "unreachable":
        return failed(
          gt`The thread is on ${{ machine: outcome.label }}, but T3 can't reach that machine right now.`,
        );
      case "unchecked":
        return failed(
          gt`The thread may be on ${{ machines: new Intl.ListFormat(locale, { type: "disjunction" }).format(outcome.labels) }}. T3 couldn't check there.`,
        );
      case "unknown-machine":
        return failed(gt`The thread is on a machine this app hasn't been connected to.`);
      case "machines-loading":
        return failed(gt`T3 is still loading its machines. Try the link again in a moment.`);
      case "not-found":
        return stackedThreadToast({
          type: "error",
          title: gt`Thread not found`,
          description: gt`No connected machine has this thread. It may have been deleted.`,
        });
    }
  };

  // fork: at launch the thread lists may still be loading, so a thread none lists waits for them
  // once, then asks the machines for it, showing "Looking for the thread…" meanwhile. Nothing is
  // opened or reported once `signal` aborts (see FORK.md).
  const openThreadLink = async (
    link: ThreadLink,
    url: string,
    signal: AbortSignal,
    beforeNavigate: () => void,
  ) => {
    const threadId = link.threadId as ThreadId;
    const linkEnvironmentId = link.environmentId as EnvironmentId | null;
    const looking = lookingToast(gt`Looking for the thread…`);
    const report = looking.report;
    const follow = async () => {
      let target = threadLinkTarget(link, readKnownThreads());
      if (target === null) {
        looking.show();
        await waitForLists(signal, !localEnvironmentDisabled);
        if (signal.aborted) return;
        target = threadLinkTarget(link, readKnownThreads());
      }
      let parentKey: string | null = null;
      if (target === null || !readTagFilterView().isListed(threadKey(target))) {
        looking.show();
        const outcome = await findUnlistedThread(threadId, linkEnvironmentId, signal);
        if (outcome === null || signal.aborted) return;
        if (outcome.kind !== "open") {
          report(unlistedThreadToast(outcome));
          return;
        }
        target = outcome.threadRef;
        parentKey = outcome.visibilityParentKey;
      }
      // The thread route would send a thread the tag filter hides back home, so say so instead.
      if (hiddenByTagFilter(target, parentKey, readTagFilterView())) {
        report(
          stackedThreadToast({
            type: "error",
            title: gt`Could not open the thread`,
            description: gt`It's hidden by the tag filter.`,
          }),
        );
        return;
      }
      beforeNavigate();
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target),
      });
    };
    // An unexpected failure is reported like any other link's, unless the link was cancelled.
    // A link that ends any other way, opened or cancelled, takes its loading toast with it.
    await follow()
      .catch((error: unknown) => {
        if (!signal.aborted) report(failureToast(thrownErrorMessage(error, m) ?? url));
      })
      .finally(looking.close);
  };

  // fork: a thread link is cancelled by the next link, queued or running, by Alice moving to
  // another page while it runs, or by the coordinator going away, so a slow lookup never acts late
  // or holds the links behind it. The app's own launch redirects don't cancel it (watchForLeaving).
  const runThreadLink = async (link: ThreadLink, url: string, pending: AbortController) => {
    const lifetime = lifetimeRef.current;
    if (lifetime === null || lifetime.signal.aborted || pending.signal.aborted) return;
    const signal = AbortSignal.any([pending.signal, lifetime.signal]);
    const stopWatchingRoute = watchForLeaving(router.history, () => pending.abort());
    await openThreadLink(link, url, signal, stopWatchingRoute).finally(() => {
      stopWatchingRoute();
      if (pendingThreadLinkRef.current === pending) pendingThreadLinkRef.current = null;
    });
  };

  const openInBrowser = useEffectEvent(async (url: string) => {
    const routeParams = router.state.matches.at(-1)?.params ?? {};
    const isFile = url.startsWith("file:");
    // Only this machine's environment serves files, so fail before starting a thread.
    if (isFile && httpBaseUrl === null) {
      reportFailure(url);
      return;
    }
    const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
    const activeThreadRef = routeThreadRef(routeParams);
    const threadRef =
      threadShowingBrowser(activeThreadRef, isFile ? primaryEnvironmentId : null) ??
      (await startThread(
        url,
        // Files need this machine's environment; a webpage follows the thread on screen.
        isFile ? primaryEnvironmentId : (activeThreadRef?.environmentId ?? null),
      ));
    if (threadRef === null) return;
    const result = isFile
      ? httpBaseUrl === null
        ? null
        : await openFileInPreview({
            threadRef,
            filePath: decodeURIComponent(new URL(url).pathname),
            workspaceRoot: undefined,
            httpBaseUrl,
            createAssetUrl,
            openPreview,
          })
      : await openUrlInPreview({ threadRef, url, openPreview });
    if (result === null) {
      reportFailure(url);
      return;
    }
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      reportFailure(url, thrownErrorMessage(error, m) ?? url);
    }
  });

  const openLink = useEffectEvent(async (url: string) => {
    const pairingUrl = readPairingAppLink(url);
    if (pairingUrl !== null) {
      await pairFromLink(pairingUrl);
      return;
    }
    const appPath = promptLinkAppPath(url);
    if (appPath !== null) {
      // router.navigate would reserialize the prompt query before history keeps it.
      router.history.push(appPath);
      return;
    }
    const routeParams = router.state.matches.at(-1)?.params ?? {};
    const routeTarget = resolveThreadRouteTarget(routeParams);
    const activeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : undefined;
    const activeThread = activeThreadRef ? readThreadShell(activeThreadRef) : null;
    const activeProject =
      activeThread && activeThreadRef
        ? readProject(scopeProjectRef(activeThreadRef.environmentId, activeThread.projectId))
        : null;
    const commitThreadRef =
      activeThread &&
      sourceControlClients.parseCommitUrl(url, activeProject?.repositoryIdentity?.provider) !== null
        ? activeThreadRef
        : undefined;
    // A commit the thread's workspace lacks continues here, after its lookup.
    const openUnavailableCommit = () => {
      queueRef.current = queueRef.current.then(() => openInBrowser(url)).catch(() => undefined);
    };
    if (openChangeRequest(externalClick, url, commitThreadRef, undefined, openUnavailableCommit))
      return;
    await openInBrowser(url);
  });

  const receiveLink = useEffectEvent((url: string) => {
    // fork: a new link means the user has moved on from a thread link still queued or looked up.
    pendingThreadLinkRef.current?.abort();
    // fork: the vault's `t3-thread://` links open their thread (see FORK.md).
    const threadLink = readThreadLink(url);
    const thread =
      threadLink === null ? null : { link: threadLink, pending: new AbortController() };
    pendingThreadLinkRef.current = thread?.pending ?? null;
    const lifetime = lifetimeRef.current?.signal;
    // A connected server publishes its config before its project snapshot, so a source control
    // link delivered at launch would miss its project and fall through to the browser. Hold
    // those links until discovery settles; an ordinary link never waits for it.
    const hold =
      openPullRequestsInApp &&
      (sourceControlClients.parseChangeRequestUrl(url) !== null ||
        sourceControlClients.parseCommitUrl(url) !== null)
        ? projectsSettled(lifetime)
        : Promise.resolve();
    void hold.then(() => {
      if (lifetime?.aborted) return;
      queueRef.current = queueRef.current
        .then(() =>
          thread === null ? openLink(url) : runThreadLink(thread.link, url, thread.pending),
        )
        .catch(() => undefined);
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop web link opens over the bridge and marks the renderer ready
  useEffect(() => {
    if (!ready || webLinks === undefined) return;
    let subscribed = true;
    const lifetime = new AbortController();
    lifetimeRef.current = lifetime;
    const unsubscribe = webLinks.onOpen(receiveLink);
    queueMicrotask(() => {
      if (subscribed) void webLinks.setReady(true).catch(() => undefined);
    });
    return () => {
      subscribed = false;
      lifetime.abort();
      if (lifetimeRef.current === lifetime) lifetimeRef.current = null;
      void webLinks.setReady(false).catch(() => undefined);
      unsubscribe();
    };
  }, [ready, webLinks]);

  return null;
}
