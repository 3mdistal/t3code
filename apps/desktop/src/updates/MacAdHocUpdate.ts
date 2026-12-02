// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary runs codesign, ditto and a detached install script with Node.
/**
 * fork: Squirrel.Mac never meets a fork release's ad hoc signature, so a Mac build without a Developer
 * ID swaps in the update itself once it quits, first re-signing it with the installed app's own
 * certificate when that app has one (FORK.md).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

const COMMAND_TIMEOUT_MS = 120_000;
// The app gets two minutes to shut down before the script gives up and leaves it as it was.
const QUIT_WAIT_TENTHS = 1_200;
const INSTALL_LOG_NAME = "mac-update-install.log";
const QUARANTINE = "com.apple.quarantine";

export interface DownloadedUpdate {
  readonly file: string;
  readonly version: string;
}

let downloadedUpdate: DownloadedUpdate | null = null;

/** Keeps the zip electron-updater reports in its `update-downloaded` event. */
export function rememberDownloadedUpdate(event: unknown): void {
  if (typeof event !== "object" || event === null) return;
  const { downloadedFile, version } = event as {
    readonly downloadedFile?: unknown;
    readonly version?: unknown;
  };
  if (typeof downloadedFile !== "string" || typeof version !== "string") return;
  if (!/\.zip$/i.test(downloadedFile)) return;
  downloadedUpdate = { file: downloadedFile, version };
}

const UNSIGNED_DIAGNOSTIC = "code object is not signed at all";

/** `codesign -dv` details for code that Squirrel.Mac can never update. */
export function isAdHocSignature(codesignDetails: string): boolean {
  return (
    /^Signature=adhoc$/m.test(codesignDetails) || codesignDetails.includes(UNSIGNED_DIAGNOSTIC)
  );
}

/**
 * How the installed app is signed, from its `codesign -dv` details. Only an Apple-issued
 * certificate carries a team ID; a self-signed one, like the certificate a Mac's own updater
 * signs with, leaves it "not set".
 */
export type InstalledSigning = "ad-hoc" | "apple" | "certificate";

export function installedSigningOf(codesignDetails: string): InstalledSigning {
  if (isAdHocSignature(codesignDetails)) return "ad-hoc";
  const team = /^TeamIdentifier=(.+)$/m.exec(codesignDetails)?.[1]?.trim();
  return team !== undefined && team !== "not set" ? "apple" : "certificate";
}

/** The requirement in `codesign -d -r-` output, without its `designated =>` label. */
export function designatedRequirementOf(output: string): string | null {
  return /^designated => (.+)$/m.exec(output)?.[1]?.trim() ?? null;
}

/** The certificate SHA-1 a requirement binds with `certificate leaf = H"…"`, in upper case. */
export function certificateLeafOf(requirement: string): string | null {
  return /\bcertificate leaf = H"([0-9a-f]{40})"/i.exec(requirement)?.[1]?.toUpperCase() ?? null;
}

/**
 * Whether `security find-identity -p codesigning` lists the identity. Without `-v` it lists
 * self-signed identities too, which macOS calls untrusted but codesign still signs with.
 */
export function listsSigningIdentity(findIdentityOutput: string, sha1: string): boolean {
  const wanted = sha1.toUpperCase();
  return (findIdentityOutput.match(/\b[0-9A-Fa-f]{40}\b/g) ?? []).some(
    (listed) => listed.toUpperCase() === wanted,
  );
}

