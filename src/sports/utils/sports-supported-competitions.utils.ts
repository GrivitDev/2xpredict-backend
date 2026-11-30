/**
 * ESPN league collection is catalogue-driven. This compatibility helper only
 * rejects an empty identifier; it does not maintain or enforce a league list.
 */
export function isSupportedSportsCompetition(slug: string | undefined | null): boolean {
  return Boolean(String(slug ?? '').trim());
}
