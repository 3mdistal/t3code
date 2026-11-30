// fork: tests for the quit time limit (FORK.md).
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

// The limit FORK.md promises: well past the backends' 7-second quit stop.
const LIMIT = Duration.seconds(30);

interface Milestones {
  readonly listeners: Map<string, (...args: readonly unknown[]) => void>;
  readonly exitCodes: number[];
  readonly quitRequested: Deferred.Deferred<void>;
  readonly exited: Deferred.Deferred<number>;
  readonly relaunched: Deferred.Deferred<Electron.RelaunchOptions>;
  readonly shutdownRequested: Deferred.Deferred<void>;
  readonly shutdownComplete: Deferred.Deferred<void>;
}

function layerElectronApp(milestones: Milestones) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        milestones.listeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          milestones.listeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("T3 Code"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit: Deferred.succeed(milestones.quitRequested, undefined).pipe(Effect.asVoid),
    exit: (code) =>
      Effect.sync(() => {
        milestones.exitCodes.push(code);
      }).pipe(Effect.andThen(Deferred.succeed(milestones.exited, code)), Effect.asVoid),
    relaunch: (options) => Deferred.succeed(milestones.relaunched, options).pipe(Effect.asVoid),
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

function layerDesktopShutdown(milestones: Milestones) {
  return Layer.succeed(DesktopShutdown.DesktopShutdown, {
    request: Deferred.succeed(milestones.shutdownRequested, undefined).pipe(Effect.asVoid),
    awaitRequest: Deferred.await(milestones.shutdownRequested),
    markComplete: Deferred.succeed(milestones.shutdownComplete, undefined).pipe(Effect.asVoid),
    awaitComplete: Deferred.await(milestones.shutdownComplete),
    isComplete: Deferred.isDone(milestones.shutdownComplete),
  });
}

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
  create: () => Effect.die("unexpected window creation"),
  main: Effect.die("unexpected main window read"),
  currentMainOrFirst: Effect.die("unexpected current window read"),
  focusedMainOrFirst: Effect.die("unexpected focused window read"),
  setMain: () => Effect.void,
  clearMain: () => Effect.void,
  prepareReveal: () => Effect.succeed(false),
  reveal: () => Effect.void,
  sendAll: () => Effect.void,
  destroyAll: Effect.void,
  syncAllAppearance: () => Effect.void,
});

const layerDesktopWindow = Layer.succeed(DesktopWindow.DesktopWindow, {
  createMain: Effect.die("unexpected window creation"),
  ensureMain: Effect.die("unexpected window creation"),
  revealOrCreateMain: Effect.die("unexpected window creation"),
  allowThreadPopout: () => Effect.void,
  revealThreadPopout: () => Effect.void,
  threadPopout: () => Effect.succeedNone,
  activate: Effect.void,
  createMainIfBackendReady: Effect.void,
  showConnectingSplash: Effect.void,
  handleBackendReady: () => Effect.void,
  handleBackendNotReady: Effect.void,
  flushMainWindowBounds: Effect.void,
  prepareCaptureReveal: Effect.void,
  dispatchMenuAction: () => Effect.void,
  dispatchSnapShotEvent: () => Effect.void,
  zoomMain: () => Effect.void,
  runMainContentsCommand: () => Effect.void,
  syncAppearance: Effect.void,
});

const setUp = Effect.gen(function* () {
  const milestones: Milestones = {
    listeners: new Map(),
    exitCodes: [],
    quitRequested: yield* Deferred.make<void>(),
    exited: yield* Deferred.make<number>(),
    relaunched: yield* Deferred.make<Electron.RelaunchOptions>(),
    shutdownRequested: yield* Deferred.make<void>(),
    shutdownComplete: yield* Deferred.make<void>(),
  };
  const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
    platform: "win32",
    isDevelopment: false,
    appImagePath: Option.none(),
  } as DesktopEnvironment.DesktopEnvironment["Service"]);
  const layer = DesktopLifecycle.layer.pipe(
    Layer.provideMerge(layerElectronApp(milestones)),
    Layer.provideMerge(layerElectronTheme),
    Layer.provideMerge(layerElectronWindow),
    Layer.provideMerge(layerDesktopWindow),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(layerDesktopShutdown(milestones)),
    Layer.provideMerge(DesktopState.layer),
  );
  return { milestones, layer };
});

const quitEvent = { preventDefault: () => undefined } as Electron.Event;

describe("DesktopLifecycle quit time limit", () => {
  it.effect("exits on its own once a quit's shutdown is overdue", () =>
    Effect.gen(function* () {
      const { milestones, layer } = yield* setUp;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;

          // One close and nothing after it, as when the last window closes on Windows.
          milestones.listeners.get("before-quit")?.(quitEvent);
          yield* Deferred.await(milestones.shutdownRequested);
          yield* TestClock.adjust(Duration.subtract(LIMIT, Duration.millis(1)));
          assert.deepEqual(milestones.exitCodes, [], "a quit inside the limit is left to finish");

          yield* TestClock.adjust(Duration.millis(1));
          assert.equal(yield* Deferred.await(milestones.exited), 0);
          assert.deepEqual(milestones.exitCodes, [0]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("leaves a quit that finishes in time alone", () =>
    Effect.gen(function* () {
      const { milestones, layer } = yield* setUp;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;

          milestones.listeners.get("before-quit")?.(quitEvent);
          yield* Deferred.await(milestones.shutdownRequested);
          yield* Deferred.succeed(milestones.shutdownComplete, undefined);
          yield* Deferred.await(milestones.quitRequested);

          yield* TestClock.adjust(LIMIT);
          assert.deepEqual(milestones.exitCodes, []);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches once the relaunch's shutdown is overdue", () =>
    Effect.gen(function* () {
      const { milestones, layer } = yield* setUp;

      const options = yield* Effect.gen(function* () {
        yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("network access changed");
        yield* Deferred.await(milestones.shutdownRequested);
        yield* TestClock.adjust(Duration.subtract(LIMIT, Duration.millis(1)));
        assert.isFalse(
          yield* Deferred.isDone(milestones.relaunched),
          "a relaunch inside the limit waits for its shutdown",
        );

        yield* TestClock.adjust(Duration.millis(1));
        return yield* Deferred.await(milestones.relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "C:/T3 Code/T3 Code.exe"),
        Effect.provideService(HostProcess.Arguments, ["C:/T3 Code/T3 Code.exe"]),
      );

      assert.deepEqual(options, { execPath: "C:/T3 Code/T3 Code.exe", args: [] });
      assert.deepEqual(milestones.exitCodes, [0]);
    }),
  );
});
