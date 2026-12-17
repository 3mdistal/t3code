import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId, ThreadPullRequestLink } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { capturePullRequests } from "./pullRequestsAtSend.ts";

const id = ThreadId.make("owner");
const messageId = MessageId.make("original");
const message = {
  createdBy: "user",
  creationSource: "web",
  text: "land all your PRs.",
  messageId,
} as const;
const at = "2026-12-17T16:17:40.000Z";
const decodeLink = Schema.decodeUnknownSync(ThreadPullRequestLink);
const link = (number: number, headSha?: string, state = "open") =>
  decodeLink({
    number,
    host: "github.com",
    repository: "owner/repo",
    url: `https://github.com/owner/repo/pull/${number}`,
    source: "created",
    linkedAt: at,
    snapshot: {
      headSha,
      state,
      title: "Change",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: at,
      syncedAt: at,
    },
    stack: null,
  });

it("keeps original identities, excludes merged links and preserves uncertainty", () => {
  const pullRequests = [link(1, "old", "merged"), link(2, "original"), link(3)];
  const result = capturePullRequests({ id, pullRequests }, message).pullRequestsAtSend;
  pullRequests[1] = link(2, "changed");
  assert.deepEqual(result, {
    threadId: id,
    messageId,
    links: [
      { host: "github.com", repository: "owner/repo", number: 2, base: "main", head: "original" },
      { host: "github.com", repository: "owner/repo", number: 3, base: "main", head: null },
    ],
  });
});

it("omits unrelated, forwarded and automated messages", () => {
  const thread = { id, pullRequests: [link(1, "head")] };
  assert.deepEqual(capturePullRequests(thread, { ...message, text: "hello" }), {});
  assert.deepEqual(capturePullRequests(thread, { ...message, senderThreadId: id }), {});
  assert.deepEqual(capturePullRequests(thread, { ...message, creationSource: "mcp" }), {});
  assert.deepEqual(capturePullRequests(thread, { ...message, createdBy: "agent" }), {});
  assert.isDefined(
    capturePullRequests(thread, { ...message, creationSource: "mobile" }).pullRequestsAtSend,
  );
});
