import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { partitionThreadList } from "@t3tools/client-runtime/state/thread-list";
import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { planSidebarGroupMove } from "../Sidebar.logic";
import {
  activeGroupMoveMembers,
  clearSidebarViewFilters,
  countSidebarViewFilters,
  DEFAULT_SIDEBAR_VIEW,
  groupSidebarThreadsByStatus,
  groupSidebarThreadsByTag,
  matchesSidebarFilterQuery,
  matchesSidebarViewFilters,
  migrateSidebarViewV1,
  needsMeRank,
  NO_TAG_GROUP_KEY,
  orderSidebarFoldersByThreads,
  type SidebarStatusFilter,
  type SidebarView,
  type SidebarViewThreadFacts,
  countSidebarFilterFacets,
  sidebarPrFiltersOf,
  unlistedSidebarFilterPicks,
  sidebarStatusFilterOf,
  sidebarGroupNamesRowStatus,
  sidebarViewAllowsWorkingShelf,
  sortSidebarViewThreads,
} from "./sidebarView";

// fork: sidebar filter and sort, see FORK.md.

it("keeps a group below its neighbor when the first member returns from Working", () => {
  const now = "2026-06-02T00:00:00.000Z";
  const member = (id: string, group: string, key: string) =>
    makeThreadFixture({
      id: ThreadId.make(id),
      group: { id: group, name: group },
      activeOrderKey: key,
      activeOrderAt: now,
      createdAt: "2026-06-01T00:00:00.000Z",
    });
  const first = member("a", "group", "b");
  const second = member("b", "group", "c");
  const neighbor = member("c", "other", "m");
  const threads = [first, second, neighbor];
  const members = activeGroupMoveMembers([second], [first], threads);
  const assignments = planSidebarGroupMove({
    members: members.map((thread) => thread.id),
    target: { section: "active", bounds: { before: neighbor.id, after: null } },
    keysById: new Map(threads.map((thread) => [thread.id, thread.activeOrderKey])),
    reorderableKeys: new Set(threads.map((thread) => thread.id)),
  });
  const placed = threads.map((thread) => {
    const move = assignments?.find((entry) => entry.id === thread.id);
    return move ? { ...thread, activeOrderKey: move.orderKey } : thread;
  });
  const layout = partitionThreadList({
    threads: placed,
    now,
    workingShelfEnabled: true,
    includeGroupedInWorking: true,
    isWorking: () => false,
  });
  expect(layout.activeThreads.map((thread) => thread.id)).toEqual(["c", "a", "b"]);
});

const facts = (overrides: Partial<SidebarViewThreadFacts> = {}): SidebarViewThreadFacts => ({
  tags: [],
  status: "done",
  pinned: false,
  pullRequests: ["none"],
  machine: "pc",
  ...overrides,
});

const view = (overrides: Partial<SidebarView> = {}): SidebarView => ({
  ...DEFAULT_SIDEBAR_VIEW,
  ...overrides,
});

interface TestThread {
  readonly id: string;
  readonly status: SidebarStatusFilter;
  readonly unread: boolean;
  readonly tags: ReadonlyArray<string>;
}

const thread = (
  id: string,
  times: {
    created: string;
    sent?: string;
    completed?: string;
  },
  extra: Partial<TestThread> = {},
) =>
  ({
    id,
    environmentId: "env",
    createdAt: times.created,
    unsettledAt: null,
    latestUserAuthoredMessageAt: times.sent ?? null,
    latestRun:
      times.completed === undefined
        ? null
        : { requestedAt: times.sent ?? times.created, completedAt: times.completed },
    status: "done",
    unread: false,
    tags: [],
    ...extra,
  }) as unknown as EnvironmentThreadShell & TestThread;

