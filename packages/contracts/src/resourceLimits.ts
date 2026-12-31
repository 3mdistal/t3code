// fork: limits. Per-machine memory and CPU limits; see FORK.md.
import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, PositiveInt, type RunId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const GiB = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 16_384 }));
const Percent = Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 100 }));

export const USE_PERCENT = { minimum: 50, maximum: 90, default: 80 } as const;

/** The tags-style names of what a thread may need from a machine, such as `vault` or `windows`. */
const Capability = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40));

const OverflowText = (maxLength: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength));

/**
 * Repositories that never go to the linked machine. A thread working in the project checkout of one of them (not a
 * worktree of its own) moves without its checkout: it starts in the linked machine's project `project` (its ID, or
 * else its title) with no worktree, and `note` follows that in its brief, such as how to reach that repository's content there.
 * `repositories` are repository keys as T3 resolves them, such as "github.com/owner/repo".
 */
const OverflowCheckoutFree = Schema.Struct({
  repositories: Schema.Array(OverflowText(200)),
  project: OverflowText(200),
  note: Schema.optionalKey(OverflowText(2_000)),
});

/**
 * Where a thread held here continues once it has waited `moveAfterMs`: a linked machine. `provides` lists what that
 * machine can do for a thread's `needs:<capability>` tags, and `assumeNeeds` is what a thread without any such tag
 * is taken to need. `fallbackModel` runs a thread whose own model isn't there. `checkoutFree` moves threads of
 * repositories that stay here. No move starts while `maxBusy` moved threads are busy there. `mode` defaults to auto.
 */
export const ResourceLimitsOverflow = Schema.Struct({
  environmentId: EnvironmentId,
  mode: Schema.optionalKey(Schema.Literals(["auto", "off"])),
  provides: Schema.optionalKey(Schema.Array(Capability)),
  assumeNeeds: Schema.optionalKey(Schema.Array(Capability)),
  moveAfterMs: Schema.optionalKey(NonNegativeInt),
  maxBusy: Schema.optionalKey(PositiveInt),
  fallbackModel: Schema.optionalKey(ModelSelection),
  checkoutFree: Schema.optionalKey(OverflowCheckoutFree),
});
export type ResourceLimitsOverflow = typeof ResourceLimitsOverflow.Type;

export const OVERFLOW_DEFAULTS = {
  moveAfterMs: 10 * 60 * 1000,
  maxBusy: 3,
  assumeNeeds: ["vault", "content", "gateway"],
} as const;

/**
 * A machine's limits, saved in its own server settings. A missing field uses
 * the machine's platform default, and a patch replaces the whole object, so
 * leaving a field out returns it to the default. `usePercent` sets every
 * memory line at once; a saved line wins over the one it sets.
 */
export const ResourceLimitsSettings = Schema.Struct({
  usePercent: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: USE_PERCENT.minimum, maximum: USE_PERCENT.maximum }),
    ),
  ),
  pauseHeadroomGiB: Schema.optionalKey(GiB),
  pauseAvailableGiB: Schema.optionalKey(GiB),
  releaseHeadroomGiB: Schema.optionalKey(GiB),
  releaseAvailableGiB: Schema.optionalKey(GiB),
  criticalHeadroomGiB: Schema.optionalKey(GiB),
  pauseCpuPercent: Schema.optionalKey(Percent),
  overflow: Schema.optionalKey(ResourceLimitsOverflow),
  /**
   * Outside apps whose messages are Alice typing, such as "Content", where tagging an agent in a comment starts or
   * messages a thread. A thread one of these starts or messages runs past the limits and the pause like one she
   * typed in T3. Names match the app's MCP sign-in name, ignoring case and outer spaces.
   */
  typedInApps: Schema.optionalKey(Schema.Array(OverflowText(200))),
});
export type ResourceLimitsSettings = typeof ResourceLimitsSettings.Type;

export const ResourceLimitsState = Schema.Literals(["ok", "paused", "critical"]);
export type ResourceLimitsState = typeof ResourceLimitsState.Type;

/**
 * The switch that holds every agent on a machine until Alice resumes. "finish" lets running turns end first;
 * "stop" interrupts them at once. `at` is when the switch was set, in epoch ms.
 */
export const ResourceLimitsPause = Schema.Struct({
  mode: Schema.Literals(["finish", "stop"]),
  at: NonNegativeInt,
});
export type ResourceLimitsPause = typeof ResourceLimitsPause.Type;

