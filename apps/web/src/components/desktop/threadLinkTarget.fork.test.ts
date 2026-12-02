import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadSnapshotLoadResult } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  confirmThreadLookup,
  hiddenByTagFilter,
  type KnownThreads,
  type TagFilterView,
  type ThreadLookup,
  threadLinkTarget,
  type UnlistedThreadInput,
  unlistedThreadOutcome,
} from "./threadLinkTarget";

const here = "env-here" as EnvironmentId;
const remote = "env-remote" as EnvironmentId;
const ref = (environmentId: EnvironmentId, threadId: string): ScopedThreadRef => ({
  environmentId,
  threadId: threadId as ThreadId,
});
const known = (overrides: Partial<KnownThreads> = {}): KnownThreads => ({
  threadRefs: [ref(here, "a"), ref(remote, "b")],
  primaryEnvironmentId: here,
  connectedEnvironmentIds: [here, remote],
  ...overrides,
});
const key = (environmentId: string, threadId: string) =>
  threadKey(ref(environmentId as EnvironmentId, threadId));
const link = (threadId: string, environmentId: string | null = null) => ({
  environmentId,
  threadId,
});

describe("threadLinkTarget", () => {
  it("opens a v1 link's thread on the connected machine whose list has it", () => {
    expect(threadLinkTarget(link("b"), known())).toEqual(ref(remote, "b"));
    expect(threadLinkTarget(link("a"), known())).toEqual(ref(here, "a"));
  });

  it("prefers this machine when two environments list the thread", () => {
    const threadRefs = [ref(remote, "a"), ref(here, "a")];
    expect(threadLinkTarget(link("a"), known({ threadRefs }))).toEqual(ref(here, "a"));
  });

  it("guesses no machine for a thread no list has", () => {
    expect(threadLinkTarget(link("unlisted"), known())).toBeNull();
  });

  it("ignores a list cached from a machine that isn't connected now", () => {
    const threadRefs = [ref(remote, "a"), ref(here, "a")];
    expect(
      threadLinkTarget(link("a"), known({ threadRefs, connectedEnvironmentIds: [remote] })),
    ).toEqual(ref(remote, "a"));
    expect(threadLinkTarget(link("b"), known({ connectedEnvironmentIds: [here] }))).toBeNull();
  });

  it("opens a v2 link only while its machine is connected", () => {
    expect(threadLinkTarget(link("x", remote), known())).toEqual(ref(remote, "x"));
    expect(threadLinkTarget(link("x", "env-gone"), known())).toBeNull();
  });
});

const found: ThreadLookup = { kind: "found", visibilityParentKey: null };
const missing: ThreadLookup = { kind: "missing" };
const archived: ThreadLookup = { kind: "archived" };
const unknown: ThreadLookup = { kind: "unknown" };

