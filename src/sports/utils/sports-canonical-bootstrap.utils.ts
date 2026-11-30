export type UnknownRecord = Record<string, unknown>;

export function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

export function extractScoreboardEvents(value: unknown): UnknownRecord[] {
  const root = asRecord(value);
  if (!root) return [];

  const candidates = [root.events, asRecord(root.scoreboard)?.events, root.items, asRecord(root.content)?.events];
  let emptyArray: UnknownRecord[] | undefined;
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    const events = candidate
      .map(asRecord)
      .filter((item): item is UnknownRecord => Boolean(item));
    if (events.length) return events;
    emptyArray ??= events;
  }
  return emptyArray ?? [];
}

export function monthKeysBetween(
  startValue: Date,
  endValue: Date,
): string[] {
  const start = new Date(Date.UTC(startValue.getUTCFullYear(), startValue.getUTCMonth(), 1));
  const end = new Date(Date.UTC(endValue.getUTCFullYear(), endValue.getUTCMonth(), 1));
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
    throw new Error('Bootstrap season range contains an invalid date.');
  }
  if (start.getTime() > end.getTime()) {
    throw new Error('Bootstrap season start date is after its end date.');
  }

  const result: string[] = [];
  const cursor = new Date(start);
  while (cursor.getTime() <= end.getTime()) {
    result.push(
      `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}`,
    );
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return result;
}

export function sortedTeamPair(
  firstTeamId: string,
  secondTeamId: string,
): [string, string] {
  const first = String(firstTeamId ?? '').trim();
  const second = String(secondTeamId ?? '').trim();
  if (!first || !second || first === second) {
    throw new Error('A head-to-head pair requires two distinct team IDs.');
  }
  return first < second ? [first, second] : [second, first];
}

export function isCompletedFixture(fixture: UnknownRecord): boolean {
  const status = asRecord(fixture.status);
  return status?.isFinal === true || status?.state === 'COMPLETED';
}