/** A failure the user sees as it is: it says what happened, and that nothing was changed. */
export class InstallRefusal extends Schema.TaggedError<InstallRefusal>()(
  "MacUpdateInstallRefusal",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

const isInstallRefusal = Schema.is(InstallRefusal);

const SQUIRREL_SIGNATURE_REFUSAL =
  /did not pass validation|failed to satisfy specified code requirement/;

/**
 * What to tell the user when Squirrel.Mac refuses an update for its signature, which otherwise
 * reaches them as "install operation reported an error". Null for any other error.
 */
export function squirrelRefusalMessage(cause: unknown): string | null {
  const message =
    typeof cause === "object" && cause !== null && "message" in cause
      ? String(cause.message)
      : String(cause);
  return SQUIRREL_SIGNATURE_REFUSAL.test(message)
    ? "macOS refused the update because it isn't signed the way this app is. Nothing was changed."
    : null;
}

/** The `.app` bundle that holds a macOS executable (`X.app/Contents/MacOS/X`), if any. */
export function appBundleOf(executablePath: string): string | null {
  const macOSDir = NodePath.posix.dirname(executablePath);
  const contentsDir = NodePath.posix.dirname(macOSDir);
  const bundle = NodePath.posix.dirname(contentsDir);
  if (NodePath.posix.basename(macOSDir) !== "MacOS") return null;
  if (NodePath.posix.basename(contentsDir) !== "Contents") return null;
  return bundle.endsWith(".app") ? bundle : null;
}

/**
 * Args: pid, installed bundle, staged bundle, staging folder, "1" to reopen, tenths to wait for quit,
 * and a swap command for tests. renamex_np's RENAME_SWAP, through osascript's ObjC bridge, exchanges
 * the bundles in one step, so the installed path is never empty; if it fails, nothing moves.
 */
const INSTALL_SCRIPT = `
pid=$1 target=$2 staged=$3 staging=$4 relaunch=$5 wait_tenths=$6 swapper=$7
log() { printf '%s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
swap() {
  if [ -n "$swapper" ]; then
    "$swapper" "$1" "$2"
    return
  fi
  /usr/bin/osascript -l JavaScript -e 'function run(argv) {
    ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
    return $.renamex_np(argv[0], argv[1], 2) === 0 ? "swapped" : "failed";
  }' "$1" "$2" 2>/dev/null
}
log "waiting for $pid to quit before installing $staged"
waited=0
while kill -0 "$pid" 2>/dev/null; do
  if [ "$waited" -ge "$wait_tenths" ]; then
    log "the app did not quit; leaving it as it was"
    rm -rf "$staging"
    exit 1
  fi
  sleep 0.1
  waited=$((waited + 1))
done
# Not stopping between the swap and the cleanup keeps the old bundle from lingering.
trap '' HUP INT TERM
if [ "$(swap "$staged" "$target")" = swapped ]; then
  status=0
  log "swapped the new app into place"
else
  status=1
  log "could not swap in the new app; leaving the installed one as it was"
fi
rm -rf "$staging"
trap - HUP INT TERM
[ "$status" = 0 ] && log "installed $target"
if [ "$relaunch" = 1 ]; then
  open "$target" || log "could not reopen $target"
fi
exit "$status"
`;

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command and resolves with its exit code and output. Tests stand in for it. */
export type Exec = (command: string, args: ReadonlyArray<string>) => Promise<CommandResult>;

/** Rejects only if the command can't start or times out. */
const execFile: Exec = (command, args) =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === "number" && !error.killed) {
          resolve({ code: error.code, stdout, stderr });
        } else reject(new Error(`${command} ${args.join(" ")} failed: ${error.message}`));
      },
    );
  });

function commandFailed(command: string, args: ReadonlyArray<string>, result: CommandResult) {
  const output = `${result.stdout}${result.stderr}`.trim();
  return new Error(`${command} ${args.join(" ")} exited ${result.code}: ${output}`);
}

async function run(exec: Exec, command: string, args: ReadonlyArray<string>) {
  const result = await exec(command, args);
  if (result.code !== 0) throw commandFailed(command, args, result);
  return result;
}

async function installedSigning(exec: Exec, bundle: string): Promise<InstalledSigning> {
  // codesign writes its details to stderr, and exits 1 for code that isn't signed at all.
  const result = await exec("/usr/bin/codesign", ["-dv", bundle]);
  const details = `${result.stdout}${result.stderr}`;
  if (result.code !== 0 && !details.includes(UNSIGNED_DIAGNOSTIC)) {
    throw commandFailed("/usr/bin/codesign", ["-dv", bundle], result);
  }
  return installedSigningOf(details);
}

function readPlistString(exec: Exec, bundle: string, key: string): Promise<string> {
  return run(exec, "/usr/bin/plutil", [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    NodePath.posix.join(bundle, "Contents", "Info.plist"),
  ]).then(({ stdout }) => stdout.trim());
}

