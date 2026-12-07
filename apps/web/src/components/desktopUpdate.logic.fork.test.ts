import { describe, expect, it } from "vite-plus/test";

import {
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateReleaseUrl,
} from "./desktopUpdate.logic";

// fork: the desktop update's release notes and history link to this fork's
// releases (see FORK.md). Upstream's desktopUpdate.logic.test.ts no longer
// covers the default repository, so the fork checks its own.
describe("fork desktop release links", () => {
  it.each([undefined, "", "owner/repo/extra", "owner#notes/repo", "owner/repo?tab=notes"])(
    "link to the fork when no valid repository is configured: %s",
    (repository) => {
      expect(getDesktopUpdateReleaseHistoryUrl(repository)).toBe(
        "https://github.com/3mdistal/t3code/releases",
      );
      expect(getDesktopUpdateReleaseUrl("1.2.3", repository)).toBe(
        "https://github.com/3mdistal/t3code/releases/tag/v1.2.3",
      );
    },
  );
});
