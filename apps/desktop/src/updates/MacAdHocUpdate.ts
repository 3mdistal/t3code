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

/**
 * The requirement in `codesign -d -r-` output, without its label: `designated => …` when the
 * signature states one, or `# designated => …` when codesign derives it from the signature.
 */
export function designatedRequirementOf(output: string): string | null {
  return /^(?:# )?designated => (.+)$/m.exec(output)?.[1]?.trim() ?? null;
}

/** What a requirement binds: the code's identifier, and one certificate's SHA-1 in upper case. */
export interface CertificateBinding {
  readonly identifier: string;
  readonly certificate: "leaf" | "root";
  readonly sha1: string;
}

/**
 * The binding in a requirement of the form `identifier "…" and certificate leaf = H"…"` (or
 * `certificate root`), or null for any other requirement. An identifier alone, or anything looser,
 * would let an ad hoc build through and drop the certificate, so it gets no binding.
 */
export function certificateBindingOf(requirement: string): CertificateBinding | null {
  const match = /^identifier "([^"]+)" and certificate (leaf|root) = H"([0-9a-f]{40})"$/i.exec(
    requirement.trim(),
  );
  if (match === null) return null;
  const [, identifier = "", certificate = "", sha1 = ""] = match;
  return {
    identifier,
    certificate: certificate.toLowerCase() === "root" ? "root" : "leaf",
    sha1: sha1.toUpperCase(),
  };
}

/**
 * Whether `security find-identity -p codesigning` lists the identity, matched on its fingerprint
 * column only. Without `-v` it lists self-signed identities too, which macOS calls untrusted but
 * codesign still signs with.
 */
export function listsSigningIdentity(findIdentityOutput: string, sha1: string): boolean {
  const wanted = sha1.toUpperCase();
  return [...findIdentityOutput.matchAll(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\b/gm)].some(
    ([, listed]) => listed?.toUpperCase() === wanted,
  );
}

