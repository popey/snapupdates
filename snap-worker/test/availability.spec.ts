// @specstamp {"spec":"5bc29f95e096","code":"b361ea56e247","spec_path":"specs/snap-availability.spec.md","date":"2026-12-11"}
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src';
import schema from '../schema.sql?raw';
import migration from '../migrations/0001_snap_availability.sql?raw';
import {
 AVAILABILITY_CRON, applyProbe, availabilityCounts, catalogueReader, checkAvailability, classifyInfo,
 observeAvailable, queueAbsentStatements, type AvailabilityRow,
} from '../src/availability';

const T0 = '2026-12-11T10:00:00.000Z';
const later = (minutes: number) => new Date(Date.parse(T0) + minutes * 60000).toISOString();
const missing = { kind: 'not-found', httpStatus: 404 } as const;
const present = { kind: 'available', httpStatus: 200 } as const;
const error404 = { 'error-list': [{ code: 'resource-not-found' }] };
const info = (id = 'a', name = 'live-app', channels: unknown[] = [{ revision: 1, channel: { architecture: 'arm64', risk: 'edge', track: '2.0' } }]) =>
 ({ snap: { 'snap-id': id, name }, 'channel-map': channels });
const execute = async (sql: string) => {
 const statements = sql.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean);
 await env.DB.batch(statements.map(s => env.DB.prepare(s)));
};
async function seed(id = 'a', name = 'live-app') {
 const recent = new Date().toISOString();
 await env.DB.prepare(`INSERT INTO snaps (snap_id, package_name, title, publisher, origin, version, revision,
  date_published, last_updated, first_seen_at, last_seen_at, last_changed_at) VALUES (?, ?, ?, 'Test Publisher', 'test-publisher', '1', 1, ?, ?, ?, ?, ?)`)
  .bind(id, name, name, recent, recent, recent, recent, recent).run();
}
async function row(id = 'a') {
 return (await env.DB.prepare('SELECT a.*, s.package_name FROM snap_availability a JOIN snaps s USING (snap_id) WHERE a.snap_id = ?')
  .bind(id).first<AvailabilityRow>())!;
}
async function request(path: string, method = 'GET') {
 const ctx = createExecutionContext();
 const response = await worker.fetch(new Request(`https://example.com${path}`, {
  method, headers: { Authorization: 'Bearer test-secret' },
 }), { ...env, SYNC_SECRET: 'test-secret' }, ctx);
 await waitOnExecutionContext(ctx);
 return response;
}
async function confirmMissing(id = 'a') {
 await env.DB.batch(queueAbsentStatements(env.DB, T0, T0));
 await applyProbe(env.DB, await row(id), missing, T0);
 await applyProbe(env.DB, await row(id), missing, later(15));
}
beforeEach(async () => {
 vi.restoreAllMocks();
 await execute('DROP VIEW IF EXISTS snap_catalogue; DROP TABLE IF EXISTS snap_availability_events; DROP TABLE IF EXISTS snap_availability; DROP TABLE IF EXISTS snap_sections; DROP TABLE IF EXISTS snap_history; DROP TABLE IF EXISTS snaps; DROP TABLE IF EXISTS sync_runs;');
 await execute(schema);
});

