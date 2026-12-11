# Missing snaps: investigation and implementation plan

Investigated on 2026-12-11 against `a993476` and the public production site.
This change is limited to availability tracking, accurate count labels, and
preserving visibly marked historical entries. It does not identify abusive
publishers or infer moderation decisions.

## Evidence and root cause

- `/api/stats` and the homepage reported **13,996** records. Both use
  `SELECT COUNT(*) FROM snaps`; nothing ever removes or deactivates a record.
- A read-only crawl between 16:59:35 and 17:00:56 UTC, following all 50 HAL
  pages with the Worker's existing query, returned **12,303 rows / 12,288
  distinct snap IDs**, including 15 duplicates. Compared with the site's
  sitemap, 1,709 tracked names were absent and one fetched name was not yet
  tracked. This is a moving, paginated catalogue, not an atomic census.
- The first page advertised `total: 12309`; another query later advertised
  12,310. Neither is a reliable distinct-snap count. Deduplicate by `snap_id`.
- Stable-only search advertised **9,924** results; adding `scope=wide` advertised
  **12,310**; adding `arch=wide` advertised **12,610**. These three small queries
  were not complete crawls. The expected “under 10K” and the tracker count also
  differ in release scope, not just removals.
- [Search API documentation](https://api.snapcraft.io/docs/search_/#snap-search)
  says `scope=wide` includes all risks on the `latest` track; without `arch=wide`,
  the architecture defaults to amd64. Keep discovery scope unchanged for this
  issue and explain its limits instead of claiming an exhaustive Store census.
- `iron-road-brawler`, `topaz-video-ai`, and `creative-cloud-pro` returned 404
  from both their Store pages and the v1 details API. The first two also
  returned v2 info JSON 404 with `resource-not-found`. Firefox returned 200.
  A synthetic nonexistent name returned the same v1 error as the removed apps.
- A systematic sample of 12 names absent from search returned 11 v2 structured
  404s and one 200 with an empty channel map (`dso-tracker-nova`). This sample
  is diagnostic, not a statistical estimate of all missing records.
- [Store team replies](https://forum.snapcraft.io/t/flood-of-ai-generated-snaps-how-will-ongoing-maintenance-be-ensured-in-the-snap-tore/54213)
  confirm quarantine actions on November 18–19 and December 5. The
  [November report](https://www.omgubuntu.co.uk/2026/11/snap-store-new-app-increase-ai)
  and [December follow-up](https://www.omgubuntu.co.uk/2026/12/snap-slop-uploads-part-ii)
  explain the incident motivating this work. HTTP responses cannot establish
  a removal reason, so the UI must say “Missing from Store”, not “banned”.

Reproduce the endpoint checks (read-only):

```sh
curl -fsS https://snapupdates.popey.com/api/stats
curl -sS -H 'Snap-Device-Series: 16' -H 'User-Agent: snapupdates-availability/1' \
  https://api.snapcraft.io/v2/snaps/info/iron-road-brawler
curl -sS -H 'Snap-Device-Series: 16' \
  'https://api.snapcraft.io/api/v1/snaps/search?scope=wide&confinement=strict,classic&page=0&size=250'
```

Follow `_links.next.href` until it is absent; validate every page and deduplicate
IDs. Do not interpret search absence as a 404. Do not use today's observations
to rewrite historical removal dates.

## Code paths affected

| Area | Current behaviour | Required change |
| --- | --- | --- |
| `syncSnaps` in `src/index.ts` | Writes new/changed records and refreshes `last_seen_at`; absent records are untouched | Record positive availability even for unchanged/flip-flop records; queue absent records only after a validated complete crawl |
| Catalogue pagination | Missing `_embedded` silently becomes an empty final page | Reject malformed payloads, repeated links, unsafe next links, and empty intermediate pages |
| `schema.sql` | No availability state or migration directory | Add separate availability and transition tables, indexes, and an additive migration |
| `/api/stats`, `/` | Duplicate lifetime-count queries | One shared query for available, missing, unknown, and lifetime counts |
| Detail route | Parses upstream JSON without checking HTTP status | Validate live metadata and tolerate failures; render persisted availability without writes on GET |
| Cards, tables, search, publisher/category previews | Every stored snap looks current | Project status in explicit SQL selects; render grey icons/text and struck-through names consistently |
| Publisher/category counts | Raw record/mapping counts | Show available and tracked counts explicitly; preserve historical links |
| `src/activity.ts` | Cumulative first-seen totals, including removals | Keep the truthful history; relabel all total labels/tooltips as “Ever tracked” |
| RSS / `snap_history` | Every non-new event renders as an update | Keep availability transitions separate so removal/restoration cannot become fake releases |
| Import scripts | Import old metadata/history only | New rows remain unknown until observed; imports do not reset confirmed availability |

## Storage and checks

Use `snap_availability`, keyed by existing `snap_id`, instead of deleting snaps
or changing their version history. Store status (`unknown`, `available`,
`missing`), last positive observation, last check time and HTTP status, the first
404 in the current confirmation sequence, current missing-since time, next check
time, and an optimistic concurrency version. A missing row means unknown for
legacy/imported records. Add `snap_availability_events` for confirmed missing
and restored transitions, with detection time and HTTP evidence.

Search observations establish positive availability. Only a complete, validated
crawl queues absent records. A bounded background job checks v2 info with series
16 and an identifiable user agent, **without architecture filtering**. The
[info API](https://api.snapcraft.io/docs/info/#snap-info) exposes all released
tracks/architectures by default; it can also return an empty channel map, which
must not be mistaken for released software.

Two structured `resource-not-found` 404s at least 15 minutes apart confirm
missing status. After the first, a previously available entry becomes unknown
while confirmation is pending. A valid matching-ID 200 with releases restores
availability and clears the sequence. A valid empty channel map is unknown,
not missing. Errors, timeouts, malformed responses, redirects, identity
mismatches, 403, 429, and 5xx do not establish absence. Retain the last confirmed
state on such failures and retry with a delay. A newer positive observation
must win over an older in-flight probe.

Run at most 40 probes every five minutes, with bounded concurrency and request
timeouts; consume/cancel response bodies. Use an indexed persistent due-time
queue, so failure or Worker termination cannot lose the remaining work. Retry
first 404s after 15 minutes, other transient failures after an hour, reachable
but search-absent snaps daily, and confirmed missing snaps weekly. Search
reappearance restores a snap immediately without waiting for the probe queue.
At full throughput 1,709 double-404 candidates need roughly 7.2 hours, plus
confirmation delay and other work. This is an estimate, not a completion SLA.
[Worker limits](https://developers.cloudflare.com/workers/platform/limits/)
make thousands of inline probes in the existing sync inappropriate. Keep SQL
chunks below D1's [100 bound parameters per query](https://developers.cloudflare.com/d1/platform/limits/).
Use a [transactional D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)
for guarded state changes and their events, so a retry cannot leave the audit
trail inconsistent. An additive read view can expose availability fields without
changing the legacy import scripts or overloading version-history queries.

## UI and count contract

Keep local detail pages and historic releases accessible. Missing cards/rows use
grey icons/text and struck-through names, with screen-reader status text and
working links. No availability banners or visible per-record badges are shown;
live and unchecked entries keep the normal layout. On detail pages, replace the
Store button with only “Currently unavailable from the Store” and put missing
and last-seen dates in the existing metadata column. A current v2 404 produces
that presentation immediately without writing state or changing counts; its
short status tooltip explains pending confirmation. Before migration, previews
use a read-only fallback with unknown counts. Category mappings remain subject
to the existing daily sync; no historical category membership is invented.

Show current availability separately from lifetime tracking and unknown checks.
Never derive available as `tracked - missing`: unchecked records would silently
inflate it. `/api/stats.totalSnaps` retains its existing lifetime meaning for
compatibility; new explicit fields drive the stats bar. Include availability
fields on snap and recent-change JSON responses. Preserve RSS release history
and sitemap detail URLs; these still point to valid historical pages.

The chart remains cumulative first-seen history, explicitly “Ever tracked”.
Reconstructing past availability from today's status would fabricate history.
The daily new/updated series remains historical release activity.

The stakeholder selected **all-risk available snaps**, clearly labelled. Preserve
current discovery scope; known snaps reachable through v2 info may have releases
on other tracks/architectures. The headline is “Available tracked snaps (all
risks)”, not the total number of snaps in the entire Store. Stable-only discovery
and a second stable count are outside this change.

## Delivery and rollout

1. Capture the stakeholder’s all-risk count choice and request for working
   missing-state UI in the linked spec.
2. Add migration and fresh-schema definitions; test upgrading an old fixture
   with real history and importing legacy rows. No destructive backfill.
3. Implement the state machine, due checks, validated sync completion, and
   positive observations. Keep release deduplication unchanged.
4. Update the stats API, all renderers, chart labels, About, and README.
5. Test status/error/recovery/race cases with mocked HTTP and actual local D1;
   inspect representative pages in a local browser at desktop and mobile widths.
6. Run tests, TypeScript, CSS build, and Wrangler dry-run packaging; stamp the
   changed specs/targets. Open a focused PR with migration and operational notes.
7. At deployment, back up D1, apply the additive migration **before** the Worker,
   then deploy. The first successful crawl marks positives and queues legacy
   absences. Show unknown progress honestly while checks drain. Verify known
   missing examples, a live control, counts, and queue age. Keep existing
   five-minute HTML cache behaviour; changes need not appear instantaneously.
8. Roll back the Worker if necessary while retaining additive tables/evidence.
   Old code ignores those tables; note that its old headline would return.

Do not run a production migration or deploy as part of preparing the PR.

## Implementation validation

- 33 tests cover migration preservation, separate release/availability history,
  confirmation, restoration, request failures, guarded writes and transaction
  rollback, bounded concurrency, cron dispatch, malformed/partial pagination,
  status counts, all public renderers, APIs and unmigrated previews.
- Worker and test TypeScript checks, CSS build, packaging, and spec verification
  pass. The PR also runs the repository's CI and Cloudflare build checks.
- An isolated preview database was populated from a production export and the
  documented migration command was applied successfully. A full real sync on
  December 11 completed at 17:49 UTC with 12,301 distinct observations. Its
  first pass over absent tracked entries brought confirmed available records to
  12,449 of 13,998 tracked records; 1,549 remained unconfirmed pending 404
  confirmation or lacked a confirmed released revision. These are scoped,
  time-dependent observations, not a fixed expected catalogue size.
- The real `oasis-rampart-lords` probe returned its first structured 404 at
  17:46:46 UTC and a second at 18:01:48 UTC. The preview persisted exactly one
  transition to missing, retained the first detection timestamp, and scheduled
  its next check seven days later. Other queued confirmations continue in
  bounded cron batches.
- Desktop and mobile browser checks cover normal live pages, grey missing
  headers, struck-through listing names, compact unavailable text, preserved
  history, and the absence of availability banners and per-record badges.
- The preview runs bounded availability checks against its own database. The
  production schema and Worker remain unchanged; deployment is a separate step.