/** Unpacks the update beside the installed bundle and checks it is whole and the expected build. */
async function stageUpdate(exec: Exec, bundle: string, update: DownloadedUpdate) {
  const staging = await NodeFSP.mkdtemp(
    NodePath.posix.join(
      NodePath.posix.dirname(bundle),
      `.${NodePath.posix.basename(bundle)}.update-`,
    ),
  );
  try {
    await run(exec, "/usr/bin/ditto", ["-x", "-k", update.file, staging]);
    const apps = (await NodeFSP.readdir(staging)).filter((entry) => entry.endsWith(".app"));
    const [app] = apps;
    if (apps.length !== 1 || app === undefined) {
      throw new Error(`The update holds ${apps.length} apps, not one.`);
    }
    const staged = NodePath.posix.join(staging, app);
    const [installedId, stagedId, stagedVersion] = await Promise.all([
      readPlistString(exec, bundle, "CFBundleIdentifier"),
      readPlistString(exec, staged, "CFBundleIdentifier"),
      readPlistString(exec, staged, "CFBundleShortVersionString"),
    ]);
    if (stagedId !== installedId) {
      throw new Error(`The update is ${stagedId}, not ${installedId}.`);
    }
    if (stagedVersion !== update.version) {
      throw new Error(`The update is version ${stagedVersion}, not ${update.version}.`);
    }
    await run(exec, "/usr/bin/codesign", ["--verify", "--deep", "--strict", staged]);
    // The app downloaded the zip itself, so nothing should carry a quarantine flag. One that stays
    // would make Gatekeeper refuse the new app once the old one is gone. `xattr -dr` skips files
    // without the flag and fails on any other error.
    await run(exec, "/usr/bin/xattr", ["-dr", QUARANTINE, staged]);
    return { staging, staged };
  } catch (error) {
    await NodeFSP.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Whether code passes a strict check and meets the requirement; codesign exits 3 when it doesn't. */
async function satisfies(exec: Exec, code: string, requirement: string): Promise<boolean> {
  const args = ["--verify", "--deep", "--strict", `-R=${requirement}`, code];
  const result = await exec("/usr/bin/codesign", args);
  if (result.code === 0) return true;
  if (result.code === 3) return false;
  throw commandFailed("/usr/bin/codesign", args, result);
}

const MACH_O_MAGICS = new Set([
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
]);
const CODE_BUNDLE_SUFFIXES = new Set([".app", ".framework", ".xpc", ".bundle"]);

async function isMachO(file: string): Promise<boolean> {
  const handle = await NodeFSP.open(file, "r");
  try {
    const magic = Buffer.alloc(4);
    const { bytesRead } = await handle.read(magic, 0, 4, 0);
    return bytesRead === 4 && MACH_O_MAGICS.has(magic.toString("hex"));
  } finally {
    await handle.close();
  }
}

/**
 * Every Mach-O file and code bundle in the app, in signing order: deepest first, and files before
 * bundles at the same depth, so each bundle is sealed after the code inside it. Symlinks are
 * skipped; codesign follows a framework's `Versions/Current` itself.
 */
async function codeToSign(app: string): Promise<ReadonlyArray<string>> {
  const found: Array<{ readonly path: string; readonly isBundle: boolean }> = [];
  const walk = async (dir: string): Promise<void> => {
    if (CODE_BUNDLE_SUFFIXES.has(NodePath.posix.extname(dir))) {
      found.push({ path: dir, isBundle: true });
    }
    for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
      const path = NodePath.posix.join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && (await isMachO(path))) found.push({ path, isBundle: false });
    }
  };
  await walk(app);
  const depth = (path: string) => path.split("/").length;
  return found
    .toSorted(
      (a, b) =>
        depth(b.path) - depth(a.path) ||
        Number(a.isBundle) - Number(b.isBundle) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )
    .map(({ path }) => path);
}

