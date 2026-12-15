import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  choosePoolMember,
  earliestPoolResetAtMs,
  poolMemberHealth,
  recheckablePoolMembers,
  rendezvousScore,
  routeModelSelection,
  unavailablePoolNotice,
  type PoolMemberHealth,
} from "./ProviderPoolRouting.ts";

const nowMs = Date.parse("2026-10-19T12:00:00.000Z");
const later = (minutes: number) => nowMs + minutes * 60_000;
const threadId = ThreadId.make("thread:routing");
const projectId = ProjectId.make("project:routing");
const id = ProviderInstanceId.make;
const claude = ProviderDriverKind.make("claudeAgent");

const member = (
  instanceId: string,
  overrides: Partial<PoolMemberHealth> = {},
): PoolMemberHealth => ({
  instanceId: id(instanceId),
  eligible: true,
  limitedUntilMs: null,
  usedPercent: null,
  sessionUsedPercent: null,
  weekResetsAtMs: null,
  continuationKey: `key:${instanceId}`,
  ...overrides,
});

const choose = (
  members: ReadonlyArray<PoolMemberHealth>,
  current: { instanceId: string; busy?: boolean } | null = null,
  excluded: ReadonlyArray<string> = [],
) =>
  choosePoolMember({
    members,
    threadId,
    current:
      current === null ? null : { instanceId: id(current.instanceId), busy: current.busy ?? false },
    excluded: new Set(excluded.map((entry) => id(entry))),
    nowMs,
  });

