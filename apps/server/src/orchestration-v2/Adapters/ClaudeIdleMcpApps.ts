// fork: see FORK.md, "App views open in idle threads".
import { mcpAppToolResourceUri } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ClaudeAgentSdkQuerySession } from "./ClaudeAdapterV2.ts";

const SERVER_READY_TIMEOUT = "20 seconds";

export class ClaudeIdleMcpServerError extends Schema.TaggedError<ClaudeIdleMcpServerError>()(
  "ClaudeIdleMcpServerError",
  { server: Schema.String, status: Schema.String },
) {
  override get message(): string {
    return `Claude's MCP server ${this.server} is ${this.status}.`;
  }
}

/** A Claude process that never gets a prompt, so it spends no turn. It closes with the scope. */
export const openClaudeIdleQuery = <E, R>(open: Effect.Effect<ClaudeAgentSdkQuerySession, E, R>) =>
  Effect.acquireRelease(open, (session) => session.close.pipe(Effect.ignore)).pipe(
    Effect.tap((session) =>
      session.messages.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped),
    ),
  );

/** Waits out the server's connection, which a live session has finished before a view asks. */
export const awaitClaudeIdleServer = Effect.fn("ClaudeIdleMcpApps.awaitServer")(function* (
  session: ClaudeAgentSdkQuerySession,
  server: string,
) {
  const status = yield* session.mcpServerStatus.pipe(
    Effect.map((statuses) => statuses.find((candidate) => candidate.name === server)),
    Effect.repeat({
      until: (found) => found !== undefined && found.status !== "pending",
      schedule: Schedule.spaced("250 millis"),
    }),
    Effect.timeoutOrElse({
      duration: SERVER_READY_TIMEOUT,
      orElse: () => Effect.fail(new ClaudeIdleMcpServerError({ server, status: "not answering" })),
    }),
  );
  if (status?.status !== "connected") {
    return yield* new ClaudeIdleMcpServerError({ server, status: status?.status ?? "missing" });
  }
  // A promptless process never sends the capabilities `claudeSupportsMcpApps` reads. A CLI without
  // them drops `_meta.ui`, which would make a tool hidden from apps look callable.
  if (!status.tools?.some((tool) => mcpAppToolResourceUri(tool._meta) !== undefined)) {
    return yield* new ClaudeIdleMcpServerError({ server, status: "not serving apps" });
  }
  return session;
});
