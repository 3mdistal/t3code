// oxlint-disable effecttsgo/node-builtin-import -- These tests run the install script against real temporary folders.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { describe as effectDescribe, it as effectIt } from "@effect/vitest";
import { describe, expect, it, vi } from "vite-plus/test";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import {
  appBundleOf,
  certificateBindingOf,
  type CommandResult,
  designatedRequirementOf,
  type Exec,
  INSTALLED_INFO_COPY,
  installedSigningOf,
  InstallRefusal,
  type InstallScriptArgs,
  installWithoutSquirrel,
  isAdHocSignature,
  listsSigningIdentity,
  MacAdHocUpdateInstallError,
  prepareUpdate,
  rememberDownloadedUpdate,
  requirementFor,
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
    const requirement = designatedRequirementOf(`${LEAF_REQUIREMENT_OUTPUT}\n`);
    expect(requirement).toBe(LEAF_REQUIREMENT);
    expect(certificateBindingOf(requirement ?? "")).toEqual({
      identifier: "com.t3tools.t3code",
      certificate: "leaf",
      sha1: LEAF,
    });
    // codesign marks a requirement it derives from the signature with "#".
    expect(designatedRequirementOf(`Executable=/x\n${IMPLICIT_ROOT_REQUIREMENT_OUTPUT}\n`)).toBe(
      ROOT_REQUIREMENT,
    );
    expect(certificateBindingOf(ROOT_REQUIREMENT)).toEqual({
      identifier: "com.t3tools.t3code",
      certificate: "root",
      sha1: LEAF,
    });
    // Anything that an ad hoc build, or another certificate, could also meet binds nothing.
    expect(certificateBindingOf('identifier "com.t3tools.t3code"')).toBeNull();
    expect(certificateBindingOf('identifier "x" and anchor apple generic')).toBeNull();
    expect(
      certificateBindingOf(`identifier "x" or certificate leaf = H"${LEAF.toLowerCase()}"`),
    ).toBeNull();
    expect(
      certificateBindingOf(
        `identifier "x" and certificate leaf = H"${LEAF.toLowerCase()}" or identifier "y"`,
      ),
    ).toBeNull();
    expect(designatedRequirementOf("Executable=/Applications/X.app/Contents/MacOS/X")).toBeNull();
    expect(listsSigningIdentity(IDENTITIES_WITH_LEAF, LEAF.toLowerCase())).toBe(true);
    expect(listsSigningIdentity(IDENTITIES_WITHOUT_LEAF, LEAF)).toBe(false);
    // Only the fingerprint column counts, not a fingerprint that turns up in an identity's name.
    expect(
      listsSigningIdentity(`  1) 460EDCBDB5E0C05B19AD93655D366C11DE072195 "copy of ${LEAF}"`, LEAF),
    ).toBe(false);
  });

  it("quotes the identifier in the requirement it signs with", () => {
    expect(requirementFor("com.t3tools.T3 Code (Beta).app", LEAF.toLowerCase())).toBe(
      `designated => identifier "com.t3tools.T3 Code (Beta).app" and certificate leaf = H"${LEAF}"`,
    );
    expect(requirementFor('odd"name\\x', LEAF)).toBe(
      `designated => identifier "odd\\"name\\\\x" and certificate leaf = H"${LEAF}"`,
    );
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
    // A damaged seal fails validation too, but says nothing about who signed it.
    expect(
      squirrelRefusalMessage(
        new Error(
          "Code signature at URL file:///x/T3%20Code.app/ did not pass validation: a sealed resource is missing or invalid",
        ),
      ),
    ).toBe(
      "macOS refused the update because its code signature didn't pass validation. Nothing was changed.",
    );
    expect(squirrelRefusalMessage(new Error("network down"))).toBeNull();
    // Only Squirrel's own signature diagnostic counts.
    expect(squirrelRefusalMessage(new Error("The feed did not pass validation"))).toBeNull();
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
      GENERIC_FAILURE,
    );
  });
});

