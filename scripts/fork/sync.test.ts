// oxlint-disable effecttsgo/node-builtin-import -- builds scratch git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it, vi } from "vite-plus/test";

import { isInertWorkflow, regenerateWorkflows } from "./ci-workflows.ts";
import {
  BRIEF_LIMIT,
  conflictBrief,
  linkUpstreamPullRequests,
  memoryAllowsLaunch,
  rebaseStack,
  runAndReport,
  unshallow,
} from "./sync.ts";
import { forkSyncBinding } from "./codexForkSync.ts";
import { astraLaunch } from "./syncAstra.ts";

it("imports sync from the PC runner with only tracked scripts/fork files and a module manifest", () => {
  using runner = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "fork-runner-"));
  const scripts = NodePath.join(runner.path, "scripts", "fork");
  const tracked = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "--", "."], {
    cwd: import.meta.dirname,
    encoding: "utf8",
  });
  for (const file of tracked.split("\0").filter(Boolean)) {
    const target = NodePath.join(scripts, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(import.meta.dirname, file), target);
  }
  NodeFS.writeFileSync(NodePath.join(runner.path, "package.json"), '{"type":"module"}');
  NodeChildProcess.execFileSync(
    process.execPath,
    ["--input-type=module", "--eval", 'import "./scripts/fork/sync.ts"'],
    { cwd: runner.path, env: {} },
  );
});

describe("memoryAllowsLaunch", () => {
  it("holds launches only while the gate is paused or critical and on", () => {
    expect(memoryAllowsLaunch('{"state":"ok","off":null}')).toBe(true);
    expect(memoryAllowsLaunch('{"state":"paused","off":null}')).toBe(false);
    expect(memoryAllowsLaunch('{"state":"critical","off":null}')).toBe(false);
    expect(memoryAllowsLaunch('{"state":"paused","off":"2026-10-24T08:00:00.000Z"}')).toBe(true);
  });

  it("fails open like the gate's hook", () => {
    expect(memoryAllowsLaunch('{"state":"unknown (watcher not running)"}')).toBe(true);
    expect(memoryAllowsLaunch("not json")).toBe(true);
  });
});

describe("linkUpstreamPullRequests", () => {
  it("links each upstream pull request number", () => {
    expect(linkUpstreamPullRequests("044f072 fix(web): sidebar follows (#23519)")).toBe(
      "044f072 fix(web): sidebar follows ([#23519](https://github.com/pingdotgg/t3code/pull/23519))",
    );
  });
});

// The gate scripts/fork/ci-workflows.ts lets the release override.
const CI_CHANGES_JOB =
  "  changes:\n    outputs:\n      mobile_native: ${{ steps.detect.outputs.mobile_native }}\n";

const UPSTREAM_FILES = {
  ".gitattributes": "* text=auto eol=lf\n",
  "app.txt": "upstream\n",
  ".github/workflows/ci.yml": `name: CI\n\non:\n  pull_request:\n\njobs:\n${CI_CHANGES_JOB}  a:\n    runs-on: blacksmith-8vcpu-ubuntu-2404\n`,
  ".github/workflows/windows-tests.yml":
    "name: Windows Tests\n\non:\n  workflow_dispatch:\n\njobs:\n  a:\n    runs-on: blacksmith-8vcpu-windows-2025\n",
  ".github/workflows/release.yml":
    'name: Release\n\non:\n  push:\n    tags: ["v*.*.*"]\n\njobs:\n  a:\n    runs-on: ubuntu-24.04\n',
};

/**
 * A clone whose `origin/fork/main` is upstream's v0.0.1 plus a `fork:` commit
 * that rewrote the workflows, and whose v0.0.2 is upstream's next release. A
 * `backport` is an upstream change in v0.0.2 that the stack also carries.
 */
