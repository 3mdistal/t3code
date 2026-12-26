import type {
  IsoDateTime, // fork: see FORK.md.
  ProviderUsageLimitsUpdate,
  ServerProvider,
  ServerSettingsError,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";
import type { ProviderMaintenanceCapabilities } from "./maintenance.ts";

/** authLabel names the plan, for drivers whose usage report carries it. */
export type ProviderUsageLimitsReport = ProviderUsageLimitsUpdate & {
  readonly checkedAt: string;
  readonly authLabel?: string;
  /** fork: limits can revoke sync access without changing any windows. See FORK.md. */
  readonly invalidateEvidence?: true;
  /** A full reading replaces sparse windows and clears a previous probe failure. */
  readonly complete?: boolean;
  /** The user withdrew usage access: drop every window and ask for access again. */
  readonly needsUsageAccess?: true;
};

export interface ManagedServerProvider {
  /** Cached; pass { fresh: true } before executing updates. */
  readonly resolveMaintenance: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly getSnapshot: Effect.Effect<ServerProvider>;
  /** True while getSnapshot still returns the placeholder from before the first completed check. */
  readonly isAwaitingFirstCheck?: Effect.Effect<boolean>;
  readonly refresh: Effect.Effect<ServerProvider>;
  /** `fresh` marks a user's refresh, which skips a provider's own limit on how often it reads. */
  readonly refreshUsage?: (options?: {
    readonly fresh?: boolean;
  }) => Effect.Effect<void, ServerSettingsError>;
  readonly streamChanges: Stream.Stream<ServerProvider>;
  /**
   * Merge windows by ID and set any authLabel; an update with no window leaves the snapshot
   * untouched unless it sets `needsUsageAccess` or revokes evidence (fork: see FORK.md).
   */
  readonly applyUsageLimits: (update: ProviderUsageLimitsReport) => Effect.Effect<void>;
  /**
   * fork: cools the account until `until`. Max-merge: an earlier end never shortens
   * a cooldown already in force, so concurrent reports commute. Optional so upstream's
   * hand-built snapshots in tests still type. See FORK.md.
   */
  readonly markLimited?: (input: { readonly until: IsoDateTime }) => Effect.Effect<void>;
}