describe("choosePoolMember", () => {
  const a = member("a");
  const b = member("b");
  const c = member("c");

  it("ranks busy, then affinity, then a shared continuation, then spread", () => {
    const cooling = { limitedUntilMs: later(10) };
    assert.deepEqual(choose([{ ...a, ...cooling }, b], { instanceId: "a", busy: true }), {
      type: "member",
      instanceId: id("a"),
      reason: "busy",
    });
    assert.deepEqual(choose([a, b], { instanceId: "a" }), {
      type: "member",
      instanceId: id("a"),
      reason: "affinity",
    });
    assert.deepEqual(
      choose([{ ...a, ...cooling }, b, { ...c, continuationKey: a.continuationKey }], {
        instanceId: "a",
      }),
      { type: "member", instanceId: id("c"), reason: "same_continuation" },
    );
    assert.equal(choose([{ ...a, ...cooling }, b, c], { instanceId: "a" }).type, "member");
    assert.equal(choose([a, b, c]).type, "member");
  });

  it("spreads new threads deterministically and leaves other threads alone when a member cools", () => {
    const members = [a, b, c];
    const threads = Array.from({ length: 40 }, (_, index) => ThreadId.make(`thread:${index}`));
    const pick = (thread: ThreadId, pool: ReadonlyArray<PoolMemberHealth>) => {
      const decision = choosePoolMember({
        members: pool,
        threadId: thread,
        current: null,
        excluded: new Set(),
        nowMs,
      });
      return decision.type === "member" ? decision.instanceId : null;
    };
    const first = threads.map((thread) => pick(thread, members));
    assert.deepEqual(
      threads.map((thread) => pick(thread, members)),
      first,
    );
    assert.isAtLeast(new Set(first).size, 2);
    const withoutB = [a, { ...b, limitedUntilMs: later(5) }, c];
    for (const [index, thread] of threads.entries()) {
      if (first[index] !== "b") assert.equal(pick(thread, withoutB), first[index]);
      else assert.notEqual(pick(thread, withoutB), id("b"));
    }
    assert.equal(rendezvousScore(threadId, id("a")), rendezvousScore(threadId, id("a")));
  });

  it("spreads to the least-used member regardless of rendezvous score", () => {
    for (const [lessUsed, moreUsed] of [
      [a, b],
      [b, a],
    ] as const) {
      assert.deepEqual(
        choose([
          { ...moreUsed, usedPercent: 80 },
          { ...lessUsed, usedPercent: 20 },
        ]),
        { type: "member", instanceId: lessUsed.instanceId, reason: "spread" },
      );
    }
  });

  it("spends the week that resets soonest first, however much of it is used", () => {
    const soonest = { usedPercent: 79, sessionUsedPercent: 58, weekResetsAtMs: later(60) };
    const latest = { usedPercent: 37, sessionUsedPercent: 6, weekResetsAtMs: later(6 * 24 * 60) };
    for (const [first, second] of [
      [a, b],
      [b, a],
    ] as const) {
      for (const members of [
        [
          { ...second, ...latest },
          { ...first, ...soonest },
        ],
        [
          { ...first, ...soonest },
          { ...second, ...latest },
        ],
      ]) {
        assert.deepEqual(choose(members), {
          type: "member",
          instanceId: first.instanceId,
          reason: "spread",
        });
      }
    }
  });

  it("spreads weeks that reset together by usage", () => {
    const together = { weekResetsAtMs: later(60) };
    for (const [lessUsed, moreUsed] of [
      [a, b],
      [b, a],
    ] as const) {
      assert.deepEqual(
        choose([
          { ...moreUsed, ...together, usedPercent: 80 },
          { ...lessUsed, ...together, usedPercent: 20 },
        ]),
        { type: "member", instanceId: lessUsed.instanceId, reason: "spread" },
      );
    }
  });

  it("holds back a week that hasn't started, or an account whose session is nearly spent", () => {
    const started = { ...b, usedPercent: 70, weekResetsAtMs: later(48 * 60) };
    assert.deepEqual(choose([{ ...a, usedPercent: 0 }, started]), {
      type: "member",
      instanceId: id("b"),
      reason: "spread",
    });
    const nearlySpentSession = {
      ...a,
      usedPercent: 92,
      sessionUsedPercent: 92,
      weekResetsAtMs: later(60),
    };
    assert.deepEqual(choose([nearlySpentSession, started]), {
      type: "member",
      instanceId: id("b"),
      reason: "spread",
    });
    assert.deepEqual(choose([{ ...nearlySpentSession, sessionUsedPercent: 90 }, started]), {
      type: "member",
      instanceId: id("b"),
      reason: "spread",
    });
    assert.deepEqual(choose([{ ...nearlySpentSession, sessionUsedPercent: 89 }, started]), {
      type: "member",
      instanceId: id("a"),
      reason: "spread",
    });
    assert.deepEqual(choose([{ ...a, usedPercent: 10, weekResetsAtMs: later(-1) }, started]), {
      type: "member",
      instanceId: id("b"),
      reason: "spread",
    });
  });

  it("keeps a thread on its account even when another week resets sooner", () => {
    assert.deepEqual(
      choose(
        [
          { ...a, usedPercent: 20, weekResetsAtMs: later(6 * 24 * 60) },
          { ...b, usedPercent: 20, weekResetsAtMs: later(60) },
        ],
        { instanceId: "a" },
      ),
      { type: "member", instanceId: id("a"), reason: "affinity" },
    );
  });

  it("breaks equal quota ties with rendezvous scores", () => {
    const expected =
      rendezvousScore(threadId, a.instanceId) > rendezvousScore(threadId, b.instanceId) ? a : b;
    for (const [aUsage, bUsage] of [
      [20, 20],
      [null, null],
      [100, 100],
    ] as const) {
      assert.deepEqual(
        choose([
          { ...a, usedPercent: aUsage },
          { ...b, usedPercent: bUsage },
        ]),
        { type: "member", instanceId: expected.instanceId, reason: "spread" },
      );
    }
  });

  it("ranks unknown usage after any known room left and before a known-spent account", () => {
    for (const [first, second] of [
      [a, b],
      [b, a],
    ] as const) {
      for (const [ahead, behind] of [
        [99, null],
        [0, null],
        [null, 100],
        [99, 100],
      ] as const) {
        assert.deepEqual(
          choose([
            { ...second, usedPercent: behind },
            { ...first, usedPercent: ahead },
          ]),
          { type: "member", instanceId: first.instanceId, reason: "spread" },
        );
      }
    }
  });

  it("skips excluded members and reports when every member is unusable", () => {
    assert.deepEqual(choose([a, b], { instanceId: "a" }, ["a"]), {
      type: "member",
      instanceId: id("b"),
      reason: "spread",
    });
    assert.deepEqual(choose([a, { ...b, eligible: false }], null, ["a"]), {
      type: "no_eligible_member",
    });
  });

  it("stays on the current member with the earliest reset when every member is cooling", () => {
    const cooling = [
      { ...a, limitedUntilMs: later(30) },
      { ...b, limitedUntilMs: later(10) },
    ];
    assert.deepEqual(choose(cooling, { instanceId: "a" }), {
      type: "all_limited",
      instanceId: id("a"),
      earliestResetAtMs: later(10),
    });
    assert.deepEqual(choose(cooling), {
      type: "all_limited",
      instanceId: id("b"),
      earliestResetAtMs: later(10),
    });
    assert.equal(earliestPoolResetAtMs(cooling, nowMs), later(10));
    assert.isNull(earliestPoolResetAtMs([a, ...cooling], nowMs));
  });
});

