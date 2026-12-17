// fork: see FORK.md. Capture before enqueue or steer, never when replaying a message.
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import { visibleThreadPullRequests } from "../sourceControl/threadPullRequests.ts";

type Message = OrchestrationV2ConversationMessage;

export function capturePullRequests(
  thread: Pick<OrchestrationV2AppThread, "id" | "pullRequests">,
  message: Pick<
    Message,
    | "createdBy"
    | "creationSource"
    | "text"
    | "context"
    | "scheduledTaskId"
    | "senderThreadId"
    | "linkedSender"
  > & {
    readonly messageId: Message["id"];
  },
  at: string,
  history: ReadonlyArray<Pick<Message, "id" | "text" | "pullRequestsAtSend">>,
): Pick<Message, "pullRequestsAtSend"> {
  if (
    message.createdBy !== "user" ||
    (message.creationSource !== "web" && message.creationSource !== "mobile") ||
    message.context?.guest !== undefined ||
    message.scheduledTaskId !== undefined ||
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined ||
    !/\b(?:land|merge)\b/i.test(message.text)
  )
    return {};

  const prior = history.find((item) => item.id === message.messageId);
  if (prior) {
    return prior.text === message.text && prior.pullRequestsAtSend
      ? { pullRequestsAtSend: prior.pullRequestsAtSend }
      : {};
  }
  const links = visibleThreadPullRequests(thread.pullRequests ?? [])
    .filter(({ snapshot }) => snapshot === null || snapshot.state === "open")
    .map(({ host, repository, number, snapshot, watch, endedWatch }) => {
      const head = snapshot?.headSha ?? null;
      const unresolved = endedWatch?.startedAt !== snapshot?.afterEndedWatch;
      const observed = (watch ?? (unresolved ? endedWatch : undefined))?.headSha;
      // A partial read or disagreement is evidence of uncertainty. Keep the
      // link so a consumer cannot accidentally interpret a subset as "all".
      return {
        host,
        repository,
        number,
        base: snapshot?.baseBranch ?? null,
        head: observed && observed !== head ? null : head,
      };
    });
  return links.length === 0
    ? {}
    : { pullRequestsAtSend: { threadId: thread.id, messageId: message.messageId, at, links } };
}
