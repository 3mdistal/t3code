import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { ThreadSnapshotLoader } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { connectionAtomRuntime } from "../../connection/runtime";
import { confirmThreadLookup, type ThreadLookup, UNKNOWN_THREAD_LOOKUP } from "./threadLinkTarget";

/** fork: how long a thread link waits for thread lists that are still loading (see FORK.md). */
export const THREAD_LINK_LIST_WAIT_MS = 5_000;
/** fork: how long a thread link waits for a connected machine to say whether it has the thread. */
export const THREAD_LINK_LOOKUP_WAIT_MS = 5_000;

/**
 * fork: asks one connected machine's server for a thread by ID, with the snapshot loader the
 * thread page's detail load uses, and confirms a 404 the way that load does (see FORK.md).
 */
export const lookUpThreadInEnvironment = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Effect.Effect<
  ThreadLookup,
  never,
  EnvironmentRegistry.EnvironmentRegistry | ThreadSnapshotLoader
> =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const loader = yield* ThreadSnapshotLoader;
        const prepared = yield* Stream.concat(
          Stream.fromEffect(SubscriptionRef.get(supervisor.prepared)),
          SubscriptionRef.changes(supervisor.prepared),
        ).pipe(
          Stream.filter(Option.isSome),
          Stream.map((value) => value.value),
          Stream.runHead,
        );
        if (Option.isNone(prepared)) return UNKNOWN_THREAD_LOOKUP;
        return yield* confirmThreadLookup(environmentId, loader.load(prepared.value, threadId));
      }),
    ),
  ).pipe(Effect.orElseSucceed(() => UNKNOWN_THREAD_LOOKUP));

const lookupFamily = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  // Unmounting cancels the request, and the next link asks the server again.
  return connectionAtomRuntime
    .atom(lookUpThreadInEnvironment(environmentId, threadId))
    .pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-link-lookup:${key}`));
});

/** fork: one machine's answer for a thread link, asked while something reads it. */
export const threadLinkLookupAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
  lookupFamily(threadKey({ environmentId, threadId }));
