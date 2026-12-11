// @specstamp {"spec":"6809cf8069ab","code":"d727297f8ccd","spec_path":"specs/snap-availability.spec.md","date":"2026-12-11"}

export type StoreStatus = 'unknown' | 'available' | 'missing';
export interface StoreAvailability {
 store_status: StoreStatus;
 store_last_seen_at: string | null;
 store_checked_at: string | null;
 store_http_status: number | null;
 store_missing_since: string | null;
 store_first_404_at: string | null;
}
export interface AvailabilityRow {
 snap_id: string;
 package_name: string;
 status: StoreStatus;
 last_seen_at: string | null;
 checked_at: string | null;
 http_status: number | null;
 first_404_at: string | null;
 missing_since: string | null;
 next_check_at: string | null;
 version: number;
}
export const AVAILABILITY_CRON = '2-57/5 * * * *';
const MINUTE = 60_000;
export const CONFIRMATION_DELAY = 15 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const INFO_BASE = 'https://api.snapcraft.io/v2/snaps/info/';

export async function availabilityCounts(db: Pick<D1Database, 'prepare'>) {
 return (await db.prepare(`SELECT COUNT(*) AS totalSnaps,
  COALESCE(SUM(store_status = 'available'), 0) AS availableSnaps,
  COALESCE(SUM(store_status = 'missing'), 0) AS missingSnaps,
  COALESCE(SUM(store_status = 'unknown'), 0) AS unknownSnaps,
  MAX(store_checked_at) AS lastAvailabilityCheck FROM snap_catalogue`).first<{
   totalSnaps: number; availableSnaps: number; missingSnaps: number; unknownSnaps: number; lastAvailabilityCheck: string | null;
  }>())!;
}

// Positive observations are independent of version changes. A newer check wins
// over an older crawl, and the event and status write commit together.
export async function observeAvailable(db: D1Database, ids: string[], observedAt: string) {
 for (let i = 0; i < ids.length; i += 80) {
  const chunk = ids.slice(i, i + 80);
  const marks = chunk.map(() => '?').join(',');
  await db.batch([
   db.prepare(`INSERT INTO snap_availability_events (snap_id, old_status, new_status, observed_at, http_status)
    SELECT snap_id, status, 'available', ?, 200 FROM snap_availability
    WHERE status != 'available' AND (checked_at IS NULL OR checked_at <= ?)
    AND (last_seen_at IS NULL OR last_seen_at <= ?) AND snap_id IN (${marks})`)
    .bind(observedAt, observedAt, observedAt, ...chunk),
   db.prepare(`INSERT INTO snap_availability (snap_id, status, last_seen_at)
    SELECT snap_id, 'available', ? FROM snaps WHERE snap_id IN (${marks})
    ON CONFLICT(snap_id) DO UPDATE SET status = 'available', last_seen_at = excluded.last_seen_at,
     first_404_at = NULL, missing_since = NULL, next_check_at = NULL, version = snap_availability.version + 1
    WHERE (snap_availability.checked_at IS NULL OR snap_availability.checked_at <= excluded.last_seen_at)
     AND (snap_availability.last_seen_at IS NULL OR snap_availability.last_seen_at <= excluded.last_seen_at)`)
    .bind(observedAt, ...chunk),
  ]);
 }
}

// Only call after validating every page. Legacy imports become unknown; neither
// first_seen_at nor historical last_seen_at is treated as current availability.
export function queueAbsentStatements(db: D1Database, crawlStartedAt: string, completedAt: string) {
 return [
  db.prepare(`INSERT OR IGNORE INTO snap_availability (snap_id, next_check_at)
   SELECT snap_id, ? FROM snaps`).bind(completedAt),
  db.prepare(`UPDATE snap_availability SET next_check_at = ?
   WHERE next_check_at IS NULL AND (last_seen_at IS NULL OR last_seen_at < ?)`)
   .bind(completedAt, crawlStartedAt),
 ];
}

