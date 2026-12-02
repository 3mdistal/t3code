// oxlint-disable effecttsgo/node-builtin-import -- These tests run the install script against real temporary folders.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import {
  appBundleOf,
  certificateLeafOf,
  type CommandResult,
  designatedRequirementOf,
  type Exec,
  installedSigningOf,
  InstallRefusal,
  isAdHocSignature,
  listsSigningIdentity,
  MacAdHocUpdateInstallError,
  prepareUpdate,
  rememberDownloadedUpdate,
  spawnInstallScript,
  squirrelRefusalMessage,
} from "./MacAdHocUpdate.ts";

// fork: an ad hoc-signed Mac build swaps its own bundle, since Squirrel.Mac refuses it (FORK.md).
describe("fork ad hoc Mac update", () => {
  it("recognizes code Squirrel.Mac can't update", () => {
    expect(
      isAdHocSignature(
        [
          "Executable=/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
          "Identifier=com.t3tools.t3code",
          "Signature=adhoc",
          "TeamIdentifier=not set",
        ].join("\n"),
      ),
    ).toBe(true);
    expect(isAdHocSignature("/Applications/X.app: code object is not signed at all")).toBe(true);
    expect(
      isAdHocSignature(
        [
          "Identifier=com.t3tools.t3code",
          "Authority=Developer ID Application: T3 Tools Inc (ABCDE12345)",
          "TeamIdentifier=ABCDE12345",
        ].join("\n"),
      ),
    ).toBe(false);
  });

  it("finds the bundle that holds the executable", () => {
    expect(appBundleOf("/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)")).toBe(
      "/Applications/T3 Code (Beta).app",
    );
    expect(appBundleOf("/usr/local/bin/node")).toBeNull();
    expect(appBundleOf("/Applications/Tool/Contents/MacOS/Tool")).toBeNull();
  });

  it("ignores update events without a zip", () => {
    expect(() => rememberDownloadedUpdate(null)).not.toThrow();
    expect(() => rememberDownloadedUpdate({ version: "0.1.6-alice.4" })).not.toThrow();
  });

  it("tells a Developer ID from a self-signed certificate and from ad hoc", () => {
    expect(installedSigningOf(AD_HOC_DETAILS)).toBe("ad-hoc");
    expect(installedSigningOf(APPLE_DETAILS)).toBe("apple");
    expect(installedSigningOf(CERTIFICATE_DETAILS)).toBe("certificate");
  });

  it("reads the certificate a designated requirement binds", () => {
    const requirement = designatedRequirementOf(`${CERTIFICATE_REQUIREMENT_OUTPUT}\n`);
    expect(requirement).toBe(
      `identifier "com.t3tools.t3code" and certificate leaf = H"${LEAF.toLowerCase()}"`,
    );
    expect(certificateLeafOf(requirement ?? "")).toBe(LEAF);
    expect(certificateLeafOf('identifier "x" and anchor apple generic')).toBeNull();
    expect(designatedRequirementOf("Executable=/Applications/X.app/Contents/MacOS/X")).toBeNull();
    expect(listsSigningIdentity(IDENTITIES_WITH_LEAF, LEAF.toLowerCase())).toBe(true);
    expect(listsSigningIdentity(IDENTITIES_WITHOUT_LEAF, LEAF)).toBe(false);
  });

  it("says when macOS refused the update's signature", () => {
    expect(
      squirrelRefusalMessage(
        new Error(
          "Code signature at URL file:///x/T3%20Code.app/ did not pass validation: code failed to satisfy specified code requirement(s)",
        ),
      ),
    ).toBe(
      "macOS refused the update because it isn't signed the way this app is. Nothing was changed.",
    );
    expect(squirrelRefusalMessage(new Error("network down"))).toBeNull();
  });

  it("shows the Mac install's own reason in the install error", () => {
    const refusal = new InstallRefusal({
      reason: "The certificate isn't in your keychain. Nothing was changed.",
    });
    const error = new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
      channel: "latest",
      isSilent: true,
      isForceRunAfter: true,
      cause: new MacAdHocUpdateInstallError({ cause: refusal }),
    });
    expect(error.message).toBe(refusal.message);
    expect(new MacAdHocUpdateInstallError({ cause: new Error("ditto exited 1") }).message).toBe(
      "The update couldn't be prepared, so nothing was changed. The desktop log has the details.",
    );
  });
});