describe("sidebar view filters", () => {
  it("matches any pick within a kind of filter, and every kind with picks", () => {
    const tagged = facts({ tags: ["Frontend"], status: "working", pinned: true });
    expect(matchesSidebarViewFilters(view(), facts())).toBe(true);
    expect(matchesSidebarViewFilters(view({ tags: ["frontend", "backend"] }), tagged)).toBe(true);
    expect(matchesSidebarViewFilters(view({ tags: ["backend"] }), tagged)).toBe(false);
    // A picked tag matches its own spacing only.
    const spaced = facts({ tags: ["waiting  on review"] });
    expect(matchesSidebarViewFilters(view({ tags: ["waiting  on review"] }), spaced)).toBe(true);
    expect(matchesSidebarViewFilters(view({ tags: ["waiting on review"] }), spaced)).toBe(false);
    expect(
      matchesSidebarViewFilters(view({ tags: ["frontend"], statuses: ["failed"] }), tagged),
    ).toBe(false);
    expect(
      matchesSidebarViewFilters(
        view({ statuses: ["failed", "working"], pinned: ["pinned"] }),
        tagged,
      ),
    ).toBe(true);
    expect(matchesSidebarViewFilters(view({ pullRequests: ["open"] }), tagged)).toBe(false);
    expect(
      matchesSidebarViewFilters(
        view({ pullRequests: ["open"] }),
        facts({ pullRequests: ["open"] }),
      ),
    ).toBe(true);
  });

  it("filters by pinned, not pinned, or both", () => {
    const pinned = facts({ pinned: true });
    const loose = facts();
    expect(matchesSidebarViewFilters(view({ pinned: ["pinned"] }), pinned)).toBe(true);
    expect(matchesSidebarViewFilters(view({ pinned: ["pinned"] }), loose)).toBe(false);
    expect(matchesSidebarViewFilters(view({ pinned: ["not-pinned"] }), pinned)).toBe(false);
    expect(matchesSidebarViewFilters(view({ pinned: ["not-pinned"] }), loose)).toBe(true);
    expect(matchesSidebarViewFilters(view({ pinned: ["pinned", "not-pinned"] }), loose)).toBe(true);
  });

  it("keeps only threads on a picked machine", () => {
    const onMac = facts({ machine: "mac" });
    expect(matchesSidebarViewFilters(view({ machines: ["mac"] }), onMac)).toBe(true);
    expect(matchesSidebarViewFilters(view({ machines: ["pc"] }), onMac)).toBe(false);
    expect(matchesSidebarViewFilters(view({ machines: ["pc", "mac"] }), onMac)).toBe(true);
  });

  it("matches a thread with several pull requests if any of them matches", () => {
    const several = facts({ pullRequests: ["open", "merged"] });
    expect(matchesSidebarViewFilters(view({ pullRequests: ["merged"] }), several)).toBe(true);
    expect(matchesSidebarViewFilters(view({ pullRequests: ["closed"] }), several)).toBe(false);
    expect(matchesSidebarViewFilters(view({ pullRequests: ["none"] }), several)).toBe(false);
    expect(matchesSidebarViewFilters(view({ pullRequests: ["none"] }), facts())).toBe(true);
  });

  it("reads a thread's pull request states, skipping ones dismissed from a stack", () => {
    const link = (state: string | null, source = "manual") => ({
      source,
      snapshot: state === null ? null : { state },
    });
    const prs = (...pullRequests: ReadonlyArray<ReturnType<typeof link>>) =>
      sidebarPrFiltersOf({
        pullRequests,
      } as unknown as Parameters<typeof sidebarPrFiltersOf>[0]);
    expect(prs()).toEqual(["none"]);
    expect(prs(link("merged"), link("open"))).toEqual(["open", "merged"]);
    expect(prs(link("open", "stack-dismissed"))).toEqual(["none"]);
    // Still has a pull request, just not one whose state has loaded.
    expect(prs(link(null))).toEqual([]);
  });

  it("counts threads for the Pinned, Pull request and Machine menus", () => {
    const threads = [
      { pinnedAt: "2026-01-01", environmentId: "pc", pullRequests: [] },
      {
        pinnedAt: null,
        environmentId: "mac",
        pullRequests: [
          { source: "manual", snapshot: { state: "open" } },
          { source: "manual", snapshot: { state: "merged" } },
        ],
      },
      { pinnedAt: null, environmentId: "pc", pullRequests: [] },
    ].map((extra, index) => ({
      ...thread(`t${index}`, { created: "2026-01-01T00:00:00Z" }),
      runtime: null,
      ...extra,
    })) as unknown as ReadonlyArray<EnvironmentThreadShell>;
    const facets = countSidebarFilterFacets(threads, () => []);
    expect(facets.pinned).toEqual([
      { value: "pinned", count: 1 },
      { value: "not-pinned", count: 2 },
    ]);
    expect(facets.pullRequests).toEqual([
      { value: "open", count: 1 },
      { value: "merged", count: 1 },
      { value: "closed", count: 0 },
      { value: "none", count: 2 },
    ]);
    expect([...facets.machines]).toEqual([
      ["pc", 2],
      ["mac", 1],
    ]);
  });

  it("carries a saved view over from before the Pinned and Pull request menus", () => {
    const {
      pinned: _pinned,
      pullRequests: _pullRequests,
      machines: _machines,
      ...rest
    } = view({
      tags: ["a"],
      sort: "newest",
      groupBy: "tag",
    });
    expect(migrateSidebarViewV1({ ...rest, pinnedOnly: true, openPrOnly: true })).toEqual(
      view({
        tags: ["a"],
        sort: "newest",
        groupBy: "tag",
        pinned: ["pinned"],
        pullRequests: ["open"],
      }),
    );
    expect(migrateSidebarViewV1({ ...rest, pinnedOnly: false, openPrOnly: false })).toEqual(
      view({ tags: ["a"], sort: "newest", groupBy: "tag" }),
    );
  });

  it("counts each picked value for the badge, and clearing keeps sort and grouping", () => {
    const busy = view({
      tags: ["a", "b"],
      statuses: ["failed"],
      pinned: ["pinned"],
      pullRequests: ["open", "none"],
      machines: ["mac"],
      sort: "newest",
      reverseSort: true,
      groupBy: "tag",
      collapsedGroups: ["tag:a"],
    });
    expect(countSidebarViewFilters(busy, 2)).toBe(9);
    expect(clearSidebarViewFilters(busy)).toEqual(
      view({ sort: "newest", reverseSort: true, groupBy: "tag", collapsedGroups: ["tag:a"] }),
    );
  });

  it("buckets thread statuses the way the folder dot does", () => {
    expect(sidebarStatusFilterOf("approval")).toBe("needs-you");
    expect(sidebarStatusFilterOf("input")).toBe("needs-you");
    expect(sidebarStatusFilterOf("limited")).toBe("needs-you");
    expect(sidebarStatusFilterOf("ready")).toBe("done");
    expect(matchesSidebarFilterQuery("Needs you", " need")).toBe(true);
    expect(matchesSidebarFilterQuery("frontend", "back")).toBe(false);
  });
});

