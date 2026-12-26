// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- sync.ts runs from a bare checkout.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { forkSyncBinding, forkSyncSelection, hasCodexOverride } from "./codexForkSync.ts";

const { instanceId, model: MODEL, options: OPTIONS } = forkSyncSelection;
const FRESH_MS = 5 * 60_000;

type Row = Record<string, unknown>;

function row(value: unknown = {}): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Row;
}

function read(path: string) {
  return row(JSON.parse(NodeFS.readFileSync(path, "utf8")));
}

function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error();
  return value.map((entry: unknown) => row(entry));
}

function timestamp(value: unknown) {
  if (typeof value !== "string") throw new Error();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw new Error();
  return ms;
}

function projectForLaunch(userdata: string, identifier: string) {
  // thread start tries IDs first, then paths (including containing projects and worktrees).
  // Only accept an exact ID or a unique registered root. Always check overrides by ID.
  using db = new NodeSqlite.DatabaseSync(NodePath.join(userdata, "statev2.sqlite"), {
    readOnly: true,
  });
  const query =
    "SELECT project_id, workspace_root, default_thread_env_mode FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL";
  const byId = db.prepare(query + " AND project_id = ?").get(identifier);
  const matches = byId
    ? [byId]
    : NodePath.isAbsolute(identifier)
      ? db.prepare(query + " AND workspace_root = ? LIMIT 2").all(identifier)
      : [];
  const id = matches[0]?.project_id;
  const root = matches[0]?.workspace_root;
  if (
    matches.length !== 1 ||
    typeof id !== "string" ||
    !/^[\w][\w.:-]*$/.test(id) ||
    typeof root !== "string" ||
    !NodePath.isAbsolute(root) ||
    NodePath.resolve(root) !== root ||
    NodeFS.realpathSync.native(root) !== root ||
    !NodeFS.statSync(root).isDirectory()
  )
    throw new Error();
  return { id, root, legacyMode: matches[0]?.default_thread_env_mode };
}

// A bare "thread start" inherits the project, legacy row, server and t3.json in this order.
function launchesAtRoot(settings: Row, id: string, root: string, legacyMode: unknown) {
  const project = row(row(settings.projectSettingsOverrides)[id]);
  if (
    settings.projectSettingsFolded !== undefined &&
    typeof settings.projectSettingsFolded !== "boolean"
  )
    return false;
  if (project.defaultThreadEnvMode !== undefined) return project.defaultThreadEnvMode === "local";
  if (!settings.projectSettingsFolded && legacyMode != null) return legacyMode === "local";
  if (settings.defaultThreadEnvMode != null) return settings.defaultThreadEnvMode === "local";
  const contents = optionalFile(NodePath.join(root, "t3.json"));
  if (contents === undefined) return true;
  const mode = row(JSON.parse(contents)).defaultThreadEnvMode;
  return mode === undefined || mode === "local";
}

function directCodex(settings: Row, projectId: string) {
  const instances = row(settings.providerInstances);
  const instance = row(instances.codex);
  const config = row(instance.config);
  const project = row(row(settings.projectSettingsOverrides)[projectId]);
  const override = row(row(project.providerInstances).codex);
  const pool = row(settings.providerPools).codex;
  const fields = [
    "driver",
    "displayName",
    "accentColor",
    "enabled",
    "environment",
    "usageAccess",
    "config",
  ];
  const configFields = [
    "enabled",
    "setupMode",
    "binaryPath",
    "launchArgs",
    "homePath",
    "shadowHomePath",
    "customModels",
    "reviewFlaggedCommandsInFullAccess",
  ];
  return (
    Object.keys(instance).every((key) => fields.includes(key)) &&
    Object.keys(config).every((key) => configFields.includes(key)) &&
    instance.driver === "codex" &&
    (instance.enabled === undefined || instance.enabled === true) &&
    (config.enabled === undefined || config.enabled === true) &&
    (override.enabled === undefined || override.enabled === true) &&
    instance.usageAccess === "allowed" &&
    (pool === undefined || row(pool).enabled === false) &&
    (instance.environment === undefined || rows(instance.environment).length === 0) &&
    (config.setupMode === undefined || config.setupMode === "existing") &&
    (config.binaryPath === undefined || config.binaryPath === "codex") &&
    [config.launchArgs, config.homePath, config.shadowHomePath].every(
      (v) => v === undefined || v === "",
    ) &&
    (config.customModels === undefined || rows(config.customModels).length === 0) &&
    row(settings.providers).codex === undefined
  );
}

