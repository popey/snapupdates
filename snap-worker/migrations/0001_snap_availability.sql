-- @specstamp {"spec":"6809cf8069ab","code":"de0fa747a3bb","spec_path":"specs/snap-availability.spec.md","date":"2026-12-11"}

-- Additive: existing catalogue records and release history are retained.
CREATE TABLE IF NOT EXISTS snap_availability (
    snap_id TEXT PRIMARY KEY REFERENCES snaps(snap_id),
    status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'available', 'missing')),
    last_seen_at TEXT,
    checked_at TEXT,
    http_status INTEGER,
    first_404_at TEXT,
    missing_since TEXT,
    next_check_at TEXT,
    version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_availability_due ON snap_availability(next_check_at, snap_id);
CREATE TABLE IF NOT EXISTS snap_availability_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snap_id TEXT NOT NULL REFERENCES snaps(snap_id),
    old_status TEXT NOT NULL,
    new_status TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    http_status INTEGER
);
CREATE INDEX IF NOT EXISTS idx_availability_events_snap ON snap_availability_events(snap_id, id);
CREATE VIEW IF NOT EXISTS snap_catalogue AS
SELECT s.*, COALESCE(a.status, 'unknown') AS store_status,
    a.last_seen_at AS store_last_seen_at, a.checked_at AS store_checked_at,
    a.http_status AS store_http_status, a.missing_since AS store_missing_since,
    a.first_404_at AS store_first_404_at
FROM snaps s LEFT JOIN snap_availability a ON a.snap_id = s.snap_id;
