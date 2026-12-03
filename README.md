# oisadaptive-site

The Obsidian Network — the social network of the OIS federation — is the site now: `oisadaptive.com`.

- `index.html` — the front door: the network, the federation, the 16 Pillars.
- `app/` — the network app frontend, served at `oisadaptive.com/app/`. A copy of `network/public/` (the two are identical; keep them in sync).
- `functions/` — the network API on Cloudflare's free tier (Pages Functions + D1 + R2). Same API as the Node app, so the frontend works unchanged. No Stream — video plays from R2.
- `wrangler.toml` — Pages + bindings config. `DEPLOY-CLOUDFLARE.md` — the exact steps to create the D1 database, wire the bindings, and deploy ($0).
- `network/` — the network app itself (Node + TypeScript + SQLite), the local-dev version. See `network/README.md` to run it.
- `pillar-10.html` — Pillar 10 (Technology & AI): the AI-installations work the site used to lead with, kept as one back-burner facet.
