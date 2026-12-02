// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- a one-shot CI smoke test that drives macOS with plain Node.
// fork: installs a desktop update on macOS the way Alice does, from the sidebar's download and
// restart, and checks the app in Applications is replaced and reopens (see FORK.md). It serves
// the newer build's feed locally and drives the update through the app's own desktop bridge.
//
//   node scripts/fork/smoke-mac-update.ts --app "/Applications/T3 Code (Beta).app" \
//     --feed release-b --expect-version 0.1.6-alice.902 [--expect-unchanged] \
//     [--expect-requirement '<code requirement>'] [--artifacts-dir d]
//
// --expect-unchanged is the control: a build without the fork's installer must stay as it was.
// --expect-requirement: the new build must meet this code requirement, as one the app re-signed
// with the installed app's certificate does.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";

const STEP_TIMEOUT_MS = 180_000;
const INSTALL_TIMEOUT_MS = 180_000;
const CONTROL_WAIT_MS = 60_000;
const POLL_MS = 1_000;
// A build that opens and then crashes on startup must not pass.
const REOPENED_WAIT_MS = 15_000;

const { values } = NodeUtil.parseArgs({
  options: {
    app: { type: "string" },
    feed: { type: "string" },
    "expect-version": { type: "string" },
    "expect-unchanged": { type: "boolean", default: false },
    "expect-requirement": { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
const appPath = values.app;
const feedDir = values.feed;
const expectedVersion = values["expect-version"];
if (!appPath || !feedDir || !expectedVersion) {
  throw new Error(
    "Usage: smoke-mac-update.ts --app <bundle> --feed <dir> --expect-version <v> [--expect-unchanged]",
  );
}
const expectUnchanged = values["expect-unchanged"] === true;
const expectedRequirement = values["expect-requirement"];
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "mac-update-check");

interface UpdateState {
  readonly status: string;
  readonly availableVersion: string | null;
  readonly downloadedVersion: string | null;
  readonly message: string | null;
}

const plistValue = (bundle: string, key: string) =>
  NodeChildProcess.execFileSync("/usr/bin/plutil", [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    NodePath.join(bundle, "Contents", "Info.plist"),
  ])
    .toString()
    .trim();

const runningFrom = (bundle: string) =>
  NodeChildProcess.execFileSync("/bin/ps", ["-axo", "pid=,command="])
    .toString()
    .split("\n")
    .filter((line) => line.includes(`${bundle}/Contents/MacOS/`));

/**
 * Each ad hoc build has its own signature, and the keychain trusts only the build that made the
 * app's Safe Storage key, so another build waits on an access dialog nobody answers here.
 */
function forgetSafeStorageKeys(): void {
  const keychain = NodeChildProcess.execFileSync("/usr/bin/security", ["dump-keychain"], {
    timeout: 30_000,
  }).toString();
  const services = new Set(
    [...keychain.matchAll(/"svce"<blob>="(t3code[^"]* Safe Storage)"/gi)].map((match) => match[1]!),
  );
  for (const service of services) {
    const deleted = NodeChildProcess.spawnSync(
      "/usr/bin/security",
      ["delete-generic-password", "-s", service],
      { timeout: 10_000 },
    );
    console.log(`Keychain item "${service}": ${deleted.status === 0 ? "deleted" : "not deleted"}`);
  }
}

function serveFeed(dir: string): Promise<{ server: NodeHttp.Server; port: number }> {
  const server = NodeHttp.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url ?? "/", "http://localhost").pathname);
    const file = NodePath.join(dir, NodePath.basename(name));
    console.log(`feed: ${request.method} ${name}`);
    if (!NodeFS.existsSync(file)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Length": NodeFS.statSync(file).size });
    NodeFS.createReadStream(file).pipe(response);
  });
  return new Promise((resolve) => {
    server.listen(0, () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : 0 });
    });
  });
}