const LEAF = "CBD4992E30A61612297230941F648677828B14B5";
const AD_HOC_DETAILS = [
  "Executable=/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
  "Identifier=com.t3tools.t3code",
  "CodeDirectory v=20500 size=435 flags=0x10002(adhoc,runtime) hashes=3+7 location=embedded",
  "Signature=adhoc",
  "TeamIdentifier=not set",
].join("\n");
const APPLE_DETAILS = [
  "Identifier=com.t3tools.t3code",
  "CodeDirectory v=20500 size=435 flags=0x10000(runtime) hashes=3+7 location=embedded",
  "Authority=Developer ID Application: T3 Tools Inc (ABCDE12345)",
  "TeamIdentifier=ABCDE12345",
].join("\n");
const CERTIFICATE_DETAILS = [
  "Identifier=com.t3tools.t3code",
  "CodeDirectory v=20500 size=435 flags=0x10000(runtime) hashes=3+7 location=embedded",
  "Signature size=2178",
  "TeamIdentifier=not set",
].join("\n");
const CERTIFICATE_REQUIREMENT_OUTPUT = `designated => identifier "com.t3tools.t3code" and certificate leaf = H"${LEAF.toLowerCase()}"`;
const IDENTITIES_WITH_LEAF = [
  "Policy: Code Signing",
  "  Matching identities",
  `  1) ${LEAF} "T3 Code Local Signing" (CSSMERR_TP_NOT_TRUSTED)`,
  '  2) 460EDCBDB5E0C05B19AD93655D366C11DE072195 "Apple Development: someone (39TJ4B933Z)"',
  "     2 identities found",
].join("\n");
const IDENTITIES_WITHOUT_LEAF = [
  "Policy: Code Signing",
  "  Matching identities",
  '  1) 460EDCBDB5E0C05B19AD93655D366C11DE072195 "Apple Development: someone (39TJ4B933Z)"',
  "     1 identities found",
].join("\n");
const MAIN_ENTITLEMENTS =
  '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>\n';
const MACH_O = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);

/**
 * Stands in for codesign, security, ditto, plutil and xattr. ditto unpacks an app with a helper app,
 * a framework with its usual symlinks, and a resource that isn't code. The staged app meets the
 * installed requirement only once its own bundle has been signed with the certificate.
 */
function fakeMac(options: { readonly installedDetails: string; readonly identities: string }) {
  const calls: Array<ReadonlyArray<string>> = [];
  const signed: Array<{ readonly code: string; readonly args: ReadonlyArray<string> }> = [];
  const entitlements = new Map<string, string>();
  let stagedApp: string | null = null;
  const ok = (stdout = "", stderr = ""): CommandResult => ({ code: 0, stdout, stderr });

  const unpack = (staging: string) => {
    const app = NodePath.join(staging, "T3 Code (Beta).app");
    const write = (relative: string, contents: Buffer | string) => {
      const path = NodePath.join(app, relative);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, contents);
    };
    write("Contents/MacOS/T3 Code (Beta)", MACH_O);
    write("Contents/Resources/app.asar", "not code");
    write(
      "Contents/Frameworks/T3 Code (Beta) Helper.app/Contents/MacOS/T3 Code (Beta) Helper",
      MACH_O,
    );
    write("Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework", MACH_O);
    const framework = NodePath.join(app, "Contents/Frameworks/Electron Framework.framework");
    NodeFS.symlinkSync("A", NodePath.join(framework, "Versions/Current"));
    NodeFS.symlinkSync(
      "Versions/Current/Electron Framework",
      NodePath.join(framework, "Electron Framework"),
    );
    entitlements.set(app, MAIN_ENTITLEMENTS);
    stagedApp = app;
  };

  const codesign = (args: ReadonlyArray<string>): CommandResult => {
    const code = args.at(-1) ?? "";
    if (args[0] === "-dv") {
      return code === stagedApp ? ok("", AD_HOC_DETAILS) : ok("", options.installedDetails);
    }
    if (args[0] === "-d" && args[1] === "-r-") return ok(`${CERTIFICATE_REQUIREMENT_OUTPUT}\n`);
    if (args[0] === "-d" && args[1] === "--verbose=4") {
      const name = NodePath.basename(code);
      return ok(
        "",
        `Executable=${code}\nIdentifier=${name.endsWith(".app") ? `com.t3tools.${name}` : name}\nCodeDirectory v=20500 size=1 flags=0x20002(adhoc,linker-signed) hashes=1+0\n`,
      );
    }
    if (args[0] === "-d" && args[1] === "--entitlements") return ok(entitlements.get(code) ?? "");
    if (args[0] === "--force") {
      const file = args[args.indexOf("--entitlements") + 1];
      entitlements.set(
        code,
        args.includes("--entitlements") && file ? NodeFS.readFileSync(file, "utf8") : "",
      );
      signed.push({ code, args });
      return ok();
    }
    if (args[0] === "--verify") {
      if (!args.some((arg) => arg.startsWith("-R="))) return ok();
      return signed.some((entry) => entry.code === code)
        ? ok()
        : { code: 3, stdout: "", stderr: "test-requirement: code failed to satisfy" };
    }
    throw new Error(`unexpected codesign ${args.join(" ")}`);
  };

  const exec: Exec = async (command, args) => {
    calls.push([command, ...args]);
    switch (command) {
      case "/usr/bin/codesign":
        return codesign(args);
      case "/usr/bin/security":
        return ok(options.identities);
      case "/usr/bin/ditto":
        unpack(args.at(-1) ?? "");
        return ok();
      case "/usr/bin/xattr":
        return ok();
      case "/usr/bin/plutil":
        if (args[0] === "-convert") return ok(NodeFS.readFileSync(args.at(-1) ?? "", "utf8"));
        return ok(args[1] === "CFBundleIdentifier" ? "com.t3tools.t3code\n" : "0.1.13-alice.3\n");
      default:
        throw new Error(`unexpected command ${command}`);
    }
  };
  return { exec, calls, signed, entitlements };
}