/** Code's entitlements as codesign reads them back, in plutil's canonical form, or "" for none. */
async function entitlementsOf(exec: Exec, code: string, file: string): Promise<string> {
  const { stdout } = await run(exec, "/usr/bin/codesign", [
    "-d",
    "--entitlements",
    "-",
    // Without --xml, current codesign prints a readable listing, not a plist.
    "--xml",
    code,
  ]);
  if (stdout.trim() === "") return "";
  await NodeFSP.writeFile(file, stdout);
  // Fails on a malformed plist, so nothing malformed gets signed in.
  return (await run(exec, "/usr/bin/plutil", ["-convert", "xml1", "-o", "-", file])).stdout;
}

/**
 * Signs the app inside-out with one keychain certificate, as this Mac's own updater does
 * (teenylilconfig's mac-sign.py). Each piece of code keeps its identifier, entitlements and
 * flags, gains the hardened runtime, and gets a designated requirement bound to the certificate.
 */
async function signWithCertificate(exec: Exec, app: string, sha1: string): Promise<void> {
  const identity = sha1.toUpperCase();
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-entitlements-"));
  try {
    for (const [index, code] of (await codeToSign(app)).entries()) {
      const { stderr: details } = await run(exec, "/usr/bin/codesign", ["-d", "--verbose=4", code]);
      const identifier = /^Identifier=(.+)$/m.exec(details)?.[1];
      const flags = /flags=0x([0-9a-f]+)/i.exec(details)?.[1];
      if (identifier === undefined || flags === undefined) {
        throw new Error(`codesign did not report the identifier and flags of ${code}.`);
      }
      // Drops the ad hoc and linker-signed flags, keeps the rest, and adds the hardened runtime.
      const options = (Number.parseInt(flags, 16) & ~0x20002) | 0x10000;
      const entitlementsFile = NodePath.join(scratch, `${index}.plist`);
      const before = await entitlementsOf(exec, code, entitlementsFile);
      await run(exec, "/usr/bin/codesign", [
        "--force",
        "--sign",
        identity,
        "--timestamp=none",
        "--options",
        `0x${options.toString(16)}`,
        "--identifier",
        identifier,
        "--requirements",
        `=designated => identifier "${identifier}" and certificate leaf = H"${identity}"`,
        ...(before === ""
          ? []
          : ["--entitlements", entitlementsFile, "--generate-entitlement-der"]),
        code,
      ]);
      const after = await entitlementsOf(
        exec,
        code,
        NodePath.join(scratch, `${index}.after.plist`),
      );
      if (after !== before) throw new Error(`Signing changed the entitlements of ${code}.`);
    }
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Makes the staged app meet the installed app's designated requirement, re-signing it with the
 * certificate that requirement names when it doesn't already. Refuses when that certificate isn't
 * in the keychain, or the re-signed app still doesn't meet the requirement.
 */
async function matchInstalledRequirement(exec: Exec, installed: string, staged: string) {
  const { stdout } = await run(exec, "/usr/bin/codesign", ["-d", "-r-", installed]);
  const requirement = designatedRequirementOf(stdout);
  if (requirement === null) {
    throw new InstallRefusal({
      reason:
        "This app's signature states no designated requirement to check the update against. Nothing was changed.",
    });
  }
  if (await satisfies(exec, staged, requirement)) return;
  const leaf = certificateLeafOf(requirement);
  if (leaf === null) {
    throw new InstallRefusal({
      reason:
        "The update isn't signed the way this app is, and this app's signature names no certificate to re-sign it with. Nothing was changed.",
    });
  }
  const identities = await run(exec, "/usr/bin/security", ["find-identity", "-p", "codesigning"]);
  if (!listsSigningIdentity(identities.stdout, leaf)) {
    throw new InstallRefusal({
      reason: `This app is signed with a certificate (SHA-1 ${leaf}) that isn't in your keychain, so the update can't be signed to match it. Nothing was changed.`,
    });
  }
  await signWithCertificate(exec, staged, leaf);
  if (!(await satisfies(exec, staged, requirement))) {
    throw new InstallRefusal({
      reason:
        "The re-signed update still doesn't meet this app's signature requirement. Nothing was changed.",
    });
  }
}

/**
 * Stages the update for the install script, or returns null where Squirrel.Mac should install it:
 * on an app with a Developer ID. On an app signed with any other certificate, the staged update
 * must meet the installed app's designated requirement, re-signed with its certificate if need be.
 */
export async function prepareUpdate(options: {
  readonly bundle: string;
  readonly update: DownloadedUpdate | null;
  readonly expectedVersion?: string;
  readonly exec?: Exec;
}): Promise<{ readonly staging: string; readonly staged: string } | null> {
  const exec = options.exec ?? execFile;
  const signing = await installedSigning(exec, options.bundle);
  if (signing === "apple") return null;
  const { update } = options;
  if (update === null) throw new Error("No downloaded update to install.");
  if (options.expectedVersion !== undefined && update.version !== options.expectedVersion) {
    throw new Error(`The downloaded update is ${update.version}, not ${options.expectedVersion}.`);
  }
  const prepared = await stageUpdate(exec, options.bundle, update);
  if (signing === "ad-hoc") return prepared;
  try {
    await matchInstalledRequirement(exec, options.bundle, prepared.staged);
    return prepared;
  } catch (error) {
    await NodeFSP.rm(prepared.staging, { recursive: true, force: true });
    throw error;
  }
}

/** Starts the install script detached, so it outlives the app it replaces. */
export function spawnInstallScript(args: {
  readonly pid: number;
  readonly target: string;
  readonly staged: string;
  readonly staging: string;
  readonly relaunch: boolean;
  readonly logFile: string;
  readonly waitTenths?: number;
  /** Tests stand in for osascript, which only macOS has. */
  readonly swapCommand?: string;
}): NodeChildProcess.ChildProcess {
  const log = NodeFS.openSync(args.logFile, "a");
  try {
    const child = NodeChildProcess.spawn(
      "/bin/sh",
      [
        "-c",
        INSTALL_SCRIPT,
        "t3-mac-update",
        String(args.pid),
        args.target,
        args.staged,
        args.staging,
        args.relaunch ? "1" : "0",
        String(args.waitTenths ?? QUIT_WAIT_TENTHS),
        args.swapCommand ?? "",
      ],
      { detached: true, stdio: ["ignore", log, log] },
    );
    child.unref();
    return child;
  } finally {
    NodeFS.closeSync(log);
  }
}

/** spawn can return a child and then report that it never started, so the app waits to hear. */
function started(child: NodeChildProcess.ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.on("error", reject);
  });
}

