import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type KnownThreads,
  type ThreadLookup,
  threadLinkTarget,
  type UnlistedThreadInput,
  unlistedThreadOutcome,
} from "./threadLinkTarget";

const here = "env-here" as EnvironmentId;
const remote = "env-remote" as EnvironmentId;
const ref = (environmentId: EnvironmentId, threadId: string): ScopedThreadRef => ({
  environmentId,
  threadId: threadId as ThreadId,
});
const known = (overrides: Partial<KnownThreads> = {}): KnownThreads => ({
  threadRefs: [ref(here, "a"), ref(remote, "b")],
  primaryEnvironmentId: here,
  connectedEnvironmentIds: [here, remote],
  ...overrides,
});
const link = (threadId: string, environmentId: string | null = null) => ({
  environmentId,
  threadId,
});

describe("threadLinkTarget", () => {
  it("opens a v1 link's thread on the connected machine whose list has it", () => {
    expect(threadLinkTarget(link("b"), known())).toEqual(ref(remote, "b"));
    expect(threadLinkTarget(link("a"), known())).toEqual(ref(here, "a"));
  });

  it("prefers this machine when two environments list the thread", () => {
    const threadRefs = [ref(remote, "a"), ref(here, "a")];
    expect(threadLinkTarget(link("a"), known({ threadRefs }))).toEqual(ref(here, "a"));
  });

  it("guesses no machine for a thread no list has", () => {
    expect(threadLinkTarget(link("unlisted"), known())).toBeNull();
  });

  it("opens a v2 link only while its machine is connected", () => {
    expect(threadLinkTarget(link("x", remote), known())).toEqual(ref(remote, "x"));
    expect(threadLinkTarget(link("x", "env-gone"), known())).toBeNull();
  });
});

describe("unlistedThreadOutcome", () => {
  const threadId = "fe526ea4" as ThreadId;
  const input = (
    lookups: ReadonlyArray<readonly [EnvironmentId, string, ThreadLookup]>,
    unconnectedLabels: ReadonlyArray<string> = [],
  ): UnlistedThreadInput => ({
    threadId,
    primaryEnvironmentId: here,
    lookups: lookups.map(([environmentId, label, lookup]) => ({ environmentId, label, lookup })),
    unconnectedLabels,
  });

  it("opens the thread on the machine that has it, preferring this one", () => {
    expect(
      unlistedThreadOutcome(
        input([
          [here, "teenylilmac", "missing"],
          [remote, "vps", "found"],
        ]),
      ),
    ).toEqual({ kind: "open", threadRef: ref(remote, threadId) });
    expect(
      unlistedThreadOutcome(
        input([
          [remote, "vps", "found"],
          [here, "teenylilmac", "found"],
        ]),
      ),
    ).toEqual({ kind: "open", threadRef: ref(here, threadId) });
  });

  it("names the machines that aren't answering when no connected one has the thread", () => {
    expect(
      unlistedThreadOutcome(input([[here, "teenylilmac", "missing"]], ["teenylilpc"])),
    ).toEqual({ kind: "unreachable", labels: ["teenylilpc"] });
    expect(
      unlistedThreadOutcome(
        input(
          [
            [here, "teenylilmac", "missing"],
            [remote, "vps", "unknown"],
          ],
          ["teenylilpc"],
        ),
      ),
    ).toEqual({ kind: "unreachable", labels: ["teenylilpc", "vps"] });
  });

  it("says the thread wasn't found when every machine answered without it", () => {
    expect(
      unlistedThreadOutcome(
        input([
          [here, "teenylilmac", "missing"],
          [remote, "vps", "missing"],
        ]),
      ),
    ).toEqual({ kind: "not-found" });
    expect(unlistedThreadOutcome(input([]))).toEqual({ kind: "not-found" });
  });

  it("says where an archived thread is, even while another machine isn't answering", () => {
    expect(
      unlistedThreadOutcome(input([[here, "teenylilmac", "archived"]], ["teenylilpc"])),
    ).toEqual({ kind: "archived", label: "teenylilmac" });
  });
});
