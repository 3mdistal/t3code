import { describe, it, assert } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "./ProviderHost.ts";
import { makeManagedServerProvider } from "./managedProvider.ts";

// fork: a pooled account's usage-limit cooldown, and rechecks with no T3 window open, see FORK.md.

interface TestSettings {
  readonly enabled: boolean;
}

const maintenanceCapabilities = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",

    executable: "npm",

    args: ["install", "-g", "@openai/codex@latest"],

    lockKey: "npm-global",
  },
} as const;

const initialSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking provider availability...",
  models: [],
  slashCommands: [],
  skills: [],
};

const refreshedSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

function layerProviderHost(input: {
  readonly runBackgroundWork: boolean;
  readonly runHostWork?: boolean;
  readonly settings?: Pick<ProviderHost.ProviderHost["Service"], "settings">["settings"];
}) {
  return Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: {
        cwd: process.cwd(),
        baseDir: "/t3",
        stateDir: "/t3/userdata",
        providerStatusCacheDir: "/t3/caches",
        attachmentsDir: "/t3/userdata/attachments",
      },
      settings: input.settings ?? {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(input.runBackgroundWork),
      shouldRunHostWork: Effect.succeed(input.runHostWork ?? true),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  );
}

const layerAlwaysRunTest = layerProviderHost({ runBackgroundWork: true });

describe("makeManagedServerProvider", () => {
  it.effect("keeps the later cooldown across probes and clears it when the account changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const account = yield* Ref.make("first@example.com");
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.get(account).pipe(
            Effect.map((email) => ({
              ...refreshedSnapshot,
              auth: { ...refreshedSnapshot.auth, email },
            })),
          ),
        });

        const { markLimited } = provider;
        if (markLimited === undefined)
          return assert.fail("a managed provider can be marked limited");
        yield* markLimited({ until: "2026-04-10T01:00:00.000Z" });
        yield* markLimited({ until: "2026-04-10T00:30:00.000Z" });
        assert.strictEqual((yield* provider.getSnapshot).limitedUntil, "2026-04-10T01:00:00.000Z");

        const refreshed = yield* provider.refresh;
        assert.strictEqual(refreshed.limitedUntil, "2026-04-10T01:00:00.000Z");

        yield* provider.applyUsageLimits({
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 90 }],
        });
        assert.strictEqual((yield* provider.getSnapshot).limitedUntil, "2026-04-10T01:00:00.000Z");

        yield* Ref.set(account, "second@example.com");
        const switched = yield* provider.refresh;
        assert.isUndefined(switched.limitedUntil);
      }),
    ).pipe(Effect.provide(layerAlwaysRunTest)),
  );

  const missingSnapshot: ServerProvider = {
    ...refreshedSnapshot,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) was not found on PATH.",
  };
  const signedOutSnapshot: ServerProvider = {
    ...refreshedSnapshot,
    status: "error",
    auth: { status: "unauthenticated" },
  };

  // The CLI was replacing its own file during the first check, and no client is connected.
  it.effect.each([
    { name: "finds a CLI again", first: missingSnapshot, runHostWork: true, checks: 2 },
    { name: "leaves a paused host alone", first: missingSnapshot, runHostWork: false, checks: 1 },
    {
      name: "leaves a signed-out CLI alone",
      first: signedOutSnapshot,
      runHostWork: true,
      checks: 1,
    },
  ])("with no T3 window open, the timer $name", ({ first, runHostWork, checks }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkCalls = yield* Ref.make(0);
        const provider = yield* makeManagedServerProvider<TestSettings>({
          resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
          getSettings: Effect.succeed({ enabled: true }),
          streamSettings: Stream.empty,
          haveSettingsChanged: (previous, next) => previous.enabled !== next.enabled,
          initialSnapshot: () => Effect.succeed(initialSnapshot),
          checkProvider: Ref.updateAndGet(checkCalls, (count) => count + 1).pipe(
            Effect.map((count) => (count === 1 ? first : refreshedSnapshot)),
          ),
          refreshInterval: "5 minutes",
        });
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(yield* provider.getSnapshot, first);

        // A ready provider goes back to being checked only while someone is looking.
        yield* TestClock.adjust("20 minutes");
        assert.strictEqual(yield* Ref.get(checkCalls), checks);
        assert.strictEqual((yield* provider.getSnapshot).status, checks === 2 ? "ready" : "error");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProviderHost({ runBackgroundWork: false, runHostWork }),
          TestClock.layer(),
        ),
      ),
    ),
  );
});