const LEAF = "CBD4992E30A61612297230941F648677828B14B5";
const APP_ID = "com.t3tools.t3code";
const GENERIC_FAILURE =
  "The update couldn't be prepared, so nothing was changed. The desktop log has the details.";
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
const LEAF_REQUIREMENT = `identifier "${APP_ID}" and certificate leaf = H"${LEAF.toLowerCase()}"`;
const ROOT_REQUIREMENT = `identifier "${APP_ID}" and certificate root = H"${LEAF.toLowerCase()}"`;
const LEAF_REQUIREMENT_OUTPUT = `designated => ${LEAF_REQUIREMENT}`;
const IMPLICIT_ROOT_REQUIREMENT_OUTPUT = `# designated => ${ROOT_REQUIREMENT}`;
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
const plist = (key: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>${key}</key><true/></dict></plist>\n`;
const MAIN_ENTITLEMENTS = plist("com.apple.security.cs.allow-jit");
const OTHER_ENTITLEMENTS = plist("com.apple.security.device.audio-input");

const MH_EXECUTE = 2;
const MH_DYLIB = 6;
const ARM64 = 0x0100_000c;
const X86_64 = 0x0100_0007;

/** A one-architecture 64-bit Mach-O header, little-endian as Apple's CPUs write it. */
function thinMachO(fileType: number, cpuType = ARM64): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0xcffaedfe, 0);
  header.writeUInt32LE(cpuType, 4);
  header.writeUInt32LE(fileType, 12);
  return header;
}

/** A universal binary with an arm64 and an x86_64 slice. */
function universalMachO(fileType: number): Buffer {
  const file = Buffer.alloc(128);
  file.writeUInt32BE(0xcafebabe, 0);
  file.writeUInt32BE(2, 4);
  for (const [index, [cpuType, subtype, offset]] of [
    [ARM64, 0, 64],
    [X86_64, 3, 96],
  ].entries()) {
    const entry = 8 + index * 20;
    file.writeUInt32BE(cpuType ?? 0, entry);
    file.writeUInt32BE(subtype ?? 0, entry + 4);
    file.writeUInt32BE(offset ?? 0, entry + 8);
    file.writeUInt32BE(32, entry + 12);
    thinMachO(fileType, cpuType).copy(file, offset);
  }
  return file;
}

/** A Java class file: the fat Mach-O magic, then minor version 0 and major version 52. */
const JAVA_CLASS = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 0x34, ...Array(24).fill(0)]);

const REQUIREMENT_FORM =
  /^identifier "([^"]+)" and certificate (?:leaf|root) = H"([0-9a-f]{40})"$/i;

interface FakeMacOptions {
  readonly installedDetails: string;
  readonly identities?: string;
  /** What `codesign -d -r-` prints for the installed app. */
  readonly requirementOutput?: string;
  /** The identifier the staged app's own signature reports. */
  readonly outerIdentifier?: string;
  /** The staged app arrives already signed with the installed app's certificate. */
  readonly preSigned?: boolean;
  /** Whether codesign takes `--force-library-entitlements`, or fails some other way with it. */
  readonly forceLibraryEntitlements?: boolean | "fails";
  /** Changes what ditto unpacks, after the usual app is in place. */
  readonly unpack?: (app: string, staging: string, fake: FakeMac) => void;
  /** Answers a command in place of the fake, when it returns a promise. */
  readonly override?: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Promise<CommandResult> | undefined;
}

interface FakeMac {
  readonly exec: Exec;
  readonly calls: Array<ReadonlyArray<string>>;
  readonly signed: Array<{ readonly code: string; readonly args: ReadonlyArray<string> }>;
  /** Entitlements by code path, or by `path|arch` for one slice of a universal binary. */
  readonly entitlements: Map<string, string>;
}

const write = (path: string, contents: Buffer | string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, contents);
};

/**
 * Stands in for codesign, security, ditto, plutil and xattr. ditto unpacks an app with a helper app,
 * a framework with its usual symlinks, a library and a helper tool inside the framework, a Java
 * class file, and a resource that isn't code. codesign's requirement check passes only for code
 * whose last signature used the requirement's identifier and certificate.
 */
function fakeMac(options: FakeMacOptions): FakeMac {
  const calls: Array<ReadonlyArray<string>> = [];
  const signed: FakeMac["signed"] = [];
  const entitlements = new Map<string, string>();
  const signatures = new Map<string, { readonly identifier: string; readonly sha1: string }>();
  let stagedApp: string | null = null;
  const ok = (stdout = "", stderr = ""): CommandResult => ({ code: 0, stdout, stderr });
  const fake: FakeMac = { exec: async () => ok(), calls, signed, entitlements };

  const unpack = (staging: string) => {
    const app = NodePath.join(staging, "T3 Code (Beta).app");
    const at = (relative: string, contents: Buffer | string) =>
      write(NodePath.join(app, relative), contents);
    at("Contents/MacOS/T3 Code (Beta)", thinMachO(MH_EXECUTE));
    at("Contents/Resources/app.asar", "not code");
    at("Contents/Resources/app.asar.unpacked/Probe.class", JAVA_CLASS);
    at(
      "Contents/Frameworks/T3 Code (Beta) Helper.app/Contents/MacOS/T3 Code (Beta) Helper",
      thinMachO(MH_EXECUTE),
    );
    const framework = "Contents/Frameworks/Electron Framework.framework";
    at(`${framework}/Versions/A/Electron Framework`, thinMachO(MH_DYLIB));
    at(`${framework}/Versions/A/Libraries/libffmpeg.dylib`, thinMachO(MH_DYLIB));
    at(`${framework}/Versions/A/Helpers/chrome_crashpad_handler`, thinMachO(MH_EXECUTE));
    NodeFS.symlinkSync("A", NodePath.join(app, framework, "Versions/Current"));
    NodeFS.symlinkSync(
      "Versions/Current/Electron Framework",
      NodePath.join(app, framework, "Electron Framework"),
    );
    entitlements.set(app, MAIN_ENTITLEMENTS);
    if (options.preSigned === true) signatures.set(app, { identifier: APP_ID, sha1: LEAF });
    stagedApp = app;
    options.unpack?.(app, staging, fake);
  };

  const identifierOf = (code: string) => {
    if (code === stagedApp) return options.outerIdentifier ?? APP_ID;
    const name = NodePath.basename(code);
    return /\.(app|framework)$/.test(name) ? `com.t3tools.${name}` : name;
  };

  const codesign = (args: ReadonlyArray<string>): CommandResult => {
    const code = args.at(-1) ?? "";
    if (args[0] === "-dv") {
      return code === stagedApp ? ok("", AD_HOC_DETAILS) : ok("", options.installedDetails);
    }
    if (args[0] === "-d" && args[1] === "-r-") {
      return ok(
        `${options.requirementOutput ?? LEAF_REQUIREMENT_OUTPUT}\n`,
        `Executable=${code}\n`,
      );
    }
    if (args[0] === "-d" && args[1] === "--verbose=4") {
      // As a release ships: ad hoc with the hardened runtime, except a library only the linker signed.
      const flags = code.endsWith(".dylib")
        ? "0x20002(adhoc,linker-signed)"
        : "0x10002(adhoc,runtime)";
      return ok(
        "",
        `Executable=${code}\nIdentifier=${identifierOf(code)}\nCodeDirectory v=20500 size=1 flags=${flags} hashes=1+0\n`,
      );
    }
    if (args[0] === "-d" && args[1] === "--entitlements") {
      const arch = args.includes("--architecture")
        ? args[args.indexOf("--architecture") + 1]
        : undefined;
      const slice = arch === undefined ? undefined : entitlements.get(`${code}|${arch}`);
      return ok(slice ?? entitlements.get(code) ?? "");
    }
    if (args[0] === "--force" && args.includes("--force-library-entitlements")) {
      if (options.forceLibraryEntitlements === false) {
        return {
          code: 2,
          stdout: "",
          stderr: "codesign: unrecognized option `--force-library-entitlements'\nUsage: codesign …",
        };
      }
      if (options.forceLibraryEntitlements === "fails") {
        return { code: 1, stdout: "", stderr: `${code}: errSecInternalComponent` };
      }
    }
    if (args[0] === "--force") {
      const file = args[args.indexOf("--entitlements") + 1];
      for (const key of entitlements.keys()) {
        if (key.startsWith(`${code}|`)) entitlements.delete(key);
      }
      entitlements.set(
        code,
        args.includes("--entitlements") && file ? NodeFS.readFileSync(file, "utf8") : "",
      );
      signatures.set(code, {
        identifier: args[args.indexOf("--identifier") + 1] ?? "",
        sha1: args[args.indexOf("--sign") + 1] ?? "",
      });
      signed.push({ code, args });
      return ok();
    }
    if (args[0] === "--verify") {
      const requirement = args.find((arg) => arg.startsWith("-R="))?.slice(3);
      if (requirement === undefined) return ok();
      const [, identifier, sha1] = REQUIREMENT_FORM.exec(requirement) ?? [];
      const signature = signatures.get(code);
      return signature !== undefined &&
        signature.identifier === identifier &&
        signature.sha1.toUpperCase() === sha1?.toUpperCase()
        ? ok()
        : { code: 3, stdout: "", stderr: "test-requirement: code failed to satisfy" };
    }
    throw new Error(`unexpected codesign ${args.join(" ")}`);
  };

  const plutil = (args: ReadonlyArray<string>): CommandResult => {
    if (args[0] === "-convert") return ok(NodeFS.readFileSync(args.at(-1) ?? "", "utf8"));
    const bundle = NodePath.dirname(NodePath.dirname(args.at(-1) ?? ""));
    switch (args[1]) {
      case "CFBundleIdentifier":
        return ok(`${APP_ID}\n`);
      case "CFBundleShortVersionString":
        return ok(`${UPDATE.version}\n`);
      case "CFBundleExecutable":
        return ok(`${NodePath.basename(bundle, ".app")}\n`);
      default:
        return { code: 1, stdout: "", stderr: `No value at that key path` };
    }
  };

  const exec: Exec = async (command, args) => {
    calls.push([command, ...args]);
    const answer = options.override?.(command, args);
    if (answer !== undefined) return answer;
    switch (command) {
      case "/usr/bin/codesign":
        return codesign(args);
      case "/usr/bin/security":
        return ok(options.identities ?? IDENTITIES_WITH_LEAF);
      case "/usr/bin/ditto":
        unpack(args.at(-1) ?? "");
        return ok();
      case "/usr/bin/xattr":
        return ok();
      case "/usr/bin/plutil":
        return plutil(args);
      default:
        throw new Error(`unexpected command ${command}`);
    }
  };
  return Object.assign(fake, { exec });
}