describe("unlistedSidebarFilterPicks", () => {
  it("keeps a pick the menu no longer lists, so it can be unticked", () => {
    expect(unlistedSidebarFilterPicks(["Bugs", "gone"], ["bugs", "docs"])).toEqual(["gone"]);
    expect(unlistedSidebarFilterPicks([], ["bugs"])).toEqual([]);
  });
});

describe("sidebar view sorting", () => {
  const old = thread(
    "old",
    { created: "2026-01-01T00:00:00Z", sent: "2026-01-05T00:00:00Z" },
    { status: "needs-you" },
  );
  const fresh = thread(
    "fresh",
    { created: "2026-01-04T00:00:00Z", sent: "2026-01-04T00:00:00Z" },
    { status: "working" },
  );
  const finished = thread(
    "finished",
    {
      created: "2026-01-02T00:00:00Z",
      sent: "2026-01-02T00:00:00Z",
      completed: "2026-01-06T00:00:00Z",
    },
    { unread: true },
  );
  const threads = [fresh, finished, old];
  const ids = (list: ReadonlyArray<{ id: string }>) => list.map((entry) => entry.id);
  const rank = (entry: TestThread) => needsMeRank(entry.status, entry.unread);

  it("sorts by my latest message, needs me, last activity and age", () => {
    expect(ids(sortSidebarViewThreads(threads, "latest-message", rank))).toEqual([
      "old",
      "fresh",
      "finished",
    ]);
    expect(ids(sortSidebarViewThreads(threads, "needs-me", rank))).toEqual([
      "old",
      "finished",
      "fresh",
    ]);
    expect(ids(sortSidebarViewThreads(threads, "last-activity", rank))).toEqual([
      "finished",
      "old",
      "fresh",
    ]);
    expect(ids(sortSidebarViewThreads(threads, "newest", rank))).toEqual([
      "fresh",
      "finished",
      "old",
    ]);
  });

  it("reverses priority ties and dates without changing the input", () => {
    const tied = [
      ...threads,
      thread("also-fresh", { created: fresh.createdAt }, { status: "working" }),
    ];
    for (const sort of ["latest-message", "needs-me", "last-activity", "newest"] as const) {
      const forward = ids(sortSidebarViewThreads(tied, sort, rank));
      expect(ids(sortSidebarViewThreads(tied, sort, rank, true))).toEqual(forward.toReversed());
      expect(ids(tied)).toEqual(["fresh", "finished", "old", "also-fresh"]);
    }
  });

  it("orders folders by their top thread inside each tier, with empty folders last", () => {
    const sorted = sortSidebarViewThreads(threads, "newest", rank);
    const order = new Map(sorted.map((entry, index) => [entry, index] as const));
    const folders = [
      { name: "empty", tier: 1, threads: [] },
      { name: "has-old", tier: 1, threads: [old] },
      { name: "has-fresh", tier: 1, threads: [fresh] },
      { name: "pinned", tier: 0, threads: [old] },
      { name: "archived", tier: 2, threads: [finished] },
    ];
    expect(
      orderSidebarFoldersByThreads(folders, order, (folder) => folder.tier).map(
        (folder) => folder.name,
      ),
    ).toEqual(["pinned", "has-fresh", "has-old", "empty", "archived"]);
  });
});