async function withInstalledApp(run: (bundle: string, root: string) => Promise<void>) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-prepare-"));
  try {
    const bundle = NodePath.join(root, "T3 Code (Beta).app");
    NodeFS.mkdirSync(bundle);
    await run(bundle, root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

const UPDATE = { file: "/tmp/T3-Code-0.1.13-alice.3-arm64.zip", version: "0.1.13-alice.3" };

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "fork Mac update routes by the installed signature",
  () => {
    it("re-signs the update with the installed app's certificate, inside-out", async () => {
      await withInstalledApp(async (bundle) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          identities: IDENTITIES_WITH_LEAF,
        });
        const prepared = await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec });
        expect(prepared).not.toBeNull();
        const app = prepared?.staged ?? "";
        expect(NodeFS.existsSync(app)).toBe(true);

        const relative = mac.signed.map(({ code }) => NodePath.relative(app, code) || ".");
        // Deepest first, files before bundles at one depth, then by name; never a symlink.
        expect(relative).toEqual([
          "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
          "Contents/Frameworks/T3 Code (Beta) Helper.app/Contents/MacOS/T3 Code (Beta) Helper",
          "Contents/MacOS/T3 Code (Beta)",
          "Contents/Frameworks/Electron Framework.framework",
          "Contents/Frameworks/T3 Code (Beta) Helper.app",
          ".",
        ]);
        for (const { args } of mac.signed) {
          expect(args.slice(0, 5)).toEqual([
            "--force",
            "--sign",
            LEAF,
            "--timestamp=none",
            "--options",
          ]);
          expect(args[5]).toBe("0x10000");
        }
        const appArgs = mac.signed.at(-1)?.args ?? [];
        expect(appArgs).toContain(
          `=designated => identifier "com.t3tools.T3 Code (Beta).app" and certificate leaf = H"${LEAF}"`,
        );
        expect(appArgs).toContain("--generate-entitlement-der");
        expect(mac.entitlements.get(app)).toBe(MAIN_ENTITLEMENTS);
        expect(mac.signed[0]?.args).not.toContain("--entitlements");
        // It checks the installed requirement before and after signing.
        const requirementChecks = mac.calls.filter((call) =>
          call.some((arg) => arg.startsWith("-R=")),
        );
        expect(requirementChecks).toHaveLength(2);
        expect(requirementChecks[0]).toContain(
          `-R=identifier "com.t3tools.t3code" and certificate leaf = H"${LEAF.toLowerCase()}"`,
        );
      });
    });

    it("refuses, changing nothing, when the certificate isn't in the keychain", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          identities: IDENTITIES_WITHOUT_LEAF,
        });
        const failure = await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec }).then(
          () => null,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(InstallRefusal);
        expect(new MacAdHocUpdateInstallError({ cause: failure }).message).toBe(
          `This app is signed with a certificate (SHA-1 ${LEAF}) that isn't in your keychain, so the update can't be signed to match it. Nothing was changed.`,
        );
        expect(mac.signed).toEqual([]);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });

    it("stages an ad hoc app's update as it came", async () => {
      await withInstalledApp(async (bundle) => {
        const mac = fakeMac({ installedDetails: AD_HOC_DETAILS, identities: IDENTITIES_WITH_LEAF });
        const prepared = await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec });
        expect(prepared).not.toBeNull();
        expect(NodeFS.existsSync(prepared?.staged ?? "")).toBe(true);
        expect(mac.signed).toEqual([]);
        expect(mac.calls.some(([command]) => command === "/usr/bin/security")).toBe(false);
        expect(mac.calls.some((call) => call.includes("-r-"))).toBe(false);
      });
    });

    it("leaves a Developer ID app to Squirrel.Mac", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({ installedDetails: APPLE_DETAILS, identities: IDENTITIES_WITH_LEAF });
        expect(await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec })).toBeNull();
        expect(mac.calls).toEqual([["/usr/bin/codesign", "-dv", bundle]]);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });
  },
);

