// Obsidian Social Network — API, Cloudflare Pages Functions port.
// Runs on Cloudflare's free tier: Pages Functions + D1 + R2. $0 — no Stream,
// no paid services. Video plays from R2 (bucket obsidian-network-media).
//
// This is a faithful port of network/src/server.ts (Node + node:sqlite +
// local-disk uploads). Same schema, same endpoints, same JSON shapes, so the
// existing frontend (app/) works unchanged. The differences are the runtime
// ones, and one performance adaptation:
//   - node:http  -> a fetch handler (Pages Functions onRequest)
//   - node:sqlite -> D1 (same SQLite schema; D1 is SQLite)
//   - local-disk uploads -> R2 (bucket MEDIA; media served at /media/<file>)
//   - multipart parsing -> the runtime's native request.formData()
//   - N+1 queries are batched: D1 is a remote database, so per-post and
//     per-profile lookups are fetched in a few grouped queries instead of
//     one query per row (the JSON the client sees is identical).
// Auth is handle-only by design: the client sends the claimed handle in
// X-Profile-Handle. There are no passwords, no phone numbers, no face scans.
import type { D1Database, D1PreparedStatement, EventContext, R2Bucket } from '@cloudflare/workers-types';
import { AccessToken, RoomServiceClient, TrackType } from 'livekit-server-sdk';

export interface Env {
  DB?: D1Database;
  MEDIA?: R2Bucket;
  // Council Chamber (LiveKit). Set as Pages secrets / env vars — NEVER in the repo.
  // LIVEKIT_URL is the server URL (wss://<project>.livekit.cloud once the Cloud
  // project exists; ws://localhost:7880 against a local livekit-server --dev).
  LIVEKIT_URL?: string;
  LIVEKIT_API_KEY?: string;
  LIVEKIT_API_SECRET?: string;
}

const HANDLE_RE = /^[a-z0-9_]{3,30}$/;
const MAX_BODY = 500;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

// ---------------------------------------------------------------- schema
// The schema as individual statements (D1's exec() is unreliable for a
// multi-statement string, so the statements are run via db.batch()).
const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS profiles (
    handle TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    profession TEXT NOT NULL DEFAULT '',
    pillar TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author_handle TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('text','video')),
    body TEXT NOT NULL DEFAULT '',
    media_path TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS likes (
    post_id INTEGER NOT NULL,
    handle TEXT NOT NULL,
    PRIMARY KEY (post_id, handle)
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL,
    author_handle TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS follows (
    follower TEXT NOT NULL,
    following TEXT NOT NULL,
    PRIMARY KEY (follower, following)
  )`,
  `CREATE TABLE IF NOT EXISTS pillars (
    number INTEGER NOT NULL,
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    blurb TEXT NOT NULL,
    focus_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS secretariats (
    pillar_slug TEXT NOT NULL,
    handle TEXT NOT NULL,
    PRIMARY KEY (pillar_slug, handle)
  )`,
  // Council Chamber (Phase 2, Milestone 1). One room: 'council-chamber'.
  // Roles are explicit and stored — the first member to claim the empty chair
  // seats it; the chair then grants panelist / speaker (floor) roles.
  // Audience is the default: no stored row means audience.
  `CREATE TABLE IF NOT EXISTS chamber_roles (
    room TEXT NOT NULL,
    handle TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('chair','speaker','panelist','audience')),
    granted_by TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (room, handle)
  )`,
  // Written questions from the audience to the council (Milestone 1: stored
  // and listed; answering them on the floor is the chair's job, Milestone 2
  // may surface them on the broadcast).
  `CREATE TABLE IF NOT EXISTS chamber_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room TEXT NOT NULL,
    author_handle TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_posts_author ON posts(author_handle)',
  'CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id)',
  'CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower)',
];