async function waitForState(
  page: Page,
  done: (state: UpdateState) => boolean,
  what: string,
): Promise<UpdateState> {
  let state: UpdateState | undefined;
  for (let waited = 0; waited < STEP_TIMEOUT_MS; waited += POLL_MS) {
    state = (await bridgeCall(page, "getUpdateState")) as UpdateState;
    if (done(state)) return state;
    if (state.status === "error") break;
    await NodeTimersPromises.setTimeout(POLL_MS);
  }
  throw new Error(`The update never ${what}; last state: ${JSON.stringify(state)}`);
}

// Runs in the app's window, where globalThis is the window that holds the preload's bridge.
const bridgeCall = (page: Page, method: string, arg?: string) =>
  page.evaluate(
    ([name, value]) =>
      (
        globalThis as unknown as {
          desktopBridge: Record<string, (value?: string) => Promise<unknown>>;
        }
      ).desktopBridge[name]!(value),
    [method, arg] as const,
  );

// Packaged builds turn off Electron's Node inspector fuse, so Playwright's `_electron.launch`
// (which attaches through `--inspect`) never connects. Chromium's DevTools port still works.
const waitForDevToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    let found = false;
    const onData = (chunk: Buffer) => {
      process.stderr.write(chunk);
      if (found) return;
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        found = true;
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`));
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
  });

/** Resolves true if the app exits within `ms`, false otherwise. */
const exitsWithin = (exited: Promise<void>, ms: number) =>
  Promise.race([exited.then(() => true), NodeTimersPromises.setTimeout(ms, false, { ref: false })]);

const REPORT_LINES = 200;
const lastLines = (text: string) => text.trim().split("\n").slice(-REPORT_LINES).join("\n");

/** Prints a command's output (its last lines), never letting the command fail the check. */
function report(title: string, command: string, args: ReadonlyArray<string>, timeout = 60_000) {
  const result = NodeChildProcess.spawnSync(command, [...args], {
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const ended = result.error?.message ?? `exit ${result.status ?? result.signal}`;
  console.log(`\n--- ${title} (${ended})\n${lastLines(output)}`);
  return output;
}

/** What macOS logs about refusing or killing an app: AMFI, Gatekeeper, and the app by name. */
const LAUNCH_LOG_PREDICATE = [
  'eventMessage CONTAINS[c] "T3 Code"',
  'process == "amfid"',
  'process == "syspolicyd"',
  '(process == "kernel" AND (eventMessage CONTAINS[c] "AMFI" OR eventMessage CONTAINS[c] "code signature"))',
].join(" OR ");

/** Starts the app directly for a while, and says how it ended and what it printed. */
async function startDirectly(env: NodeJS.ProcessEnv): Promise<void> {
  let output = "";
  const started = NodeChildProcess.spawn(executable, [], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  started.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  started.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<string>((resolve) => {
    started.once("error", (error) => resolve(`could not start: ${error.message}`));
    started.once("exit", (code, signal) => resolve(`exited (code ${code}, signal ${signal})`));
  });
  const outcome = await Promise.race([
    ended,
    NodeTimersPromises.setTimeout(REOPENED_WAIT_MS, "kept running", { ref: false }),
  ]);
  if (outcome === "kept running") started.kill("SIGKILL");
  console.log(`\n--- started directly: ${outcome}\n${lastLines(output)}`);
}

/** Stops every copy of the app running from Applications; one held by a dialog ignores SIGTERM. */
async function stopReopened(): Promise<void> {
  for (const signal of ["-TERM", "-KILL"]) {
    const pids = runningFrom(appPath!).map((line) => line.trim().split(/\s+/)[0]!);
    if (pids.length === 0) break;
    NodeChildProcess.spawnSync("/bin/kill", [signal, ...pids]);
    await NodeTimersPromises.setTimeout(5_000, undefined, { ref: false });
  }
}

/**
 * Records why the new build isn't running: its signature, Gatekeeper's verdict, whether opening it
 * again or starting it directly works, what macOS logged, and any crash report. Opening it again
 * tells a launch that came too soon after the swap from a build macOS won't run.
 */
async function diagnoseReopen(env: NodeJS.ProcessEnv): Promise<void> {
  const dir = NodePath.join(artifactsDir, "reopen");
  NodeFS.mkdirSync(dir, { recursive: true });
  report("signature", "/usr/bin/codesign", ["-dvvv", "--entitlements", "-", "--xml", appPath!]);
  report("strict check", "/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    "--verbose=4",
    appPath!,
  ]);
  report("Gatekeeper", "/usr/sbin/spctl", ["--assess", "--type", "execute", "-vvv", appPath!]);
  report("quarantined files", "/usr/bin/find", [appPath!, "-xattrname", "com.apple.quarantine"]);
  report("open again", "/usr/bin/open", [appPath!]);
  await NodeTimersPromises.setTimeout(REOPENED_WAIT_MS);
  console.log(
    `\nRunning from Applications after opening again:\n${runningFrom(appPath!).join("\n")}`,
  );
  await stopReopened();
  await startDirectly(env);
  const systemLog = report(
    "system log",
    "/usr/bin/log",
    ["show", "--last", "10m", "--style", "compact", "--predicate", LAUNCH_LOG_PREDICATE],
    180_000,
  );
  NodeFS.writeFileSync(NodePath.join(dir, "system.log"), systemLog);
  for (const folder of [
    NodePath.join(NodeOS.homedir(), "Library", "Logs", "DiagnosticReports"),
    "/Library/Logs/DiagnosticReports",
  ]) {
    if (!NodeFS.existsSync(folder)) continue;
    for (const name of NodeFS.readdirSync(folder).filter((entry) => /t3 code/i.test(entry))) {
      NodeFS.copyFileSync(NodePath.join(folder, name), NodePath.join(dir, name));
      const text = NodeFS.readFileSync(NodePath.join(folder, name), "utf8");
      console.log(`\n--- crash report ${name}\n${text.split("\n").slice(0, 80).join("\n")}`);
    }
  }
}

const installedVersion = plistValue(appPath, "CFBundleShortVersionString");
const executable = NodePath.join(
  appPath,
  "Contents",
  "MacOS",
  plistValue(appPath, "CFBundleExecutable"),
);
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-update-"));
const { server, port } = await serveFeed(NodePath.resolve(feedDir));
const appEnv: NodeJS.ProcessEnv = {
  ...process.env,
  T3CODE_HOME: NodePath.join(home, "t3"),
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_DESKTOP_MOCK_UPDATES: "true",
  T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: String(port),
};
const WAITING_FOR_NEW_BUILD = "waiting for the new build in Applications";
const WATCHING_REOPENED = "watching the reopened build keep running";
let step = "launching the installed app";
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
try {
  console.log(`Installed ${installedVersion}; offering ${expectedVersion} on port ${port}.`);
  report("installed signature", "/usr/bin/codesign", [
    "-dvvv",
    "--entitlements",
    "-",
    "--xml",
    appPath,
  ]);
  forgetSafeStorageKeys();
  child = NodeChildProcess.spawn(executable, ["--remote-debugging-port=0"], {
    stdio: ["ignore", "inherit", "pipe"],
    env: appEnv,
  });
  const launched = child;
  const exited = new Promise<void>((resolve) => launched.once("exit", () => resolve()));
  const endpoint = await waitForDevToolsEndpoint(launched);
  browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  step = "waiting for the first window";
  const context = browser.contexts()[0];
  if (!context) throw new Error("The app exposed no browser context over DevTools.");
  page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  await page.waitForFunction(() => "desktopBridge" in globalThis, undefined, {
    timeout: STEP_TIMEOUT_MS,
  });

  step = "checking for the update";
  await waitForState(page, (state) => state.status !== "disabled", "enabled the updater");
  await bridgeCall(page, "checkForUpdate");
  await waitForState(
    page,
    (state) => state.availableVersion === expectedVersion || state.status === "available",
    "became available",
  );
  step = "downloading the update";
  await bridgeCall(page, "downloadUpdate");
  await waitForState(
    page,
    (state) => state.status === "downloaded" && state.downloadedVersion === expectedVersion,
    "finished downloading",
  );

  step = "restarting to install";
  // The app quits partway through this call when the install works, so its reply never comes.
  void bridgeCall(page, "installUpdate", expectedVersion).catch(() => {});

  if (expectUnchanged) {
    step = "watching the control build not install";
    const quit = await exitsWithin(exited, CONTROL_WAIT_MS);
    const version = plistValue(appPath, "CFBundleShortVersionString");
    if (version !== installedVersion) {
      throw new Error(`The control build installed ${version}; expected it to stay unchanged.`);
    }
    const state = quit ? undefined : await bridgeCall(page, "getUpdateState");
    console.log(
      `Control passed: ${installedVersion} stayed installed (app ${quit ? "quit" : "kept running"}). State: ${JSON.stringify(state)}`,
    );
  } else {
    step = "waiting for the app to quit";
    if (!(await exitsWithin(exited, INSTALL_TIMEOUT_MS))) {
      throw new Error("The app never quit to install the update.");
    }
    step = WAITING_FOR_NEW_BUILD;
    let version = installedVersion;
    let processes: string[] = [];
    for (let waited = 0; waited < INSTALL_TIMEOUT_MS; waited += POLL_MS) {
      // The swap is one step, so a missing app here is a failure, not a moment between moves.
      version = plistValue(appPath, "CFBundleShortVersionString");
      processes = runningFrom(appPath);
      if (version === expectedVersion && processes.length > 0) break;
      await NodeTimersPromises.setTimeout(POLL_MS);
    }
    if (version !== expectedVersion) {
      throw new Error(`Applications still holds ${version}, not ${expectedVersion}.`);
    }
    if (processes.length === 0) throw new Error("The new build never reopened.");
    step = WATCHING_REOPENED;
    const reopened = processes.map((line) => line.trim().split(/\s+/)[0]);
    await NodeTimersPromises.setTimeout(REOPENED_WAIT_MS);
    const survivors = runningFrom(appPath).map((line) => line.trim().split(/\s+/)[0]);
    if (!reopened.some((pid) => survivors.includes(pid))) {
      throw new Error(`The reopened build quit within ${REOPENED_WAIT_MS / 1000} s.`);
    }
    const installLog = NodeFS.readFileSync(
      NodePath.join(home, "t3", "userdata", "logs", "mac-update-install.log"),
      "utf8",
    );
    if (!installLog.includes("swapped the new app into place")) {
      throw new Error("The install log doesn't say the bundles were swapped.");
    }
    NodeChildProcess.execFileSync("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      ...(expectedRequirement === undefined ? [] : [`-R=${expectedRequirement}`]),
      appPath,
    ]);
    const leftovers = NodeFS.readdirSync(NodePath.dirname(appPath)).filter((entry) =>
      entry.startsWith(`.${NodePath.basename(appPath)}.update-`),
    );
    if (leftovers.length > 0) throw new Error(`Staging folders were left: ${leftovers.join(", ")}`);
    console.log(
      `Update check passed: ${installedVersion} replaced itself with ${expectedVersion} and reopened.`,
    );
  }
} catch (error) {
  console.error(`Mac update check failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  await page
    ?.screenshot({ path: NodePath.join(artifactsDir, "window.png"), timeout: 10_000 })
    .catch(() => {});
  if (step === WAITING_FOR_NEW_BUILD || step === WATCHING_REOPENED) {
    await diagnoseReopen(appEnv).catch((diagnosis: unknown) =>
      console.error(`Diagnosing the reopen failed: ${String(diagnosis)}`),
    );
  }
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (child && child.exitCode === null && child.signalCode === null) {
    // Let the app quit cleanly, but a hung app never does; kill it so the job does not wait.
    const running = child;
    const quit = new Promise((resolve) => running.once("exit", resolve));
    running.kill("SIGTERM");
    await Promise.race([quit, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    running.kill("SIGKILL");
  }
  // The reopened build is not Playwright's to close.
  await stopReopened();
  server.close();
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  const logs = NodePath.join(home, "t3", "userdata", "logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
  }
  const installLog = NodePath.join(logs, "mac-update-install.log");
  console.log(
    NodeFS.existsSync(installLog)
      ? `\nmac-update-install.log:\n${NodeFS.readFileSync(installLog, "utf8")}`
      : "\nNo mac-update-install.log was written.",
  );
}