describe("sidebar view grouping", () => {
  const a = thread("a", { created: "2026-01-01T00:00:00Z" }, { tags: ["backend", "Frontend"] });
  const b = thread("b", { created: "2026-01-01T00:00:00Z" }, { tags: ["frontend"] });
  const c = thread("c", { created: "2026-01-01T00:00:00Z" }, { status: "failed" });

  it("puts each thread in one tag folder, preferring a picked tag, and untagged last", () => {
    const groups = groupSidebarThreadsByTag([c, a, b], (entry) => entry.tags, ["FRONTEND"]);
    expect(groups.map((group) => [group.key, group.label, group.threads.map((t) => t.id)])).toEqual(
      [
        ["tag:frontend", "Frontend", ["a", "b"]],
        [NO_TAG_GROUP_KEY, "No tag", ["c"]],
      ],
    );
    expect(
      groupSidebarThreadsByTag([a, b], (entry) => entry.tags, []).map((group) => group.key),
    ).toEqual(["tag:backend", "tag:frontend"]);
    const late = thread("late", { created: "2026-01-01T00:00:00Z" }, { tags: ["zebra", "alpha"] });
    expect(
      groupSidebarThreadsByTag([late], (entry) => entry.tags, []).map((group) => group.key),
    ).toEqual(["tag:alpha"]);
  });

  it("groups by status, most urgent first, without empty folders", () => {
    const groups = groupSidebarThreadsByStatus([a, c, b], (entry) => entry.status);
    expect(groups.map((group) => [group.label, group.threads.map((t) => t.id)])).toEqual([
      ["Failed", ["c"]],
      ["Done", ["a", "b"]],
    ]);
  });
});

describe("sidebarGroupNamesRowStatus", () => {
  it("leaves the status to the heading when the heading says it", () => {
    expect(sidebarGroupNamesRowStatus({ status: "waiting" })).toBe(true);
    expect(sidebarGroupNamesRowStatus({ status: "done" })).toBe(true);
  });

  it("keeps it on the row when the heading covers several kinds, or none", () => {
    expect(sidebarGroupNamesRowStatus({ status: "needs-you" })).toBe(false);
    expect(sidebarGroupNamesRowStatus({ status: null })).toBe(false);
  });
});

describe("sidebarViewAllowsWorkingShelf", () => {
  it("keeps the Working section when grouping by project, tag or nothing", () => {
    for (const groupBy of ["project", "tag", "none"] as const) {
      expect(sidebarViewAllowsWorkingShelf({ groupBy, statuses: [] })).toBe(true);
    }
  });

  it("steps aside for status folders", () => {
    expect(sidebarViewAllowsWorkingShelf({ groupBy: "status", statuses: [] })).toBe(false);
  });

  it("steps aside for a status filter, so its matches aren't hidden in a closed shelf", () => {
    expect(sidebarViewAllowsWorkingShelf({ groupBy: "project", statuses: ["working"] })).toBe(
      false,
    );
  });
});