type PillarSeed = [number, string, string, string[], string];
const PILLARS: PillarSeed[] = [
  [1, 'security-defense', 'Security & Defense', ['Physical Security', 'Cybersecurity', 'Intelligence', 'Emergency Response', 'Perimeter Protection'], 'The people who keep the federation and its ground safe — on the street, on the wire, and at the gate.'],
  [2, 'water-sanitation', 'Water & Sanitation', ['Drinking Water', 'Water Treatment', 'Sewage', 'Waste Management', 'Public Health'], "Clean water in, waste handled, nobody's health left to somebody else's pipes."],
  [3, 'food-agriculture', 'Food & Agriculture', ['Farming', 'Livestock', 'Fisheries', 'Food Processing', 'Food Distribution'], 'From the soil to the table — growing, raising, processing, and moving the food the federation eats.'],
  [4, 'energy', 'Energy', ['Electricity', 'Fuel', 'Renewable Energy', 'Backup Power', 'Grid Infrastructure'], 'Power that stays on because we run it — generation, storage, and the grid itself.'],
  [5, 'transportation-logistics', 'Transportation & Logistics', ['Roads & Highways', 'Trucking', 'Warehousing', 'Shipping', 'Supply Chains'], 'The roads, trucks, warehouses, and supply chains that move everything the federation makes.'],
  [6, 'medical-health', 'Medical & Health', ['Clinics', 'Hospitals', 'Pharmacy', 'Mental Health', 'Elder Care'], "Clinics, hospitals, and care — healing our own people with our own hands."],
  [7, 'housing-construction', 'Housing & Construction', ['Residential Housing', 'Commercial Buildings', 'Land Development', 'Building Trades'], "Homes and buildings raised by the federation's own trades, on the federation's own land."],
  [8, 'manufacturing-industry', 'Manufacturing & Industry', ['Machinery', 'Tools', 'Electronics', 'Industrial Production'], 'The machines, tools, and production lines — raw material to finished product, under our control.'],
  [9, 'communications-information', 'Communications & Information', ['Internet', 'Telecom', 'Media', 'Broadcasting', 'Information Systems'], 'The wires, airwaves, and platforms the federation speaks through — including this network.'],
  [10, 'technology-ai', 'Technology & AI', ['Software', 'Data Infrastructure', 'Automation', 'AI Systems'], 'Software, data, and sovereign AI — the systems the rest of the federation runs on.'],
  [11, 'legal-justice', 'Legal & Justice', ['Courts', 'Contracts', 'Compliance', 'Civil Rights', 'Arbitration'], "The lawyers and advocates who write the federation's contracts and defend its people's rights."],
  [12, 'finance-training', 'Finance', ['Banking', 'Insurance', 'Investment', 'Lending', 'Venture Funding'], 'Banking, lending, and capital that circulate inside the federation instead of draining out of it.'],
  [13, 'education-training', 'Education & Training', ['Schools', 'Universities', 'Apprenticeships', 'Workforce Development'], 'Schools and apprenticeships that train the next generation to run every other pillar.'],
  [14, 'culture-media-identity', 'Culture, Media & Identity', ['History', 'Arts', 'Shared Narratives', 'Community', 'Institutions'], 'Our history, our arts, our story told by us — the culture that holds the federation together.'],
  [15, 'external-affairs-diplomacy', 'External Affairs & Diplomacy', ['Trade', 'Partnerships', 'Government Relations', 'International Relationships'], 'Trade and partnerships with the outside world — negotiated from strength, on our terms.'],
  [16, 'governance', 'OIS Governance', ['Standards', 'Policies', 'Audits', 'Strategic Planning', 'Federation Management', 'Leadership Development', 'Compliance & Ethics'], 'The center of the framework: standards, audits, and the federation contract that binds every pillar and facet together.'],
];

// Create the schema and seed the 16 pillars once per isolate. Idempotent:
// CREATE TABLE IF NOT EXISTS + INSERT OR IGNORE, so a warm isolate or a
// second concurrent first request is safe. The database starts EMPTY of
// members, posts, follows, likes, and comments — only the pillars are seeded.
let initPromise: Promise<void> | null = null;
function ensureInit(db: D1Database): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
      const stmts: D1PreparedStatement[] = PILLARS.map(([n, slug, name, focus, blurb]) =>
        db.prepare('INSERT OR IGNORE INTO pillars (number, slug, name, blurb, focus_json) VALUES (?, ?, ?, ?, ?)').bind(n, slug, name, blurb, JSON.stringify(focus)));
      await db.batch(stmts);
      // Pillar 12 was seeded as "Finance & Training"; the Framework names it
      // "Finance" (pillar 13 is the training pillar). Rename any existing row.
      await db.prepare(`UPDATE pillars SET name = 'Finance' WHERE number = 12 AND name = 'Finance & Training'`).run();
    })().catch((e: unknown) => {
      // A failed init must not stay cached — let the next request retry.
      initPromise = null;
      throw e;
    });
  }
  return initPromise;
}

// ---------------------------------------------------------------- D1 helpers
type Param = string | number | null;
function stmt(db: D1Database, sql: string, params: Param[]): D1PreparedStatement {
  const p = db.prepare(sql);
  return params.length ? p.bind(...params) : p;
}
async function q<T>(db: D1Database, sql: string, ...params: Param[]): Promise<T | null> {
  return (await stmt(db, sql, params).first<T>()) ?? null;
}
async function qAll<T>(db: D1Database, sql: string, ...params: Param[]): Promise<T[]> {
  return (await stmt(db, sql, params).all<T>()).results ?? [];
}
async function run(db: D1Database, sql: string, ...params: Param[]): Promise<{ lastRowId: number; changes: number }> {
  const r = await stmt(db, sql, params).run();
  return { lastRowId: Number(r.meta.last_row_id ?? 0), changes: Number(r.meta.changes ?? 0) };
}
// Build an IN (?, ?, ...) list for a grouped lookup. Empty input -> no query.
function inList(values: string[]): { sql: string; params: Param[] } {
  return { sql: values.map(() => '?').join(', '), params: [...values] };
}

// ---------------------------------------------------------------- helpers
const now = () => new Date().toISOString();
const asStr = (v: unknown): string => (typeof v === 'string' ? v : '');

type PillarRow = { number: number; slug: string; name: string; blurb: string; focus_json: string };
type ProfileRow = { handle: string; display_name: string; bio: string; profession: string; pillar: string; created_at: string };
type PostRow = { id: number; author_handle: string; kind: string; body: string; media_path: string | null; created_at: string };
type SecretariatRow = { handle: string; display_name: string; profession: string };