export const MemoryPressureLevel = Schema.Literals(["normal", "warn", "critical"]);
export type MemoryPressureLevel = typeof MemoryPressureLevel.Type;

/** The limits in force: saved lines over the percentage's. `null` means the rule is off. */
export const EffectiveResourceLimits = Schema.Struct({
  pauseHeadroomGiB: Schema.NullOr(Schema.Number),
  pauseAvailableGiB: Schema.NullOr(Schema.Number),
  releaseHeadroomGiB: Schema.NullOr(Schema.Number),
  releaseAvailableGiB: Schema.NullOr(Schema.Number),
  criticalHeadroomGiB: Schema.NullOr(Schema.Number),
  pauseCpuPercent: Schema.NullOr(Schema.Number),
  /** macOS: memory pressure pauses at "warn" and is critical at "critical". */
  usesMemoryPressure: Schema.Boolean,
});
export type EffectiveResourceLimits = typeof EffectiveResourceLimits.Type;

/**
 * The percentage in force: macOS has none until one is saved, because its memory pressure already
 * decides there and an available-memory line may hold work the pressure level wouldn't.
 */
export const usePercentFor = (saved: ResourceLimitsSettings, commitCharge: boolean) =>
  saved.usePercent ?? (commitCharge ? USE_PERCENT.default : null);

/**
 * The limits a machine's saved settings put in force. "Use up to N%" keeps (100 - N)% of RAM in
 * reserve, and each memory line is the reserve times one of the memory gate's ratios. "Left" is
 * commit headroom with a commit charge (Windows) and available memory without one (macOS, where
 * memory pressure decides what's critical). A saved line wins over its derived one.
 */
export function resolveResourceLimits(
  saved: ResourceLimitsSettings,
  commitCharge: boolean,
  totalBytes: number,
): EffectiveResourceLimits {
  const percent = usePercentFor(saved, commitCharge);
  const reserve = percent === null ? null : ((100 - percent) / 100) * (totalBytes / 2 ** 30);
  const line = (ratio: number) => (reserve === null ? null : Math.round(reserve * ratio * 10) / 10);
  return commitCharge
    ? {
        pauseHeadroomGiB: saved.pauseHeadroomGiB ?? line(1),
        pauseAvailableGiB: saved.pauseAvailableGiB ?? line(0.32),
        releaseHeadroomGiB: saved.releaseHeadroomGiB ?? line(1.4),
        releaseAvailableGiB: saved.releaseAvailableGiB ?? line(0.48),
        criticalHeadroomGiB: saved.criticalHeadroomGiB ?? line(0.4),
        pauseCpuPercent: saved.pauseCpuPercent ?? null,
        usesMemoryPressure: false,
      }
    : {
        pauseHeadroomGiB: null,
        pauseAvailableGiB: saved.pauseAvailableGiB ?? line(1),
        releaseHeadroomGiB: null,
        releaseAvailableGiB: saved.releaseAvailableGiB ?? line(1.4),
        criticalHeadroomGiB: null,
        pauseCpuPercent: saved.pauseCpuPercent ?? null,
        usesMemoryPressure: true,
      };
}

/** What a machine reports about its limits alongside its host resources. */
export const ResourceLimitsStatus = Schema.Struct({
  state: ResourceLimitsState,
  /** Epoch ms until which the limits are switched off, or null. */
  offUntil: Schema.NullOr(NonNegativeInt),
  /** Set while Alice has paused every agent on this machine; `state` then reads "paused" or worse. */
  pause: Schema.optionalKey(ResourceLimitsPause),
  waitingThreadCount: NonNegativeInt,
  sampledAt: Schema.NullOr(NonNegativeInt),
  availableBytes: Schema.NullOr(NonNegativeInt),
  commitLimitBytes: Schema.NullOr(NonNegativeInt),
  committedBytes: Schema.NullOr(NonNegativeInt),
  memoryPressure: Schema.NullOr(MemoryPressureLevel),
  /** Average over the last minute, 0 to 1. */
  cpuUtilization: Schema.NullOr(Schema.Number),
  limits: EffectiveResourceLimits,
});
export type ResourceLimitsStatus = typeof ResourceLimitsStatus.Type;

/**
 * The ID of the notice the limits leave on a run they hold, as the server's `runSignalTurnItem` derives it for the
 * `limits-hold` signal. A held run that has one waits for the limits or a pause, and Resume starts it.
 */
export const limitsHoldNoticeId = (runId: RunId) =>
  `turn-item:run:${encodeURIComponent(runId)}:signal:limits-hold`;