describe("unlistedThreadOutcome", () => {
  const threadId = "fe526ea4" as ThreadId;
  const pc = "env-pc" as EnvironmentId;
  const machines = [
    { environmentId: here, label: "teenylilmac" },
    { environmentId: remote, label: "vps" },
    { environmentId: pc, label: "teenylilpc" },
  ];
  const input = (
    lookups: ReadonlyArray<readonly [EnvironmentId, string, ThreadLookup]>,
    overrides: Partial<UnlistedThreadInput> = {},
  ): UnlistedThreadInput => ({
    threadId,
    primaryEnvironmentId: here,
    linkEnvironmentId: null,
    lookups: lookups.map(([environmentId, label, lookup]) => ({ environmentId, label, lookup })),
    machines,
    listedOn: [],
    catalogReady: true,
    ...overrides,
  });
  const everyoneMissing = [
    [here, "teenylilmac", missing],
    [remote, "vps", missing],
    [pc, "teenylilpc", missing],
  ] as const;

  it("opens the thread on the machine that has it, preferring this one", () => {
    expect(
      unlistedThreadOutcome(
        input([
          [here, "teenylilmac", missing],
          [remote, "vps", { kind: "found", visibilityParentKey: key("env-remote", "parent") }],
        ]),
      ),
    ).toEqual({
      kind: "open",
      threadRef: ref(remote, threadId),
      visibilityParentKey: key("env-remote", "parent"),
    });
    expect(
      unlistedThreadOutcome(
        input([
          [remote, "vps", found],
          [here, "teenylilmac", found],
        ]),
      ),
    ).toEqual({ kind: "open", threadRef: ref(here, threadId), visibilityParentKey: null });
  });

  it("names the machines T3 couldn't check when no connected one has the thread", () => {
    expect(
      unlistedThreadOutcome(
        input([
          [here, "teenylilmac", missing],
          [remote, "vps", missing],
        ]),
      ),
    ).toEqual({ kind: "unchecked", labels: ["teenylilpc"] });
    expect(
      unlistedThreadOutcome(
        input([
          [here, "teenylilmac", missing],
          [remote, "vps", unknown],
        ]),
      ),
    ).toEqual({ kind: "unchecked", labels: ["teenylilpc", "vps"] });
  });

  it("says the thread is on a machine T3 can't reach when that machine's list had it", () => {
    expect(
      unlistedThreadOutcome(
        input(
          [
            [here, "teenylilmac", missing],
            [remote, "vps", missing],
          ],
          { listedOn: [pc] },
        ),
      ),
    ).toEqual({ kind: "unreachable", label: "teenylilpc" });
  });

  it("says the thread wasn't found only when every saved machine answered without it", () => {
    expect(unlistedThreadOutcome(input(everyoneMissing))).toEqual({ kind: "not-found" });
    expect(unlistedThreadOutcome(input([], { machines: [] }))).toEqual({ kind: "not-found" });
  });

  it("never says not found while the list of saved machines is still loading", () => {
    expect(unlistedThreadOutcome(input([], { machines: [], catalogReady: false }))).toEqual({
      kind: "machines-loading",
    });
    expect(unlistedThreadOutcome(input(everyoneMissing, { catalogReady: false }))).toEqual({
      kind: "machines-loading",
    });
  });

  it("says where an archived thread is, even while another machine isn't answering", () => {
    expect(unlistedThreadOutcome(input([[here, "teenylilmac", archived]]))).toEqual({
      kind: "archived",
      label: "teenylilmac",
    });
  });

  describe("a v2 link, which names its machine", () => {
    const onPc = { linkEnvironmentId: pc } as const;

    it("names its saved machine when T3 can't reach it or it doesn't answer", () => {
      expect(unlistedThreadOutcome(input([], onPc))).toEqual({
        kind: "unreachable",
        label: "teenylilpc",
      });
      expect(unlistedThreadOutcome(input([[pc, "teenylilpc", unknown]], onPc))).toEqual({
        kind: "unreachable",
        label: "teenylilpc",
      });
    });

    it("says its machine isn't one this app has been connected to", () => {
      const gone = { linkEnvironmentId: "env-gone" as EnvironmentId };
      expect(unlistedThreadOutcome(input([], gone))).toEqual({ kind: "unknown-machine" });
      expect(unlistedThreadOutcome(input([], { ...gone, catalogReady: false }))).toEqual({
        kind: "machines-loading",
      });
    });

    it("takes its own machine's answer, whatever the others say", () => {
      expect(unlistedThreadOutcome(input([[pc, "teenylilpc", missing]], onPc))).toEqual({
        kind: "not-found",
      });
      expect(unlistedThreadOutcome(input([[pc, "teenylilpc", archived]], onPc))).toEqual({
        kind: "archived",
        label: "teenylilpc",
      });
    });
  });
});