const describePosix = describe.skipIf(HostProcess.Platform.defaultValue() === "win32");

function makeApp(path: string, contents: string): void {
  NodeFS.mkdirSync(path, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(path, "build"), contents);
}

function exited(child: NodeChildProcess.ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once("exit", (code) => resolve(code));
  });
}

interface Paths {
  readonly target: string;
  readonly staging: string;
  readonly staged: string;
  readonly log: string;
  /** Stands in for renamex_np's swap: exchanges its two arguments and prints "swapped". */
  readonly swapper: string;
  /** Prints "failed", as osascript does when the swap is refused. */
  readonly failingSwapper: string;
}

function writeScript(path: string, body: string): string {
  NodeFS.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

async function withApps(run: (paths: Paths) => Promise<void>) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-update-"));
  try {
    const target = NodePath.join(root, "T3 Code (Beta).app");
    const staging = NodePath.join(root, ".T3 Code (Beta).app.update-test");
    const staged = NodePath.join(staging, "T3 Code (Beta).app");
    makeApp(target, "old");
    makeApp(staged, "new");
    await run({
      target,
      staging,
      staged,
      log: NodePath.join(root, "install.log"),
      swapper: writeScript(
        NodePath.join(root, "swap"),
        'mv "$2" "$2.swap" && mv "$1" "$2" && mv "$2.swap" "$1" && echo swapped',
      ),
      failingSwapper: writeScript(NodePath.join(root, "refuse"), "echo failed; exit 1"),
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

const buildOf = (app: string) => NodeFS.readFileSync(NodePath.join(app, "build"), "utf8");

describePosix("fork ad hoc Mac install script", () => {
  it("waits for the app to quit, then swaps the bundles", async () => {
    await withApps(async ({ target, staging, staged, log, swapper }) => {
      const app = NodeChildProcess.spawn("sleep", ["0.5"]);
      const script = spawnInstallScript({
        pid: app.pid ?? 0,
        target,
        staged,
        staging,
        relaunch: false,
        logFile: log,
        swapCommand: swapper,
      });
      expect(await exited(script)).toBe(0);
      expect(app.exitCode).toBe(0);
      expect(buildOf(target)).toBe("new");
      expect(NodeFS.existsSync(staging)).toBe(false);
      expect(NodeFS.readFileSync(log, "utf8")).toContain("swapped the new app into place");
    });
  });

  it("leaves the app as it was when it doesn't quit in time", async () => {
    await withApps(async ({ target, staging, staged, log, swapper }) => {
      const app = NodeChildProcess.spawn("sleep", ["30"]);
      try {
        const script = spawnInstallScript({
          pid: app.pid ?? 0,
          target,
          staged,
          staging,
          relaunch: false,
          logFile: log,
          waitTenths: 2,
          swapCommand: swapper,
        });
        expect(await exited(script)).toBe(1);
        expect(buildOf(target)).toBe("old");
        expect(NodeFS.existsSync(staging)).toBe(false);
        expect(NodeFS.readFileSync(log, "utf8")).toContain("did not quit");
      } finally {
        app.kill();
      }
    });
  });

  it("moves nothing when the swap is refused", async () => {
    await withApps(async ({ target, staging, staged, log, failingSwapper }) => {
      const app = NodeChildProcess.spawn("true");
      await exited(app);
      const script = spawnInstallScript({
        pid: app.pid ?? 0,
        target,
        staged,
        staging,
        relaunch: false,
        logFile: log,
        swapCommand: failingSwapper,
      });
      expect(await exited(script)).toBe(1);
      expect(buildOf(target)).toBe("old");
      expect(NodeFS.existsSync(staging)).toBe(false);
      expect(NodeFS.readFileSync(log, "utf8")).toContain("leaving the installed one as it was");
    });
  });

  // Off macOS there is no osascript, so the script's own swap fails like a refused one.
  it.skipIf(HostProcess.Platform.defaultValue() === "darwin")(
    "moves nothing without macOS's swap",
    async () => {
      await withApps(async ({ target, staging, staged, log }) => {
        const app = NodeChildProcess.spawn("true");
        await exited(app);
        const script = spawnInstallScript({
          pid: app.pid ?? 0,
          target,
          staged,
          staging,
          relaunch: false,
          logFile: log,
        });
        expect(await exited(script)).toBe(1);
        expect(buildOf(target)).toBe("old");
        expect(NodeFS.existsSync(staging)).toBe(false);
      });
    },
  );
});
