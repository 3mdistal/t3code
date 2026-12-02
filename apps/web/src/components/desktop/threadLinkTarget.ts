import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type ThreadSnapshotLoadResult,
  visibilityParentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { ThreadLink } from "@t3tools/shared/promptLinks";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export interface KnownThreads {
  readonly threadRefs: ReadonlyArray<ScopedThreadRef>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

/**
 * fork: the thread a `t3-thread://` link opens straight from the thread lists. Only a connected
 * machine's list counts: a disconnected one can still hold rows cached from before. A link without
 * an environment takes the connected machine whose list has the thread, preferring this one; `null`
 * means no connected list has it, and the caller asks the connected machines for it (see FORK.md).
 */
export function threadLinkTarget(link: ThreadLink, known: KnownThreads): ScopedThreadRef | null {
  const threadId = link.threadId as ThreadId;
  if (link.environmentId !== null) {
    return known.connectedEnvironmentIds.includes(link.environmentId as EnvironmentId)
      ? scopeThreadRef(link.environmentId as EnvironmentId, threadId)
      : null;
  }
  const listed = known.threadRefs.filter(
    (ref) => ref.threadId === threadId && known.connectedEnvironmentIds.includes(ref.environmentId),
  );
  return (
    listed.find((ref) => ref.environmentId === known.primaryEnvironmentId) ?? listed[0] ?? null
  );
}

/**
 * fork: what one connected machine said when asked for a thread no list has: it has it (with the
 * thread the tag filter judges it by, if any), has it archived, doesn't have it, or didn't answer.
 */
export type ThreadLookup =
  | { readonly kind: "found"; readonly visibilityParentKey: string | null }
  | { readonly kind: "archived" }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown" };

export const UNKNOWN_THREAD_LOOKUP: ThreadLookup = { kind: "unknown" };

/** The thread page's detail load asks again this soon after a 404 (threads.ts). */
const THREAD_LOOKUP_RETRY_DELAY: Duration.Input = "250 millis";

function readThreadSnapshot(
  environmentId: EnvironmentId,
  result: ThreadSnapshotLoadResult,
): ThreadLookup {
  if (result._tag === "missing") return { kind: "missing" };
  if (result._tag === "unavailable") return UNKNOWN_THREAD_LOOKUP;
  const { thread } = result.snapshot.projection;
  if (thread.deletedAt !== null) return { kind: "missing" };
  if (thread.archivedAt !== null) return { kind: "archived" };
  return { kind: "found", visibilityParentKey: visibilityParentKey(environmentId, thread) };
}

/**
 * fork: asks one machine's server for the thread through the snapshot load the thread page uses,
 * so the answer is this request's, never a projection cached from before. A 404 can mean the
 * thread isn't created yet, so, like the thread page, it asks once more before calling it missing.
 */
export const confirmThreadLookup = Effect.fn("ThreadLink.confirmLookup")(function* (
  environmentId: EnvironmentId,
  load: Effect.Effect<ThreadSnapshotLoadResult>,
) {
  const first = yield* load;
  if (first._tag !== "missing") return readThreadSnapshot(environmentId, first);
  yield* Effect.sleep(THREAD_LOOKUP_RETRY_DELAY);
  return readThreadSnapshot(environmentId, yield* load);
});

export interface UnlistedThreadInput {
  readonly threadId: ThreadId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** The machine a v2 link names; `null` for a v1 link, whose thread may be on any of them. */
  readonly linkEnvironmentId: EnvironmentId | null;
  /** Each asked machine's answer so far, with its name. */
  readonly lookups: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly lookup: ThreadLookup;
  }>;
  /** The saved machines, with their names. */
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  /** Machines whose thread list has the thread, from before T3 lost them. */
  readonly listedOn: ReadonlyArray<EnvironmentId>;
  /** False while the list of saved machines itself is still loading. */
  readonly catalogReady: boolean;
}

