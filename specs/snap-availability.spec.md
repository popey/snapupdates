---
name: Snap Store availability
description: Track missing and restored snaps without losing historical records.
targets:
  - ../snap-worker/src/availability.ts
  - ../snap-worker/src/index.ts
  - ../snap-worker/schema.sql
  - ../snap-worker/migrations/0001_snap_availability.sql
  - ../snap-worker/test/availability.spec.ts
---

# Snap Store availability

The stakeholder requested implementation, selected all-risk counts, and identified
`oasis-rampart-lords` as a required missing-state example in the preview.
See [investigation and rollout plan](../docs/missing-snaps-investigation.md).

- Retain snaps, metadata, publisher links, local detail pages and release history.
  Persist independent `unknown`, `available`, and `missing` states with check
  time/status, last positive observation, first 404, missing-since time, retry
  time and a concurrency version. Legacy/imported rows default to unknown.
- A validated catalogue observation establishes available status, including
  unchanged metadata and ignored version flip-flops. Search absence only queues
  checks after a complete validated crawl. Reject malformed pagination, cycles,
  unsafe next URLs and empty nonterminal pages; a failed/partial sync cannot
  schedule removals. Do not depend on advertised search totals.
- Probe v2 snap info without architecture filtering, using series 16 and a user
  agent. Validate matching snap identity and released channel-map entries.
  A first structured 404 is unconfirmed; a second at least 15 minutes later
  confirms missing. Preserve the first detection time and record one event per
  missing/restored transition. Valid 200 with releases restores immediately;
  valid empty channel maps are unknown. Do not infer quarantine or deletion.
- Timeouts, malformed payloads, identity mismatches, redirects, 403, 429 and 5xx
  never count as missing evidence. Retain last confirmed state; defer retries.
  Use optimistic concurrency so stale probes cannot override newer observations
  or duplicate transitions. A positive observation resets the 404 sequence.
- Schedule at most 40 due probes every five minutes, with bounded concurrency and
  timeouts. Persist retries: 15 minutes for first 404, one hour for transient
  errors, one day for search-absent reachable snaps, seven days for missing snaps.
  Repeated catalogue syncs must not postpone due checks or retry missing snaps
  every 15 minutes. Check work must not exhaust the catalogue sync budget.
- Derive available, missing, unknown and ever-tracked counts from one database
  snapshot; available + missing + unknown = ever tracked. Do not subtract only
  missing from the lifetime total. Retain `/api/stats.totalSnaps` as lifetime
  for API compatibility and add clearly named availability counts.
- Keep the existing all-risk discovery scope. The stakeholder chose the headline
  “Available tracked snaps (all risks)”; document that this is the known tracked
  catalogue, not a global Store census or a stable-only count.
- Render missing status on every snap representation: homepage table, new and
  updated cards, search, publisher/category grids and preview icons, detail
  pages, and snap/recent-change API responses. Use explicit text plus grey
  styling with readable contrast and keyboard-accessible links. Unknown entries
  are labelled unconfirmed, not missing. Detail pages show observation dates and
  replace the prominent Store/install action when missing.
- Publisher/category totals distinguish available from tracked records. Preserve
  pagination totals for the records actually displayed and historical links.
  GET requests do not mutate availability; failed live metadata fetches cannot
  break a local detail page. A fresh structured 404 on the detail page must show
  a grey “Not currently found in the Store” notice and suppress the Store action
  immediately, with explicit pending-confirmation wording. This live observation
  is not persisted by GET and does not change counts. A valid live 200 with
  releases can show current availability even before background restoration.
  Unmigrated previews must render unknown status via read-only queries, never
  migrate implicitly or assume legacy records are available.
- Keep availability events separate from release history and RSS. Keep the
  cumulative chart but label every total/tooltip “Ever tracked”; preserve
  historical new/updated series. Update About, README, and the daily activity
  spec to explain the distinction without inventing past availability counts.
- Ship an additive migration and fresh-install schema. Verify legacy import
  compatibility and document migration-before-deploy, initial unknowns, queue
  monitoring, and rollback. No production mutation in this task.

## Validation

Use real local D1 with HTTP mocks for migration preservation, positive syncs,
first/repeated/separated 404s, duplicate checks, restoration without version
changes, missing rechecks, empty channel maps, cross-architecture releases,
transient errors, identity mismatch, malformed/partial/cyclic pagination,
queue progress, stale concurrent results, and count invariants. Verify all HTML
representations, API projections and unchanged historical feeds/chart semantics.
Run the full test suite, TypeScript, CSS, packaging and local browser checks.
[@test](../snap-worker/test/availability.spec.ts)

Existing chart aggregation and rendering coverage:
[daily activity spec](daily-activity.spec.md).
