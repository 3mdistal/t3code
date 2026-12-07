import { assert, describe, it } from "@effect/vitest";

import * as SshTunnel from "./tunnel.ts";

// fork: SSH installs download this fork's releases (see FORK.md). Upstream's
// tunnel.test.ts no longer checks the default download, so the fork checks its own.
describe("fork SSH installs", () => {
  it("downloads the release archive from the fork, never upstream", () => {
    const script = SshTunnel.buildRemoteT3RunnerScript({ archiveVersion: "0.1.14-alice.1" });
    assert.include(
      script,
      "T3_RELEASE_BASE_URL='https://github.com/3mdistal/t3code/releases/download'",
    );
    assert.notInclude(script, "pingdotgg/t3code");
  });
});