export type UnlistedThreadOutcome =
  | {
      readonly kind: "open";
      readonly threadRef: ScopedThreadRef;
      readonly visibilityParentKey: string | null;
    }
  | { readonly kind: "archived"; readonly label: string }
  /** The thread is on this saved machine, which T3 can't reach now. */
  | { readonly kind: "unreachable"; readonly label: string }
  /** The thread may be on one of these saved machines, which T3 couldn't check. */
  | { readonly kind: "unchecked"; readonly labels: ReadonlyArray<string> }
  /** A v2 link names a machine this app has never saved. */
  | { readonly kind: "unknown-machine" }
  | { readonly kind: "machines-loading" }
  | { readonly kind: "not-found" };

/**
 * fork: a link's thread that no connected thread list has: open it where a machine has it, or say
 * why the link stays put (see FORK.md). The machine a v2 link names, or one whose list had a v1
 * link's thread, is where it is. Only a ready catalog whose machines all answered makes "not found".
 */
export function unlistedThreadOutcome(input: UnlistedThreadInput): UnlistedThreadOutcome {
  const primaryFirst = [...input.lookups].sort(
    (left, right) =>
      Number(right.environmentId === input.primaryEnvironmentId) -
      Number(left.environmentId === input.primaryEnvironmentId),
  );
  for (const entry of primaryFirst) {
    if (entry.lookup.kind === "found") {
      return {
        kind: "open",
        threadRef: scopeThreadRef(entry.environmentId, input.threadId),
        visibilityParentKey: entry.lookup.visibilityParentKey,
      };
    }
  }
  const archived = primaryFirst.find((entry) => entry.lookup.kind === "archived");
  if (archived !== undefined) return { kind: "archived", label: archived.label };
  const answer = (environmentId: EnvironmentId) =>
    input.lookups.find((entry) => entry.environmentId === environmentId);
  const label = (environmentId: EnvironmentId) =>
    answer(environmentId)?.label ??
    input.machines.find((machine) => machine.environmentId === environmentId)?.label;
  if (input.linkEnvironmentId !== null) {
    if (answer(input.linkEnvironmentId)?.lookup.kind === "missing") return { kind: "not-found" };
    const home = label(input.linkEnvironmentId);
    if (home !== undefined) return { kind: "unreachable", label: home };
    return input.catalogReady ? { kind: "unknown-machine" } : { kind: "machines-loading" };
  }
  const listedHome = input.listedOn
    .filter((environmentId) => answer(environmentId)?.lookup.kind !== "missing")
    .map(label)
    .find((home) => home !== undefined);
  if (listedHome !== undefined) return { kind: "unreachable", label: listedHome };
  const labels = [
    ...input.machines
      .filter((machine) => answer(machine.environmentId) === undefined)
      .map((machine) => machine.label),
    ...input.lookups.filter((entry) => entry.lookup.kind === "unknown").map((entry) => entry.label),
  ];
  if (labels.length > 0) return { kind: "unchecked", labels };
  return input.catalogReady ? { kind: "not-found" } : { kind: "machines-loading" };
}

export interface TagFilterView {
  /** Whether any connected machine is hiding tagged threads. */
  readonly hidingAnywhere: boolean;
  /** Listed threads the tag filter hides, by `threadKey`. */
  readonly hiddenKeys: ReadonlySet<string>;
  /** Whether the thread list has this thread, by `threadKey`. */
  readonly isListed: (key: string) => boolean;
}

/**
 * fork: whether the thread route would send this thread home because of the tag filter: a listed
 * thread the filter hides, or, while any machine hides tags, a thread off the list that isn't the
 * child of a listed, visible parent. Twin of `hiddenByTagFilter` and `offShellBlocked` in
 * ThreadRouteView.tsx, which reads the same atoms through hooks; change the two together.
 */
export function hiddenByTagFilter(
  target: ScopedThreadRef,
  parentKey: string | null,
  view: TagFilterView,
): boolean {
  const key = threadKey(target);
  if (view.hiddenKeys.has(key)) return true;
  if (view.isListed(key) || !view.hidingAnywhere) return false;
  return !(parentKey !== null && view.isListed(parentKey) && !view.hiddenKeys.has(parentKey));
}
