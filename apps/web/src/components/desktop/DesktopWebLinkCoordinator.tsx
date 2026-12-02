import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { promptLinkAppPath, readThreadLink, type ThreadLink } from "@t3tools/shared/promptLinks";
import { readPairingAppLink, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { useRouter } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import * as Stream from "effect/Stream";
import { useMessages, useGT, useLocale } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { openFileInPreview, openUrlInPreview } from "../../browser/openFileInPreview";
import { isPreviewAvailableFor } from "../../browser/previewRuntime";
import { requestConfirmDialog } from "../../confirmDialog";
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
import { environmentThreadShells, environmentThreadStateAtom } from "../../state/threads";
import { previewEnvironment } from "../../state/preview";
import { allReachableShellsLiveAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  type KnownThreads,
  type ThreadLookup,
  threadLinkTarget,
  type UnlistedThreadOutcome,
  unlistedThreadOutcome,
} from "./threadLinkTarget";

/** A link handed over by the OS is a plain click: nothing about it asks for the browser. */
const externalClick = {
  preventDefault() {},
  stopPropagation() {},
  metaKey: false,
  ctrlKey: false,
};

/** Resolves once every reachable environment has reported its projects or settled offline. */
const projectsSettled = (): Promise<void> =>
  Effect.runPromise(
    AtomRegistry.toStream(appAtomRegistry, allReachableShellsLiveAtom).pipe(
      Stream.filter((settled) => settled),
      Stream.runHead,
      Effect.asVoid,
    ),
  );

/** fork: how long a thread link waits for thread lists that are still loading (see FORK.md). */
const THREAD_LINK_WAIT_MS = 5_000;
/** fork: how long a thread link waits for a connected machine to say whether it has the thread. */
const THREAD_LOOKUP_WAIT = "5 seconds";

/**
 * fork: asks one connected machine for a thread no list has, through the same detail load the
 * thread page uses, and reads its first settled answer (see FORK.md).
 */
const lookUpThread = (environmentId: EnvironmentId, threadId: ThreadId): Promise<ThreadLookup> =>
  Effect.runPromise(
    AtomRegistry.toStream(
      appAtomRegistry,
      environmentThreadStateAtom(environmentId, threadId),
    ).pipe(
      Stream.map((result): ThreadLookup | null => {
        if (!AsyncResult.isSuccess(result)) return null;
        const { status, data } = result.value;
        if (status === "deleted") return "missing";
        // A cached copy can predate an archive or a delete, so only a fresh load answers.
        if (status === "cached") return null;
        const thread = Option.getOrNull(data)?.thread;
        if (thread === undefined) return null;
        if (thread.deletedAt !== null) return "missing";
        return thread.archivedAt !== null ? "archived" : "found";
      }),
      Stream.filter((lookup): lookup is ThreadLookup => lookup !== null),
      Stream.runHead,
      Effect.map(Option.getOrElse((): ThreadLookup => "unknown")),
      Effect.timeoutOrElse({
        duration: THREAD_LOOKUP_WAIT,
        orElse: () => Effect.succeed<ThreadLookup>("unknown"),
      }),
    ),
  );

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

  const reportFailure = (url: string, description = url) =>
    toastManager.add(
      stackedThreadToast({ type: "error", title: gt`Could not open the link`, description }),
    );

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

  // fork: a v1 link's thread that no connected list has, asked of each connected machine. The
  // link opens it where one has it and otherwise says why it stays put (see FORK.md).
  const findUnlistedThread = async (threadId: ThreadId): Promise<UnlistedThreadOutcome> => {
    const environments = appAtomRegistry.get(environmentSummaries.environmentsAtom);
    const connected = environments.filter((entry) => entry.connectionState === "connected");
    const lookups = await Promise.all(
      connected.map(async (entry) => ({
        environmentId: entry.environmentId,
        label: entry.environmentLabel,
        lookup: await lookUpThread(entry.environmentId, threadId),
      })),
    );
    return unlistedThreadOutcome({
      threadId,
      primaryEnvironmentId: readPrimaryEnvironmentId(),
      lookups,
      unconnectedLabels: environments
        .filter((entry) => entry.connectionState !== "connected")
        .map((entry) => entry.environmentLabel),
    });
  };

  const reportUnlistedThread = (outcome: Exclude<UnlistedThreadOutcome, { kind: "open" }>) => {
    const title = gt("Could not open the thread");
    if (outcome.kind === "archived") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description: gt(
            "It's archived on {machine}. Unarchive it in Settings › Archive to open it.",
            {
              machine: outcome.label,
            },
          ),
        }),
      );
      return;
    }
    if (outcome.kind === "unreachable") {
      const machines = new Intl.ListFormat(locale, { type: "disjunction" }).format(outcome.labels);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title,
          description:
            outcome.labels.length === 1
              ? gt(
                  "No connected machine has it. It may be on {machines}, which isn't answering right now.",
                  { machines },
                )
              : gt(
                  "No connected machine has it. It may be on {machines}, which aren't answering right now.",
                  { machines },
                ),
        }),
      );
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt("Thread not found"),
        description: gt("No connected machine has this thread. It may have been deleted."),
      }),
    );
  };

  // fork: at launch the thread lists may still be loading, so a thread none lists waits for them
  // once, then asks the connected machines for it (see FORK.md).
  const openThreadLink = async (url: string, link: ThreadLink) => {
    let target = threadLinkTarget(link, readKnownThreads());
    if (target === null) {
      const waited = new Promise((resolve) => setTimeout(resolve, THREAD_LINK_WAIT_MS));
      await (localEnvironmentDisabled ? waited : Promise.race([projectsSettled(), waited]));
      target = threadLinkTarget(link, readKnownThreads());
    }
    if (target === null && link.environmentId !== null) {
      reportFailure(url, gt("No connected environment has this thread."));
      return;
    }
    if (target === null) {
      const outcome = await findUnlistedThread(link.threadId as ThreadId);
      if (outcome.kind !== "open") {
        reportUnlistedThread(outcome);
        return;
      }
      target = outcome.threadRef;
    }
    await router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(target),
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
    // fork: the vault's `t3-thread://` links open their thread (see FORK.md).
    const threadLink = readThreadLink(url);
    if (threadLink !== null) {
      await openThreadLink(url, threadLink);
      return;
    }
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
    // A connected server publishes its config before its project snapshot, so a source control
    // link delivered at launch would miss its project and fall through to the browser. Hold
    // those links until discovery settles; an ordinary link never waits for it.
    const hold =
      openPullRequestsInApp &&
      (sourceControlClients.parseChangeRequestUrl(url) !== null ||
        sourceControlClients.parseCommitUrl(url) !== null)
        ? projectsSettled()
        : Promise.resolve();
    void hold.then(() => {
      queueRef.current = queueRef.current.then(() => openLink(url)).catch(() => undefined);
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop web link opens over the bridge and marks the renderer ready
  useEffect(() => {
    if (!ready || webLinks === undefined) return;
    let subscribed = true;
    const unsubscribe = webLinks.onOpen(receiveLink);
    queueMicrotask(() => {
      if (subscribed) void webLinks.setReady(true).catch(() => undefined);
    });
    return () => {
      subscribed = false;
      void webLinks.setReady(false).catch(() => undefined);
      unsubscribe();
    };
  }, [ready, webLinks]);

  return null;
}
