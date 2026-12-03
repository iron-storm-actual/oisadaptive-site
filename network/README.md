# Obsidian Social Network

The federated network of **Obsidian Integrated Systems Inc. (OIS Adaptive)** — `oisadaptive.com`.

One federation, one mission, one future. Members claim a handle, stand in one of the 16 Pillars of Sovereign Strength, post text and video, follow each other, and each pillar is run by its own secretariat — seated by OIS outreach from real members of the network. The five facets (OIS Adaptive, Obsidian Lane Farms, Obsidian Ledger, Obsidian Stratagems, Obsidian Lane Logistics) each keep their own brand and mark under one federated contract. Facets are **not** member profiles: the network holds only member-claimed handles.

This app lives in the `oisadaptive-site` repository under `network/` — the network is the site at `oisadaptive.com`.

## Cloudflare port — the $0 production version

The version that goes live runs on Cloudflare's free tier, not on a Node server: Pages Functions (`functions/` at the repo root) + D1 + R2, with the frontend at `app/`. It is the same API and the same frontend — `network/` is the local-dev version of the same app (Node + SQLite + local disk). See `DEPLOY-CLOUDFLARE.md` at the repo root for the exact steps (create the D1 database, wire the bindings, deploy). No Stream and no paid services: video plays direct from R2.

## Account model — handle-only, by design

There are no passwords, no phone numbers, and no face scans — ever. A member claims a handle (lowercase letters/numbers/underscore, 3–30 chars) and that handle is their identity. The client stores the claimed handle in `localStorage` and sends it as the `X-Profile-Handle` header; the server rejects writes when the header handle does not exist. Handles claimed on a device can be switched between from the header profile switcher.

## Run locally

From the `network/` directory:

```bash
npm install
npm run build
npm start
```

Then open <http://localhost:3000>.

The SQLite database is created on first run at `data/obsidian-network.db` and seeded with **only the 16 pillars** — it starts empty of members, posts, follows, likes, and comments. Secretariats start empty; no leaders are invented or seeded. Uploaded videos land in `data/uploads/` and are served at `/media/<file>`.

To use a different database (for example a throwaway test database), set `OBSIDIAN_DB`:

```bash
OBSIDIAN_DB=/tmp/test.db npm start
```

`PORT` is also honoured (default 3000).

## Architecture

Zero runtime dependencies — Node built-ins only.

| Piece | Tech |
| --- | --- |
| Server | `src/server.ts` — `node:http`, `node:sqlite` (`DatabaseSync`), `node:fs` |
| Client | `public/index.html` + `public/app.js` + `public/styles.css` — vanilla JS, no build step |
| Data | SQLite file (`data/obsidian-network.db`), tables: `profiles`, `posts`, `likes`, `comments`, `follows`, `pillars`, `secretariats` |
| Build | TypeScript only (`tsc`, strict, `module: nodenext`, `target: ES2022`, `outDir: dist`) — `@types/node` is a dev-only type package; there are zero runtime dependencies |

The server parses `multipart/form-data` by hand (video uploads, MP4/WebM/MOV, max 25 MB), serves `/media/<file>` with HTTP Range support so `<video>` can seek, and serves the static client from `public/`.

### API (all JSON, under `/api`)

- `POST /api/join {handle, displayName, bio?, profession?, pillar?}` — claim a handle
- `GET /api/profiles?q=` — list, newest first; `q` searches name/handle/profession/pillar
- `GET /api/profiles/:handle` — profile + counts + posts; `PATCH /api/profiles/:handle` — own handle only
- `POST /api/posts` — multipart: `kind=text` + `body` (≤500 chars), or `kind=video` + file + optional caption (≤500)
- `GET /api/feed?scope=network|following&viewer=<handle>` — newest first, with like/comment counts and viewer state
- `GET /api/videos?scope=network|following&viewer=<handle>` — video posts only
- `POST /api/posts/:id/like` (toggle), `GET/POST /api/posts/:id/comments` (≤500), `DELETE /api/comments/:id` (own only), `DELETE /api/posts/:id` (own only)
- `POST /api/follow/:handle` (toggle)
- `GET /api/pillars` (all 16, with `member_count` and `secretariat`), `GET /api/pillars/:slug` (directory)
- `POST /api/pillars/:slug/secretariat {handle, action: "seat"|"remove"}` — seats a real member as a pillar head
- `GET /api/stats` — member/post/video counts
- `GET /media/<file>`, `GET /`, static `/assets/*`

### The 16 pillars

1. Security & Defense · 2. Water & Sanitation · 3. Food & Agriculture · 4. Energy · 5. Transportation & Logistics · 6. Medical & Health · 7. Housing & Construction · 8. Manufacturing & Industry · 9. Communications & Information · 10. Technology & AI · 11. Legal & Justice · 12. Finance & Training · 13. Education & Training · 14. Culture, Media & Identity · 15. External Affairs & Diplomacy · 16. OIS Governance

## What it needs to go live

The production version is the Cloudflare port (Pages Functions + D1 + R2) — see `DEPLOY-CLOUDFLARE.md` at the repo root. It needs: (1) the D1 database created (`obsidian-network`) and bound as `DB`; (2) the R2 bucket bound as `MEDIA` (bucket `obsidian-network-media` already exists); (3) the branch merged to Master (Pages auto-deploys). No Node server host is needed for the live version. This Node build remains the local-dev version.

## Open decisions

- **Video** — Cloudflare Stream ($5/month) is DEFERRED — no paying for anything until the product makes money. Video plays direct from R2 (`/media/`), no Stream. Transcoding / adaptive streaming is a later decision, once there is revenue.
- **Account model** — currently handle-only, no passwords, by design. Whether to add any stronger identity later (and what kind) is an open decision for Gregory, not something to bolt on silently.
- **The network's address** — decided: it lives on `oisadaptive.com` itself, not a subdomain or a path. The code now lives in the `oisadaptive-site` repository under `network/`; publishing it there (host + deployment) is still a separate step.

## Design

Obsidian black `#0a0a0f`, neon orange `#ff6600`, dome green `#00ff41`, violet `#9b00ff`. Cityscape art is the hero/cover; the OIS emblem is the header mark. The Ledger, Stratagems, and Logistics marks are hand-made concept marks and are badged **CONCEPT MARK** in the UI until real marks are developed.

### Brand images in this copy

The five raster brand images (emblem, emblem-small, cityscape, farms, framework) are embedded as data URIs in `public/index.html` in this copy — the GitHub connector cannot push binary files. The originals are kept in the workspace backup and can be dropped in as real files under `public/assets/`, with the data URIs swapped back to `/assets/` paths. The three concept-mark SVGs are real files under `public/assets/`.
