# Deploy the Obsidian Network — Cloudflare free tier ($0)

The network runs on Cloudflare's free tier: **Pages** (front door + app
frontend) + **Pages Functions** (the API) + **D1** (the database) + **R2**
(the video storage). No Stream, no paid services, no Node server host.
Video plays direct from R2 at `/media/<file>`.

Free-tier limits (all verified on the account): Workers 100,000 requests/day;
D1 5M rows read, 100K rows written, 5 GB storage; R2 10 GB storage,
1,000,000 Class A ops, 10,000,000 Class B ops/month. The R2 bucket
`obsidian-network-media` already exists (created Dec 2, 2026, $0).

## What is deployed

- `index.html` — the front door (Pages, static).
- `app/` — the network app frontend, served at `oisadaptive.com/app/`.
  A copy of `network/public/` (the two are identical; keep them in sync).
- `functions/api/[[route]].ts` — the API (D1). Same endpoints and JSON
  shapes as the Node app, so the frontend works unchanged.
- `functions/media/[key].ts` — video serving from R2, with HTTP Range
  support so `<video>` can seek.
- `network/` — the Node version of the same app (local dev only; not
  deployed). The Cloudflare port is the production version.

## Steps

### 0. Install the dev tools (once, on your machine)

From the repo root:

```bash
npm install
```

This installs `wrangler`, `typescript`, and `@cloudflare/workers-types`
(dev-only — nothing here runs in production).

### 1. Sign wrangler in to the Cloudflare account

```bash
npx wrangler login
```

Sign in as `Gregoryjermainegordon@gmail.com` (the account that owns
`oisadaptive.com`). If you only use the dashboard, skip this — steps 2–3
have dashboard alternatives.

### 2. Create the D1 database

Option A — wrangler:

```bash
npx wrangler d1 create obsidian-network
```

Copy the `database_id` from the output. You will need it in step 3.

Option B — dashboard: Workers & Pages → **D1** → **Create database** →
name `obsidian-network` → **Create**. The database starts empty; the API
creates the tables and seeds **only the 16 pillars** on its first call
(`functions/api/[[route]].ts`, `ensureInit` — idempotent).

### 3. Wire the bindings to the Pages project

Dashboard (the reliable path for a Git-connected Pages project):
Workers & Pages → **Pages** → **oisadaptive-site** → **Settings** →
**Functions** →

- **D1 database bindings** → **Add binding** → Variable name `DB` →
  select database `obsidian-network` → **Save**.
- **R2 bucket bindings** → **Add binding** → Variable name `MEDIA` →
  select bucket `obsidian-network-media` → **Save**.

Also update the repo so the bindings are declared in code: uncomment the
`[[d1_databases]]` block in `wrangler.toml` and fill in the real
`database_id` from step 2. (The R2 block is already there.)

### 4. Deploy

The Pages project auto-deploys on push to `Master` (production branch
Master, automatic deployments on — verified). So deployment is:

1. Merge the `network-front-door` branch to `Master` — only on Gregory's
   word on the final text. Merging goes **live**.
2. Watch the deploy in the dashboard (Workers & Pages → Pages →
   `oisadaptive-site` → Deployments). The Functions compile as part of
   the deploy; there is no separate build command.

### 5. Verify (after the deploy)

```bash
curl https://oisadaptive.com/api/stats
# expect {"members":0,"posts":0,"videos":0} on first use

curl https://oisadaptive.com/api/pillars | head -c 300
# expect all 16 pillars, each with member_count 0 and secretariat []
```

Then open `https://oisadaptive.com/app/` — claim a handle, post text,
attach a video, and confirm it plays. To check the database directly:

```bash
npx wrangler d1 execute obsidian-network --command "SELECT COUNT(*) AS pillars FROM pillars"
# expect 16, after the first API call
```

## Local dev (before deploying)

```bash
npm run dev
# wrangler pages dev --d1=DB --r2=MEDIA --port=8788 .
```

This serves the whole project on `http://localhost:8788` with a **local**
D1 database and a **local** R2 bucket (nothing touches the real account).
The local D1 starts empty and is seeded with only the 16 pillars on the
first API call. Typecheck the Functions with `npm run typecheck`.

## Notes

- **No Stream.** Video is stored raw in R2 (MP4/WebM/MOV, ≤25 MB) and
  played back direct. Transcoding / adaptive streaming is a later
  decision, once the product makes money.
- **No www record yet.** `www.oisadaptive.com` has no DNS record — a
  separate free fix (add a `www` CNAME → `oisadaptive-site.pages.dev`
  in DNS). It is not needed for the app to work.
- **The Node app is not deployed.** `network/` (Node + SQLite + local
  disk) is the local-dev version of the same app. The live version is
  the Functions port. Keep the two in sync: same API, same frontend.
- **If the API returns 500 "database not configured"**, the D1 binding
  is missing (step 3). If it returns 500 "media storage not configured",
  the R2 binding is missing (step 3).
