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
  const result = capturePullRequests({ id, pullRequests }, message, at, []).pullRequestsAtSend;
  pullRequests[1] = link(2, "changed");
  assert.deepEqual(result, {
    threadId: id,
    messageId,
    at,
    links: [
      { host: "github.com", repository: "owner/repo", number: 2, base: "main", head: "original" },
      { host: "github.com", repository: "owner/repo", number: 3, base: "main", head: null },
    ],
  });
});

it("only a fresh sync after the same watch ended clears a conflict", () => {
  const endedWatch = {
    startedAt: at,
    headSha: "old",
    failedChecks: [],
    passed: false,
    remarksThrough: at,
    remarkIds: [],
    conflicting: false,
    wakes: 0,
  };
  const current = link(1, "new");
  const head = (afterEndedWatch?: string) => {
    const pr = decodeLink({
      ...current,
      endedWatch,
      snapshot: { ...current.snapshot, afterEndedWatch },
    });
    return capturePullRequests({ id, pullRequests: [pr] }, message, at, []).pullRequestsAtSend
      ?.links[0]?.head;
  };
  assert.isNull(head());
  assert.isNull(head("2026-12-17T16:17:39.000Z"));
  assert.equal(head(at), "new");
});

it("omits unrelated, forwarded and automated messages", () => {
  const thread = { id, pullRequests: [link(1, "head")] };
  assert.deepEqual(capturePullRequests(thread, { ...message, text: "hello" }, at, []), {});
  assert.deepEqual(capturePullRequests(thread, { ...message, senderThreadId: id }, at, []), {});
  assert.deepEqual(capturePullRequests(thread, { ...message, creationSource: "mcp" }, at, []), {});
  assert.deepEqual(capturePullRequests(thread, { ...message, createdBy: "agent" }, at, []), {});
  assert.isDefined(
    capturePullRequests(thread, { ...message, creationSource: "mobile" }, at, [])
      .pullRequestsAtSend,
  );
});

it("never recaptures an earlier message against a newer head", () => {
  const first = capturePullRequests({ id, pullRequests: [link(1, "old")] }, message, at, []);
  const thread = { id, pullRequests: [link(1, "new")] };
  const prior = { id: messageId, text: message.text, ...first };
  assert.deepEqual(capturePullRequests(thread, message, "later", [prior]), first);
  assert.deepEqual(
    capturePullRequests(thread, message, "later", [{ id: messageId, text: message.text }]),
    {},
  );
  assert.deepEqual(capturePullRequests(thread, { ...message, text: "land it" }, at, [prior]), {});
  const hidden = { ...link(2, "hidden"), source: "stack-dismissed" as const };
  assert.deepEqual(capturePullRequests({ id, pullRequests: [hidden] }, message, at, []), {});
});