const INSTALLED_INFO =
  "<plist><dict><key>CFBundleShortVersionString</key><string>0.1.6-alice.37</string></dict></plist>\n";

/** An installed bundle with the Info.plist that staging keeps a copy of. */
function makeInstalledBundle(bundle: string): void {
  NodeFS.mkdirSync(NodePath.join(bundle, "Contents"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(bundle, "Contents", "Info.plist"), INSTALLED_INFO);
}

async function withInstalledApp(run: (bundle: string, root: string) => Promise<void>) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-prepare-"));
  try {
    const bundle = NodePath.join(root, "T3 Code (Beta).app");
    makeInstalledBundle(bundle);
    await run(bundle, root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

const UPDATE = { file: "/tmp/T3-Code-0.1.13-alice.3-arm64.zip", version: "0.1.13-alice.3" };

/** Runs prepareUpdate expecting it to fail, and returns the failure. */
function prepareFailure(bundle: string, mac: FakeMac): Promise<unknown> {
  return prepareUpdate({ bundle, update: UPDATE, exec: mac.exec }).then(
    () => {
      throw new Error("prepareUpdate succeeded");
    },
    (error: unknown) => error,
  );
}

const shownMessage = (failure: unknown) =>
  new MacAdHocUpdateInstallError({ cause: failure }).message;
const requirementChecks = (mac: FakeMac) =>
  mac.calls.filter((call) => call.some((arg) => arg.startsWith("-R=")));

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "fork Mac update routes by the installed signature",
  () => {
    it("re-signs the update with the installed app's certificate, inside-out, each code once", async () => {
      await withInstalledApp(async (bundle) => {
        const mac = fakeMac({ installedDetails: CERTIFICATE_DETAILS });
        const prepared = await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec });
        expect(prepared).not.toBeNull();
        const app = prepared?.staged ?? "";
        expect(NodeFS.existsSync(app)).toBe(true);

        const relative = mac.signed.map(({ code }) => NodePath.relative(app, code) || ".");
        // Deepest first, files before bundles at one depth, then by name. Never a symlink, a Java
        // class file, or a bundle's own executable, which its bundle signs.
        expect(relative).toEqual([
          "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
          "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
          "Contents/Frameworks/Electron Framework.framework",
          "Contents/Frameworks/T3 Code (Beta) Helper.app",
          ".",
        ]);
        for (const { code, args } of mac.signed) {
          expect(args.slice(0, 4)).toEqual(["--force", "--sign", LEAF, "--timestamp=none"]);
          // The hardened runtime stays where the release has it and is never added: Electron
          // can't start under it without the JIT entitlement.
          if (code.endsWith(".dylib")) expect(args).not.toContain("--options");
          else expect(args.slice(4, 6)).toEqual(["--options", "0x10000"]);
          expect(args).not.toContain("--force-library-entitlements");
        }
        const appArgs = mac.signed.at(-1)?.args ?? [];
        expect(appArgs).toContain(
          `=designated => identifier "${APP_ID}" and certificate leaf = H"${LEAF}"`,
        );
        expect(appArgs).toContain("--generate-entitlement-der");
        expect(mac.entitlements.get(app)).toBe(MAIN_ENTITLEMENTS);
        expect(mac.signed[0]?.args).not.toContain("--entitlements");
        // It checks the installed requirement before and after signing.
        expect(requirementChecks(mac)).toHaveLength(2);
        expect(requirementChecks(mac)[0]).toContain(`-R=${LEAF_REQUIREMENT}`);
        // Clearing quarantine acts on links themselves, never on what they point to.
        expect(mac.calls.filter(([command]) => command === "/usr/bin/xattr")).toEqual([
          ["/usr/bin/xattr", "-drs", "com.apple.quarantine", app],
        ]);
      });
    });

    it("signs each version of a framework once, whatever form its Current link takes", async () => {
      await withInstalledApp(async (bundle) => {
        const framework = "Contents/Frameworks/Electron Framework.framework";
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          unpack: (app) => {
            NodeFS.unlinkSync(NodePath.join(app, framework, "Versions/Current"));
            NodeFS.symlinkSync("./A", NodePath.join(app, framework, "Versions/Current"));
            write(
              NodePath.join(app, framework, "Versions/B/Electron Framework"),
              thinMachO(MH_DYLIB),
            );
          },
        });
        const prepared = await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec });
        const app = prepared?.staged ?? "";
        expect(mac.signed.map(({ code }) => NodePath.relative(app, code) || ".")).toEqual([
          `${framework}/Versions/A/Helpers/chrome_crashpad_handler`,
          `${framework}/Versions/A/Libraries/libffmpeg.dylib`,
          `${framework}/Versions/B`,
          framework,
          "Contents/Frameworks/T3 Code (Beta) Helper.app",
          ".",
        ]);
      });
    });

    it("signs native modules beside app.asar but never walks into the archive", async () => {
      await withInstalledApp(async (bundle) => {
        const resources = "Contents/Resources";
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          unpack: (app) => {
            // Electron's fs shows app.asar as a folder of its contents, which aren't on disk.
            NodeFS.unlinkSync(NodePath.join(app, resources, "app.asar"));
            write(NodePath.join(app, resources, "app.asar/native.node"), thinMachO(MH_DYLIB));
            write(
              NodePath.join(app, resources, "app.asar.unpacked/native.node"),
              thinMachO(MH_DYLIB),
            );
          },
        });
        const prepared = await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec });
        const app = prepared?.staged ?? "";
        expect(mac.signed.map(({ code }) => NodePath.relative(app, code) || ".")).toEqual([
          "Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
          "Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
          `${resources}/app.asar.unpacked/native.node`,
          "Contents/Frameworks/Electron Framework.framework",
          "Contents/Frameworks/T3 Code (Beta) Helper.app",
          ".",
        ]);
      });
    });

    it("re-signs against a requirement codesign derives, bound to the certificate root", async () => {
      await withInstalledApp(async (bundle) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          requirementOutput: IMPLICIT_ROOT_REQUIREMENT_OUTPUT,
        });
        expect(await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec })).not.toBeNull();
        expect(mac.signed.at(-1)?.args.slice(0, 3)).toEqual(["--force", "--sign", LEAF]);
        expect(requirementChecks(mac).at(-1)).toContain(`-R=${ROOT_REQUIREMENT}`);
      });
    });

    it("leaves an update that already meets the requirement as it came", async () => {
      await withInstalledApp(async (bundle) => {
        const mac = fakeMac({ installedDetails: CERTIFICATE_DETAILS, preSigned: true });
        expect(await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec })).not.toBeNull();
        expect(mac.signed).toEqual([]);
        expect(requirementChecks(mac)).toHaveLength(1);
        expect(mac.calls.some(([command]) => command === "/usr/bin/security")).toBe(false);
      });
    });

    it("refuses a requirement that names no certificate, even one the update meets", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          requirementOutput: `designated => identifier "${APP_ID}"`,
          preSigned: true,
        });
        const failure = await prepareFailure(bundle, mac);
        expect(failure).toBeInstanceOf(InstallRefusal);
        expect(shownMessage(failure)).toBe(
          "This app's signature requirement doesn't name a certificate, so there's no way to check that the update keeps it. Nothing was changed.",
        );
        expect(requirementChecks(mac)).toEqual([]);
        expect(mac.signed).toEqual([]);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });

    it("refuses, changing nothing, when the certificate isn't in the keychain", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          identities: IDENTITIES_WITHOUT_LEAF,
        });
        const failure = await prepareFailure(bundle, mac);
        expect(failure).toBeInstanceOf(InstallRefusal);
        expect(shownMessage(failure)).toBe(
          `This app is signed with a certificate (SHA-1 ${LEAF}) whose signing identity isn't in your keychain, so the update can't be signed to match it. Nothing was changed.`,
        );
        expect(mac.signed).toEqual([]);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });

    it("refuses when the re-signed update still fails the requirement", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          outerIdentifier: "com.t3tools.other",
        });
        const failure = await prepareFailure(bundle, mac);
        expect(shownMessage(failure)).toBe(
          "The re-signed update still doesn't meet this app's signature requirement. Nothing was changed.",
        );
        expect(mac.signed.at(-1)?.args).toContain("com.t3tools.other");
        expect(requirementChecks(mac)).toHaveLength(2);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });

    it("removes what it staged when a command times out", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          override: (command, args) =>
            command === "/usr/bin/codesign" && args[0] === "--force"
              ? Promise.reject(new Error(`${command} ${args.join(" ")} failed: timed out`))
              : undefined,
        });
        const failure = await prepareFailure(bundle, mac);
        expect(failure).not.toBeInstanceOf(InstallRefusal);
        expect(shownMessage(failure)).toBe(GENERIC_FAILURE);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });

    it("signs a universal binary's entitlements when its slices agree", async () => {
      await withInstalledApp(async (bundle) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          unpack: (app) =>
            write(`${app}/Contents/MacOS/T3 Code (Beta)`, universalMachO(MH_EXECUTE)),
        });
        const prepared = await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec });
        const app = prepared?.staged ?? "";
        const reads = mac.calls.filter(
          (call) => call.includes("--entitlements") && call.at(-1) === app && call[1] === "-d",
        );
        expect(reads.map((call) => call[call.indexOf("--architecture") + 1])).toEqual([
          "arm64",
          "x86_64",
          "arm64",
          "x86_64",
        ]);
        expect(mac.entitlements.get(app)).toBe(MAIN_ENTITLEMENTS);
      });
    });

    it("refuses a universal binary whose slices have different entitlements", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          unpack: (app, _staging, fake) => {
            write(`${app}/Contents/MacOS/T3 Code (Beta)`, universalMachO(MH_EXECUTE));
            fake.entitlements.set(`${app}|x86_64`, OTHER_ENTITLEMENTS);
          },
        });
        const failure = await prepareFailure(bundle, mac);
        expect(failure).toBeInstanceOf(InstallRefusal);
        expect(shownMessage(failure)).toBe(
          "The update's T3 Code (Beta).app has different entitlements for each architecture (arm64, x86_64), so it can't be re-signed to match this app. Nothing was changed.",
        );
        expect(mac.signed.map(({ code }) => NodePath.basename(code))).not.toContain(
          "T3 Code (Beta).app",
        );
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });

    it("keeps a library's entitlements where codesign can", async () => {
      for (const supported of [true, false]) {
        await withInstalledApp(async (bundle) => {
          const mac = fakeMac({
            installedDetails: CERTIFICATE_DETAILS,
            forceLibraryEntitlements: supported,
            unpack: (app, _staging, fake) =>
              fake.entitlements.set(
                `${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib`,
                OTHER_ENTITLEMENTS,
              ),
          });
          await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec });
          const library = mac.signed.find(({ code }) => code.endsWith("libffmpeg.dylib"));
          expect(library?.args.includes("--force-library-entitlements")).toBe(supported);
          expect(library?.args).toContain("--entitlements");
          // The app's own executable isn't a library, so it never needs the flag.
          expect(mac.signed.at(-1)?.args).not.toContain("--force-library-entitlements");
        });
      }
    });

    it("doesn't take an unfamiliar codesign failure for a missing option", async () => {
      await withInstalledApp(async (bundle, root) => {
        const mac = fakeMac({
          installedDetails: CERTIFICATE_DETAILS,
          forceLibraryEntitlements: "fails",
          unpack: (app, _staging, fake) =>
            fake.entitlements.set(
              `${app}/Contents/Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib`,
              OTHER_ENTITLEMENTS,
            ),
        });
        const failure = await prepareFailure(bundle, mac);
        expect(String(failure)).toContain("errSecInternalComponent");
        expect(mac.signed.some(({ code }) => code.endsWith("libffmpeg.dylib"))).toBe(false);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });

    it("refuses a staged app that links out of its folder, on every route", async () => {
      for (const installedDetails of [AD_HOC_DETAILS, CERTIFICATE_DETAILS]) {
        await withInstalledApp(async (bundle, root) => {
          const elsewhere = NodePath.join(root, "elsewhere");
          const mac = fakeMac({
            installedDetails,
            unpack: (app) => {
              NodeFS.renameSync(app, elsewhere);
              NodeFS.symlinkSync(elsewhere, app);
            },
          });
          const failure = await prepareFailure(bundle, mac);
          expect(String(failure)).toContain("isn't a folder");
          // Nothing read, checked, cleared or signed the linked folder.
          expect(mac.calls.map(([command]) => command)).toEqual([
            "/usr/bin/codesign",
            "/usr/bin/ditto",
          ]);
          expect(NodeFS.readdirSync(root).toSorted()).toEqual(["T3 Code (Beta).app", "elsewhere"]);
          expect(NodeFS.existsSync(NodePath.join(elsewhere, "Contents/MacOS/T3 Code (Beta)"))).toBe(
            true,
          );
        });
      }
    });

    it("stages an ad hoc app's update as it came", async () => {
      await withInstalledApp(async (bundle) => {
        const mac = fakeMac({ installedDetails: AD_HOC_DETAILS });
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
        const mac = fakeMac({ installedDetails: APPLE_DETAILS });
        expect(await prepareUpdate({ bundle, update: UPDATE, exec: mac.exec })).toBeNull();
        expect(mac.calls).toEqual([["/usr/bin/codesign", "-dv", bundle]]);
        expect(NodeFS.readdirSync(root)).toEqual(["T3 Code (Beta).app"]);
      });
    });
  },
);

