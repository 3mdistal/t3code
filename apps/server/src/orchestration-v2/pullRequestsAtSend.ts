// fork: see FORK.md. Capture before enqueue or steer, never when replaying a message.
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";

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

  const links = (thread.pullRequests ?? [])
    .filter(({ snapshot }) => snapshot === null || snapshot.state === "open")
    .map(({ host, repository, number, snapshot, watch }) => {
      const head = snapshot?.headSha ?? null;
      // A partial read or disagreement is evidence of uncertainty. Keep the
      // link so a consumer cannot accidentally interpret a subset as "all".
      return {
        host,
        repository,
        number,
        base: snapshot?.baseBranch ?? null,
        head: watch?.headSha && watch.headSha !== head ? null : head,
      };
    });
  return links.length === 0
    ? {}
    : { pullRequestsAtSend: { threadId: thread.id, messageId: message.messageId, links } };
}