describe("routeModelSelection", () => {
  const provider = (
    instanceId: string,
    overrides: Partial<ServerProvider> = {},
  ): ServerProvider => ({
    instanceId: id(instanceId),
    driver: claude,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T00:00:00.000Z",
    continuation: { groupKey: `claude:home:${instanceId}` },
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
  const pool = provider("pool_claudeAgent", {
    pool: {
      role: "pool",
      memberInstanceIds: [id("claudeAgent"), id("claudeAgent_work")],
      droppedModels: [],
    },
  });
  const stamped = (instanceId: string, overrides: Partial<ServerProvider> = {}) =>
    provider(instanceId, {
      pool: { role: "member", poolInstanceId: pool.instanceId },
      ...overrides,
    });
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [id("claudeAgent_work")]: { driver: claude, enabled: true, config: {} },
    },
    providerPools: {
      [claude]: { enabled: true, memberInstanceIds: [id("claudeAgent"), id("claudeAgent_work")] },
    },
  };
  const route = (
    selectionInstanceId: string,
    providers: ReadonlyArray<ServerProvider>,
    current: { instanceId: string; busy?: boolean } | null = null,
    overrides: Partial<ServerSettings> = {},
  ) =>
    routeModelSelection({
      selection: { instanceId: id(selectionInstanceId), model: "opus" },
      providers,
      settings: { ...settings, ...overrides },
      projectId,
      threadId,
      current:
        current === null
          ? null
          : { instanceId: id(current.instanceId), busy: current.busy ?? false },
      nowMs,
    });

  it("routes a selection naming the pool or a member to a concrete member", () => {
    const providers = [stamped("claudeAgent"), stamped("claudeAgent_work"), pool];
    for (const named of ["pool_claudeAgent", "claudeAgent_work"]) {
      const routed = route(named, providers, { instanceId: "claudeAgent" });
      assert.equal(routed.type, "routed");
      if (routed.type === "routed") {
        assert.deepEqual(routed.selection, { instanceId: id("claudeAgent"), model: "opus" });
        assert.equal(routed.decision.type, "member");
      }
    }
  });

  it("shares a cooldown between members on one credential", () => {
    const providers = [
      stamped("claudeAgent", {
        limitedUntil: "2026-10-19T12:30:00.000Z",
        usageLimits: {
          checkedAt: "2026-10-19T11:00:00.000Z",
          windows: [],
          credentialFingerprint: "fp",
        },
      }),
      stamped("claudeAgent_work", {
        usageLimits: {
          checkedAt: "2026-10-19T11:00:00.000Z",
          windows: [],
          credentialFingerprint: "fp",
        },
      }),
      pool,
    ];
    const routed = route("pool_claudeAgent", providers, { instanceId: "claudeAgent" });
    assert.equal(routed.type, "routed");
    if (routed.type === "routed") {
      assert.equal(routed.decision.type, "all_limited");
      assert.equal(routed.selection.instanceId, "claudeAgent");
    }
  });

  it("shares a cooldown between members on one login email without fingerprints", () => {
    const providers = [
      stamped("claudeAgent", {
        auth: { status: "authenticated", email: " Account@Example.com " },
        limitedUntil: "2026-10-19T12:30:00.000Z",
      }),
      stamped("claudeAgent_work", {
        auth: { status: "authenticated", email: "account@example.com" },
      }),
      pool,
    ];
    const routed = route("pool_claudeAgent", providers, { instanceId: "claudeAgent_work" });
    assert.equal(routed.type, "routed");
    if (routed.type === "routed") {
      assert.deepEqual(routed.decision, {
        type: "all_limited",
        instanceId: id("claudeAgent_work"),
        earliestResetAtMs: later(30),
      });
      assert.equal(routed.selection.instanceId, "claudeAgent_work");
    }
  });

  it.each([
    {
      name: "matching normalized emails without fingerprints",
      emails: [" Account@Example.com ", "account@example.com"],
      fingerprints: [undefined, undefined],
      shares: true,
    },
    {
      name: "matching emails with only the first fingerprint",
      emails: ["account@example.com", "account@example.com"],
      fingerprints: ["fp", undefined],
      shares: true,
    },
    {
      name: "matching emails with only the second fingerprint",
      emails: ["account@example.com", "account@example.com"],
      fingerprints: [undefined, "fp"],
      shares: true,
    },
    {
      name: "different emails without fingerprints",
      emails: ["account@example.com", "other@example.com"],
      fingerprints: [undefined, undefined],
      shares: false,
    },
    {
      name: "matching fingerprints with different emails",
      emails: ["account@example.com", "other@example.com"],
      fingerprints: ["fp", "fp"],
      shares: true,
    },
    {
      name: "different fingerprints with matching emails",
      emails: ["account@example.com", "account@example.com"],
      fingerprints: ["fp", "other"],
      shares: false,
    },
    {
      name: "empty emails without fingerprints",
      emails: ["", "  "],
      fingerprints: [undefined, undefined],
      shares: false,
    },
    {
      name: "missing emails without fingerprints",
      emails: [undefined, undefined],
      fingerprints: [undefined, undefined],
      shares: false,
    },
  ])("merges cooldown and usage for $name", ({ emails, fingerprints, shares }) => {
    const health = poolMemberHealth({
      members: ["claudeAgent", "claudeAgent_work"].map((instanceId, index) =>
        stamped(instanceId, {
          auth: { status: "authenticated", email: emails[index] },
          limitedUntil: index === 0 ? "2026-10-19T12:30:00.000Z" : "2026-10-19T12:10:00.000Z",
          usageLimits: {
            checkedAt: "2026-10-19T11:00:00.000Z",
            credentialFingerprint: fingerprints[index],
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: index === 0 ? 20 : 80,
              },
            ],
          },
        }),
      ),
      settings,
      projectId,
      nowMs,
    });
    assert.deepEqual(
      health.map((entry) => entry.limitedUntilMs),
      shares ? [later(30), later(30)] : [later(30), later(10)],
    );
    assert.deepEqual(
      health.map((entry) => entry.usedPercent),
      shares ? [80, 80] : [20, 80],
    );
  });

  it("shares the maximum window usage across every member on one credential", () => {
    const health = poolMemberHealth({
      members: [
        stamped("claudeAgent", {
          usageLimits: {
            checkedAt: "2026-10-19T11:00:00.000Z",
            credentialFingerprint: "fp",
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent: 20 },
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 80 },
            ],
          },
        }),
        stamped("claudeAgent_work", {
          usageLimits: {
            checkedAt: "2026-10-19T11:00:00.000Z",
            credentialFingerprint: "fp",
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
          },
        }),
        provider("claudeAgent_other", {
          usageLimits: {
            checkedAt: "2026-10-19T11:00:00.000Z",
            credentialFingerprint: "other",
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 90 }],
          },
        }),
      ],
      settings,
      projectId,
      nowMs,
    });
    assert.deepEqual(
      health.map((entry) => entry.usedPercent),
      [80, 80, 90],
    );
  });

  it("reports unknown usage without windows and keeps ungrouped quotas separate", () => {
    const health = poolMemberHealth({
      members: [
        provider("claudeAgent"),
        provider("claudeAgent_empty", {
          usageLimits: { checkedAt: "2026-10-19T11:00:00.000Z", windows: [] },
        }),
        provider("claudeAgent_work", {
          usageLimits: {
            checkedAt: "2026-10-19T11:00:00.000Z",
            windows: [
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 80 },
              { id: "five_hour", kind: "session", label: "Session", usedPercent: 20 },
            ],
          },
        }),
      ],
      settings,
      projectId,
      nowMs,
    });
    assert.deepEqual(
      health.map((entry) => entry.usedPercent),
      [null, null, 80],
    );
  });

  const usage = (...windows: ReadonlyArray<[string, number, number | null]>) => ({
    checkedAt: "2026-10-19T11:00:00.000Z",
    windows: windows.map(([windowId, usedPercent, resetsAtMs]) => ({
      id: windowId,
      kind: windowId === "five_hour" ? ("session" as const) : ("weekly" as const),
      label: windowId,
      usedPercent,
      ...(resetsAtMs === null
        ? {}
        : { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAtMs)) }),
    })),
  });

  it("holds an account with a spent session or week until it resets, but not for one model's window", () => {
    const health = poolMemberHealth({
      members: [
        provider("claudeAgent", {
          usageLimits: usage(["five_hour", 0, null], ["seven_day", 100, later(60)]),
        }),
        provider("claudeAgent_work", {
          usageLimits: usage(
            ["five_hour", 10, later(30)],
            ["seven_day", 30, later(90)],
            ["seven_day_fable", 100, later(90)],
            ["monthly_spend", 100, null],
          ),
        }),
        provider("claudeAgent_reset", {
          usageLimits: usage(["five_hour", 100, later(-5)], ["seven_day", 40, later(90)]),
        }),
      ],
      settings,
      projectId,
      nowMs,
    });
    assert.deepEqual(
      health.map((entry) => [entry.limitedUntilMs, entry.usedPercent]),
      [
        [later(60), 100],
        [null, 30],
        [null, 100],
      ],
    );
  });

  it("moves a thread off an account whose week is spent before a turn fails there", () => {
    const routed = route(
      "pool_claudeAgent",
      [
        stamped("claudeAgent", { usageLimits: usage(["seven_day", 100, later(60)]) }),
        stamped("claudeAgent_work", { usageLimits: usage(["seven_day", 87, later(90)]) }),
        pool,
      ],
      { instanceId: "claudeAgent" },
    );
    assert.equal(routed.type, "routed");
    if (routed.type === "routed") {
      assert.deepEqual(routed.decision, {
        type: "member",
        instanceId: id("claudeAgent_work"),
        reason: "spread",
      });
    }
  });

  it("reads the session and the week's reset from the account's own windows", () => {
    const health = poolMemberHealth({
      members: [
        provider("claudeAgent", {
          usageLimits: {
            ...usage(["five_hour", 58, later(30)], ["seven_day", 79, later(60)]),
            credentialFingerprint: "fp",
          },
        }),
        provider("claudeAgent_same", {
          usageLimits: {
            ...usage(["five_hour", 40, later(30)], ["seven_day", 79, later(90)]),
            credentialFingerprint: "fp",
          },
        }),
        provider("claudeAgent_work", {
          usageLimits: usage(
            ["seven_day", 37, later(6 * 24 * 60)],
            ["seven_day_fable", 10, later(30)],
          ),
        }),
        provider("claudeAgent_fresh", { usageLimits: usage(["seven_day", 0, null]) }),
        provider("claudeAgent_stale", { usageLimits: usage(["seven_day", 50, later(-5)]) }),
      ],
      settings,
      projectId,
      nowMs,
    });
    assert.deepEqual(
      health.map((entry) => [entry.sessionUsedPercent, entry.weekResetsAtMs]),
      [
        [58, later(60)],
        [58, later(60)],
        [null, later(6 * 24 * 60)],
        [null, null],
        [null, null],
      ],
    );
  });

  it("starts a new thread on the account whose week resets soonest", () => {
    const routed = route("pool_claudeAgent", [
      stamped("claudeAgent", {
        usageLimits: usage(["five_hour", 6, later(240)], ["seven_day", 37, later(6 * 24 * 60)]),
      }),
      stamped("claudeAgent_work", {
        usageLimits: usage(["five_hour", 58, later(20)], ["seven_day", 79, later(50)]),
      }),
      pool,
    ]);
    assert.equal(routed.type, "routed");
    if (routed.type === "routed") {
      assert.deepEqual(routed.decision, {
        type: "member",
        instanceId: id("claudeAgent_work"),
        reason: "spread",
      });
    }
  });

  it("reports no eligible member when the project turned every member off", () => {
    const routed = route(
      "pool_claudeAgent",
      [stamped("claudeAgent"), stamped("claudeAgent_work"), pool],
      null,
      {
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: {
              [id("claudeAgent")]: { enabled: false },
              [id("claudeAgent_work")]: { enabled: false },
            },
          },
        },
      },
    );
    assert.equal(routed.type, "no_eligible_member");
  });

  it("returns an unpooled selection by reference and resolves a dangling pool id", () => {
    const codex = provider("codex", { driver: ProviderDriverKind.make("codex") });
    const selection = { instanceId: id("codex"), model: "gpt" };
    const unrouted = routeModelSelection({
      selection,
      providers: [codex],
      settings,
      projectId,
      threadId,
      current: null,
      nowMs,
    });
    assert.equal(unrouted.type, "unrouted");
    if (unrouted.type === "unrouted") assert.strictEqual(unrouted.selection, selection);

    const unpooled = [provider("claudeAgent"), provider("claudeAgent_work"), codex];
    assert.deepEqual(route("pool_claudeAgent", unpooled, { instanceId: "claudeAgent_work" }), {
      type: "unrouted",
      selection: { instanceId: id("claudeAgent_work"), model: "opus" },
    });
    assert.deepEqual(route("pool_claudeAgent", unpooled, { instanceId: "codex" }), {
      type: "unrouted",
      selection: { instanceId: id("claudeAgent"), model: "opus" },
    });
  });

  it("names what each account of a pool with nowhere left to go waits on", () => {
    const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(later(minutes)));
    const notice = unavailablePoolNotice({
      pool: { ...pool, displayName: "Claude" },
      members: [
        stamped("claudeAgent", {
          displayName: "Mac",
          auth: { status: "unauthenticated" },
          limitedUntil: at(30),
        }),
        stamped("claudeAgent_work", {
          displayName: "Work",
          auth: { status: "authenticated", expiresAt: at(-1) },
        }),
        stamped("claudeAgent_apple", {
          displayName: "Apple",
          auth: { status: "authenticated", expiresAt: at(60) },
          limitedUntil: at(90),
        }),
        stamped("claudeAgent_off", { displayName: "Off", enabled: false, limitedUntil: at(30) }),
        stamped("claudeAgent_tried", { displayName: "Tried" }),
        stamped("claudeAgent_project", {
          displayName: "Project",
          auth: { status: "unauthenticated" },
        }),
      ],
      settings: {
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [id("claudeAgent_apple")]: { driver: claude, enabled: true, config: {} },
          [id("claudeAgent_tried")]: { driver: claude, enabled: true, config: {} },
        },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [id("claudeAgent_project")]: { enabled: false } } },
        },
      },
      projectId,
      nowMs,
      excluded: new Set([id("claudeAgent_tried")]),
      formatTime: (ms) => `+${(ms - nowMs) / 60_000}m`,
    });
    assert.equal(
      notice,
      "Every account in the Claude pool is unavailable. Off for this project: Project. Needs sign-in: Mac, Work. Limited: Apple until +90m. Already tried this turn: Tried. Unavailable: Off.",
    );
  });

  it("rechecks only the accounts a fresh check could make usable", () => {
    const broken = { installed: false, status: "error", auth: { status: "unknown" } } as const;
    assert.deepEqual(
      recheckablePoolMembers({
        members: [
          stamped("missing", broken),
          stamped("signed_out", { auth: { status: "unauthenticated" } }),
          stamped("limited", { limitedUntil: DateTime.formatIso(DateTime.makeUnsafe(later(30))) }),
          stamped("off", { ...broken, enabled: false }),
          stamped("tried", broken),
          stamped("project_off", broken),
        ],
        settings: {
          ...settings,
          providerInstances: Object.fromEntries(
            ["missing", "signed_out", "limited", "off", "tried", "project_off"].map((name) => [
              id(name),
              { driver: claude, enabled: true, config: {} },
            ]),
          ),
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [id("project_off")]: { enabled: false } } },
          },
        },
        projectId,
        excluded: new Set([id("tried")]),
      }),
      [id("missing"), id("signed_out")],
    );
  });

  it("explains a new turn on a pool whose accounts are all signed out or all off", () => {
    const explain = (
      members: ReadonlyArray<ServerProvider>,
      overrides: Partial<ServerSettings> = {},
    ) => {
      const routed = route("pool_claudeAgent", [...members, pool], null, overrides);
      assert(routed.type === "no_eligible_member");
      return unavailablePoolNotice({
        pool: { ...pool, displayName: "Claude" },
        members: routed.members,
        settings: { ...settings, ...overrides },
        projectId,
        nowMs,
        excluded: new Set(),
        formatTime: String,
      });
    };
    const ended = DateTime.formatIso(DateTime.makeUnsafe(later(-1)));
    assert.equal(
      explain([
        stamped("claudeAgent", { displayName: "Mac", auth: { status: "unauthenticated" } }),
        stamped("claudeAgent_work", {
          displayName: "Work",
          status: "error",
          auth: { status: "unauthenticated", expiresAt: ended },
        }),
      ]),
      "Every account in the Claude pool is unavailable. Needs sign-in: Mac, Work.",
    );
    assert.equal(
      explain(
        [
          stamped("claudeAgent", { displayName: "Mac" }),
          stamped("claudeAgent_work", { displayName: "Work" }),
        ],
        {
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: {
                [id("claudeAgent")]: { enabled: false },
                [id("claudeAgent_work")]: { enabled: false },
              },
            },
          },
        },
      ),
      "Every account in the Claude pool is unavailable. Off for this project: Mac, Work.",
    );
  });
});