async function authHandle(db: D1Database, req: Request): Promise<string | null> {
  const handle = req.headers.get('x-profile-handle');
  if (!handle || !HANDLE_RE.test(handle)) return null;
  const row = await q<{ handle: string }>(db, 'SELECT handle FROM profiles WHERE handle = ?', handle);
  return row ? row.handle : null;
}
async function profileExists(db: D1Database, handle: string): Promise<boolean> {
  return (await q(db, 'SELECT 1 AS one FROM profiles WHERE handle = ?', handle)) !== null;
}
async function pillarExists(db: D1Database, slug: string): Promise<boolean> {
  return (await q(db, 'SELECT 1 AS one FROM pillars WHERE slug = ?', slug)) !== null;
}
async function pillarRow(db: D1Database, slug: string): Promise<PillarRow | null> {
  return q<PillarRow>(db, 'SELECT number, slug, name, blurb, focus_json FROM pillars WHERE slug = ?', slug);
}
async function secretariatFor(db: D1Database, slug: string): Promise<SecretariatRow[]> {
  return qAll<SecretariatRow>(db, `
    SELECT p.handle, p.display_name, p.profession
    FROM secretariats s JOIN profiles p ON p.handle = s.handle
    WHERE s.pillar_slug = ? ORDER BY p.display_name`, slug);
}
async function memberCount(db: D1Database, slug: string): Promise<number> {
  const r = await q<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM profiles WHERE pillar = ?', slug);
  return r?.c ?? 0;
}
async function pillarJson(db: D1Database, row: PillarRow) {
  return {
    number: row.number, slug: row.slug, name: row.name, blurb: row.blurb,
    focus: JSON.parse(row.focus_json) as string[],
    member_count: await memberCount(db, row.slug),
    secretariat: await secretariatFor(db, row.slug),
  };
}
// All 16 pillars with counts + secretariats, in 3 queries (not 2 per pillar).
async function allPillarsJson(db: D1Database) {
  const rows = await qAll<PillarRow>(db, 'SELECT number, slug, name, blurb, focus_json FROM pillars ORDER BY number ASC');
  const counts = new Map<string, number>();
  for (const r of await qAll<{ pillar: string; c: number }>(db, 'SELECT pillar, COUNT(*) AS c FROM profiles GROUP BY pillar')) counts.set(r.pillar, r.c);
  const seats = new Map<string, SecretariatRow[]>();
  for (const s of await qAll<{ pillar_slug: string; handle: string; display_name: string; profession: string }>(db, `
    SELECT s.pillar_slug, p.handle, p.display_name, p.profession
    FROM secretariats s JOIN profiles p ON p.handle = s.handle ORDER BY p.display_name`)) {
    const list = seats.get(s.pillar_slug) ?? [];
    list.push({ handle: s.handle, display_name: s.display_name, profession: s.profession });
    seats.set(s.pillar_slug, list);
  }
  return rows.map((row) => ({
    number: row.number, slug: row.slug, name: row.name, blurb: row.blurb,
    focus: JSON.parse(row.focus_json) as string[],
    member_count: counts.get(row.slug) ?? 0,
    secretariat: seats.get(row.slug) ?? [],
  }));
}
async function profileCounts(db: D1Database, handle: string) {
  const r = await q<{ posts: number; followers: number; following: number }>(db, `
    SELECT
      (SELECT COUNT(*) FROM posts WHERE author_handle = ?) AS posts,
      (SELECT COUNT(*) FROM follows WHERE following = ?) AS followers,
      (SELECT COUNT(*) FROM follows WHERE follower = ?) AS following`, handle, handle, handle);
  return { posts: r?.posts ?? 0, followers: r?.followers ?? 0, following: r?.following ?? 0 };
}
async function profileJson(db: D1Database, handle: string) {
  const p = await q<ProfileRow>(db, 'SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles WHERE handle = ?', handle);
  if (!p) return null;
  return { ...p, counts: await profileCounts(db, handle) };
}
// Profiles (a list) with counts, in 4 queries — not 4 per profile.
async function enrichProfiles(db: D1Database, rows: ProfileRow[]) {
  if (!rows.length) return [];
  const handles = rows.map((r) => r.handle);
  const { sql, params } = inList(handles);
  const postCounts = new Map<string, number>();
  for (const r of await qAll<{ author_handle: string; c: number }>(db, `SELECT author_handle, COUNT(*) AS c FROM posts WHERE author_handle IN (${sql}) GROUP BY author_handle`, ...params)) postCounts.set(r.author_handle, r.c);
  const followerCounts = new Map<string, number>();
  for (const r of await qAll<{ following: string; c: number }>(db, `SELECT following, COUNT(*) AS c FROM follows WHERE following IN (${sql}) GROUP BY following`, ...params)) followerCounts.set(r.following, r.c);
  const followingCounts = new Map<string, number>();
  for (const r of await qAll<{ follower: string; c: number }>(db, `SELECT follower, COUNT(*) AS c FROM follows WHERE follower IN (${sql}) GROUP BY follower`, ...params)) followingCounts.set(r.follower, r.c);
  return rows.map((p) => ({
    ...p,
    counts: { posts: postCounts.get(p.handle) ?? 0, followers: followerCounts.get(p.handle) ?? 0, following: followingCounts.get(p.handle) ?? 0 },
  }));
}
type EnrichedPost = ReturnType<typeof postShape>;
function postShape(row: PostRow, author: { display_name: string; profession: string; pillar: string } | undefined, likeCount: number, commentCount: number, liked: boolean, followingAuthor: boolean) {
  return {
    id: row.id, author_handle: row.author_handle,
    author_display_name: author?.display_name ?? row.author_handle,
    author_profession: author?.profession ?? '', author_pillar: author?.pillar ?? '',
    kind: row.kind, body: row.body, media_path: row.media_path, created_at: row.created_at,
    like_count: likeCount, comment_count: commentCount,
    liked_by_viewer: liked, following_author: followingAuthor,
  };
}
// One post with its author + counts (single-post views only).
async function postJson(db: D1Database, row: PostRow, viewer: string | null) {
  const author = await q<{ display_name: string; profession: string; pillar: string }>(db, 'SELECT display_name, profession, pillar FROM profiles WHERE handle = ?', row.author_handle);
  const likeCount = (await q<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM likes WHERE post_id = ?', row.id))?.c ?? 0;
  const commentCount = (await q<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM comments WHERE post_id = ?', row.id))?.c ?? 0;
  const liked = viewer ? (await q(db, 'SELECT 1 AS one FROM likes WHERE post_id = ? AND handle = ?', row.id, viewer)) !== null : false;
  const followingAuthor = viewer ? (await q(db, 'SELECT 1 AS one FROM follows WHERE follower = ? AND following = ?', viewer, row.author_handle)) !== null : false;
  return postShape(row, author ?? undefined, likeCount, commentCount, liked, followingAuthor);
}
// A list of posts with authors + counts + viewer state, in ~6 queries.
async function enrichPosts(db: D1Database, rows: PostRow[], viewer: string | null): Promise<EnrichedPost[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const handles = [...new Set(rows.map((r) => r.author_handle))];
  const idList = inList(ids.map(String));
  const handleList = inList(handles);
  const authors = new Map<string, { display_name: string; profession: string; pillar: string }>();
  for (const a of await qAll<{ handle: string; display_name: string; profession: string; pillar: string }>(db, `SELECT handle, display_name, profession, pillar FROM profiles WHERE handle IN (${handleList.sql})`, ...handleList.params)) {
    authors.set(a.handle, { display_name: a.display_name, profession: a.profession, pillar: a.pillar });
  }
  const likeCounts = new Map<number, number>();
  for (const r of await qAll<{ post_id: number; c: number }>(db, `SELECT post_id, COUNT(*) AS c FROM likes WHERE post_id IN (${idList.sql}) GROUP BY post_id`, ...idList.params)) likeCounts.set(r.post_id, r.c);
  const commentCounts = new Map<number, number>();
  for (const r of await qAll<{ post_id: number; c: number }>(db, `SELECT post_id, COUNT(*) AS c FROM comments WHERE post_id IN (${idList.sql}) GROUP BY post_id`, ...idList.params)) commentCounts.set(r.post_id, r.c);
  const likedSet = new Set<number>();
  const followingSet = new Set<string>();
  if (viewer) {
    for (const r of await qAll<{ post_id: number }>(db, `SELECT post_id FROM likes WHERE handle = ? AND post_id IN (${idList.sql})`, viewer, ...idList.params)) likedSet.add(r.post_id);
    for (const r of await qAll<{ following: string }>(db, 'SELECT following FROM follows WHERE follower = ?', viewer)) followingSet.add(r.following);
  }
  return rows.map((row) => postShape(
    row, authors.get(row.author_handle),
    likeCounts.get(row.id) ?? 0, commentCounts.get(row.id) ?? 0,
    likedSet.has(row.id), followingSet.has(row.author_handle),
  ));
}
async function listPosts(db: D1Database, whereSql: string, params: Param[], viewer: string | null) {
  const rows = await qAll<PostRow>(db, `SELECT id, author_handle, kind, body, media_path, created_at FROM posts ${whereSql} ORDER BY created_at DESC, id DESC LIMIT 100`, ...params);
  return enrichPosts(db, rows, viewer);
}

// ---------------------------------------------------------------- responses
function json(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}
function err(status: number, message: string): Response {
  return json(status, { error: message });
}
async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text) return {};
  try { return JSON.parse(text) as Record<string, unknown>; }
  catch { throw new Error('invalid JSON'); }
}

