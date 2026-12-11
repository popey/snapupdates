# Snap Store Updates

Track changes in the [Canonical Snap Store](https://snapcraft.io) — new snaps, updates, publishers, and categories — all in one place.

**Live at [snapupdates.popey.com](https://snapupdates.popey.com)**

![Screenshot of Snap Store Updates](.github/screenshot.png)

> This is an unofficial community project and is not affiliated with or endorsed by Canonical.

## Features

- **Recent Changes** — sortable table of the latest new and updated snaps
- **Browse by Category** — 20 store sections with in-category search
- **Publisher Pages** — see all snaps from a given publisher
- **Snap Detail** — screenshots, version history with revision tracking, metadata, and external links
- **Search** — full-text search across all snaps
- **RSS Feeds** — per-snap, per-publisher, per-category, or firehose
- **Availability** — available, missing, and unconfirmed counts; grey missing entries with retained history
- **Daily Activity Charts** — ever-tracked snaps and daily new/updated counts, with 7, 30, 90 day, 1 year, 2 year, and all-time views; hover or focus for values
- **No JavaScript** — fully server-rendered HTML and SVG charts (except nav toggle)
- **Mobile Friendly** — responsive layout using Canonical's [Vanilla Framework](https://vanillaframework.io)

## How It Works

A Cloudflare Worker queries the public snap catalogue every 15 minutes via cron, storing snapshots in a D1 database. Changes are detected by comparing each sync against the previous state. A separate daily job syncs snap-to-category mappings.

The same Worker serves all HTML pages, RSS feeds, the sitemap, and the API.

Activity charts use UTC calendar days and count distinct snaps detected in completed syncs, excluding the initial catalogue import from new activity. The “Ever tracked” total is the cumulative number of snaps first seen, including entries no longer in the store. It is separate from the headline “Available tracked snaps (all risks)”. Discovery uses all risks on the latest track for amd64; availability checks cover released tracks and architectures of already-known snaps. These counts are not a complete Store census. Days without a completed sync have unknown activity. Chart windows stop at the available history and refresh on subsequent page loads after syncs, subject to the five-minute page cache.

## Tech Stack

| Component | Technology |
|-----------|------------|
| Runtime | [Cloudflare Workers](https://workers.cloudflare.com) |
| Database | [Cloudflare D1](https://developers.cloudflare.com/d1/) (SQLite) |
| Styling | [Vanilla Framework](https://vanillaframework.io) (SCSS) |
| Testing | [Vitest](https://vitest.dev) with [@cloudflare/vitest-pool-workers](https://developers.cloudflare.com/workers/testing/vitest-integration/) |

## Local Development

### Prerequisites

- Node.js 18+
- A Cloudflare account (free tier works for development)

### Setup

All worker commands run from the `snap-worker/` directory:

```bash
cd snap-worker
npm install
```

### Apply the database schema locally

```bash
cd snap-worker
npx wrangler d1 execute snap-catalogue --local --file=schema.sql
```

### Run the dev server

```bash
cd snap-worker
npm run dev
```

Visit [http://localhost:8787](http://localhost:8787). The local D1 database starts empty — trigger a sync or import data to populate it.

### Other commands

All commands assume you are in the `snap-worker/` directory.

| Command | Description |
|---------|-------------|
| `npm test` | Run tests |
| `npx tsc --noEmit` | Type-check |
| `npm run build:css` | Compile Vanilla Framework SCSS |
| `npm run deploy` | Build CSS and deploy to Cloudflare |

### Importing data

To copy production data for local development (from `snap-worker/`):

```bash
npx wrangler d1 export snap-catalogue --remote --output=snapshot.sql
npx wrangler d1 execute snap-catalogue --local --file=snapshot.sql
rm snapshot.sql
```

## Deployment

The Worker is deployed to Cloudflare via `npm run deploy`. You'll need:

- `CLOUDFLARE_ACCOUNT_ID` set as an environment variable
- `SYNC_SECRET` configured via `wrangler secret put SYNC_SECRET`

Cron triggers (every 15 min for catalogue sync, daily at 03:00 UTC for category sync,
and every five minutes at minutes 2, 7, …, 57 for availability checks) are configured
in `wrangler.jsonc`.

### Upgrading an existing database for availability tracking

Back up the database, then apply the additive migration **before** deploying the
new Worker (commands from `snap-worker/`):

```sh
npx wrangler d1 export snap-catalogue --remote --output=snapshot.sql
npx wrangler d1 migrations apply snap-catalogue --remote
npm run deploy
```

For local development use `--local` instead of `--remote`. A fresh database still
starts with `schema.sql`; applying the migration afterwards is harmless. The
migration adds independent availability tables and a read view. It does not
change snaps, release history, or legacy import formats. Old Worker versions can
be restored without dropping the new tables, although their old headline count
will return.

The first successful catalogue sync marks positive observations and queues
absent records. Until then, old/imported records are explicitly unconfirmed.
Checks process up to 40 due snaps per invocation. Two structured v2 info 404s at
least 15 minutes apart establish “Missing from Store”; timeouts, 429s, 5xx and
malformed responses do not. Returning snaps restore automatically, including
when their version has not changed. Missing snaps are rechecked weekly; known
reachable snaps absent from search daily. No cause of disappearance is inferred.

An authenticated `POST /api/check-availability` with the existing
`Authorization: Bearer <SYNC_SECRET>` header runs one bounded batch when needed.
It never scans the whole catalogue in one request. Inspect progress with:

```sql
SELECT status, COUNT(*) FROM snap_availability GROUP BY status;
SELECT COUNT(*) AS due, MIN(next_check_at) AS oldest_due
FROM snap_availability WHERE next_check_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
SELECT s.package_name, a.* FROM snap_availability a
JOIN snaps s USING (snap_id) WHERE s.package_name = 'oasis-rampart-lords';
```

`/api/stats` retains `totalSnaps` as the lifetime count and adds `availableSnaps`,
`missingSnaps`, `unknownSnaps`, and `lastAvailabilityCheck`. The three status counts
sum to the lifetime count. Pages can lag changes by the existing five-minute
cache. A preview against an unmigrated database reports all records unconfirmed
without writing to it; a detail-page live check can still show a grey header and a short unavailable message
in place of the Store action. This is read-only evidence, not background
confirmation. Listings use grey icons and struck-through names without status
banners or per-record badges. An isolated migrated preview database is needed to demonstrate
persisted counts and confirmed missing cards.

The [investigation and rollout plan](docs/missing-snaps-investigation.md) records
scope, API evidence, limitations, and the validation strategy.

## Pages

| Route | Description |
|-------|-------------|
| `/` | Homepage with recent changes |
| `/new` | New snaps (last 30 days) |
| `/updated` | Updated snaps (last 30 days) |
| `/categories` | Browse by category |
| `/categories/{section}` | Category detail (supports `?q=` filter) |
| `/publishers` | Top publishers |
| `/publisher/{name}` | Publisher detail |
| `/snap/{name}` | Snap detail with screenshots and version history |
| `/search?q=` | Full-text search |
| `/about` | About page |
| `/sitemap.xml` | Dynamic sitemap |

### RSS Feeds

| Feed | Route |
|------|-------|
| All changes | `/rss` |
| New snaps only | `/new/rss` |
| Updated snaps only | `/updated/rss` |
| Per snap | `/snap/{name}/rss` |
| Per publisher | `/publisher/{name}/rss` |
| Per category | `/categories/{section}/rss` |

## License

[MIT](LICENSE)
