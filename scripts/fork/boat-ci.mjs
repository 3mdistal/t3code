import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const repo = "https://github.com/3mdistal/t3code.git";
const base = "refs/heads/fork/main";
const jobs = [
  "lint",
  "build",
  "packages",
  "rust",
  "smoke",
  "web1",
  "web2",
  ...Array.from({ length: 8 }, (_, i) => `server${i + 1}`),
];

export function resolveTarget(target, listRefs) {
  const refs = [base];
  if (target !== "--main") {
    if (!/^[1-9]\d*$/.test(target)) {
      throw new Error("Usage: node scripts/fork/boat-ci.mjs <PR-number> | --main");
    }
    refs.push(`refs/pull/${target}/head`, `refs/pull/${target}/merge`);
  }
  const remote = new Map(
    listRefs(refs)
      .trim()
      .split("\n")
      .map((line) => line.split(/\s+/).reverse()),
  );
  const [parent, head, merge] = refs.map((ref) => {
    const sha = remote.get(ref);
    if (!sha || !/^[a-f0-9]{40}$/.test(sha)) {
      throw new Error(`Missing ${ref}. Check for conflicts or a pending merge ref.`);
    }
    return sha;
  });
  return { parent, head, commit: merge ?? parent };
}

function current(target) {
  return resolveTarget(target, (refs) =>
    NodeChildProcess.execFileSync("git", ["ls-remote", "--refs", repo, ...refs], {
      encoding: "utf8",
    }),
  );
}

export function verify(start, end, results) {
  if (start.commit !== end.commit || start.parent !== end.parent || start.head !== end.head) {
    throw new Error("The target changed during CI. Rerun against the new revision.");
  }
  const failed = jobs.filter((job) => !results.get(job)?.includes(`PASS ${job} ${start.commit}`));
  if (failed.length) throw new Error(`Failed or incomplete: ${failed.join(", ")}`);
  for (const report of ["thread-transfer-result", "wire-transfer-benchmark"]) {
    if (!jobs.some((job) => job.startsWith("server") && results.get(job).includes(report))) {
      throw new Error(`Missing server measurement: ${report}`);
    }
  }
}

async function main(target) {
  const start = current(target);
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-boat-ci-"));
  const bin = NodePath.join(NodeOS.homedir(), ".ascii", "bin");
  const boat =
    [NodePath.join(bin, "boat.exe"), NodePath.join(bin, "boat")].find((path) =>
      NodeFS.existsSync(path),
    ) ?? "boat";
  const script = NodeFS.readFileSync(new URL("./boat-ci.sh", import.meta.url), "utf8");
  console.log("Checking", start, "Logs", dir);
  const results = new Map();
  await Promise.all(
    jobs.map(async (job) => {
      const args = [
        "run",
        "--no-env",
        "--no-update",
        "--type",
        "large",
        "--timeout",
        "2400",
        "--",
        "bash",
        "-lc",
        script,
        "boat-ci",
        job,
        start.commit,
        start.parent,
        start.head ?? "",
      ];
      try {
        const { stdout, stderr } = await NodeUtil.promisify(NodeChildProcess.execFile)(boat, args, {
          maxBuffer: 1024 * 1024,
        });
        NodeFS.writeFileSync(NodePath.join(dir, job + ".log"), stdout + stderr);
        results.set(job, stdout.trim().split(/\r?\n/));
        console.log(stdout.trim());
      } catch (error) {
        NodeFS.writeFileSync(
          NodePath.join(dir, job + ".log"),
          (error.stdout ?? "") + (error.stderr || error.message),
        );
        console.error(`${job} failed (${error.code ?? error.signal}). See ${dir}`);
      }
    }),
  );
  verify(start, current(target), results);
  console.log(`All ${jobs.length} Linux jobs passed for ${start.commit}`);
}

if (import.meta.main ?? NodeURL.pathToFileURL(process.argv[1] ?? "").href === import.meta.url) {
  await main(process.argv.length === 3 ? process.argv[2] : "");
}