function deferred<A = void>() {
  let resolve: (value: A) => void = () => {};
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** installWithoutSquirrel on a fake Mac, with the install script and the quit recorded. */
function handOff(options: {
  readonly bundle: string;
  readonly root: string;
  readonly mac: FakeMac;
  readonly startInstallScript?: (args: InstallScriptArgs) => Promise<{ readonly kill: () => void }>;
}) {
  const quit = vi.fn();
  const scripts: Array<InstallScriptArgs> = [];
  const effect = installWithoutSquirrel({
    relaunch: true,
    isPackaged: true,
    executablePath: NodePath.join(options.bundle, "Contents/MacOS/T3 Code (Beta)"),
    pid: 1,
    logDir: NodePath.join(options.root, "logs"),
    quit,
    exec: options.mac.exec,
    update: UPDATE,
    startInstallScript: async (args) => {
      scripts.push(args);
      return options.startInstallScript?.(args) ?? { kill: () => {} };
    },
  }).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
  return { effect, quit, scripts };
}

const onlyTheApp = (root: string) => NodeFS.readdirSync(root).filter((entry) => entry !== "logs");

/** A temporary installed app for an Effect test, removed when its scope closes. */
const installedApp = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-handoff-"));
    const bundle = NodePath.join(root, "T3 Code (Beta).app");
    makeInstalledBundle(bundle);
    return { root, bundle };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

const untilOnlyTheApp = (root: string) =>
  Effect.promise(() => vi.waitFor(() => expect(onlyTheApp(root)).toEqual(["T3 Code (Beta).app"])));

effectDescribe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "fork Mac update hands off to the install script",
  () => {
    effectIt.effect("starts the script and quits once the update is staged", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { root, bundle } = yield* installedApp;
          const run = handOff({ bundle, root, mac: fakeMac({ installedDetails: AD_HOC_DETAILS }) });
          expect(yield* run.effect).toBe(true);
          expect(run.scripts).toHaveLength(1);
          expect(run.scripts[0]?.target).toBe(bundle);
          // The script checks the installed app against this copy before it swaps.
          expect(
            NodeFS.readFileSync(
              NodePath.join(run.scripts[0]?.staging ?? "", INSTALLED_INFO_COPY),
              "utf8",
            ),
          ).toBe(INSTALLED_INFO);
          expect(run.quit).toHaveBeenCalledOnce();
        }),
      ),
    );

    effectIt.effect("doesn't hand off when interrupted while preparing", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { root, bundle } = yield* installedApp;
          const unpacking = deferred();
          const release = deferred();
          const mac = fakeMac({ installedDetails: AD_HOC_DETAILS });
          // ditto waits until the install has been interrupted, then unpacks as usual.
          const gated: Exec = async (command, args) => {
            if (command === "/usr/bin/ditto") {
              unpacking.resolve();
              await release.promise;
            }
            return mac.exec(command, args);
          };
          const run = handOff({ bundle, root, mac: { ...mac, exec: gated } });
          const fiber = yield* run.effect.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.promise(() => unpacking.promise);
          yield* Fiber.interrupt(fiber);
          release.resolve();
          yield* untilOnlyTheApp(root);
          expect(mac.calls.some(([command]) => command === "/usr/bin/xattr")).toBe(true);
          expect(run.scripts).toEqual([]);
          expect(run.quit).not.toHaveBeenCalled();
        }),
      ),
    );

    effectIt.effect("stops the script and stays open when interrupted as the script starts", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { root, bundle } = yield* installedApp;
          const starting = deferred();
          const release = deferred();
          const kill = vi.fn();
          const run = handOff({
            bundle,
            root,
            mac: fakeMac({ installedDetails: AD_HOC_DETAILS }),
            startInstallScript: async () => {
              starting.resolve();
              await release.promise;
              return { kill };
            },
          });
          const fiber = yield* run.effect.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.promise(() => starting.promise);
          yield* Fiber.interrupt(fiber);
          release.resolve();
          yield* untilOnlyTheApp(root);
          expect(kill).toHaveBeenCalledOnce();
          expect(run.quit).not.toHaveBeenCalled();
        }),
      ),
    );
  },
);