function hasOptions(provider: Row) {
  const models = rows(provider.models).filter((model) => model.slug === MODEL);
  const model = models[0];
  if (models.length !== 1 || model?.isCustom !== false || model.subProvider !== undefined)
    return false;
  const descriptors = rows(row(model.capabilities).optionDescriptors);
  return OPTIONS.every(({ id, value }) => {
    const matches = descriptors.filter((option) => option.id === id);
    return (
      matches.length === 1 &&
      matches[0]?.type === "select" &&
      rows(matches[0].options).some((option) => option.id === value)
    );
  });
}

// CodexProvider maps usage-based business and enterprise plans to subscription labels too.
function personalSubscription(provider: Row, codexHome: string, now: number) {
  const auth = row(provider.auth);
  return (
    provider.instanceId === "codex" &&
    provider.driver === "codex" &&
    provider.enabled === true &&
    provider.installed === true &&
    provider.status === "ready" &&
    (provider.availability === undefined || provider.availability === "available") &&
    provider.pool === undefined &&
    provider.runtimePaths === undefined &&
    row(provider.continuation).groupKey === `codex:home:${codexHome}` &&
    (provider.modelsRetained === undefined || provider.modelsRetained === false) &&
    (provider.modelsIncomplete === undefined || provider.modelsIncomplete === false) &&
    auth.status === "authenticated" &&
    auth.type === "chatgpt" &&
    typeof auth.email === "string" &&
    auth.email.trim() !== "" &&
    typeof auth.workspaceId === "string" &&
    auth.workspaceId.trim() !== "" &&
    auth.endpoint === undefined &&
    (auth.subscriptionSharing === undefined || auth.subscriptionSharing === false) &&
    (auth.expiresAt === undefined || timestamp(auth.expiresAt) > now) &&
    typeof auth.label === "string" &&
    /^ChatGPT (Plus|Pro (100|200|500)) Subscription$/.test(auth.label)
  );
}

function hasCapacity(provider: Row, now: number, since: number) {
  const usage = row(provider.usageLimits);
  const windows = rows(usage.windows);
  const checked = timestamp(provider.checkedAt);
  const usageChecked = timestamp(usage.checkedAt);
  const ids = new Set(windows.map(({ id }) => id));
  return (
    checked >= since &&
    now - checked < FRESH_MS &&
    usageChecked === checked &&
    usageChecked <= now &&
    (provider.limitedUntil === undefined || timestamp(provider.limitedUntil) <= now) &&
    usage.unavailable === undefined &&
    usage.needsUsageAccess === undefined &&
    usage.externalUsage === undefined &&
    (usage.zeroSpendCap === undefined || usage.zeroSpendCap === false) &&
    ids.size === windows.length &&
    ids.has("primary") &&
    (ids.has("secondary") || windows.some((w) => w.id === "primary" && w.kind === "weekly")) &&
    windows.every(
      ({ id, kind, usedPercent, resetsAt, windowDurationMins, modelIds, providerIds }) =>
        ((id === "primary" && kind === "session" && windowDurationMins === 300) ||
          ((id === "primary" || id === "secondary") &&
            kind === "weekly" &&
            windowDurationMins === 10080) ||
          (id === "individual" && kind === "monthly")) &&
        modelIds === undefined &&
        providerIds === undefined &&
        typeof usedPercent === "number" &&
        usedPercent >= 0 &&
        usedPercent < 100 &&
        timestamp(resetsAt) > now,
    )
  );
}

function optionalFile(path: string) {
  const file = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!file) return undefined;
  if (!file.isFile() || NodeFS.realpathSync.native(path) !== path) throw new Error();
  return NodeFS.readFileSync(path, "utf8");
}

