# Obsidian Social Network

The federated network of **Obsidian Integrated Systems Inc. (OIS Adaptive)** — `oisadaptive.com`.

One federation, one mission, one future. Members claim a handle, stand in one of the 16 Pillars of Sovereign Strength, post text and video, follow each other, and each pillar is run by its own secretariat — seated by OIS outreach from real members of the network. The five facets (OIS Adaptive, Obsidian Lane Farms, Obsidian Ledger, Obsidian Stratagems, Obsidian Lane Logistics) each keep their own brand and mark under one federated contract. Facets are **not** member profiles: the network holds only member-claimed handles.

This app lives in the `oisadaptive-site` repository under `network/` — the network is the site at `oisadaptive.com`.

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

This build runs fully offline on localhost and is a working app, not a demo. Going live needs:

1. **A host to run the Node server** — any VPS / container host that can run `node dist/server.js` persistently (the app is a long-running server, not static files, because it has to save profiles, posts, follows, and videos).
2. **A persistent disk or managed database for SQLite** — the DB file and `data/uploads/` must survive restarts; on a host with ephemeral disks, move the DB to a persistent volume or a managed SQLite-compatible store.
3. **Video storage + transcoding for production** — uploads today are stored raw (≤25 MB, MP4/WebM/MOV) and served from disk. At real scale that wants object storage, transcoding to adaptive renditions, and a CDN.

## Open decisions

- **Video service / budget** — e.g. Cloudflare Stream is usage-priced per minute stored/delivered and needs a payment method on the account. Which video service (if any) and what budget is undecided.
- **Account model** — currently handle-only, no passwords, by design. Whether to add any stronger identity later (and what kind) is an open decision for Gregory, not something to bolt on silently.
- **The network's address** — decided: it lives on `oisadaptive.com` itself, not a subdomain or a path. The code now lives in the `oisadaptive-site` repository under `network/`; publishing it there (host + deployment) is still a separate step.

## Design

Obsidian black `#0a0a0f`, neon orange `#ff6600`, dome green `#00ff41`, violet `#9b00ff`. Cityscape art is the hero/cover; the OIS emblem is the header mark. The Ledger, Stratagems, and Logistics marks are hand-made concept marks and are badged **CONCEPT MARK** in the UI until real marks are developed.

### Brand images in this copy

The five raster brand images (emblem, emblem-small, cityscape, farms, framework) are embedded as data URIs in `public/index.html` in this copy — the GitHub connector cannot push binary files. The originals are kept in the workspace backup and can be dropped in as real files under `public/assets/`, with the data URIs swapped back to `/assets/` paths. The three concept-mark SVGs are real files under `public/assets/`.