type ProbeResult = { kind: 'available' | 'empty' | 'not-found' | 'error'; httpStatus: number | null };
function record(value: unknown): value is Record<string, unknown> {
 return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function classifyInfo(status: number, data: unknown, snapId: string, name: string): ProbeResult {
 const error = { kind: 'error', httpStatus: status } as const;
 if (!record(data)) return error;
 if (status === 404) {
  const errors = data['error-list'];
  return Array.isArray(errors) && errors.length === 1 && record(errors[0]) && errors[0].code === 'resource-not-found'
   ? { kind: 'not-found', httpStatus: status } : error;
 }
 if (status !== 200 || !record(data.snap) || data.snap['snap-id'] !== snapId || data.snap.name !== name) return error;
 const channels = data['channel-map'];
 if (!Array.isArray(channels)) return error;
 if (!channels.every(c => record(c) && Number.isInteger(c.revision) && Number(c.revision) > 0 && record(c.channel)
  && typeof c.channel.architecture === 'string' && typeof c.channel.risk === 'string' && typeof c.channel.track === 'string')) return error;
 return { kind: channels.length ? 'available' : 'empty', httpStatus: status };
}

export async function probeInfo(snapId: string, name: string): Promise<ProbeResult> {
 let response: Response | undefined;
 try {
  response = await fetch(`${INFO_BASE}${encodeURIComponent(name)}?fields=snap-id,name,revision`, {
   headers: { 'Snap-Device-Series': '16', 'User-Agent': 'snapupdates-availability/1 (+https://snapupdates.popey.com/about)' },
   redirect: 'manual', signal: AbortSignal.timeout(5000),
  });
  if (response.status !== 200 && response.status !== 404) {
   await response.body?.cancel();
   return { kind: 'error', httpStatus: response.status };
  }
  return classifyInfo(response.status, await response.json(), snapId, name);
 } catch {
  return { kind: 'error', httpStatus: response?.status ?? null };
 }
}

export async function applyProbe(db: D1Database, row: AvailabilityRow, result: ProbeResult, observedAt: string) {
 const timestamp = Date.parse(observedAt);
 let status = row.status;
 let first404 = row.first_404_at;
 let missingSince = row.missing_since;
 let lastSeen = row.last_seen_at;
 let delay = 60 * MINUTE;
 if (result.kind === 'available' || result.kind === 'empty') {
  status = result.kind === 'available' ? 'available' : 'unknown';
  first404 = null;
  missingSince = null;
  if (status === 'available') lastSeen = observedAt;
  delay = DAY;
 } else if (result.kind === 'not-found') {
  first404 ??= observedAt;
  const confirmed = row.status === 'missing' || timestamp - Date.parse(first404) >= CONFIRMATION_DELAY;
  status = confirmed ? 'missing' : 'unknown';
  missingSince = confirmed ? (missingSince ?? first404) : null;
  delay = confirmed ? 7 * DAY : CONFIRMATION_DELAY;
 }
 // Both invocations of a duplicated check read the same version; only one may
 // write. A concurrent catalogue sighting also increments this version.
 const guard = 'snap_id = ? AND version = ? AND (last_seen_at IS NULL OR last_seen_at <= ?) AND (checked_at IS NULL OR checked_at <= ?)';
 await db.batch([
  db.prepare(`INSERT INTO snap_availability_events (snap_id, old_status, new_status, observed_at, http_status)
   SELECT snap_id, status, ?, ?, ? FROM snap_availability WHERE ${guard} AND status != ?`)
   .bind(status, observedAt, result.httpStatus, row.snap_id, row.version, observedAt, observedAt, status),
  db.prepare(`UPDATE snap_availability SET status = ?, last_seen_at = ?, checked_at = ?, http_status = ?,
   first_404_at = ?, missing_since = ?, next_check_at = ?, version = version + 1 WHERE ${guard}`)
   .bind(status, lastSeen, observedAt, result.httpStatus, first404, missingSince,
    new Date(timestamp + delay).toISOString(), row.snap_id, row.version, observedAt, observedAt),
 ]);
}

export async function checkAvailability(db: D1Database, now = new Date()): Promise<{ checked: number }> {
 const observedAt = now.toISOString();
 const rows = await db.prepare(`SELECT a.*, s.package_name FROM snap_availability a
  JOIN snaps s ON s.snap_id = a.snap_id WHERE a.next_check_at <= ?
  ORDER BY a.next_check_at, a.snap_id LIMIT 40`).bind(observedAt).all<AvailabilityRow>();
 // Four concurrent requests, at most ten five-second waves. Bounded separately
 // from catalogue sync; unfinished records remain due after a termination.
 let cursor = 0;
 let checked = 0;
 await Promise.all(Array.from({ length: 4 }, async () => {
  while (cursor < rows.results.length) {
   const row = rows.results[cursor++];
   const result = await probeInfo(row.snap_id, row.package_name);
   await applyProbe(db, row, result, observedAt);
   checked++;
  }
 }));
 return { checked };
}

// Branch previews may share an old production database before the additive
// migration is applied. Read-only fallback: report unknown, never invent live
// counts or migrate a database from a page request.
export async function catalogueReader(db: D1Database) {
 const ready = Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'snap_catalogue'").first());
 const legacy = `(SELECT snaps.*, 'unknown' AS store_status, NULL AS store_last_seen_at,
  NULL AS store_checked_at, NULL AS store_http_status, NULL AS store_missing_since,
  NULL AS store_first_404_at FROM snaps)`;
 return {
  ready,
  prepare: (sql: string) => db.prepare(ready ? sql : sql.replace(/\bsnap_catalogue\b/g, legacy)),
 };
}
