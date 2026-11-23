// oxlint-disable effecttsgo/node-builtin-import -- compares the committed workflow files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  FORK_WORKFLOWS,
  RUNNING_WORKFLOWS,
  forkWorkflow,
  inertWorkflow,
  isInertWorkflow,
} from "./ci-workflows.ts";

const workflowsDir = NodePath.join(import.meta.dirname, "../../.github/workflows");
const read = (file: string) => NodeFS.readFileSync(NodePath.join(workflowsDir, file), "utf8");

const UPSTREAM_RELEASE = `name: Release

on:
  push:
    tags:
      - "v*.*.*"

  schedule:
    # Avoid minute zero.
    - cron: "8,38 * * * *"
  workflow_dispatch:
    inputs:
      channel:
        type: string

# Serialize nightlies.
concurrency:
  group: release
jobs:
  a:
    runs-on: blacksmith-8vcpu-ubuntu-2404
`;

describe("fork workflows", () => {
  it.each(FORK_WORKFLOWS)("$target is generated from upstream's $source", (spec) => {
    expect(read(spec.target), "run node scripts/fork/ci-workflows.ts").toBe(
      forkWorkflow(read(spec.source), spec),
    );
  });

  it("leaves no upstream workflow able to run", () => {
    const upstream = NodeFS.readdirSync(workflowsDir).filter(
      (file) => /\.ya?ml$/.test(file) && !RUNNING_WORKFLOWS.has(file),
    );
    expect(upstream).toContain("release.yml");
    for (const file of upstream) {
      expect(isInertWorkflow(read(file)), `${file}: run node scripts/fork/ci-workflows.ts`).toBe(
        true,
      );
    }
  });

  it("comments out upstream's triggers and gives the fork copies them back", () => {
    const inert = inertWorkflow(UPSTREAM_RELEASE, "release.yml");
    expect(isInertWorkflow(inert)).toBe(true);
    expect(inertWorkflow(inert, "release.yml")).toBe(inert);
    expect(inert).not.toMatch(/^ {2}(push|schedule|workflow_dispatch):/m);
    expect(inert).toContain('  #     - "v*.*.*"\n  #\n  # schedule:\n');
    expect(inert).toContain("  workflow_call:\n\n# Serialize nightlies.\nconcurrency:\n");

    const spec = FORK_WORKFLOWS[1];
    expect(forkWorkflow(inert, spec)).toBe(forkWorkflow(UPSTREAM_RELEASE, spec));
    expect(forkWorkflow(inert, spec)).toContain(
      'on:\n  push:\n    tags:\n      - "v*.*.*"\n\n  schedule:\n',
    );
  });

  it("catches a trigger added to an inert workflow", () => {
    const inert = inertWorkflow(UPSTREAM_RELEASE, "release.yml");
    expect(
      isInertWorkflow(inert.replace("  workflow_call:\n", "  workflow_call:\n  push:\n")),
    ).toBe(false);
    expect(isInertWorkflow(inert.replace("  # schedule:\n", "  schedule:\n"))).toBe(false);
    expect(isInertWorkflow(`${inert}on:\n  push:\n`)).toBe(false);
  });

  it("refuses triggers it cannot comment out", () => {
    expect(() => inertWorkflow("name: A\non: [push]\njobs: {}\n", "a.yml")).toThrow(/on: block/);
    expect(() => inertWorkflow("name: A\non:\n\tpush:\njobs: {}\n", "a.yml")).toThrow(/two spaces/);
  });

  it("maps every runner to a GitHub-hosted one and runs CI on fork PRs and syncs", () => {
    const generated = forkWorkflow(
      `name: CI

on:
  pull_request:
  push:
    branches:
      - main

jobs:
  changes:
    outputs:
      mobile_native: \${{ steps.detect.outputs.mobile_native }}
  a:
    runs-on: blacksmith-8vcpu-ubuntu-2404
    timeout-minutes: 10
  b:
    runs-on: blacksmith-6vcpu-macos-26
  e:
    runs-on: blacksmith-6vcpu-macos-27
  c:
    runs-on: blacksmith-4vcpu-ubuntu-2404-arm
  d:
    runs-on: blacksmith-8vcpu-windows-2025
`,
      FORK_WORKFLOWS[0],
    );
    expect(generated).toContain("name: Fork CI\n");
    expect(generated).toContain('    branches: ["sync/**"]\n  workflow_call:\n');
    expect(generated).not.toContain("- main");
    expect(generated).toContain("runs-on: ubuntu-24.04\n    timeout-minutes: 30\n");
    expect(generated).toContain("runs-on: macos-26\n");
    // GitHub hosts no macOS 27 runner, so asking for one would queue the job forever.
    expect(generated).not.toContain("macos-27");
    expect(generated).toContain("runs-on: ubuntu-24.04-arm\n");
    expect(generated).toContain("runs-on: windows-2025\n");
  });

  it("gives the release's CI call every permission Fork CI's jobs ask for", () => {
    const release = read("fork-release.yml").replaceAll("\r\n", "\n");
    const call = /^ {2}ci:\n(?:(?: {4}.*)?\n)*/m.exec(release)?.[0] ?? "";
    expect(call).toContain("uses: ./.github/workflows/fork-ci.yml");
    const requested = [
      ...read("fork-ci.yml")
        .replaceAll("\r\n", "\n")
        .matchAll(/^ {6}([a-z-]+): (read|write)$/gm),
    ].map(([, name, level]) => [name, level] as const);
    expect(requested).toContainEqual(["contents", "read"]);
    for (const [name, level] of requested) {
      const granted = level === "read" ? "(read|write)" : "write";
      expect(call).toMatch(new RegExp(`^ {6}${name}: ${granted}$`, "m"));
    }
  });

  it("lets the release's CI call skip the macOS mobile lint", () => {
    const ci = read("fork-ci.yml").replaceAll("\r\n", "\n");
    expect(ci).toContain(
      "  workflow_call:\n    inputs:\n      skip_mobile_native:\n        description:",
    );
    expect(ci).toContain(
      "      mobile_native: ${{ inputs.skip_mobile_native && 'false' || steps.detect.outputs.mobile_native }}\n",
    );
    expect(ci).toContain(
      "if: ${{ !cancelled() && needs.changes.outputs.mobile_native != 'false' }}",
    );
    // Check accepts the skip only while the job is gated on mobile_native.
    expect(ci).toContain('mobile_native_static_analysis: ["mobile_native"]');
    const release = read("fork-release.yml").replaceAll("\r\n", "\n");
    expect(/^ {2}ci:\n(?:(?: {4}.*)?\n)*/m.exec(release)?.[0]).toContain(
      "    with:\n      skip_mobile_native: true\n",
    );
    // An upstream change to the gate must fail the sync, not silently run the lint again.
    expect(() =>
      forkWorkflow("name: CI\non:\n  push:\njobs:\n  changes:\n    outputs: {}\n", {
        ...FORK_WORKFLOWS[0],
      }),
    ).toThrow(/mobile_native/);
  });

  it("refuses a runner it cannot map", () => {
    expect(() =>
      forkWorkflow("name: CI\non:\n  push:\njobs:\n  a:\n    runs-on: blacksmith-gpu\n", {
        ...FORK_WORKFLOWS[0],
      }),
    ).toThrow(/cannot map/);
  });
});
