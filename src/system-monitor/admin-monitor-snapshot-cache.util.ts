/**
 * Small process-local cache for expensive, read-only admin monitoring snapshots.
 * It coalesces concurrent refreshes and never caches failed refreshes.
 */
export const DEFAULT_ADMIN_MONITOR_SNAPSHOT_TTL_MS = 30_000;
export const MIN_ADMIN_MONITOR_SNAPSHOT_TTL_MS = 5_000;
export const MAX_ADMIN_MONITOR_SNAPSHOT_TTL_MS = 120_000;

export function resolveAdminMonitorSnapshotTtlMs(
  rawValue: string | undefined = process.env.ADMIN_MONITOR_SNAPSHOT_TTL_MS,
): number {
  if (rawValue === undefined || rawValue.trim() === '') {
    return DEFAULT_ADMIN_MONITOR_SNAPSHOT_TTL_MS;
  }

  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_ADMIN_MONITOR_SNAPSHOT_TTL_MS;
  }

  return Math.min(
    MAX_ADMIN_MONITOR_SNAPSHOT_TTL_MS,
    Math.max(MIN_ADMIN_MONITOR_SNAPSHOT_TTL_MS, Math.floor(parsed)),
  );
}

export class AdminMonitorSnapshotCache<T> {
  private cachedValue!: T;
  private hasCachedValue = false;
  private expiresAt = 0;
  private inFlight?: Promise<T>;

  constructor(
    private readonly ttlMs = resolveAdminMonitorSnapshotTtlMs(),
  ) {}

  getOrRefresh(
    refresh: () => Promise<T>,
    forceRefresh = false,
  ): Promise<T> {
    const now = Date.now();
    if (!forceRefresh && this.hasCachedValue && now < this.expiresAt) {
      return Promise.resolve(this.cachedValue);
    }

    if (this.inFlight) return this.inFlight;

    let pending!: Promise<T>;
    pending = Promise.resolve()
      .then(refresh)
      .then((value) => {
        this.cachedValue = value;
        this.hasCachedValue = true;
        this.expiresAt = Date.now() + this.ttlMs;
        return value;
      })
      .finally(() => {
        if (this.inFlight === pending) this.inFlight = undefined;
      });
    this.inFlight = pending;
    return pending;
  }

  clear(): void {
    this.hasCachedValue = false;
    this.expiresAt = 0;
  }

  getStatus(): {
    hasCachedValue: boolean;
    expiresAt: Date | null;
    refreshInProgress: boolean;
    ttlMs: number;
  } {
    return {
      hasCachedValue: this.hasCachedValue,
      expiresAt: this.hasCachedValue ? new Date(this.expiresAt) : null,
      refreshInProgress: Boolean(this.inFlight),
      ttlMs: this.ttlMs,
    };
  }
}