describe("confirmThreadLookup", () => {
  const present = (thread: Record<string, unknown>): ThreadSnapshotLoadResult =>
    ({
      _tag: "present",
      snapshot: {
        snapshotSequence: 1,
        projection: {
          thread: {
            archivedAt: null,
            deletedAt: null,
            delegatedFrom: undefined,
            lineage: { parentThreadId: null },
            ...thread,
          },
        },
      },
    }) as never;
  const loads = (...results: ThreadSnapshotLoadResult[]) => {
    let calls = 0;
    const load = Effect.sync(() => results[Math.min(calls++, results.length - 1)]!);
    return { load, calls: () => calls };
  };
  /** Runs a lookup past the thread page's 250 ms retry after a 404. */
  const run = Effect.fn(function* (load: Effect.Effect<ThreadSnapshotLoadResult>) {
    const fiber = yield* Effect.forkChild(confirmThreadLookup(here, load));
    yield* TestClock.adjust("250 millis");
    return yield* Fiber.join(fiber);
  });

  it.effect("asks again after a 404 and opens a thread that exists by then", () =>
    Effect.gen(function* () {
      const server = loads({ _tag: "missing" }, present({}));
      expect(yield* run(server.load)).toEqual(found);
      expect(server.calls()).toBe(2);
    }),
  );

  it.effect("calls a thread missing only when the second ask still 404s", () =>
    Effect.gen(function* () {
      const server = loads({ _tag: "missing" }, { _tag: "missing" });
      expect(yield* run(server.load)).toEqual(missing);
      expect(server.calls()).toBe(2);
    }),
  );

  it.effect("waits out the retry delay before asking again", () =>
    Effect.gen(function* () {
      const server = loads({ _tag: "missing" }, present({}));
      const fiber = yield* Effect.forkChild(confirmThreadLookup(here, server.load));
      yield* TestClock.adjust("249 millis");
      expect(server.calls()).toBe(1);
      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(fiber)).toEqual(found);
    }),
  );

  it.effect("reads archived and deleted threads from the server's answer, asking once", () =>
    Effect.gen(function* () {
      const archivedServer = loads(present({ archivedAt: "2026-12-01T00:00:00Z" }));
      expect(yield* run(archivedServer.load)).toEqual(archived);
      expect(archivedServer.calls()).toBe(1);
      expect(yield* run(loads(present({ deletedAt: "2026-12-01T00:00:00Z" })).load)).toEqual(
        missing,
      );
    }),
  );

  it.effect("treats a server that couldn't answer as unknown", () =>
    Effect.gen(function* () {
      expect(yield* run(loads({ _tag: "unavailable" }).load)).toEqual(unknown);
    }),
  );

  it.effect("names the parent a delegated or child thread takes its visibility from", () =>
    Effect.gen(function* () {
      const server = loads(
        present({ delegatedFrom: { environmentId: "env-other", threadId: "parent" } }),
      );
      expect(yield* run(server.load)).toEqual({
        kind: "found",
        visibilityParentKey: key("env-other", "parent"),
      });
    }),
  );
});

describe("hiddenByTagFilter", () => {
  const target = ref(here, "child");
  const view = ({
    listed = [],
    ...overrides
  }: Partial<TagFilterView> & { listed?: string[] } = {}): TagFilterView => ({
    hidingAnywhere: false,
    hiddenKeys: new Set(),
    isListed: (threadKey) => listed.includes(threadKey),
    ...overrides,
  });

  it("hides a listed thread the filter hides, and nothing while no machine hides tags", () => {
    expect(
      hiddenByTagFilter(
        target,
        null,
        view({
          listed: [key("env-here", "child")],
          hiddenKeys: new Set([key("env-here", "child")]),
        }),
      ),
    ).toBe(true);
    expect(hiddenByTagFilter(target, null, view({ listed: [key("env-here", "child")] }))).toBe(
      false,
    );
    expect(hiddenByTagFilter(target, null, view())).toBe(false);
  });

  it("while hiding, opens an off-list thread only under a listed, visible parent", () => {
    const hiding = { hidingAnywhere: true } as const;
    expect(hiddenByTagFilter(target, null, view(hiding))).toBe(true);
    expect(hiddenByTagFilter(target, key("env-here", "parent"), view(hiding))).toBe(true);
    expect(
      hiddenByTagFilter(
        target,
        key("env-here", "parent"),
        view({ ...hiding, listed: [key("env-here", "parent")] }),
      ),
    ).toBe(false);
    expect(
      hiddenByTagFilter(
        target,
        key("env-here", "parent"),
        view({
          ...hiding,
          listed: [key("env-here", "parent")],
          hiddenKeys: new Set([key("env-here", "parent")]),
        }),
      ),
    ).toBe(true);
  });
});