function scratchClone(input: {
  readonly fork?: Record<string, string>;
  readonly backport?: Record<string, string>;
  readonly upstream: Record<string, string>;
}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-"));
  const clone = NodePath.join(dir, "clone");
  const git = (cwd: string, ...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(clone, path)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(clone, path), text);
    }
  };
  const commit = (message: string) => {
    git(clone, "add", "--all");
    git(clone, "commit", "--quiet", "--message", message);
  };

  NodeFS.mkdirSync(clone);
  git(clone, "init", "--quiet", "--initial-branch=main");
  for (const [key, value] of Object.entries({
    "user.name": "Fork Sync Test",
    "user.email": "fork-sync@example.invalid",
    "commit.gpgsign": "false",
    "core.autocrlf": "false",
    "core.hooksPath": NodePath.join(dir, "no-hooks"),
  })) {
    git(clone, "config", key, value);
  }
  write(UPSTREAM_FILES);
  commit("upstream 0.0.1");
  git(clone, "tag", "v0.0.1");

  regenerateWorkflows(clone);
  write(input.fork ?? {});
  commit("fork: workflows");
  if (input.backport) {
    write(input.backport);
    commit("fork: backport upstream's fix");
  }
  git(clone, "update-ref", "refs/remotes/origin/fork/main", "HEAD");

  git(clone, "checkout", "--quiet", "--detach", "v0.0.1");
  if (input.backport) {
    write(input.backport);
    commit("upstream fix");
  }
  write(input.upstream);
  commit("upstream 0.0.2");
  git(clone, "tag", "v0.0.2");

  const worktree = NodePath.join(dir, "v0.0.2");
  return {
    localRemotes: () => {
      git(clone, "update-ref", "refs/heads/fork/main", "origin/fork/main");
      for (const remote of ["origin", "upstream"]) git(clone, "remote", "add", remote, clone);
      return clone;
    },
    worktree,
    show: (path: string) => git(worktree, "show", `HEAD:${path}`),
    git: (...args: Array<string>) => git(worktree, ...args),
    rebase: () => rebaseStack({ clone }, worktree, "v0.0.1", "v0.0.2"),
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

describe("rebaseStack", () => {
  it("takes upstream's workflow changes and comments their triggers out again", () => {
    using repo = scratchClone({
      upstream: {
        ".github/workflows/release.yml":
          'name: Release\n\non:\n  push:\n    tags: ["v*.*.*"]\n  schedule:\n    - cron: "8 * * * *"\n\njobs:\n  a:\n    runs-on: ubuntu-24.04\n',
        ".github/workflows/ci.yml": `name: CI\n\non:\n  pull_request:\n  merge_group:\n\njobs:\n${CI_CHANGES_JOB}  a:\n    runs-on: blacksmith-8vcpu-ubuntu-2404\n    timeout-minutes: 7\n`,
        ".github/workflows/deploy.yml":
          "name: Deploy\n\non:\n  push:\n    branches: [main]\n\njobs:\n  a:\n    runs-on: ubuntu-24.04\n",
      },
    });

    expect(repo.rebase()).toBeUndefined();
    expect(repo.git("log", "--format=%s", "v0.0.2..HEAD")).toBe("fork: workflows");
    expect(repo.git("status", "--porcelain")).toBe("");
    for (const file of ["release.yml", "ci.yml", "deploy.yml", "windows-tests.yml"]) {
      expect(isInertWorkflow(repo.show(`.github/workflows/${file}`)), file).toBe(true);
    }
    expect(repo.show(".github/workflows/release.yml")).toContain('  #   - cron: "8 * * * *"\n');
    expect(repo.show(".github/workflows/fork-ci.yml")).toContain("timeout-minutes: 21");
  });

  it("drops a backport once upstream releases it, even if upstream changed it again", () => {
    using repo = scratchClone({
      backport: { "pnpm-workspace.yaml": "packages: [apps/*]\n" },
      upstream: { "pnpm-workspace.yaml": "packages: [apps/*, packages/*]\n" },
    });

    expect(repo.rebase()).toBeUndefined();
    expect(repo.git("log", "--format=%s", "v0.0.2..HEAD")).toBe("fork: workflows");
    expect(repo.show("pnpm-workspace.yaml")).toBe("packages: [apps/*, packages/*]");
  });

  it("leaves conflicts outside upstream's workflows to the agent", () => {
    using repo = scratchClone({
      fork: { "app.txt": "fork\n" },
      upstream: { "app.txt": "upstream 0.0.2\n" },
    });

    const problem = repo.rebase();
    expect(problem?.summary).toBe("rebase conflict");
    expect(problem?.failure).toContain("- `app.txt`");
  });

  it("hands the agent an upstream workflow it cannot rewrite", () => {
    using repo = scratchClone({
      upstream: { ".github/workflows/lint.yml": "name: Lint\non: [push]\njobs: {}\n" },
    });

    const problem = repo.rebase();
    expect(problem?.summary).toBe("workflow rewrite failed");
    expect(problem?.failure).toContain("lint.yml needs exactly one top-level on: block");
  });
});

describe("unshallow", () => {
  it("fetches the full history into a shallow clone, once", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-shallow-"));
    try {
      const git = (cwd: string, ...args: Array<string>) =>
        NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const source = NodePath.join(dir, "source");
      NodeFS.mkdirSync(source);
      git(source, "init", "--quiet", "--initial-branch=main");
      git(source, "config", "user.name", "Fork Sync Test");
      git(source, "config", "user.email", "fork-sync@example.invalid");
      for (const message of ["one", "two", "three"]) {
        git(source, "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "--message", message);
      }
      const clone = NodePath.join(dir, "clone");
      const url = `file://${source.replaceAll("\\", "/")}`;
      git(dir, "clone", "--quiet", "--depth=1", url, clone);
      expect(git(clone, "rev-parse", "--is-shallow-repository")).toBe("true");

      expect(unshallow(clone)).toBe(true);
      expect(git(clone, "rev-parse", "--is-shallow-repository")).toBe("false");
      expect(git(clone, "rev-list", "--count", "HEAD")).toBe("3");
      expect(unshallow(clone)).toBe(false);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("conflictBrief", () => {
  const input = {
    target: "v0.1.11",
    base: "v0.1.6",
    basedOn: "362ad35656099e4415c64a4b0dbc9ea8817fa55a",
    worktree: "/sync/v0.1.11",
    clone: "/fork",
    summary: "rebase conflict",
    failure: "The rebase stopped applying `abc fork: x`.",
    total: 3,
    touching: ["aaa fix(server): one (#1)", "bbb fix(web): two (#2)"],
  };

  it("lists every upstream commit that fits, and asks for the dedupe pass and board questions", () => {
    const brief = conflictBrief(input);
    expect(brief).toContain("- aaa fix(server): one (#1)\n- bbb fix(web): two (#2)\n");
    expect(brief).not.toContain("more:");
    expect(brief).toContain("dedupe pass");
    expect(brief).toContain(
      "`node ~/.claude/skills/sync-to-vault/scripts/task-log.mjs find fork sync`",
    );
    expect(brief).toContain("`needs`");
    expect(brief).not.toContain("tell Alice here");
  });

  it("stays under the limit, cutting the commit list and naming a git log for the rest", () => {
    const touching = Array.from(
      { length: 5_000 },
      (_, index) => `${String(index).padStart(10, "0")} fix(server): ${"a".repeat(80)} (#${index})`,
    );
    const brief = conflictBrief({ ...input, failure: "x".repeat(200_000), touching });
    expect(brief.length).toBeLessThanOrEqual(BRIEF_LIMIT);
    expect(brief).toContain(`- ${touching[0]}\n`);
    expect(brief).not.toContain(touching.at(-1));
    expect(brief).toMatch(
      /- and \d+ more: `git log --oneline --no-merges v0\.1\.6\.\.v0\.1\.11 -- \$\(git diff --name-only v0\.1\.6 362ad3565609\)`/,
    );
    expect(brief).toContain("[cut: 180000 more characters]");
    expect(brief).toContain("task-log.mjs find fork sync");
  });
});

/**
 * A `t3` that records each `thread start` and answers with `thread-<n>`, or fails with "boom"
 * while `fail()` is on.
 */
function fakeT3(dir: string) {
  const calls = NodePath.join(dir, "calls.jsonl");
  const brief = NodePath.join(dir, "brief.txt");
  const help = NodePath.join(dir, "help");
  NodeFS.writeFileSync(
    help,
    "FLAGS\n  --base-dir string\n  --title string\n  --provider string\n  --model string\n  --option string  Model option as id=value.\r\n                  Repeat for\r\n                  more.\r\n  --another string Repeat for more.",
  );
  const failFlag = NodePath.join(dir, "fail");
  const script = NodePath.join(dir, "t3.mjs");
  NodeFS.writeFileSync(
    script,
    [
      'import * as NodeFS from "node:fs";',
      "const args = process.argv.slice(2);",
      `if (args.includes("--help")) { console.log(NodeFS.readFileSync(${JSON.stringify(help)}, "utf8")); process.exit(0); }`,
      `NodeFS.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");`,
      `NodeFS.writeFileSync(${JSON.stringify(brief)}, NodeFS.readFileSync(0, "utf8"));`,
      `if (NodeFS.existsSync(${JSON.stringify(failFlag)})) { console.error("boom"); process.exit(3); }`,
      `console.log("thread-" + NodeFS.readFileSync(${JSON.stringify(calls)}, "utf8").trim().split("\\n").length);`,
      "",
    ].join("\n"),
  );
  let t3: string;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- no Effect runtime here; see sync.ts's header.
  if (process.platform === "win32") {
    t3 = NodePath.join(dir, "t3.cmd");
    NodeFS.writeFileSync(t3, `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    t3 = NodePath.join(dir, "t3");
    NodeFS.writeFileSync(t3, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
      mode: 0o755,
    });
  }
  return {
    t3,
    help,
    args: () => JSON.parse(NodeFS.readFileSync(calls, "utf8").trim()),
    starts: () =>
      NodeFS.existsSync(calls) ? NodeFS.readFileSync(calls, "utf8").trim().split("\n").length : 0,
    brief: () => NodeFS.readFileSync(brief, "utf8"),
    fail: (on: boolean) =>
      on ? NodeFS.writeFileSync(failFlag, "") : NodeFS.rmSync(failFlag, { force: true }),
  };
}

const CHECKED = "2026-12-01T10:00:00.000Z";
const RESET = "2026-12-01T12:00:00.000Z";

function astraFixture(dir: string) {
  const userdata = NodePath.join(dir, "userdata");
  const root = NodePath.join(dir, "project");
  const env = { T3CODE_HOME: dir, CODEX_HOME: NodePath.join(dir, "codex") };
  NodeFS.mkdirSync(env.CODEX_HOME);
  const credential = NodePath.join(env.CODEX_HOME, "auth.json");
  NodeFS.writeFileSync(credential, "fixture");
  NodeFS.writeFileSync(
    NodePath.join(env.CODEX_HOME, "config.toml"),
    '[mcp_servers.openrouter.env]\nOPENROUTER_API_KEY = "fixture"',
  );
  NodeFS.mkdirSync(userdata);
  NodeFS.mkdirSync(root);
  NodeFS.mkdirSync(NodePath.join(dir, "caches"));
  using db = new NodeSqlite.DatabaseSync(NodePath.join(userdata, "statev2.sqlite"));
  db.exec(
    "CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT, default_thread_env_mode TEXT)",
  );
  db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL, NULL)").run(
    "project-1",
    root,
  );
  NodeFS.writeFileSync(
    NodePath.join(userdata, "server-runtime.json"),
    JSON.stringify({
      version: 1,
      pid: 123,
      origin: "http://127.0.0.1:3773",
      startedAt: "2026-12-01T09:00:00.000Z",
      managedPolicy: null,
    }),
  );
  const codex = {
    driver: "codex",
    enabled: true,
    usageAccess: "allowed",
    config: {
      binaryPath: "codex",
      homePath: "",
      shadowHomePath: "",
      launchArgs: "",
      customModels: [],
    },
  };
  const settings = (overrides = {}) => {
    const path = NodePath.join(userdata, "settings.json");
    NodeFS.writeFileSync(
      path,
      JSON.stringify({ providerInstances: { codex, codex_collectors: codex }, ...overrides }),
    );
    NodeFS.utimesSync(path, 1, 1);
  };
  settings();
  const auth = {
    status: "authenticated",
    type: "chatgpt",
    label: "ChatGPT Pro 500 Subscription",
    email: "fixture@example.invalid",
    workspaceId: "personal",
  };
  const primary = {
    id: "primary",
    kind: "session",
    usedPercent: 42,
    resetsAt: RESET,
    windowDurationMins: 300,
  };
  const secondary = { ...primary, id: "secondary", kind: "weekly", windowDurationMins: 10080 };
  const usageLimits = {
    checkedAt: CHECKED,
    windows: [{ ...secondary, id: "primary" }],
    resetCredits: { availableCount: 1 },
  };
  const file = NodeFS.lstatSync(credential, { bigint: true });
  const proof = (usage: unknown) => ({
    version: 2,
    pin: "codex",
    ordinaryUsageAllowed: true,
    binding: forkSyncBinding(file, env.CODEX_HOME, 123, auth, usage, "codex"),
  });
  const model = {
    slug: "gpt-6.3-astra",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        { id: "reasoningEffort", type: "select", options: [{ id: "high" }] },
        { id: "serviceTier", type: "select", options: [{ id: "default" }] },
      ],
    },
  };
  const cache = NodePath.join(dir, "caches", "codex.json");
  const publish = (overrides: Record<string, unknown> = {}) =>
    NodeFS.writeFileSync(
      cache,
      JSON.stringify({
        instanceId: "codex",
        driver: "codex",
        installed: true,
        enabled: true,
        status: "ready",
        continuation: { groupKey: `codex:home:${env.CODEX_HOME}` },
        checkedAt: CHECKED,
        auth,
        models: [model],
        usageLimits,
        forkSync: proof(overrides.usageLimits ?? usageLimits),
        ...overrides,
      }),
    );
  publish();
  return {
    env,
    root,
    cache,
    settings,
    publish,
    auth,
    model,
    usageLimits,
    primary,
    secondary,
    credential,
    codex,
    proof: proof(usageLimits),
  };
}

describe("runAndReport", () => {
  const scratch = () => {
    const dir = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-report-")),
    );
    const t3 = fakeT3(dir);
    const fixture = astraFixture(dir);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(CHECKED) + 60_000);
    const exitCode = process.exitCode;
    const options = (clone: string) => ({
      clone,
      workDir: NodePath.join(dir, "work"),
      dryRun: false,
      threadProject: "project-1",
      t3: t3.t3,
      launchEnvironment: fixture.env,
      memgate: undefined,
      basedOn: undefined,
    });
    const state = () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "work", "state.json"), "utf8"));
    return {
      dir,
      t3,
      fixture,
      options,
      state,
      [Symbol.dispose]: () => {
        clock.mockRestore();
        process.exitCode = exitCode;
        NodeFS.rmSync(dir, { recursive: true, force: true });
      },
    };
  };

  it("holds a normal conflict, then retries once on the verified direct pin", async () => {
    using repo = scratch();
    using git = scratchClone({ fork: { "app.txt": "fork\n" }, upstream: { "app.txt": "new\n" } });
    const { root, settings, publish, proof, codex, env } = repo.fixture;
    const options = {
      ...repo.options(git.localRemotes()),
      threadProject: root,
      launchEnvironment: { ...env, T3_ASTRA_INSTANCE: "codex" },
    };
    settings({
      providerInstances: { codex, codex_collectors: { ...codex, enabled: false } },
      projectSettingsOverrides: {
        "project-1": { providerInstances: { codex_collectors: { enabled: true } } },
      },
    });
    publish({ forkSync: { ...proof, pin: "codex_collectors" } });
    await runAndReport(options);
    expect(repo.state()).toMatchObject({
      target: "v0.0.2",
      status: "needs-agent",
      detail: "rebase conflict",
      threadStartFailure: expect.any(String),
    });
    expect(repo.state().threadId).toBeUndefined();
    expect(repo.t3.starts()).toBe(0);
    publish();
    await runAndReport(options);
    expect(repo.t3.args().slice(0, 4)).toEqual(["thread", "start", "project-1", "-"]);
    expect(repo.t3.brief()).toContain("app.txt");
    expect(repo.state().threadId).toBe("thread-1");
    await runAndReport(options);
    expect(repo.t3.starts()).toBe(1);
  });

  it("never infers permission from percentages, the scheduler, or a previous login", async () => {
    using repo = scratch();
    const { env, publish, proof, credential, auth, usageLimits } = repo.fixture;
    const options = repo.options(NodePath.join(repo.dir, "missing"));
    for (const forkSync of [
      undefined,
      { ...proof, version: 0 },
      { ...proof, version: 1 },
      { ...proof, pin: undefined },
      { ...proof, pin: null },
      { ...proof, pin: "pool_codex" },
      ...[false, null, undefined].map((ordinaryUsageAllowed) => ({
        ...proof,
        ordinaryUsageAllowed,
      })),
    ]) {
      publish({ forkSync });
      await runAndReport(options);
      expect(repo.state().threadId).toBeUndefined();
      expect(repo.state().threadStartFailure).toContain("included usage");
    }
    for (const change of [
      { auth: { ...auth, email: "other@example.invalid" } },
      { auth: { ...auth, workspaceId: "other" } },
      {
        usageLimits: { ...usageLimits, windows: [{ ...usageLimits.windows[0], usedPercent: 1 }] },
        forkSync: proof,
      },
    ]) {
      publish(change);
      expect(astraLaunch("project-1", env).args).toBeUndefined();
    }
    publish();
    expect(astraLaunch("project-1", env).args).toBeDefined();
    NodeFS.renameSync(credential, credential + ".old");
    NodeFS.writeFileSync(credential, "changed");
    await runAndReport(options);
    expect(repo.state().threadId).toBeUndefined();
    expect(repo.t3.starts()).toBe(0);
  });

  it("never drops options for old CLIs or runs on an unreadable cache", async () => {
    using repo = scratch();
    const options = repo.options(NodePath.join(repo.dir, "missing"));
    const help = NodeFS.readFileSync(repo.t3.help, "utf8");
    NodeFS.writeFileSync(repo.t3.help, help.replace("--option", "--options"));
    await runAndReport(options);
    expect(repo.state().threadStartFailure).toContain("flags");
    NodeFS.writeFileSync(repo.t3.help, help.replace("Repeat for", ""));
    await runAndReport(options);
    expect(repo.state().threadStartFailure).toContain("flags");
    NodeFS.writeFileSync(repo.t3.help, help);
    NodeFS.writeFileSync(repo.fixture.cache, "private broken json");
    await runAndReport(options);
    expect(repo.state().threadStartFailure).toContain("cache");
    expect(repo.state().threadStartFailure).not.toContain("private");
    expect(repo.t3.starts()).toBe(0);
    repo.fixture.publish();
    await runAndReport(options);
    expect(repo.t3.starts()).toBe(1);
  });

  it("checks the effective workspace before accepting the registered project root", () => {
    using repo = scratch();
    const { env, settings, root } = repo.fixture;
    const check = () => astraLaunch("project-1", env).args;
    const projectFile = NodePath.join(root, "t3.json");
    const override = (mode: string) => ({
      projectSettingsOverrides: { "project-1": { defaultThreadEnvMode: mode } },
    });
    for (const mode of ["worktree", "unknown"]) {
      settings({ defaultThreadEnvMode: "local", ...override(mode) });
      expect(check()).toBeUndefined();
      settings({ defaultThreadEnvMode: mode });
      expect(check()).toBeUndefined();
      settings({ defaultThreadEnvMode: null });
      NodeFS.writeFileSync(projectFile, JSON.stringify({ defaultThreadEnvMode: mode }));
      expect(check()).toBeUndefined();
      NodeFS.unlinkSync(projectFile);
    }
    NodeFS.writeFileSync(projectFile, "{");
    expect(check()).toBeUndefined();
    NodeFS.writeFileSync(projectFile, '{"defaultThreadEnvMode":"worktree"}');
    settings({ defaultThreadEnvMode: "local" });
    expect(check()).toBeDefined();
    settings({ defaultThreadEnvMode: "worktree", ...override("local") });
    expect(check()).toBeDefined();
    NodeFS.unlinkSync(projectFile);
    using db = new NodeSqlite.DatabaseSync(NodePath.join(repo.dir, "userdata", "statev2.sqlite"));
    db.exec("UPDATE projection_projects SET default_thread_env_mode = 'worktree'");
    settings();
    expect(check()).toBeUndefined();
    settings({ projectSettingsFolded: true });
    expect(check()).toBeDefined();
  });

  it("checks Codex routing throughout the launch path without mistaking MCP variables for endpoints", () => {
    using repo = scratch();
    const { env, root } = repo.fixture;
    const check = () => astraLaunch("project-1", env).args;
    expect(
      astraLaunch("project-1", { ...env, OTHER_BASE_URL: "fixture", OPENROUTER_API_KEY: "fixture" })
        .args,
    ).toBeDefined();
    for (const key of ["CODEX_BASE_URL", "CODEX_API_ENDPOINT", "CHATGPT_BASE_URL"]) {
      expect(astraLaunch("project-1", { ...env, [key]: "fixture" }).args, key).toBeUndefined();
    }
    const parent = NodePath.join(repo.dir, ".codex");
    NodeFS.mkdirSync(parent);
    const config = NodePath.join(parent, "config.toml");
    for (const key of [
      "model_provider",
      "openai_base_url",
      "chatgpt_base_url",
      "codex_base_url",
      "model_catalog_url",
      "base_url",
      "api_key",
    ]) {
      NodeFS.writeFileSync(config, `[profiles.test]\n"${key}" = "fixture"`);
      expect(check(), key).toBeUndefined();
    }
    NodeFS.writeFileSync(
      config,
      '[mcp_servers.other.env]\nOTHER_BASE_URL = "fixture"\nOPENROUTER_API_KEY = "fixture"',
    );
    expect(check()).toBeDefined();
    NodeFS.appendFileSync(config, '\n[profiles.test]\nopenai_base_url = "fixture"');
    expect(check()).toBeUndefined();
    NodeFS.unlinkSync(config);
    const alias = NodePath.join(repo.dir, "alias");
    NodeFS.symlinkSync(root, alias, "junction");
    using db = new NodeSqlite.DatabaseSync(NodePath.join(repo.dir, "userdata", "statev2.sqlite"));
    db.prepare("UPDATE projection_projects SET workspace_root = ?").run(alias);
    expect(check()).toBeUndefined();
  });

  it("refuses ambiguous, custom, pooled and metered targets", () => {
    using repo = scratch();
    const { env, settings, publish, auth, model, root, codex } = repo.fixture;
    using db = new NodeSqlite.DatabaseSync(NodePath.join(repo.dir, "userdata", "statev2.sqlite"));
    db.prepare("INSERT INTO projection_projects VALUES (?, ?, NULL, NULL, NULL)").run(
      "second",
      root,
    );
    expect(astraLaunch(root, env).args).toBeUndefined();
    expect(
      astraLaunch("project-1", { ...env, OPENAI_BASE_URL: "https://example.invalid" }).args,
    ).toBeUndefined();
    NodeFS.mkdirSync(NodePath.join(root, ".codex"));
    const config = NodePath.join(root, ".codex", "config.toml");
    NodeFS.writeFileSync(config, 'model_provider = "proxy"');
    expect(astraLaunch("project-1", env).args).toBeUndefined();
    NodeFS.unlinkSync(config);
    const check = () => astraLaunch("project-1", env);
    expect(astraLaunch("missing", env).args).toBeUndefined();
    for (const instance of [
      undefined,
      { driver: "other" },
      { ...codex, enabled: false },
      { ...codex, usageAccess: "denied" },
      {
        ...codex,
        environment: [{ name: "OPENAI_BASE_URL", value: "https://example.invalid" }],
      },
      { ...codex, config: { launchArgs: "-c model_provider=proxy" } },
      { ...codex, config: { setupMode: "managed" } },
      { ...codex, config: { baseUrl: "https://example.invalid" } },
    ]) {
      settings({ providerInstances: { codex: instance } });
      expect(check().args).toBeUndefined();
    }
    settings({
      projectSettingsOverrides: {
        "project-1": { providerInstances: { codex: { enabled: false } } },
      },
    });
    expect(check().args).toBeUndefined();
    settings({ providerPools: { codex: { memberInstanceIds: ["codex", "other"] } } });
    expect(check().args).toBeUndefined();
    settings({ resourceLimits: { overflow: { environmentId: "elsewhere" } } });
    expect(check().args).toBeUndefined();
    settings({ resourceLimits: { overflow: { environmentId: "elsewhere", mode: "off" } } });
    expect(check().args).toBeDefined();
    for (const change of [
      { instanceId: "other" },
      { driver: "other" },
      { modelsRetained: true },
      { auth: { ...auth, type: "apiKey" } },
      { auth: { ...auth, endpoint: "https://example.invalid" } },
      { auth: { ...auth, label: "ChatGPT Business Subscription" } },
      { models: [{ ...model, isCustom: true }] },
      {
        models: [
          {
            ...model,
            capabilities: { optionDescriptors: model.capabilities.optionDescriptors.slice(0, 1) },
          },
        ],
      },
    ]) {
      publish(change);
      expect(check().args, JSON.stringify(change)).toBeUndefined();
    }
  });

  it("holds for missing, stale, malformed or exhausted Codex windows, even with reset credits", () => {
    using repo = scratch();
    const { env, publish, primary, secondary, usageLimits } = repo.fixture;
    publish({ usageLimits: { ...usageLimits, windows: [primary, secondary] } });
    expect(astraLaunch("project-1", env).args).toBeDefined();
    for (const change of [
      { limitedUntil: RESET },
      { usageLimits: undefined },
      { usageLimits: { ...usageLimits, unavailable: { reason: "probeFailed" } } },
      { usageLimits: { ...usageLimits, checkedAt: RESET } },
      ...["2026-12-01T09:56:00.000Z", RESET].map((checkedAt) => ({
        checkedAt,
        usageLimits: { ...usageLimits, checkedAt },
      })),
      { usageLimits: { ...usageLimits, checkedAt: "2026-12-01T09:56:00.000Z" } },
      { usageLimits: { ...usageLimits, zeroSpendCap: true } },
      ...[
        [],
        [secondary],
        [primary],
        [{ ...secondary, id: "primary", windowDurationMins: undefined }],
        [primary, { ...secondary, usedPercent: 100 }],
        [primary, secondary, { ...primary, id: "individual", kind: "monthly", usedPercent: 100 }],
        ...[
          { usedPercent: 100 },
          { usedPercent: -1 },
          { usedPercent: "1" },
          { usedPercent: null },
          { resetsAt: CHECKED },
          { resetsAt: "bad" },
          { resetsAt: undefined },
          { modelIds: ["other"] },
        ].map((bad) => [{ ...primary, ...bad }, secondary]),
      ].map((windows) => ({
        usageLimits: { ...usageLimits, windows, resetCredits: { availableCount: 1 } },
      })),
    ]) {
      publish(change);
      expect(astraLaunch("project-1", env).args, JSON.stringify(change)).toBeUndefined();
    }
  });

  it("starts one thread for each distinct error a run throws", async () => {
    using repo = scratch();
    const missing = NodePath.join(repo.dir, "missing");

    await runAndReport(repo.options(missing));
    expect(repo.t3.starts()).toBe(1);
    expect(repo.t3.args()).toEqual([
      "thread",
      "start",
      "project-1",
      "-",
      "--base-dir",
      repo.dir,
      "--provider",
      "codex",
      "--model",
      "gpt-6.3-astra",
      "--option",
      "reasoningEffort=high",
      "--option",
      "serviceTier=default",
      "--title",
      "Fork sync: the run failed",
    ]);
    expect(repo.t3.brief()).toContain("`node scripts/fork/sync.ts run` threw");
    expect(repo.t3.brief()).toContain("task-log.mjs find fork sync");
    expect(repo.state()).toMatchObject({ status: "needs-agent", threadId: "thread-1" });
    expect(repo.state().error).toEqual(expect.any(String));

    await runAndReport(repo.options(missing));
    expect(repo.t3.starts()).toBe(1);

    const notARepository = NodePath.join(repo.dir, "plain");
    NodeFS.mkdirSync(notARepository);
    await runAndReport(repo.options(notARepository));
    expect(repo.t3.starts()).toBe(2);
    expect(repo.state().threadId).toBe("thread-2");
  });

  it("records a failed thread start, and the next run tries again", async () => {
    using repo = scratch();
    const missing = NodePath.join(repo.dir, "missing");

    repo.t3.fail(true);
    await runAndReport(repo.options(missing));
    expect(repo.t3.starts()).toBe(1);
    expect(repo.state().threadId).toBeUndefined();
    expect(repo.state().threadStartFailure).toContain("boom");

    repo.t3.fail(false);
    await runAndReport(repo.options(missing));
    expect(repo.t3.starts()).toBe(2);
    expect(repo.state().threadId).toBe("thread-2");
    expect(repo.state().threadStartFailure).toBeUndefined();
  });
});