// ---------------------------------------------------------------- chamber (Phase 2, Milestone 1)
// One chamber to start: room name 'council-chamber'. The Diaspora Council
// (TENTATIVE name) convenes the 16 pillar secretariats there; the room is
// the Hollywood Squares grid — 3x3, centre square = whoever holds the floor.
const CHAMBER_ROOM = 'council-chamber';
const CHAMBER_ROLES = new Set(['chair', 'speaker', 'panelist', 'audience']);
type ChamberRole = 'chair' | 'speaker' | 'panelist' | 'audience';
// LiveKit video grants per role. Audience MUST have canPublish: false set
// explicitly — omitting it still allows publishing.
const ROLE_GRANTS: Record<ChamberRole, { canPublish: boolean; canPublishData: boolean }> = {
  chair: { canPublish: true, canPublishData: true },
  speaker: { canPublish: true, canPublishData: true },
  panelist: { canPublish: true, canPublishData: true },
  audience: { canPublish: false, canPublishData: false },
};
// Opaque, deterministic LiveKit identity for a handle in the chamber:
// SHA-256(handle:room) hex. No PII in the token; the same handle rejoining
// keeps the same identity, so the room sees one participant, not a new one.
async function chamberIdentity(handle: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${handle}:${CHAMBER_ROOM}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function chamberChair(db: D1Database): Promise<string | null> {
  const row = await q<{ handle: string }>(db, "SELECT handle FROM chamber_roles WHERE room = ? AND role = 'chair'", CHAMBER_ROOM);
  return row?.handle ?? null;
}
async function chamberRoles(db: D1Database) {
  const rows = await qAll<{ handle: string; display_name: string; role: string }>(db, `
    SELECT r.handle, p.display_name, r.role FROM chamber_roles r
    JOIN profiles p ON p.handle = r.handle WHERE r.room = ? ORDER BY r.role, p.display_name`, CHAMBER_ROOM);
  return rows.map((r) => ({ handle: r.handle, display_name: r.display_name, role: r.role }));
}
// Role resolution — explicit and simple by design:
// - the seated chair stays chair;
// - if the chair is empty and the requester asks for it, they claim it
//   (first member in is the chair; the chair is seated, never invented);
// - a stored panelist/speaker role (granted by the chair) is honoured;
// - anything else joins as audience. Asking for 'speaker' or 'panelist'
//   without a chair grant does NOT promote you — the chair grants those.
async function resolveChamberRole(db: D1Database, handle: string, requested?: string): Promise<ChamberRole> {
  const stored = await q<{ role: string }>(db, 'SELECT role FROM chamber_roles WHERE room = ? AND handle = ?', CHAMBER_ROOM, handle);
  if (stored?.role === 'chair') return 'chair';
  if (!stored && requested === 'chair' && !(await chamberChair(db))) {
    await run(db, "INSERT INTO chamber_roles (room, handle, role, granted_by, updated_at) VALUES (?, ?, 'chair', ?, ?)", CHAMBER_ROOM, handle, handle, now());
    return 'chair';
  }
  if (stored && CHAMBER_ROLES.has(stored.role)) return stored.role as ChamberRole;
  return 'audience';
}
function livekitHttpUrl(wsUrl: string): string {
  return wsUrl.replace(/^ws/, 'http');
}

// ---------------------------------------------------------------- handler
export async function onRequest(context: EventContext<Env, string, Record<string, unknown>>): Promise<Response> {
  const { request, env, params } = context;
  try {
    const db = env.DB;
    if (!db) return err(500, 'database not configured — create the D1 database and bind it as DB (see DEPLOY-CLOUDFLARE.md)');
    await ensureInit(db);
    const url = new URL(request.url);
    const segments = (params.route as string[] | undefined) ?? [];
    // Path relative to /api (this file is functions/api/[[route]].ts).
    const path = '/' + segments.join('/');
    const method = request.method;

    if (path === '/stats' && method === 'GET') {
      const members = (await q<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM profiles'))?.c ?? 0;
      const posts = (await q<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM posts'))?.c ?? 0;
      const videos = (await q<{ c: number }>(db, "SELECT COUNT(*) AS c FROM posts WHERE kind='video'"))?.c ?? 0;
      return json(200, { members, posts, videos });
    }

    if (path === '/join' && method === 'POST') {
      const body = await readJson(request);
      const handle = asStr(body.handle).trim().toLowerCase();
      const displayName = asStr(body.displayName).trim();
      const bio = asStr(body.bio ?? '').trim();
      const profession = asStr(body.profession ?? '').trim();
      const pillar = asStr(body.pillar ?? '').trim();
      if (!HANDLE_RE.test(handle)) return err(400, 'handle must be 3–30 lowercase letters, numbers, or underscores');
      if (!displayName || displayName.length > 80) return err(400, 'display name is required (max 80 chars)');
      if (bio.length > 500) return err(400, 'bio max 500 chars');
      if (profession.length > 120) return err(400, 'profession max 120 chars');
      if (pillar && !(await pillarExists(db, pillar))) return err(400, 'unknown pillar');
      if (await profileExists(db, handle)) return err(409, 'handle already claimed');
      await run(db, 'INSERT INTO profiles (handle, display_name, bio, profession, pillar, created_at) VALUES (?, ?, ?, ?, ?, ?)', handle, displayName, bio, profession, pillar, now());
      return json(201, await profileJson(db, handle));
    }

    if (path === '/profiles' && method === 'GET') {
      const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const rows = query
        ? await qAll<ProfileRow>(db, `SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles
            WHERE lower(handle) LIKE ? OR lower(display_name) LIKE ? OR lower(profession) LIKE ? OR lower(pillar) LIKE ?
            ORDER BY created_at DESC, handle ASC LIMIT 200`, `%${query}%`, `%${query}%`, `%${query}%`, `%${query}%`)
        : await qAll<ProfileRow>(db, 'SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles ORDER BY created_at DESC, handle ASC LIMIT 200');
      return json(200, { profiles: await enrichProfiles(db, rows) });
    }

    const profileMatch = /^\/profiles\/([^/]+)$/.exec(path);
    if (profileMatch) {
      const handle = profileMatch[1].toLowerCase();
      if (method === 'GET') {
        const p = await profileJson(db, handle);
        if (!p) return err(404, 'profile not found');
        const posts = await listPosts(db, 'WHERE author_handle = ?', [handle], url.searchParams.get('viewer') || null);
        return json(200, { ...p, posts });
      }
      if (method === 'PATCH') {
        const me = await authHandle(db, request);
        if (!me) return err(401, 'missing or unknown X-Profile-Handle');
        if (me !== handle) return err(403, 'you can only edit your own profile');
        const body = await readJson(request);
        const cur = await profileJson(db, handle);
        if (!cur) return err(404, 'profile not found');
        const displayName = body.displayName !== undefined ? asStr(body.displayName).trim() : cur.display_name;
        const bio = body.bio !== undefined ? asStr(body.bio).trim() : cur.bio;
        const profession = body.profession !== undefined ? asStr(body.profession).trim() : cur.profession;
        const pillar = body.pillar !== undefined ? asStr(body.pillar).trim() : cur.pillar;
        if (!displayName || displayName.length > 80) return err(400, 'display name required (max 80 chars)');
        if (bio.length > 500 || profession.length > 120) return err(400, 'bio max 500, profession max 120');
        if (pillar && !(await pillarExists(db, pillar))) return err(400, 'unknown pillar');
        await run(db, 'UPDATE profiles SET display_name = ?, bio = ?, profession = ?, pillar = ? WHERE handle = ?', displayName, bio, profession, pillar, handle);
        return json(200, await profileJson(db, handle));
      }
    }

    if (path === '/posts' && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      const ct = request.headers.get('content-type') ?? '';
      if (!ct.includes('multipart/form-data')) return err(400, 'expected multipart/form-data');
      const len = Number(request.headers.get('content-length') ?? 0);
      if (len > MAX_VIDEO_BYTES + 1024 * 1024) return err(413, 'body too large');
      const fd = await request.formData();
      const kind = asStr(fd.get('kind')).trim();
      const body = (asStr(fd.get('body')) || asStr(fd.get('caption'))).trim();
      if (body.length > MAX_BODY) return err(400, 'text max 500 chars');
      if (kind === 'text') {
        if (!body) return err(400, 'text post needs a body');
        const info = await run(db, "INSERT INTO posts (author_handle, kind, body, media_path, created_at) VALUES (?, 'text', ?, NULL, ?)", me, body, now());
        const row = await q<PostRow>(db, 'SELECT id, author_handle, kind, body, media_path, created_at FROM posts WHERE id = ?', info.lastRowId);
        return json(201, row ? await postJson(db, row, me) : null);
      }
      if (kind === 'video') {
        if (!env.MEDIA) return err(500, 'media storage not configured — bind the R2 bucket as MEDIA (see DEPLOY-CLOUDFLARE.md)');
        let file: File | null = null;
        for (const v of fd.values()) {
          if (v instanceof File) { file = v; break; }
        }
        if (!file || file.size === 0) return err(400, 'video post needs a file');
        if (file.size > MAX_VIDEO_BYTES) return err(413, 'video max 25MB');
        const dot = file.name.lastIndexOf('.');
        const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
        if (!VIDEO_EXTS.has(ext)) return err(400, 'video must be MP4, WebM, or MOV');
        const stored = `${crypto.randomUUID()}${ext}`;
        await env.MEDIA.put(stored, await file.arrayBuffer(), { httpMetadata: { contentType: MIME[ext] ?? 'application/octet-stream' } });
        const info = await run(db, "INSERT INTO posts (author_handle, kind, body, media_path, created_at) VALUES (?, 'video', ?, ?, ?)", me, body, `/media/${stored}`, now());
        const row = await q<PostRow>(db, 'SELECT id, author_handle, kind, body, media_path, created_at FROM posts WHERE id = ?', info.lastRowId);
        return json(201, row ? await postJson(db, row, me) : null);
      }
      return err(400, "kind must be 'text' or 'video'");
    }

    if (path === '/feed' && method === 'GET') {
      const viewer = url.searchParams.get('viewer') || null;
      const scope = url.searchParams.get('scope') ?? 'network';
      if (scope === 'following') {
        if (!viewer || !(await profileExists(db, viewer))) return json(200, { posts: [] });
        return json(200, { posts: await listPosts(db, 'WHERE author_handle IN (SELECT following FROM follows WHERE follower = ?) OR author_handle = ?', [viewer, viewer], viewer) });
      }
      return json(200, { posts: await listPosts(db, '', [], viewer) });
    }

    if (path === '/videos' && method === 'GET') {
      const viewer = url.searchParams.get('viewer') || null;
      const scope = url.searchParams.get('scope') ?? 'network';
      if (scope === 'following') {
        if (!viewer || !(await profileExists(db, viewer))) return json(200, { posts: [] });
        return json(200, { posts: await listPosts(db, "WHERE kind='video' AND (author_handle IN (SELECT following FROM follows WHERE follower = ?) OR author_handle = ?)", [viewer, viewer], viewer) });
      }
      return json(200, { posts: await listPosts(db, "WHERE kind='video'", [], viewer) });
    }

    const likeMatch = /^\/posts\/(\d+)\/like$/.exec(path);
    if (likeMatch && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      const id = Number(likeMatch[1]);
      const post = await q(db, 'SELECT id FROM posts WHERE id = ?', id);
      if (!post) return err(404, 'post not found');
      const existing = await q(db, 'SELECT 1 AS one FROM likes WHERE post_id = ? AND handle = ?', id, me);
      if (existing) await run(db, 'DELETE FROM likes WHERE post_id = ? AND handle = ?', id, me);
      else await run(db, 'INSERT INTO likes (post_id, handle) VALUES (?, ?)', id, me);
      const count = (await q<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM likes WHERE post_id = ?', id))?.c ?? 0;
      return json(200, { post_id: id, liked: !existing, like_count: count });
    }

    const commentsMatch = /^\/posts\/(\d+)\/comments$/.exec(path);
    if (commentsMatch) {
      const id = Number(commentsMatch[1]);
      if (method === 'GET') {
        const post = await q(db, 'SELECT id FROM posts WHERE id = ?', id);
        if (!post) return err(404, 'post not found');
        const rows = await qAll<{ id: number; post_id: number; author_handle: string; body: string; created_at: string }>(db, 'SELECT id, post_id, author_handle, body, created_at FROM comments WHERE post_id = ? ORDER BY created_at ASC, id ASC', id);
        const handles = [...new Set(rows.map((r) => r.author_handle))];
        const names = new Map<string, string>();
        if (handles.length) {
          const { sql, params } = inList(handles);
          for (const a of await qAll<{ handle: string; display_name: string }>(db, `SELECT handle, display_name FROM profiles WHERE handle IN (${sql})`, ...params)) names.set(a.handle, a.display_name);
        }
        return json(200, { comments: rows.map((c) => ({ ...c, author_display_name: names.get(c.author_handle) ?? c.author_handle })) });
      }
      if (method === 'POST') {
        const me = await authHandle(db, request);
        if (!me) return err(401, 'missing or unknown X-Profile-Handle');
        const post = await q(db, 'SELECT id FROM posts WHERE id = ?', id);
        if (!post) return err(404, 'post not found');
        const bodyJson = await readJson(request);
        const body = asStr(bodyJson.body).trim();
        if (!body || body.length > MAX_BODY) return err(400, 'comment required, max 500 chars');
        const info = await run(db, 'INSERT INTO comments (post_id, author_handle, body, created_at) VALUES (?, ?, ?, ?)', id, me, body, now());
        return json(201, { id: info.lastRowId, post_id: id, author_handle: me, body, created_at: now() });
      }
    }

    const delCommentMatch = /^\/comments\/(\d+)$/.exec(path);
    if (delCommentMatch && method === 'DELETE') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      const c = await q<{ id: number; author_handle: string }>(db, 'SELECT id, author_handle FROM comments WHERE id = ?', Number(delCommentMatch[1]));
      if (!c) return err(404, 'comment not found');
      if (c.author_handle !== me) return err(403, 'you can only delete your own comments');
      await run(db, 'DELETE FROM comments WHERE id = ?', c.id);
      return json(200, { deleted: true });
    }

    const delPostMatch = /^\/posts\/(\d+)$/.exec(path);
    if (delPostMatch && method === 'DELETE') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      const p = await q<{ id: number; author_handle: string; media_path: string | null }>(db, 'SELECT id, author_handle, media_path FROM posts WHERE id = ?', Number(delPostMatch[1]));
      if (!p) return err(404, 'post not found');
      if (p.author_handle !== me) return err(403, 'you can only delete your own posts');
      await run(db, 'DELETE FROM likes WHERE post_id = ?', p.id);
      await run(db, 'DELETE FROM comments WHERE post_id = ?', p.id);
      await run(db, 'DELETE FROM posts WHERE id = ?', p.id);
      if (p.media_path?.startsWith('/media/') && env.MEDIA) {
        try { await env.MEDIA.delete(p.media_path.slice('/media/'.length)); } catch { /* object already gone */ }
      }
      return json(200, { deleted: true });
    }

    const followMatch = /^\/follow\/([^/]+)$/.exec(path);
    if (followMatch && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      const target = followMatch[1].toLowerCase();
      if (target === me) return err(400, 'you cannot follow yourself');
      if (!(await profileExists(db, target))) return err(404, 'profile not found');
      const existing = await q(db, 'SELECT 1 AS one FROM follows WHERE follower = ? AND following = ?', me, target);
      if (existing) await run(db, 'DELETE FROM follows WHERE follower = ? AND following = ?', me, target);
      else await run(db, 'INSERT INTO follows (follower, following) VALUES (?, ?)', me, target);
      return json(200, { handle: target, following: !existing });
    }

    if (path === '/pillars' && method === 'GET') {
      return json(200, { pillars: await allPillarsJson(db) });
    }

    const pillarMatch = /^\/pillars\/([^/]+)$/.exec(path);
    if (pillarMatch && method === 'GET') {
      const row = await pillarRow(db, pillarMatch[1]);
      if (!row) return err(404, 'pillar not found');
      const members = await qAll<ProfileRow>(db, 'SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles WHERE pillar = ? ORDER BY created_at DESC', row.slug);
      return json(200, { ...(await pillarJson(db, row)), members: await enrichProfiles(db, members) });
    }

    const seatMatch = /^\/pillars\/([^/]+)\/secretariat$/.exec(path);
    if (seatMatch && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      const slug = seatMatch[1];
      if (!(await pillarExists(db, slug))) return err(404, 'pillar not found');
      const body = await readJson(request);
      const handle = asStr(body.handle).trim().toLowerCase();
      const action = asStr(body.action).trim();
      if (!(await profileExists(db, handle))) return err(404, 'that handle is not a member — secretariats seat real members only');
      if (action === 'seat') await run(db, 'INSERT OR IGNORE INTO secretariats (pillar_slug, handle) VALUES (?, ?)', slug, handle);
      else if (action === 'remove') await run(db, 'DELETE FROM secretariats WHERE pillar_slug = ? AND handle = ?', slug, handle);
      else return err(400, 'action must be "seat" or "remove"');
      return json(200, { pillar: slug, secretariat: await secretariatFor(db, slug) });
    }

    // ------------------------------------------------ chamber (Phase 2, Milestone 1)
    if (path === '/chamber/token' && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      if (!env.LIVEKIT_URL || !env.LIVEKIT_API_KEY || !env.LIVEKIT_API_SECRET) {
        return err(503, 'livekit not configured');
      }
      const body = await readJson(request);
      const room = asStr(body.room ?? CHAMBER_ROOM).trim();
      if (room !== CHAMBER_ROOM) return err(400, 'unknown chamber room');
      const requested = asStr(body.role ?? '').trim();
      if (requested && !CHAMBER_ROLES.has(requested)) return err(400, 'role must be chair, speaker, panelist, or audience');
      const role = await resolveChamberRole(db, me, requested || undefined);
      const profile = await q<{ display_name: string }>(db, 'SELECT display_name FROM profiles WHERE handle = ?', me);
      const identity = await chamberIdentity(me);
      const at = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
        identity, name: profile?.display_name ?? me, metadata: me, ttl: '6h',
      });
      at.addGrant({ room: CHAMBER_ROOM, roomJoin: true, ...ROLE_GRANTS[role] });
      const token = await at.toJwt();
      return json(200, { token, url: env.LIVEKIT_URL, room: CHAMBER_ROOM, role, identity });
    }

    if (path === '/chamber/state' && method === 'GET') {
      // Public read: the council's seating is a public record.
      const questions = await qAll<{ id: number; author_handle: string; body: string; created_at: string }>(db,
        'SELECT id, author_handle, body, created_at FROM chamber_questions WHERE room = ? ORDER BY created_at ASC, id ASC LIMIT 100', CHAMBER_ROOM);
      return json(200, { room: CHAMBER_ROOM, chair: await chamberChair(db), roles: await chamberRoles(db), questions });
    }

    if (path === '/chamber/role' && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      if ((await chamberChair(db)) !== me) return err(403, 'only the chair assigns chamber roles');
      const body = await readJson(request);
      const handle = asStr(body.handle).trim().toLowerCase();
      const role = asStr(body.role).trim();
      // The chair grants panelist / audience here. 'speaker' is the floor and
      // is granted only via /chamber/floor (one floor-holder at a time);
      // the chair itself is seated by claiming the empty chair, not reassigned here.
      if (role !== 'panelist' && role !== 'audience') return err(400, "role must be 'panelist' or 'audience' (use /chamber/floor to grant the floor)");
      if (!(await profileExists(db, handle))) return err(404, 'that handle is not a member');
      if (handle === me) return err(400, 'the chair keeps the chair — use /chamber/floor to pass the floor, not your seat');
      await run(db, `INSERT INTO chamber_roles (room, handle, role, granted_by, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(room, handle) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, updated_at = excluded.updated_at`,
        CHAMBER_ROOM, handle, role, me, now());
      return json(200, { room: CHAMBER_ROOM, chair: me, roles: await chamberRoles(db) });
    }

    if (path === '/chamber/floor' && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      if ((await chamberChair(db)) !== me) return err(403, 'only the chair controls the floor');
      const body = await readJson(request);
      const handle = asStr(body.handle ?? '').trim().toLowerCase();
      // Any current speaker returns to panelist first — one floor-holder.
      await run(db, "UPDATE chamber_roles SET role = 'panelist', updated_at = ? WHERE room = ? AND role = 'speaker'", now(), CHAMBER_ROOM);
      if (!handle) return json(200, { room: CHAMBER_ROOM, floor: null, roles: await chamberRoles(db) });
      if (!(await profileExists(db, handle))) return err(404, 'that handle is not a member');
      if (handle === me) return err(400, 'the chair already holds the floor — grant it to a panelist, or clear it');
      await run(db, `INSERT INTO chamber_roles (room, handle, role, granted_by, updated_at) VALUES (?, ?, 'speaker', ?, ?)
        ON CONFLICT(room, handle) DO UPDATE SET role = 'speaker', granted_by = excluded.granted_by, updated_at = excluded.updated_at`,
        CHAMBER_ROOM, handle, me, now());
      return json(200, { room: CHAMBER_ROOM, floor: handle, roles: await chamberRoles(db) });
    }

    if (path === '/chamber/mute' && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      if ((await chamberChair(db)) !== me) return err(403, 'only the chair can mute others');
      if (!env.LIVEKIT_URL || !env.LIVEKIT_API_KEY || !env.LIVEKIT_API_SECRET) {
        return err(503, 'livekit not configured');
      }
      const body = await readJson(request);
      const handle = asStr(body.handle).trim().toLowerCase();
      if (!(await profileExists(db, handle))) return err(404, 'that handle is not a member');
      if (handle === me) return err(400, 'mute your own mic in the room controls');
      const identity = await chamberIdentity(handle);
      const svc = new RoomServiceClient(livekitHttpUrl(env.LIVEKIT_URL), env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
      const participants = await svc.listParticipants(CHAMBER_ROOM);
      const target = participants.find((p) => p.identity === identity);
      if (!target) return err(404, 'that member is not in the chamber right now');
      const audioTracks = (target.tracks ?? []).filter((t) => t.type === TrackType.AUDIO);
      const muted: string[] = [];
      for (const t of audioTracks) {
        await svc.mutePublishedTrack(CHAMBER_ROOM, identity, t.sid, true);
        muted.push(t.sid);
      }
      return json(200, { room: CHAMBER_ROOM, handle, muted, note: muted.length ? undefined : 'member is in the room but has no published audio track' });
    }

    if (path === '/chamber/questions' && method === 'GET') {
      const questions = await qAll<{ id: number; author_handle: string; body: string; created_at: string }>(db,
        'SELECT id, author_handle, body, created_at FROM chamber_questions WHERE room = ? ORDER BY created_at ASC, id ASC LIMIT 100', CHAMBER_ROOM);
      return json(200, { room: CHAMBER_ROOM, questions });
    }

    if (path === '/chamber/questions' && method === 'POST') {
      const me = await authHandle(db, request);
      if (!me) return err(401, 'missing or unknown X-Profile-Handle');
      const body = await readJson(request);
      const text = asStr(body.body).trim();
      if (!text || text.length > 280) return err(400, 'question required, max 280 chars');
      const info = await run(db, 'INSERT INTO chamber_questions (room, author_handle, body, created_at) VALUES (?, ?, ?, ?)', CHAMBER_ROOM, me, text, now());
      return json(201, { id: info.lastRowId, room: CHAMBER_ROOM, author_handle: me, body: text, created_at: now() });
    }

    return err(404, 'not found');
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'server error';
    return err(500, msg);
  }
}
