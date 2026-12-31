import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
import { partitionThreadList } from "./threadList.ts";

// fork: named groups in Working, see FORK.md.
it("moves only busy members into Working and returns them to their group", () => {
  const now = "2026-06-02T00:00:00.000Z";
  const group = { id: "shared", name: "Shared" };
  const [running, , done, , , waiting] = previewThreads({
    environmentId: EnvironmentId.make("environment-1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    now: Date.parse(now),
    random: null,
  }).map(({ thread }) => ({ ...thread, group, pinnedAt: null }));
  const threads = [running!, done!, waiting!];
  const input = { threads, now, workingShelfEnabled: true, includeGroupedInWorking: true };
  const busy = partitionThreadList(input);
  expect(busy.activeThreads).toEqual([done]);
  expect(busy.workingThreads).toHaveLength(2);
  expect(busy.workingThreads).toEqual(expect.arrayContaining([running, waiting]));

  const returned = partitionThreadList({
    ...input,
    threads: [
      { ...running!, runtime: null, latestRun: done!.latestRun },
      done!,
      { ...waiting!, hasPendingUserInput: true },
    ],
  });
  expect(returned.workingThreads).toHaveLength(0);
  expect(returned.activeThreads.map((thread) => thread.group)).toEqual([group, group, group]);

  const pinned = partitionThreadList({
    ...input,
    threads: [running!, { ...done!, pinnedAt: now }, waiting!],
  });
  expect(pinned.pinnedThreads).toHaveLength(3);
  expect(pinned.workingThreads).toHaveLength(0);
  const disabled = partitionThreadList({ ...input, workingShelfEnabled: false });
  expect(disabled.activeThreads).toHaveLength(3);
  const mobile = partitionThreadList({ threads, now, workingShelfEnabled: true });
  expect(mobile.activeThreads).toHaveLength(3);
});