describe('availability evidence and persistence', () => {
 it('upgrades a legacy database without changing snaps or history; legacy imports remain unknown', async () => {
  await seed();
  await execute("INSERT INTO sync_runs (id, started_at, status) VALUES (1, '2026-12-11', 'completed'); INSERT INTO snap_history (snap_id,sync_run_id,change_type) VALUES ('a',1,'new'); DROP VIEW snap_catalogue; DROP TABLE snap_availability_events; DROP TABLE snap_availability;");
  const reader = await catalogueReader(env.DB);
  expect(reader.ready).toBe(false);
  expect(await availabilityCounts(reader)).toMatchObject({ totalSnaps: 1, availableSnaps: 0, missingSnaps: 0, unknownSnaps: 1 });
  await execute(migration);
  await execute(migration); // Fresh schema + migration is also safe.
  await observeAvailable(env.DB, ['a'], T0);
  await env.DB.prepare("UPDATE snaps SET version = 'legacy-import' WHERE snap_id = 'a'").run();
  await seed('b', 'legacy-app');
  expect(await availabilityCounts(env.DB)).toMatchObject({ totalSnaps: 2, availableSnaps: 1, unknownSnaps: 1 });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM snap_history').first('n')).toBe(1);
  expect((await row()).status).toBe('available');
 });
 it('requires separated 404s, preserves detection time, avoids duplicate events and restores without a release change', async () => {
  await seed(); await observeAvailable(env.DB, ['a'], T0);
  await applyProbe(env.DB, await row(), missing, later(1));
  expect(await row()).toMatchObject({ status: 'unknown', first_404_at: later(1), missing_since: null });
  await applyProbe(env.DB, await row(), missing, later(2));
  expect((await row()).status).toBe('unknown');
  const old = await row();
  await applyProbe(env.DB, old, missing, later(16));
  await applyProbe(env.DB, old, missing, later(16));
  expect(await row()).toMatchObject({ status: 'missing', missing_since: later(1), next_check_at: later(16 + 7 * 1440) });
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM snap_availability_events WHERE new_status = 'missing'").first('n')).toBe(1);
  await observeAvailable(env.DB, ['a'], later(17));
  expect(await row()).toMatchObject({ status: 'available', first_404_at: null, missing_since: null, next_check_at: null });
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM snap_history').first('n')).toBe(0);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM snap_availability_events WHERE old_status = 'missing' AND new_status = 'available'").first('n')).toBe(1);
 });
 it('ignores stale concurrent probes and stale catalogue observations', async () => {
  await seed(); await confirmMissing(); const old = await row();
  await observeAvailable(env.DB, ['a'], later(30));
  await applyProbe(env.DB, old, missing, later(20));
  expect((await row()).status).toBe('available');
  await applyProbe(env.DB, await row(), missing, later(40));
  await observeAvailable(env.DB, ['a'], later(35));
  expect((await row()).status).toBe('unknown');
  expect((await row()).first_404_at).toBe(later(40));
 });
 it('rolls back the transition event when the guarded status write fails', async () => {
  await seed(); await observeAvailable(env.DB, ['a'], T0);
  await env.DB.prepare("CREATE TRIGGER reject_availability BEFORE UPDATE ON snap_availability BEGIN SELECT RAISE(ABORT, 'test failure'); END").run();
  await expect(applyProbe(env.DB, await row(), missing, later(1))).rejects.toThrow();
  expect((await row()).status).toBe('available');
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM snap_availability_events').first('n')).toBe(0);
 });
 it('dispatches the availability cron independently of catalogue sync', async () => {
  await seed(); await env.DB.batch(queueAbsentStatements(env.DB, T0, T0));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(error404, { status: 404 }));
  const ctx = createExecutionContext();
  await worker.scheduled({ cron: AVAILABILITY_CRON } as ScheduledEvent, env, ctx);
  await waitOnExecutionContext(ctx);
  expect((await row()).http_status).toBe(404);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sync_runs').first('n')).toBe(0);
 });
 it('does not postpone due work or repeatedly enqueue missing records; preserves the count partition', async () => {
  await seed(); await seed('b', 'new-app'); await seed('c', 'unchecked-app');
  await observeAvailable(env.DB, ['b'], T0); await confirmMissing();
  const due = (await row()).next_check_at;
  await env.DB.batch(queueAbsentStatements(env.DB, later(20), later(21)));
  expect((await row()).next_check_at).toBe(due);
  expect((await row('c')).next_check_at).toBe(T0);
  const counts = await availabilityCounts(env.DB);
  expect(counts).toMatchObject({ totalSnaps: 3, availableSnaps: 1, missingSnaps: 1, unknownSnaps: 1 });
  expect(counts.availableSnaps + counts.missingSnaps + counts.unknownSnaps).toBe(counts.totalSnaps);
 });
 it.each([403, 429, 500, 503, 302, null])('retains confirmed state on failure %s and delays retries', async status => {
  await seed(); await confirmMissing();
  await applyProbe(env.DB, await row(), { kind: 'error', httpStatus: status }, later(20));
  expect(await row()).toMatchObject({ status: 'missing', missing_since: T0, next_check_at: later(80) });
 });
 it('validates identity and releases across architectures/tracks; empty maps are unknown, never missing', async () => {
  expect(classifyInfo(200, info(), 'a', 'live-app').kind).toBe('available');
  for (const data of [null, {}, info('different'), info('a', 'different'), info('a', 'live-app', [{}])]) {
   expect(classifyInfo(200, data, 'a', 'live-app').kind).toBe('error');
  }
  expect(classifyInfo(404, {}, 'a', 'live-app').kind).toBe('error');
  expect(classifyInfo(404, error404, 'a', 'live-app').kind).toBe('not-found');
  await seed(); await confirmMissing();
  await applyProbe(env.DB, await row(), classifyInfo(200, info('a', 'live-app', []), 'a', 'live-app'), later(20));
  expect(await row()).toMatchObject({ status: 'unknown', first_404_at: null, missing_since: null });
  await applyProbe(env.DB, await row(), present, later(21));
  expect((await row()).status).toBe('available');
 });
 it('bounds the queue to 40 requests and leaves remaining work due', async () => {
  for (let i = 0; i < 41; i++) await seed(`id-${i}`, `app-${i}`);
  await env.DB.batch(queueAbsentStatements(env.DB, T0, T0));
  let active = 0; let peak = 0;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
   active++; peak = Math.max(peak, active);
   await new Promise(resolve => setTimeout(resolve, 1)); active--;
   return Response.json(error404, { status: 404 });
  });
  expect(await checkAvailability(env.DB, new Date(T0))).toEqual({ checked: 40 });
  expect(fetch).toHaveBeenCalledTimes(40);
  expect(peak).toBeLessThanOrEqual(4);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM snap_availability WHERE next_check_at <= ?').bind(T0).first('n')).toBe(1);
  expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: 'manual', headers: { 'Snap-Device-Series': '16' } });
 });
 it('treats network failures and malformed JSON as errors, not 404 evidence', async () => {
  await seed(); await observeAvailable(env.DB, ['a'], T0);
  await env.DB.batch(queueAbsentStatements(env.DB, later(1), later(1)));
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('timeout'));
  await checkAvailability(env.DB, new Date(later(1)));
  expect(await row()).toMatchObject({ status: 'available', http_status: null, first_404_at: null });
  fetch.mockImplementation(async () => new Response('not JSON', { status: 404 }));
  await checkAvailability(env.DB, new Date(later(61)));
  expect(await row()).toMatchObject({ status: 'available', http_status: 404, first_404_at: null });
 });
});