const describePosix = describe.skipIf(HostProcess.Platform.defaultValue() === "win32");

function makeApp(path: string, contents: string): void {
  NodeFS.mkdirSync(NodePath.join(path, "Contents"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(path, "build"), contents);
  NodeFS.writeFileSync(NodePath.join(path, "Contents", "Info.plist"), `<plist>${contents}</plist>`);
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
    NodeFS.copyFileSync(
      NodePath.join(target, "Contents", "Info.plist"),
      NodePath.join(staging, INSTALLED_INFO_COPY),
    );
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

  it("leaves an app another updater installed while it waited", async () => {
    await withApps(async ({ target, staging, staged, log, swapper }) => {
      // Alice's Mac runs an updater of its own, which may install a newer build first.
      NodeFS.rmSync(target, { recursive: true });
      makeApp(target, "newer");
      const app = NodeChildProcess.spawn("true");
      await exited(app);
      const script = spawnInstallScript({
        pid: app.pid ?? 0,
        target,
        staged,
        staging,
        relaunch: false,
        logFile: log,
        swapCommand: swapper,
      });
      expect(await exited(script)).toBe(1);
      expect(buildOf(target)).toBe("newer");
      expect(NodeFS.existsSync(staging)).toBe(false);
      expect(NodeFS.readFileSync(log, "utf8")).toContain("changed after this update was staged");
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
