# Tippspiel Wedel

A private NFL pick'em pool. Next.js on Vercel, Postgres on Neon.

## Commands

There is no local database. Every command talks to the Neon database in `DATABASE_URL`, so
**anything you run touches live data**.

```bash
export DATABASE_URL="postgresql://...-pooler...neon.tech/neondb?sslmode=require"
```

| Command | What it does |
|---|---|
| `npm run dev` | Development server on `localhost:3000`. |
| `npm run build` | Production build. |
| `npm test` | Unit tests. No database. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run status` | Row counts, last sync, current week. Read-only. |
| `npm run check:espn` | Checks the upstream feed end to end. Read-only. |
| `npm run sync` | Refreshes the current season's schedule, scores and lines. |
| `npm run sync -- 2025` | Same, for a specific season. |
| `npm run invite -- "label" 10` | Prints a new invite key with 10 uses. |
| `npm run reset-password -- "name"` | Sets a temporary password and signs the member out; they choose their own on next login. |
| `npm run db:migrate` | Applies pending migrations. |
| `npm run db:generate` | Generates a migration after changing `lib/db/schema.ts`. |
| `npm run seed:teams` | 32 teams and their logos. |
| `npm run backfill` | Replays the completed 2025 season and verifies scoring. Needs `npm run sync -- 2025` first. |
| `npm run seed:demo -- 2025` | Fills a season with eight demo members and their picks. |
| `npm run seed:demo -- --clear` | Removes every demo member again. |
| `npm run share:preview -- demo` | Draws the weekly share image to `/tmp` from a fixture. No database. |
| `npm run share:preview -- 2025 5` | Same, from real data for one week. |

### First install

```bash
npm install
npm run db:migrate
npm run seed:teams
npm run sync
npm run invite -- "the group" 10
```

### Deploying

```bash
git push
```

Vercel rebuilds on every push to the default branch. Re-run `npm run db:migrate` only when a
change adds a migration.

Environment variables: `DATABASE_URL` (the pooled Neon string), `ADMIN_USERNAMES`,
`CRON_SECRET`. Optional: `APP_URL` for a custom domain, `NTFY_SERVER` to self-host ntfy,
`NFL_SEASON` to pin a season, `DISPLAY_TZ` to change the displayed time zone.
