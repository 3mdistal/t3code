// oxlint-disable effecttsgo/node-builtin-import -- shared with bare Node sync.ts. File identity needs nanosecond stat fields.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";

export const forkSyncSelection = {
  instanceId: "codex",
  model: "gpt-6.3-astra",
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "default" },
  ],
} as const;

type ServerPin = "codex" | null;

export function hasCodexOverride(env: NodeJS.ProcessEnv) {
  return Object.keys(env).some(
    (key) =>
      /^(T3CODE_CODEX_LAUNCH_ARGS|(?:OPENAI|CODEX|CHATGPT)_(?:\w+_)?(?:BASE_URL|API_BASE|API_KEY|ENDPOINT|MODEL_CATALOG_URL)|CODEX_AUTH_JSON)$/i.test(
        key,
      ) && env[key],
  );
}

// Correlate an original probe with the CLI login without reading auth.json or duplicating
// identifiers in the cache. Local files are trusted, just as they are for thread start.
export function forkSyncBinding(
  file: NodeFS.BigIntStats,
  home: string,
  pid: number,
  auth: { readonly email?: unknown; readonly workspaceId?: unknown; readonly label?: unknown },
  usage: unknown,
  pin: ServerPin,
) {
  return NodeCrypto.hash(
    "sha256",
    JSON.stringify([
      forkSyncSelection,
      pin,
      home,
      pid,
      auth.email,
      auth.workspaceId,
      auth.label,
      usage,
      [file.dev, file.ino, file.size, file.birthtimeNs, file.ctimeNs, file.mtimeNs].map(String),
    ]),
  );
}