/** The designated requirement each re-signed piece of code gets, with its identifier quoted. */
export function requirementFor(identifier: string, sha1: string): string {
  const quoted = identifier.replace(/["\\]/g, "\\$&");
  return `designated => identifier "${quoted}" and certificate leaf = H"${sha1.toUpperCase()}"`;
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

/**
 * What to tell the user when Squirrel.Mac refuses an update for its signature, which otherwise
 * reaches them as "install operation reported an error". Only a failed code requirement means the
 * update is signed differently; Squirrel's "Code signature at URL … did not pass validation" alone
 * can also mean a damaged signature or resource seal. Null for any other error.
 */
export function squirrelRefusalMessage(cause: unknown): string | null {
  const message =
    typeof cause === "object" && cause !== null && "message" in cause
      ? String(cause.message)
      : String(cause);
  if (/failed to satisfy specified code requirement/.test(message)) {
    return "macOS refused the update because it isn't signed the way this app is. Nothing was changed.";
  }
  if (/Code signature at URL .+? did not pass validation/.test(message)) {
    return "macOS refused the update because its code signature didn't pass validation. Nothing was changed.";
  }
  return null;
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
 * The installed app's Info.plist as it was when the update was staged, kept in the staging folder.
 * The install script swaps only while the installed app still matches it, so it never replaces a
 * build that another updater, such as Alice's own, put in place meanwhile.
 */
export const INSTALLED_INFO_COPY = "installed-Info.plist";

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
if ! cmp -s "$staging/${INSTALLED_INFO_COPY}" "$target/Contents/Info.plist"; then
  log "$target changed after this update was staged, so another updater may have installed it; leaving it as it is"
  rm -rf "$staging"
  if [ "$relaunch" = 1 ]; then
    open "$target" || log "could not reopen $target"
  fi
  exit 1
fi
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

/**
 * Removes what an install staged, keeping the error that stopped it. Electron's fs reads the
 * update's app.asar as a folder and can't delete it, so rm does, which sees the file it is.
 */
async function removeStaging(staging: string): Promise<void> {
  await execFile("/bin/rm", ["-rf", "--", staging]).catch(() => undefined);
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

const plutilExtract = (bundle: string, key: string) => [
  "-extract",
  key,
  "raw",
  "-o",
  "-",
  NodePath.posix.join(bundle, "Contents", "Info.plist"),
];

function readPlistString(exec: Exec, bundle: string, key: string): Promise<string> {
  return run(exec, "/usr/bin/plutil", plutilExtract(bundle, key)).then(({ stdout }) =>
    stdout.trim(),
  );
}

/**
 * The staged `.app` must be a real folder inside the staging folder. A link would point every
 * check, and the swap, at something outside the update.
 */
async function checkStagedApp(staging: string, staged: string): Promise<void> {
  const stats = await NodeFSP.lstat(staged);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`The update's ${NodePath.posix.basename(staged)} isn't a folder.`);
  }
  const [realStaging, realStaged] = await Promise.all([
    NodeFSP.realpath(staging),
    NodeFSP.realpath(staged),
  ]);
  const inside = NodePath.relative(realStaging, realStaged);
  if (inside === "" || inside.startsWith("..") || NodePath.isAbsolute(inside)) {
    throw new Error(`The update's ${NodePath.posix.basename(staged)} isn't inside its folder.`);
  }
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
    await NodeFSP.copyFile(
      NodePath.posix.join(bundle, "Contents", "Info.plist"),
      NodePath.posix.join(staging, INSTALLED_INFO_COPY),
    );
    await run(exec, "/usr/bin/ditto", ["-x", "-k", update.file, staging]);
    const apps = (await NodeFSP.readdir(staging)).filter((entry) => entry.endsWith(".app"));
    const [app] = apps;
    if (apps.length !== 1 || app === undefined) {
      throw new Error(`The update holds ${apps.length} apps, not one.`);
    }
    const staged = NodePath.posix.join(staging, app);
    await checkStagedApp(staging, staged);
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
    // without the flag and fails on any other error; `-s` acts on each link itself, never on what
    // it points to, since a strict signature check still allows links into /Library and /System.
    await run(exec, "/usr/bin/xattr", ["-drs", QUARANTINE, staged]);
    return { staging, staged };
  } catch (error) {
    await removeStaging(staging);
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

const CODE_BUNDLE_SUFFIXES = new Set([".app", ".framework", ".xpc", ".bundle"]);
const MH_EXECUTE = 2;
// A Java class file shares the fat magic, then holds its version where nfat_arch goes: 45 or more.
const MAX_FAT_ARCHS = 30;

/** A Mach-O file's architectures (null when it has one, unwrapped) and whether it's a library. */
interface MachO {
  readonly archs: ReadonlyArray<string> | null;
  readonly isLibrary: boolean;
}

/** codesign's name for a CPU type, or the number form it also takes. */
function archName(cpuType: number, cpuSubtype: number): string {
  const subtype = cpuSubtype & 0x00ff_ffff;
  switch (cpuType) {
    case 0x0100_000c:
      return subtype === 2 ? "arm64e" : "arm64";
    case 0x0100_0007:
      return subtype === 8 ? "x86_64h" : "x86_64";
    case 0x0200_000c:
      return "arm64_32";
    case 7:
      return "i386";
    default:
      return `${cpuType},${subtype}`;
  }
}

async function readMachO(file: string): Promise<MachO | null> {
  const handle = await NodeFSP.open(file, "r");
  try {
    const read = async (position: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      return bytesRead === length ? buffer : null;
    };
    const fileTypeAt = async (position: number): Promise<number | null> => {
      const header = await read(position, 16);
      if (header === null) return null;
      const magic = header.readUInt32BE(0);
      if (magic === 0xfeedface || magic === 0xfeedfacf) return header.readUInt32BE(12);
      if (magic === 0xcefaedfe || magic === 0xcffaedfe) return header.readUInt32LE(12);
      return null;
    };
    const head = await read(0, 8);
    if (head === null) return null;
    const magic = head.readUInt32BE(0);
    if (magic !== 0xcafebabe && magic !== 0xcafebabf) {
      const fileType = await fileTypeAt(0);
      return fileType === null ? null : { archs: null, isLibrary: fileType !== MH_EXECUTE };
    }
    const count = head.readUInt32BE(4);
    if (count === 0 || count >= MAX_FAT_ARCHS) return null;
    const entrySize = magic === 0xcafebabf ? 32 : 20;
    const archs: Array<string> = [];
    let firstSlice: number | null = null;
    for (let index = 0; index < count; index++) {
      const entry = await read(8 + index * entrySize, entrySize);
      if (entry === null) return null;
      archs.push(archName(entry.readUInt32BE(0), entry.readUInt32BE(4)));
      firstSlice ??= entrySize === 32 ? Number(entry.readBigUInt64BE(8)) : entry.readUInt32BE(8);
    }
    const fileType = firstSlice === null ? null : await fileTypeAt(firstSlice);
    return fileType === null ? null : { archs, isLibrary: fileType !== MH_EXECUTE };
  } finally {
    await handle.close();
  }
}

async function machOAt(path: string): Promise<MachO | null> {
  const stats = await NodeFSP.lstat(path).catch(() => null);
  return stats?.isFile() === true ? readMachO(path) : null;
}

/**
 * The version folder a framework's `Versions/Current` link names, read the way the file system
 * does (`./A` and `A/` are `A`). Undefined when there's no link, null for one that leaves
 * `Versions`.
 */
async function currentVersionOf(framework: string): Promise<string | null | undefined> {
  const link = await NodeFSP.readlink(NodePath.posix.join(framework, "Versions", "Current")).catch(
    () => undefined,
  );
  if (link === undefined) return undefined;
  const version = NodePath.posix.normalize(link).replace(/\/+$/, "");
  return version === "." || version.startsWith("..") || version.includes("/") ? null : version;
}

/**
 * The executable a bundle signs as part of itself: `Contents/MacOS/<CFBundleExecutable>`, or a
 * framework's `Versions/<current>/<name>`. Null for a bundle without one.
 */
async function mainExecutableOf(exec: Exec, bundle: string): Promise<string | null> {
  if (NodePath.posix.extname(bundle) === ".framework") {
    const name = NodePath.posix.basename(bundle, ".framework");
    const current = await currentVersionOf(bundle);
    if (current === undefined) return NodePath.posix.join(bundle, name);
    if (current === null) return null;
    return NodePath.posix.join(bundle, "Versions", current, name);
  }
  const result = await exec("/usr/bin/plutil", plutilExtract(bundle, "CFBundleExecutable"));
  const name = result.code === 0 ? result.stdout.trim() : "";
  if (name === "" || name.includes("/")) return null;
  return NodePath.posix.join(bundle, "Contents", "MacOS", name);
}

/** A signing object: a code bundle, sealed with its main executable, or a loose Mach-O file. */
interface Code {
  readonly path: string;
  readonly isBundle: boolean;
  /** The Mach-O file its entitlements live in. */
  readonly executable: string | null;
}

/**
 * A framework version other than its current one (`X.framework/Versions/B`), which codesign signs
 * as a folder of its own: its executable, or null for any other folder.
 */
async function otherVersionExecutable(dir: string): Promise<string | null> {
  const versions = NodePath.posix.dirname(dir);
  const framework = NodePath.posix.dirname(versions);
  if (NodePath.posix.basename(versions) !== "Versions") return null;
  if (NodePath.posix.extname(framework) !== ".framework") return null;
  if (NodePath.posix.basename(dir) === (await currentVersionOf(framework))) return null;
  const executable = NodePath.posix.join(dir, NodePath.posix.basename(framework, ".framework"));
  return (await machOAt(executable)) === null ? null : executable;
}

/**
 * Every signing object in the app, each once, in signing order: deepest first, and files before
 * bundles at the same depth, so each bundle is sealed after the code inside it. A bundle's main
 * executable is signed through the bundle, not on its own. Symlinks are skipped; codesign follows
 * a framework's `Versions/Current` itself, and signs each other version through its folder.
 */
async function codeToSign(exec: Exec, app: string): Promise<ReadonlyArray<Code>> {
  const found: Array<Code> = [];
  const mainExecutables = new Set<string>();
  const walk = async (dir: string): Promise<void> => {
    if (CODE_BUNDLE_SUFFIXES.has(NodePath.posix.extname(dir))) {
      const executable = await mainExecutableOf(exec, dir);
      if (executable !== null) mainExecutables.add(executable);
      found.push({ path: dir, isBundle: true, executable });
    } else {
      const executable = await otherVersionExecutable(dir);
      if (executable !== null) {
        mainExecutables.add(executable);
        found.push({ path: dir, isBundle: true, executable });
      }
    }
    for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true })) {
      // An .asar archive is never code, and Electron's fs shows one as a folder of its contents,
      // whose files aren't on disk. Native modules sit beside it in app.asar.unpacked.
      if (entry.name.endsWith(".asar")) continue;
      const path = NodePath.posix.join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && !mainExecutables.has(path) && (await readMachO(path)) !== null) {
        found.push({ path, isBundle: false, executable: path });
      }
    }
  };
  await walk(app);
  const depth = (path: string) => path.split("/").length;
  return found.toSorted(
    (a, b) =>
      depth(b.path) - depth(a.path) ||
      Number(a.isBundle) - Number(b.isBundle) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

interface Entitlements {
  /** In plutil's canonical form. */
  readonly xml: string;
  /** The plist as codesign printed it, to sign with. */
  readonly file: string;
}

/** One slice's entitlements as codesign reads them back, or null for none. */
async function sliceEntitlements(
  exec: Exec,
  code: string,
  arch: string | null,
  file: string,
): Promise<Entitlements | null> {
  const { stdout } = await run(exec, "/usr/bin/codesign", [
    "-d",
    "--entitlements",
    "-",
    // Without --xml, current codesign prints a readable listing, not a plist.
    "--xml",
    ...(arch === null ? [] : ["--architecture", arch]),
    code,
  ]);
  if (stdout.trim() === "") return null;
  await NodeFSP.writeFile(file, stdout);
  // Fails on a malformed plist, so nothing malformed gets signed in.
  const { stdout: xml } = await run(exec, "/usr/bin/plutil", ["-convert", "xml1", "-o", "-", file]);
  return { xml, file };
}

/**
 * Code's entitlements, read from each architecture of a universal binary. codesign signs every
 * slice with the same entitlements, so slices that differ are refused rather than merged.
 */
async function entitlementsOf(
  exec: Exec,
  code: string,
  archs: ReadonlyArray<string>,
  filePrefix: string,
  label: string,
): Promise<Entitlements | null> {
  const slices = archs.length > 1 ? archs : [null];
  let first: Entitlements | null = null;
  for (const [index, arch] of slices.entries()) {
    const read = await sliceEntitlements(exec, code, arch, `${filePrefix}-${index}.plist`);
    if (index === 0) first = read;
    else if ((read?.xml ?? "") !== (first?.xml ?? "")) {
      throw new InstallRefusal({
        reason: `The update's ${label} has different entitlements for each architecture (${archs.join(", ")}), so it can't be re-signed to match this app. Nothing was changed.`,
      });
    }
  }
  return first;
}

const FORCE_LIBRARY_ENTITLEMENTS = "--force-library-entitlements";

/**
 * Signs one piece of code, a library with entitlements with `--force-library-entitlements` until
 * codesign calls the option unrecognized; any other failure fails. Returns whether codesign takes
 * the option, once a signing run has shown it.
 */
async function signCode(
  exec: Exec,
  args: ReadonlyArray<string>,
  code: string,
  libraryEntitlements: boolean,
  forceLibrary: boolean | undefined,
): Promise<boolean | undefined> {
  if (!libraryEntitlements || forceLibrary === false) {
    await run(exec, "/usr/bin/codesign", [...args, code]);
    return forceLibrary;
  }
  const withOption = [...args, FORCE_LIBRARY_ENTITLEMENTS, code];
  const result = await exec("/usr/bin/codesign", withOption);
  if (result.code === 0) return true;
  if (
    forceLibrary === undefined &&
    /unrecognized option\W+--force-library-entitlements\b/.test(`${result.stdout}${result.stderr}`)
  ) {
    await run(exec, "/usr/bin/codesign", [...args, code]);
    return false;
  }
  throw commandFailed("/usr/bin/codesign", withOption, result);
}

/**
 * Signs the app inside-out with one keychain certificate, as this Mac's own updater does
 * (teenylilconfig's mac-sign.py). Each piece of code keeps its identifier, entitlements and
 * flags, and gets a designated requirement bound to the certificate.
 */
async function signWithCertificate(
  exec: Exec,
  app: string,
  sha1: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const identity = sha1.toUpperCase();
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-entitlements-"));
  let forceLibrary: boolean | undefined;
  try {
    for (const [index, code] of (await codeToSign(exec, app)).entries()) {
      signal?.throwIfAborted();
      const { stderr: details } = await run(exec, "/usr/bin/codesign", [
        "-d",
        "--verbose=4",
        code.path,
      ]);
      const identifier = /^Identifier=(.+)$/m.exec(details)?.[1];
      const flags = /flags=0x([0-9a-f]+)/i.exec(details)?.[1];
      if (identifier === undefined || flags === undefined) {
        throw new Error(`codesign did not report the identifier and flags of ${code.path}.`);
      }
      // Drops the ad hoc and linker-signed flags and keeps the rest, the hardened runtime included
      // where the release has it. mac-sign.py adds the runtime to everything, but Electron can't
      // start under it without the JIT entitlement, which releases pair with the runtime.
      const options = Number.parseInt(flags, 16) & ~0x20002;
      const machO = code.executable === null ? null : await machOAt(code.executable);
      const label = NodePath.posix.relative(NodePath.posix.dirname(app), code.path);
      const readEntitlements = (suffix: string) =>
        entitlementsOf(
          exec,
          code.path,
          machO?.archs ?? [],
          NodePath.join(scratch, `${index}${suffix}`),
          label,
        );
      const before = await readEntitlements("");
      // From macOS 15, codesign leaves a library's entitlements out unless told to keep them.
      forceLibrary = await signCode(
        exec,
        [
          "--force",
          "--sign",
          identity,
          "--timestamp=none",
          ...(options === 0 ? [] : ["--options", `0x${options.toString(16)}`]),
          "--identifier",
          identifier,
          "--requirements",
          `=${requirementFor(identifier, identity)}`,
          ...(before === null ? [] : ["--entitlements", before.file, "--generate-entitlement-der"]),
        ],
        code.path,
        before !== null && machO?.isLibrary === true,
        forceLibrary,
      );
      const after = await readEntitlements(".after");
      if ((after?.xml ?? "") !== (before?.xml ?? "")) {
        throw new Error(`Signing changed the entitlements of ${code.path}.`);
      }
    }
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Makes the staged app meet the installed app's designated requirement, re-signing it with the
 * certificate that requirement names when it doesn't already. Refuses a requirement that doesn't
 * bind a certificate, a certificate that isn't in the keychain, and a re-signed app that still
 * doesn't meet the requirement.
 */
async function matchInstalledRequirement(
  exec: Exec,
  installed: string,
  staged: string,
  signal: AbortSignal | undefined,
) {
  const { stdout, stderr } = await run(exec, "/usr/bin/codesign", ["-d", "-r-", installed]);
  const requirement = designatedRequirementOf(`${stdout}\n${stderr}`);
  if (requirement === null) {
    throw new InstallRefusal({
      reason:
        "This app's signature states no designated requirement to check the update against. Nothing was changed.",
    });
  }
  const binding = certificateBindingOf(requirement);
  if (binding === null) {
    throw new InstallRefusal({
      reason:
        "This app's signature requirement doesn't name a certificate, so there's no way to check that the update keeps it. Nothing was changed.",
    });
  }
  if (await satisfies(exec, staged, requirement)) return;
  const identities = await run(exec, "/usr/bin/security", ["find-identity", "-p", "codesigning"]);
  if (!listsSigningIdentity(identities.stdout, binding.sha1)) {
    throw new InstallRefusal({
      reason: `This app is signed with a certificate (SHA-1 ${binding.sha1}) whose signing identity isn't in your keychain, so the update can't be signed to match it. Nothing was changed.`,
    });
  }
  await signWithCertificate(exec, staged, binding.sha1, signal);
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
 * An aborted signal stops it between steps, removing what it staged.
 */
export async function prepareUpdate(options: {
  readonly bundle: string;
  readonly update: DownloadedUpdate | null;
  readonly expectedVersion?: string | undefined;
  readonly exec?: Exec | undefined;
  readonly signal?: AbortSignal | undefined;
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
  try {
    options.signal?.throwIfAborted();
    if (signing === "certificate") {
      await matchInstalledRequirement(exec, options.bundle, prepared.staged, options.signal);
    }
    return prepared;
  } catch (error) {
    await removeStaging(prepared.staging);
    throw error;
  }
}

export interface InstallScriptArgs {
  readonly pid: number;
  readonly target: string;
  readonly staged: string;
  readonly staging: string;
  readonly relaunch: boolean;
  readonly logFile: string;
  readonly waitTenths?: number;
  /** Tests stand in for osascript, which only macOS has. */
  readonly swapCommand?: string;
}

/** Starts the install script detached, so it outlives the app it replaces. */
export function spawnInstallScript(args: InstallScriptArgs): NodeChildProcess.ChildProcess {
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

/** A running install script, which waits for the app to quit before it moves anything. */
export interface StartedInstallScript {
  readonly kill: () => void;
}

async function startInstallScript(args: InstallScriptArgs): Promise<StartedInstallScript> {
  const child = spawnInstallScript(args);
  await started(child);
  return { kill: () => child.kill() };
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
 * Whether Squirrel.Mac installs this build's update: false wherever `installWithoutSquirrel`
 * installs it instead. Upstream v0.1.17 has Squirrel stage a Mac update before quitting,
 * which refuses a build without a Developer ID, so the updater skips that step there.
 */
export const squirrelInstalls = Effect.fn("MacAdHocUpdate.squirrelInstalls")(function* (options: {
  readonly isPackaged: boolean;
  readonly executablePath: string;
  /** Tests stand in for codesign. */
  readonly exec?: Exec;
}) {
  if ((yield* HostProcess.Platform) !== "darwin" || !options.isPackaged) return true;
  const bundle = appBundleOf(options.executablePath);
  if (bundle === null) return true;
  // An unreadable signature leaves the install to installWithoutSquirrel, which reports why.
  return yield* Effect.promise(() =>
    installedSigning(options.exec ?? execFile, bundle).then(
      (signing) => signing === "apple",
      () => false,
    ),
  );
});

/**
 * On a Mac build without a Developer ID, stages the downloaded update, starts the install script
 * and quits. Succeeds with false wherever Squirrel.Mac should install instead. Interrupted before
 * the app quits, it removes what it staged and leaves the app running as it was.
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
    /** Tests stand in for the commands, the downloaded update and the install script. */
    readonly exec?: Exec;
    readonly update?: DownloadedUpdate | null;
    readonly startInstallScript?: (args: InstallScriptArgs) => Promise<StartedInstallScript>;
  }) {
    if ((yield* HostProcess.Platform) !== "darwin" || !options.isPackaged) return false;
    const bundle = appBundleOf(options.executablePath);
    if (bundle === null) return false;
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const prepared = await prepareUpdate({
          bundle,
          update: options.update === undefined ? downloadedUpdate : options.update,
          expectedVersion: options.expectedVersion,
          exec: options.exec,
          signal,
        });
        if (prepared === null) return false;
        const { staging, staged } = prepared;
        try {
          await NodeFSP.mkdir(options.logDir, { recursive: true });
          // Checked again right before the handoff: an interrupted install never quits the app.
          signal.throwIfAborted();
          const script = await (options.startInstallScript ?? startInstallScript)({
            pid: options.pid,
            target: bundle,
            staged,
            staging,
            relaunch: options.relaunch,
            logFile: NodePath.posix.join(options.logDir, INSTALL_LOG_NAME),
          });
          if (signal.aborted) {
            // The script is still waiting for the app to quit, so it hasn't moved anything.
            script.kill();
            signal.throwIfAborted();
          }
        } catch (error) {
          await removeStaging(staging);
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