export class MacAdHocUpdateInstallError extends Schema.TaggedError<MacAdHocUpdateInstallError>()(
  "MacAdHocUpdateInstallError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return isInstallRefusal(this.cause)
      ? this.cause.message
      : "The update couldn't be prepared, so nothing was changed. The desktop log has the details.";
  }
}

/**
 * On a Mac build without a Developer ID, stages the downloaded update, starts the install script
 * and quits. Succeeds with false wherever Squirrel.Mac should install instead.
 */
export const installWithoutSquirrel = Effect.fn("MacAdHocUpdate.installWithoutSquirrel")(
  function* (options: {
    readonly relaunch: boolean;
    readonly isPackaged: boolean;
    readonly executablePath: string;
    readonly pid: number;
    readonly logDir: string;
    readonly expectedVersion?: string;
    readonly quit: () => void;
  }) {
    if ((yield* HostProcess.Platform) !== "darwin" || !options.isPackaged) return false;
    const bundle = appBundleOf(options.executablePath);
    if (bundle === null) return false;
    return yield* Effect.tryPromise({
      try: async () => {
        const prepared = await prepareUpdate({
          bundle,
          update: downloadedUpdate,
          ...(options.expectedVersion !== undefined
            ? { expectedVersion: options.expectedVersion }
            : {}),
        });
        if (prepared === null) return false;
        const { staging, staged } = prepared;
        try {
          await NodeFSP.mkdir(options.logDir, { recursive: true });
          await started(
            spawnInstallScript({
              pid: options.pid,
              target: bundle,
              staged,
              staging,
              relaunch: options.relaunch,
              logFile: NodePath.posix.join(options.logDir, INSTALL_LOG_NAME),
            }),
          );
        } catch (error) {
          await NodeFSP.rm(staging, { recursive: true, force: true });
          throw error;
        }
        options.quit();
        return true;
      },
      // The caller wraps it in its quit-and-install error.
      catch: (cause) => new MacAdHocUpdateInstallError({ cause }),
    });
  },
);
