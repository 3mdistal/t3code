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

interface Recorded {
  readonly listeners: Map<string, (...args: readonly unknown[]) => void>;
  readonly exitCodes: number[];
  quits: number;
}

function layerElectronApp(
  recorded: Recorded,
  exited: Deferred.Deferred<number>,
  relaunched: Deferred.Deferred<Electron.RelaunchOptions>,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        recorded.listeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          recorded.listeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("T3 Code"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: Effect.succeed(true),
    quit: Effect.sync(() => {
      recorded.quits += 1;
    }),
    exit: (code) =>
      Effect.sync(() => {
        recorded.exitCodes.push(code);
      }).pipe(Effect.andThen(Deferred.succeed(exited, code)), Effect.asVoid),
    relaunch: (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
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

// Real timers, not the test clock: lets fibers the lifecycle started on its own runtime catch up.
const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

const setUp = Effect.gen(function* () {
  const recorded: Recorded = { listeners: new Map(), exitCodes: [], quits: 0 };
  const exited = yield* Deferred.make<number>();
  const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
  const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
    platform: "win32",
    isDevelopment: false,
    appImagePath: Option.none(),
  } as DesktopEnvironment.DesktopEnvironment["Service"]);
  const layer = DesktopLifecycle.layer.pipe(
    Layer.provideMerge(layerElectronApp(recorded, exited, relaunched)),
    Layer.provideMerge(layerElectronTheme),
    Layer.provideMerge(layerElectronWindow),
    Layer.provideMerge(layerDesktopWindow),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(DesktopShutdown.layer),
    Layer.provideMerge(DesktopState.layer),
  );
  return { recorded, exited, relaunched, layer };
});

const quitEvent = { preventDefault: () => undefined } as Electron.Event;
// The limit FORK.md promises: well past the backends' 7-second quit stop.
const LIMIT = Duration.seconds(30);

describe("DesktopLifecycle quit time limit", () => {
  it.effect("exits on its own once a quit's shutdown is overdue", () =>
    Effect.gen(function* () {
      const { recorded, exited, layer } = yield* setUp;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;

          // One close and nothing after it, as when the last window closes on Windows.
          recorded.listeners.get("before-quit")?.(quitEvent);
          yield* TestClock.adjust(Duration.subtract(LIMIT, Duration.millis(1)));
          yield* settle;
          assert.deepEqual(recorded.exitCodes, [], "a quit inside the limit is left to finish");

          yield* TestClock.adjust(Duration.millis(1));
          assert.equal(yield* Deferred.await(exited), 0);
          assert.deepEqual(recorded.exitCodes, [0]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("leaves a quit that finishes in time alone", () =>
    Effect.gen(function* () {
      const { recorded, layer } = yield* setUp;

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* DesktopLifecycle.DesktopLifecycle).register;

          recorded.listeners.get("before-quit")?.(quitEvent);
          yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
          yield* settle;
          assert.equal(recorded.quits, 1);

          yield* TestClock.adjust(LIMIT);
          yield* settle;
          assert.deepEqual(recorded.exitCodes, []);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches once the relaunch's shutdown is overdue", () =>
    Effect.gen(function* () {
      const { relaunched, layer } = yield* setUp;

      const options = yield* Effect.gen(function* () {
        yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("network access changed");
        yield* settle;
        yield* TestClock.adjust(LIMIT);
        return yield* Deferred.await(relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "C:/T3 Code/T3 Code.exe"),
        Effect.provideService(HostProcess.Arguments, ["C:/T3 Code/T3 Code.exe"]),
      );

      assert.deepEqual(options, { execPath: "C:/T3 Code/T3 Code.exe", args: [] });
    }),
  );
});