describe('catalogue sync integration', () => {
 const page = (snaps: unknown[], next?: string) => ({ _embedded: { 'clickindex:package': snaps }, _links: next ? { next: { href: next } } : {} });
 const snap = { snap_id: 'a', package_name: 'live-app', version: '1', revision: 1, developer_id: 'publisher' };
 it('restores unchanged and flip-flop records and queues absent legacy records only on completion', async () => {
  await seed(); await seed('b', 'absent-app'); await confirmMissing();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(page([snap])));
  expect((await request('/api/sync', 'POST')).status).toBe(200);
  expect((await row()).status).toBe('available');
  expect((await row('b')).next_check_at).not.toBeNull();
  await env.DB.prepare("UPDATE snaps SET version = '2', revision = 2 WHERE snap_id = 'a'").run();
  await env.DB.prepare("INSERT INTO snap_history (snap_id,sync_run_id,change_type,old_version,new_version,old_revision,new_revision) VALUES ('a',1,'updated','1','2',1,2)").run();
  await env.DB.prepare("UPDATE snap_availability SET status = 'missing', checked_at = NULL WHERE snap_id = 'a'").run();
  expect((await request('/api/sync', 'POST')).status).toBe(200);
  expect((await row()).status).toBe('available');
  expect(await env.DB.prepare("SELECT version FROM snaps WHERE snap_id = 'a'").first('version')).toBe('2');
 });
 it.each(['malformed', 'cycle', 'unsafe', 'empty-intermediate', 'failure'])('does not queue absence after %s pagination', async mode => {
  await seed('b', 'absent-app');
  const base = 'https://api.snapcraft.io/api/v1/snaps/search?scope=wide&confinement=strict,classic&page=0&size=250';
  let calls = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
   calls++;
   if (mode === 'malformed') return Response.json({});
   if (mode === 'empty-intermediate') return Response.json(page([], base + '&next=1'));
   if (mode === 'cycle') return Response.json(page([snap], base));
   if (mode === 'unsafe') return Response.json(page([snap], 'https://other.invalid/search'));
   return calls === 1 ? Response.json(page([snap], base + '&next=1')) : new Response('upstream failure', { status: 503 });
  });
  expect((await request('/api/sync', 'POST')).status).toBe(500);
  expect(await row('b')).toBeNull();
  expect(await env.DB.prepare('SELECT status FROM sync_runs ORDER BY id DESC LIMIT 1').first('status')).toBe('failed');
 });
});