function hasRouteOverride(path: string) {
  // Match Codex keys, including quoted/profile keys, without matching OTHER_BASE_URL in MCP env.
  return /model_provider|model_catalog_(?:json|url)|\b(?:(?:openai|codex|chatgpt|auth|api)(?:_\w+)?_)?(?:base_url|api_base|api_key|endpoint)\b|auth_mode|credentials_store|forced_login_method|experimental_bearer_token|\\[uU][0-9a-f]{4}/i.test(
    optionalFile(path) ?? "",
  );
}

function hasWorkspaceOverride(root: string) {
  // The machine probe has no launch cwd. Codex may trust config above the registered root.
  for (let dir = root; ; dir = NodePath.dirname(dir)) {
    if (hasRouteOverride(NodePath.join(dir, ".codex", "config.toml"))) return true;
    if (NodePath.dirname(dir) === dir) return false;
  }
}

export function astraLaunch(project: string, env: NodeJS.ProcessEnv) {
  try {
    const home = (path: string) =>
      NodePath.resolve(path.replace(/^~(?=$|[\\/])/, NodeOS.homedir()));
    const baseDir = home(env.T3CODE_HOME?.trim() || "~/.t3");
    const codexHome = home(env.CODEX_HOME?.trim() || "~/.codex");
    const userdata = NodePath.join(baseDir, "userdata");
    const { id, root, legacyMode } = projectForLaunch(userdata, project);
    const runtime = read(NodePath.join(userdata, "server-runtime.json"));
    const settingsPath = NodePath.join(userdata, "settings.json");
    const settings = read(settingsPath);
    const overflow = row(settings.resourceLimits).overflow;
    if (overflow !== undefined && row(overflow).mode !== "off") {
      return {
        failure: "A held thread could move to an unverified server through automatic overflow.",
      };
    }
    if (!launchesAtRoot(settings, id, root, legacyMode)) {
      return {
        failure:
          "Cannot verify the launch directory for an implicit worktree or unknown workspace.",
      };
    }
    if (
      runtime.version !== 1 ||
      typeof runtime.origin !== "string" ||
      !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(runtime.origin) ||
      runtime.managedPolicy !== null ||
      runtime.devUrl !== undefined ||
      typeof runtime.pid !== "number" ||
      !Number.isSafeInteger(runtime.pid) ||
      runtime.pid <= 0 ||
      env.VITE_DEV_SERVER_URL ||
      hasCodexOverride(env) ||
      !directCodex(settings, id) ||
      NodeFS.realpathSync.native(codexHome) !== codexHome ||
      hasRouteOverride(NodePath.join(codexHome, "config.toml")) ||
      hasWorkspaceOverride(root)
    ) {
      return { failure: "Cannot verify a direct Codex instance enabled for this project." };
    }
    const since = Math.max(timestamp(runtime.startedAt), NodeFS.statSync(settingsPath).mtimeMs);
    const provider = read(NodePath.join(baseDir, "caches", "codex.json"));
    const now = Date.now();
    if (!personalSubscription(provider, codexHome, now) || !hasOptions(provider)) {
      return { failure: "Cannot verify the Codex subscription and Astra High/Standard options." };
    }
    if (!hasCapacity(provider, now, since)) {
      return { failure: "Refresh Codex usage or wait for quota to reset." };
    }
    const proof = row(provider.forkSync);
    const file = NodeFS.lstatSync(NodePath.join(codexHome, "auth.json"), { bigint: true });
    if (
      proof.version !== 2 ||
      (proof.pin !== instanceId && proof.pin !== null) ||
      proof.ordinaryUsageAllowed !== true ||
      !file.isFile() ||
      file.size === 0n ||
      proof.binding !==
        forkSyncBinding(
          file,
          codexHome,
          runtime.pid,
          row(provider.auth),
          provider.usageLimits,
          proof.pin,
        )
    ) {
      return {
        failure: "Refresh Codex to verify the server policy and included usage for this login.",
      };
    }
    return {
      args: [
        id,
        "-",
        "--base-dir",
        baseDir,
        "--provider",
        instanceId,
        "--model",
        MODEL,
        ...OPTIONS.flatMap(({ id, value }) => ["--option", `${id}=${value}`]),
      ],
    };
  } catch {
    // Never put local settings, account data or JSON parse errors in the sync state.
    return { failure: "Cannot verify the T3 project, settings or Codex status and usage cache." };
  }
}
