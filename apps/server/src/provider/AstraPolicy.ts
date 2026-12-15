import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  isProviderAvailable,
  isReservedProviderInstanceId,
  providerLimitedUntilMs,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";

const MODEL = "gpt-6.3-astra";

// A server launch setting. A saved selection (even one marked "user") cannot authorize an exception.
export const astraSelection = (instanceId: ProviderInstanceId): ModelSelection => ({
  instanceId,
  model: MODEL,
  options: [
    { id: "reasoningEffort", value: "high" },
    { id: "serviceTier", value: "default" },
  ],
});

export const AstraPolicy = Context.Reference<ModelSelection | undefined>(
  "t3/provider/AstraPolicy",
  {
    defaultValue: () => {
      const id = process.env.T3_ASTRA_INSTANCE;
      return id === undefined ? undefined : astraSelection(ProviderInstanceId.make(id));
    },
  },
);

// Native children bypass T3 dispatch. Use the same switches as subscription sharing.
export const astraChildRestrictions = [
  "-c",
  "features.multi_agent=false",
  "-c",
  "features.multi_agent_v2=false",
  "-c",
  "agents.enabled=false",
];

export const astraCodexArgs = (subscriptionSharing: boolean) => [
  ...astraChildRestrictions,
  "-c",
  `model="${MODEL}"`,
  "-c",
  'model_reasoning_effort="high"',
  // Subscription sharing uses the default tier and rejects explicit tiers.
  ...(subscriptionSharing ? [] : ["-c", 'service_tier="default"']),
];

export function astraRefusal(
  policy: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  now: number,
  settings?: ServerSettings,
  projectId?: ProjectId | null,
): string | undefined {
  const { instanceId, model } = policy;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const target = `Astra policy requires ${model} High on Codex instance ${instanceId}.`;
  if (
    !provider ||
    isReservedProviderInstanceId(instanceId) ||
    provider.driver !== "codex" ||
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.status !== "ready" ||
    provider.auth.status !== "authenticated" ||
    Date.parse(provider.auth.expiresAt ?? "") <= now ||
    provider.modelsRetained ||
    (settings && !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId))
  )
    return `${target} Check sign-in, provider status and project settings.`;
  const entry = provider.models.find((m) => m.slug === model && !m.isCustom);
  const effort = entry?.capabilities?.optionDescriptors?.find(
    (option) => option.id === "reasoningEffort",
  );
  if (effort?.type !== "select" || !effort.options.some((option) => option.id === "high")) {
    return `${target} Refresh the provider and check model availability.`;
  }
  const quota = astraQuotaRefusal(provider, now);
  return quota && `${target} ${quota}`;
}

// A complete probe must cover Astra's primary window before any partial tick
// can update it. Validate at the probe time, leaving age checks to dispatch.
export function astraUsageReadable(usage: NonNullable<ServerProvider["usageLimits"]>): boolean {
  const at = Date.parse(usage.checkedAt);
  const windows = astraWindows(usage);
  return (
    Number.isFinite(at) &&
    !usage.unavailable &&
    !usage.needsUsageAccess &&
    windows.some((window) => window.id === "primary" && window.kind !== "other") &&
    windows.every(
      (window) =>
        Number.isFinite(window.usedPercent) &&
        window.usedPercent >= 0 &&
        Date.parse(window.resetsAt ?? "") > at,
    )
  );
}

const astraWindows = (usage: NonNullable<ServerProvider["usageLimits"]>) =>
  usage.windows.filter(
    (window) =>
      (window.modelIds === undefined || window.modelIds.includes(MODEL)) &&
      (window.providerIds === undefined || window.providerIds.includes("codex")),
  );

export function astraQuotaRefusal(
  provider: Pick<ServerProvider, "usageLimits" | "limitedUntil">,
  now: number,
): string | undefined {
  const usage = provider.usageLimits;
  const checkedAt = Date.parse(usage?.checkedAt ?? "");
  const windows = usage && astraWindows(usage);
  if (
    providerLimitedUntilMs(provider, now) !== null ||
    usage?.zeroSpendCap ||
    windows?.some((window) => window.usedPercent >= 100)
  ) {
    return "Wait for quota to reset before retrying.";
  }
  // A reset invalidates the reading. Only a new report can confirm capacity.
  if (
    !usage ||
    !astraUsageReadable(usage) ||
    checkedAt > now ||
    now - checkedAt >= Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL) ||
    windows?.some((window) => Date.parse(window.resetsAt ?? "") <= now)
  ) {
    return "Refresh usage limits to confirm available quota before retrying.";
  }
  return undefined;
}