describe('availability on public pages and APIs', () => {
 async function fixture() {
  await seed('a', 'oasis-rampart-lords'); await seed('b', 'live-app'); await seed('c', 'unchecked-app');
  await confirmMissing(); await observeAvailable(env.DB, ['b'], later(20));
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO sync_runs (id,started_at,completed_at,status) VALUES (1,?,?,'completed')").bind(now, now).run();
  await env.DB.prepare("INSERT INTO snap_history (snap_id,sync_run_id,change_type,new_version,new_revision,new_last_updated,recorded_at) VALUES ('a',1,'updated','1',1,?,?)").bind(now, now).run();
  await env.DB.prepare("INSERT INTO snap_sections VALUES ('a','games',?),('b','games',?)").bind(now, now).run();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
   if (String(input).includes('/v2/snaps/info/live-app')) return Response.json(info('b', 'live-app'));
   return Response.json(error404, { status: 404 });
  });
 }
 it('marks missing records on every listing, preserves pagination/history, and exposes count and status fields', async () => {
  await fixture();
  for (const path of ['/', '/new', '/updated', '/search?q=oasis', '/publisher/test-publisher', '/categories/games']) {
   const response = await request(path); expect(response.status, path).toBe(200);
   const html = await response.text();
   expect(html, path).toContain('Missing from Store'); expect(html, path).toMatch(/class="[^"]*snap--missing/);
   expect(html, path).toContain('/snap/oasis-rampart-lords');
   expect(html, path).not.toContain('Availability unconfirmed');
   expect(html, path).not.toContain('snap-availability');
  }
  for (const path of ['/publishers', '/categories']) {
   const html = await (await request(path)).text();
   expect(html).toContain('1 available'); expect(html).toContain('tracked');
   expect(html).toContain('Missing from Store');
  }
  expect(await (await request('/api/stats')).json()).toMatchObject({ totalSnaps: 3, availableSnaps: 1, missingSnaps: 1, unknownSnaps: 1 });
  expect(await (await request('/api/snaps?q=oasis')).json()).toMatchObject([{ store_status: 'missing' }]);
  expect(await (await request('/api/recent')).json()).toMatchObject([{ store_status: 'missing' }]);
  const rss = await (await request('/rss')).text();
  expect(rss).toContain('Updated'); expect(rss).not.toContain('Missing from Store');
  const home = await (await request('/')).text();
  expect(home).toContain('Ever tracked'); expect(home).toContain('available tracked snaps (all risks)');
 });
 it('shows confirmed missing dates and suppresses the Store action, while a live snap stays available', async () => {
  await fixture();
  const html = await (await request('/snap/oasis-rampart-lords')).text();
  expect(html).toContain('Currently unavailable from the Store'); expect(html).toContain('First detected missing');
  expect(html).not.toContain('View on Snapcraft.io'); expect(html).toContain('Update History');
  const live = await (await request('/snap/live-app')).text();
  expect(live).toContain('View on Snapcraft.io');
  expect(live).not.toContain('Available in the Store'); expect(live).not.toContain('availability-notice');
 });
 it('makes an immediate 404 visible on an unmigrated preview without mutating the database', async () => {
  await fixture();
  await execute('DROP VIEW snap_catalogue; DROP TABLE snap_availability_events; DROP TABLE snap_availability;');
  const html = await (await request('/snap/oasis-rampart-lords')).text();
  expect(html).toContain('Currently unavailable from the Store'); expect(html).toContain('confirmation pending');
  expect(html).not.toContain('availability-notice');
  expect(html).not.toContain('View on Snapcraft.io');
  expect((await catalogueReader(env.DB)).ready).toBe(false);
  expect(await availabilityCounts(await catalogueReader(env.DB))).toMatchObject({ totalSnaps: 3, unknownSnaps: 3, availableSnaps: 0 });
 });
 it('preserves the archived page when live metadata calls fail and never mutates stored status on GET', async () => {
  await fixture(); const before = await row();
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unavailable'));
  const response = await request('/snap/oasis-rampart-lords');
  expect(response.status).toBe(200); expect(await response.text()).toContain('Currently unavailable from the Store');
  expect(await row()).toEqual(before);
 });
 it('requires authentication for the maintenance endpoint', async () => {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request('https://example.com/api/check-availability', { method: 'POST' }),
   { ...env, SYNC_SECRET: 'secret' }, ctx);
  expect(response.status).toBe(401);
 });
});
