import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import type { ThreadLink } from "@t3tools/shared/promptLinks";

export interface KnownThreads {
  readonly threadRefs: ReadonlyArray<ScopedThreadRef>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

/**
 * fork: the thread a `t3-thread://` link opens straight from the thread lists. A link without an
 * environment takes the one whose thread list has the thread, preferring this machine's; `null`
 * means no list has it, and the caller asks the connected machines for it (see FORK.md).
 */
export function threadLinkTarget(link: ThreadLink, known: KnownThreads): ScopedThreadRef | null {
  const threadId = link.threadId as ThreadId;
  if (link.environmentId !== null) {
    return known.connectedEnvironmentIds.includes(link.environmentId as EnvironmentId)
      ? scopeThreadRef(link.environmentId as EnvironmentId, threadId)
      : null;
  }
  const listed = known.threadRefs.filter((ref) => ref.threadId === threadId);
  return (
    listed.find((ref) => ref.environmentId === known.primaryEnvironmentId) ?? listed[0] ?? null
  );
}

/**
 * fork: what one connected machine said when asked for a thread no list has: it has it, has it
 * archived, doesn't have it (or deleted it), or didn't answer in time.
 */
export type ThreadLookup = "found" | "archived" | "missing" | "unknown";

export interface UnlistedThreadInput {
  readonly threadId: ThreadId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** Each connected machine's answer, with its name. */
  readonly lookups: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly lookup: ThreadLookup;
  }>;
  /** Saved machines that aren't connected, so weren't asked. */
  readonly unconnectedLabels: ReadonlyArray<string>;
}

export type UnlistedThreadOutcome =
  | { readonly kind: "open"; readonly threadRef: ScopedThreadRef }
  | { readonly kind: "archived"; readonly label: string }
  | { readonly kind: "unreachable"; readonly labels: ReadonlyArray<string> }
  | { readonly kind: "not-found" };

/**
 * fork: a v1 link's thread that no thread list has. It opens where a machine has it, and
 * otherwise the link says why it stays put instead of landing on the new-thread screen: the
 * thread is archived, it may be on a machine that isn't answering, or no machine has it.
 */
export function unlistedThreadOutcome(input: UnlistedThreadInput): UnlistedThreadOutcome {
  const primaryFirst = [...input.lookups].sort(
    (left, right) =>
      Number(right.environmentId === input.primaryEnvironmentId) -
      Number(left.environmentId === input.primaryEnvironmentId),
  );
  const found = primaryFirst.find((entry) => entry.lookup === "found");
  if (found !== undefined) {
    return { kind: "open", threadRef: scopeThreadRef(found.environmentId, input.threadId) };
  }
  const archived = primaryFirst.find((entry) => entry.lookup === "archived");
  if (archived !== undefined) return { kind: "archived", label: archived.label };
  const labels = [
    ...input.unconnectedLabels,
    ...input.lookups.filter((entry) => entry.lookup === "unknown").map((entry) => entry.label),
  ];
  return labels.length > 0 ? { kind: "unreachable", labels } : { kind: "not-found" };
}
