// Obsidian Social Network — server.
// Zero runtime dependencies: node:http + node:sqlite + node:fs only.
// Auth is handle-only by design: the client sends the claimed handle in
// X-Profile-Handle. There are no passwords, no phone numbers, no face scans.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PUBLIC_DIR = join(ROOT, 'public');
const PORT = Number(process.env.PORT ?? 3000);

// Database path: OBSIDIAN_DB overrides (tests use a throwaway file / :memory:).
const DB_PATH = process.env.OBSIDIAN_DB ?? join(ROOT, 'data', 'obsidian-network.db');
const DB_DIR = DB_PATH === ':memory:' ? join(ROOT, 'data') : dirname(DB_PATH);
const UPLOADS_DIR = join(DB_DIR, 'uploads');
mkdirSync(DB_DIR, { recursive: true });
mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);

// ---------------------------------------------------------------- schema
db.exec(`
CREATE TABLE IF NOT EXISTS profiles (
  handle TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  profession TEXT NOT NULL DEFAULT '',
  pillar TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_handle TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','video')),
  body TEXT NOT NULL DEFAULT '',
  media_path TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS likes (
  post_id INTEGER NOT NULL,
  handle TEXT NOT NULL,
  PRIMARY KEY (post_id, handle)
);
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL,
  author_handle TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS follows (
  follower TEXT NOT NULL,
  following TEXT NOT NULL,
  PRIMARY KEY (follower, following)
);
CREATE TABLE IF NOT EXISTS pillars (
  number INTEGER NOT NULL,
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  blurb TEXT NOT NULL,
  focus_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS secretariats (
  pillar_slug TEXT NOT NULL,
  handle TEXT NOT NULL,
  PRIMARY KEY (pillar_slug, handle)
);
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_author ON posts(author_handle);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id);
CREATE INDEX IF NOT EXISTS idx_follows_follower ON follows(follower);
`);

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
  [12, 'finance-training', 'Finance & Training', ['Banking', 'Insurance', 'Investment', 'Lending', 'Venture Funding'], 'Banking, lending, and capital that circulate inside the federation instead of draining out of it.'],
  [13, 'education-training', 'Education & Training', ['Schools', 'Universities', 'Apprenticeships', 'Workforce Development'], 'Schools and apprenticeships that train the next generation to run every other pillar.'],
  [14, 'culture-media-identity', 'Culture, Media & Identity', ['History', 'Arts', 'Shared Narratives', 'Community', 'Institutions'], 'Our history, our arts, our story told by us — the culture that holds the federation together.'],
  [15, 'external-affairs-diplomacy', 'External Affairs & Diplomacy', ['Trade', 'Partnerships', 'Government Relations', 'International Relationships'], 'Trade and partnerships with the outside world — negotiated from strength, on our terms.'],
  [16, 'governance', 'OIS Governance', ['Standards', 'Policies', 'Audits', 'Strategic Planning', 'Federation Management', 'Leadership Development', 'Compliance & Ethics'], 'The center of the framework: standards, audits, and the federation contract that binds every pillar and facet together.'],
];
const seedPillars = db.prepare('INSERT OR IGNORE INTO pillars (number, slug, name, blurb, focus_json) VALUES (?, ?, ?, ?, ?)');
for (const [n, slug, name, focus, blurb] of PILLARS) {
  seedPillars.run(n, slug, name, blurb, JSON.stringify(focus));
}

// ---------------------------------------------------------------- helpers
const now = () => new Date().toISOString();
const HANDLE_RE = /^[a-z0-9_]{3,30}$/;
const MAX_BODY = 500;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}
function readBody(req: IncomingMessage, maxBytes = 30 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readBody(req, 1024 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')) as Record<string, unknown>; }
  catch { throw new Error('invalid JSON'); }
}
function asStr(v: unknown): string { return typeof v === 'string' ? v : ''; }
function authHandle(req: IncomingMessage): string | null {
  const h = req.headers['x-profile-handle'];
  const handle = Array.isArray(h) ? h[0] : h;
  if (!handle || !HANDLE_RE.test(handle)) return null;
  const row = db.prepare('SELECT handle FROM profiles WHERE handle = ?').get(handle) as { handle: string } | undefined;
  return row ? row.handle : null;
}
function profileExists(handle: string): boolean {
  return !!db.prepare('SELECT 1 FROM profiles WHERE handle = ?').get(handle);
}
function pillarExists(slug: string): boolean {
  return !!db.prepare('SELECT 1 FROM pillars WHERE slug = ?').get(slug);
}
function pillarRow(slug: string) {
  return db.prepare('SELECT number, slug, name, blurb, focus_json FROM pillars WHERE slug = ?').get(slug) as
    | { number: number; slug: string; name: string; blurb: string; focus_json: string } | undefined;
}
function secretariatFor(slug: string) {
  const rows = db.prepare(`
    SELECT p.handle, p.display_name, p.profession
    FROM secretariats s JOIN profiles p ON p.handle = s.handle
    WHERE s.pillar_slug = ? ORDER BY p.display_name`).all(slug) as { handle: string; display_name: string; profession: string }[];
  return rows;
}
function memberCount(slug: string): number {
  const r = db.prepare('SELECT COUNT(*) AS c FROM profiles WHERE pillar = ?').get(slug) as { c: number };
  return r.c;
}
function pillarJson(row: { number: number; slug: string; name: string; blurb: string; focus_json: string }) {
  return { number: row.number, slug: row.slug, name: row.name, blurb: row.blurb, focus: JSON.parse(row.focus_json) as string[], member_count: memberCount(row.slug), secretariat: secretariatFor(row.slug) };
}
function profileJson(handle: string) {
  const p = db.prepare('SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles WHERE handle = ?').get(handle) as
    | { handle: string; display_name: string; bio: string; profession: string; pillar: string; created_at: string } | undefined;
  if (!p) return null;
  const posts = (db.prepare('SELECT COUNT(*) AS c FROM posts WHERE author_handle = ?').get(handle) as { c: number }).c;
  const followers = (db.prepare('SELECT COUNT(*) AS c FROM follows WHERE following = ?').get(handle) as { c: number }).c;
  const following = (db.prepare('SELECT COUNT(*) AS c FROM follows WHERE follower = ?').get(handle) as { c: number }).c;
  return { ...p, counts: { posts, followers, following } };
}
function postJson(row: { id: number; author_handle: string; kind: string; body: string; media_path: string | null; created_at: string }, viewer: string | null) {
  const author = db.prepare('SELECT display_name, profession, pillar FROM profiles WHERE handle = ?').get(row.author_handle) as
    | { display_name: string; profession: string; pillar: string } | undefined;
  const likeCount = (db.prepare('SELECT COUNT(*) AS c FROM likes WHERE post_id = ?').get(row.id) as { c: number }).c;
  const commentCount = (db.prepare('SELECT COUNT(*) AS c FROM comments WHERE post_id = ?').get(row.id) as { c: number }).c;
  const liked = viewer ? !!db.prepare('SELECT 1 FROM likes WHERE post_id = ? AND handle = ?').get(row.id, viewer) : false;
  const followingAuthor = viewer ? !!db.prepare('SELECT 1 FROM follows WHERE follower = ? AND following = ?').get(viewer, row.author_handle) : false;
  return {
    id: row.id, author_handle: row.author_handle,
    author_display_name: author?.display_name ?? row.author_handle,
    author_profession: author?.profession ?? '', author_pillar: author?.pillar ?? '',
    kind: row.kind, body: row.body, media_path: row.media_path, created_at: row.created_at,
    like_count: likeCount, comment_count: commentCount,
    liked_by_viewer: liked, following_author: followingAuthor,
  };
}
function listPosts(whereSql: string, params: SQLInputValue[], viewer: string | null) {
  const rows = db.prepare(`SELECT id, author_handle, kind, body, media_path, created_at FROM posts ${whereSql} ORDER BY created_at DESC, id DESC LIMIT 100`).all(...params) as
    { id: number; author_handle: string; kind: string; body: string; media_path: string | null; created_at: string }[];
  return rows.map((r) => postJson(r, viewer));
}

// Minimal multipart/form-data parser (fields + one file). No dependencies.
type MultipartPart = { name: string; filename?: string; contentType?: string; data: Buffer };
function parseMultipart(buf: Buffer, contentType: string): MultipartPart[] {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  if (!m) throw new Error('missing multipart boundary');
  const boundary = Buffer.from('--' + (m[1] ?? m[2]).trim());
  const parts: MultipartPart[] = [];
  let start = buf.indexOf(boundary);
  while (start !== -1) {
    let pos = start + boundary.length;
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break; // closing --
    if (buf[pos] === 0x0d && buf[pos + 1] === 0x0a) pos += 2;
    const headerEnd = buf.indexOf(Buffer.from('\r\n\r\n'), pos);
    if (headerEnd === -1) break;
    const headers = buf.subarray(pos, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const next = buf.indexOf(boundary, dataStart);
    if (next === -1) break;
    let dataEnd = next - 2; // strip trailing CRLF
    if (dataEnd < dataStart) dataEnd = dataStart;
    const nameM = /name="([^"]+)"/.exec(headers);
    const fileM = /filename="([^"]*)"/.exec(headers);
    const ctM = /Content-Type:\s*([^\r\n]+)/i.exec(headers);
    if (nameM) parts.push({ name: nameM[1], filename: fileM?.[1] || undefined, contentType: ctM?.[1]?.trim(), data: buf.subarray(dataStart, dataEnd) });
    start = next;
  }
  return parts;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
};
function serveFile(res: ServerResponse, filePath: string): void {
  if (!existsSync(filePath)) { sendError(res, 404, 'not found'); return; }
  const type = MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type });
  createReadStream(filePath).pipe(res);
}

// ---------------------------------------------------------------- routes
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    // --- static: home + client assets
    if (method === 'GET' && path === '/') { serveFile(res, join(PUBLIC_DIR, 'index.html')); return; }
    if (method === 'GET' && path.startsWith('/assets/')) {
      const rel = decodeURIComponent(path.slice('/assets/'.length));
      if (rel.includes('..')) { sendError(res, 400, 'bad path'); return; }
      serveFile(res, join(PUBLIC_DIR, 'assets', rel)); return;
    }
    if (method === 'GET' && (path === '/app.js' || path === '/styles.css')) {
      serveFile(res, join(PUBLIC_DIR, path.slice(1))); return;
    }
    if (method === 'GET' && path.startsWith('/media/')) {
      const name = basename(decodeURIComponent(path.slice('/media/'.length)));
      if (!name || name.includes('..')) { sendError(res, 400, 'bad path'); return; }
      const file = join(UPLOADS_DIR, name);
      if (!existsSync(file)) { sendError(res, 404, 'media not found'); return; }
      // Support Range requests so <video> can seek.
      const stat = statSync(file);
      const range = req.headers.range;
      if (range) {
        const mm = /bytes=(\d*)-(\d*)/.exec(range);
        const start = mm?.[1] ? Number(mm[1]) : 0;
        const end = mm?.[2] ? Number(mm[2]) : stat.size - 1;
        if (start >= stat.size || end >= stat.size || start > end) { res.writeHead(416, { 'content-range': `bytes */${stat.size}` }); res.end(); return; }
        res.writeHead(206, {
          'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
          'content-range': `bytes ${start}-${end}/${stat.size}`,
          'accept-ranges': 'bytes', 'content-length': end - start + 1,
        });
        createReadStream(file, { start, end }).pipe(res); return;
      }
      res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'content-length': stat.size, 'accept-ranges': 'bytes' });
      createReadStream(file).pipe(res); return;
    }

    // --- API
    if (path === '/api/stats' && method === 'GET') {
      const members = (db.prepare('SELECT COUNT(*) AS c FROM profiles').get() as { c: number }).c;
      const posts = (db.prepare('SELECT COUNT(*) AS c FROM posts').get() as { c: number }).c;
      const videos = (db.prepare("SELECT COUNT(*) AS c FROM posts WHERE kind='video'").get() as { c: number }).c;
      sendJson(res, 200, { members, posts, videos }); return;
    }

    if (path === '/api/join' && method === 'POST') {
      const body = await readJson(req);
      const handle = asStr(body.handle).trim().toLowerCase();
      const displayName = asStr(body.displayName).trim();
      const bio = asStr(body.bio ?? '').trim();
      const profession = asStr(body.profession ?? '').trim();
      const pillar = asStr(body.pillar ?? '').trim();
      if (!HANDLE_RE.test(handle)) { sendError(res, 400, 'handle must be 3–30 lowercase letters, numbers, or underscores'); return; }
      if (!displayName || displayName.length > 80) { sendError(res, 400, 'display name is required (max 80 chars)'); return; }
      if (bio.length > 500) { sendError(res, 400, 'bio max 500 chars'); return; }
      if (profession.length > 120) { sendError(res, 400, 'profession max 120 chars'); return; }
      if (pillar && !pillarExists(pillar)) { sendError(res, 400, 'unknown pillar'); return; }
      if (profileExists(handle)) { sendError(res, 409, 'handle already claimed'); return; }
      db.prepare('INSERT INTO profiles (handle, display_name, bio, profession, pillar, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(handle, displayName, bio, profession, pillar, now());
      sendJson(res, 201, profileJson(handle)); return;
    }

    if (path === '/api/profiles' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const rows = q
        ? db.prepare(`SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles
            WHERE lower(handle) LIKE ? OR lower(display_name) LIKE ? OR lower(profession) LIKE ? OR lower(pillar) LIKE ?
            ORDER BY created_at DESC, handle ASC LIMIT 200`)
            .all(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`) as { handle: string }[]
        : db.prepare('SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles ORDER BY created_at DESC, handle ASC LIMIT 200').all() as { handle: string }[];
      sendJson(res, 200, { profiles: rows.map((r) => profileJson(r.handle)) }); return;
    }

    const profileMatch = /^\/api\/profiles\/([^/]+)$/.exec(path);
    if (profileMatch) {
      const handle = decodeURIComponent(profileMatch[1]).toLowerCase();
      if (method === 'GET') {
        const p = profileJson(handle);
        if (!p) { sendError(res, 404, 'profile not found'); return; }
        const posts = listPosts('WHERE author_handle = ?', [handle], url.searchParams.get('viewer') || null);
        sendJson(res, 200, { ...p, posts }); return;
      }
      if (method === 'PATCH') {
        const me = authHandle(req);
        if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
        if (me !== handle) { sendError(res, 403, 'you can only edit your own profile'); return; }
        const body = await readJson(req);
        const cur = profileJson(handle);
        if (!cur) { sendError(res, 404, 'profile not found'); return; }
        const displayName = body.displayName !== undefined ? asStr(body.displayName).trim() : cur.display_name;
        const bio = body.bio !== undefined ? asStr(body.bio).trim() : cur.bio;
        const profession = body.profession !== undefined ? asStr(body.profession).trim() : cur.profession;
        const pillar = body.pillar !== undefined ? asStr(body.pillar).trim() : cur.pillar;
        if (!displayName || displayName.length > 80) { sendError(res, 400, 'display name required (max 80 chars)'); return; }
        if (bio.length > 500 || profession.length > 120) { sendError(res, 400, 'bio max 500, profession max 120'); return; }
        if (pillar && !pillarExists(pillar)) { sendError(res, 400, 'unknown pillar'); return; }
        db.prepare('UPDATE profiles SET display_name = ?, bio = ?, profession = ?, pillar = ? WHERE handle = ?')
          .run(displayName, bio, profession, pillar, handle);
        sendJson(res, 200, profileJson(handle)); return;
      }
    }

    if (path === '/api/posts' && method === 'POST') {
      const me = authHandle(req);
      if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
      const ct = req.headers['content-type'] ?? '';
      if (!ct.includes('multipart/form-data')) { sendError(res, 400, 'expected multipart/form-data'); return; }
      const buf = await readBody(req, MAX_VIDEO_BYTES + 1024 * 1024);
      let parts: MultipartPart[];
      try { parts = parseMultipart(buf, ct); } catch { sendError(res, 400, 'could not parse upload'); return; }
      const field = (n: string) => parts.find((p) => p.name === n && !p.filename)?.data.toString('utf8').trim() ?? '';
      const kind = field('kind');
      const body = field('body') || field('caption') || '';
      if (body.length > MAX_BODY) { sendError(res, 400, 'text max 500 chars'); return; }
      if (kind === 'text') {
        if (!body) { sendError(res, 400, 'text post needs a body'); return; }
        const info = db.prepare("INSERT INTO posts (author_handle, kind, body, media_path, created_at) VALUES (?, 'text', ?, NULL, ?)")
          .run(me, body, now());
        const row = db.prepare('SELECT id, author_handle, kind, body, media_path, created_at FROM posts WHERE id = ?').get(Number(info.lastInsertRowid)) as Parameters<typeof postJson>[0];
        sendJson(res, 201, postJson(row, me)); return;
      }
      if (kind === 'video') {
        const file = parts.find((p) => p.filename);
        if (!file || !file.data.length) { sendError(res, 400, 'video post needs a file'); return; }
        if (file.data.length > MAX_VIDEO_BYTES) { sendError(res, 413, 'video max 25MB'); return; }
        const ext = extname(file.filename ?? '').toLowerCase();
        if (!VIDEO_EXTS.has(ext)) { sendError(res, 400, 'video must be MP4, WebM, or MOV'); return; }
        const stored = `${randomUUID()}${ext}`;
        writeFileSync(join(UPLOADS_DIR, stored), file.data);
        const info = db.prepare("INSERT INTO posts (author_handle, kind, body, media_path, created_at) VALUES (?, 'video', ?, ?, ?)")
          .run(me, body, `/media/${stored}`, now());
        const row = db.prepare('SELECT id, author_handle, kind, body, media_path, created_at FROM posts WHERE id = ?').get(Number(info.lastInsertRowid)) as Parameters<typeof postJson>[0];
        sendJson(res, 201, postJson(row, me)); return;
      }
      sendError(res, 400, "kind must be 'text' or 'video'"); return;
    }

    if (path === '/api/feed' && method === 'GET') {
      const viewer = url.searchParams.get('viewer') || null;
      const scope = url.searchParams.get('scope') ?? 'network';
      if (scope === 'following') {
        if (!viewer || !profileExists(viewer)) { sendJson(res, 200, { posts: [] }); return; }
        sendJson(res, 200, { posts: listPosts('WHERE author_handle IN (SELECT following FROM follows WHERE follower = ?) OR author_handle = ?', [viewer, viewer], viewer) }); return;
      }
      sendJson(res, 200, { posts: listPosts('', [], viewer) }); return;
    }

    if (path === '/api/videos' && method === 'GET') {
      const viewer = url.searchParams.get('viewer') || null;
      const scope = url.searchParams.get('scope') ?? 'network';
      if (scope === 'following') {
        if (!viewer || !profileExists(viewer)) { sendJson(res, 200, { posts: [] }); return; }
        sendJson(res, 200, { posts: listPosts("WHERE kind='video' AND (author_handle IN (SELECT following FROM follows WHERE follower = ?) OR author_handle = ?)", [viewer, viewer], viewer) }); return;
      }
      sendJson(res, 200, { posts: listPosts("WHERE kind='video'", [], viewer) }); return;
    }

    const likeMatch = /^\/api\/posts\/(\d+)\/like$/.exec(path);
    if (likeMatch && method === 'POST') {
      const me = authHandle(req);
      if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
      const id = Number(likeMatch[1]);
      const post = db.prepare('SELECT id FROM posts WHERE id = ?').get(id);
      if (!post) { sendError(res, 404, 'post not found'); return; }
      const existing = db.prepare('SELECT 1 FROM likes WHERE post_id = ? AND handle = ?').get(id, me);
      if (existing) db.prepare('DELETE FROM likes WHERE post_id = ? AND handle = ?').run(id, me);
      else db.prepare('INSERT INTO likes (post_id, handle) VALUES (?, ?)').run(id, me);
      const count = (db.prepare('SELECT COUNT(*) AS c FROM likes WHERE post_id = ?').get(id) as { c: number }).c;
      sendJson(res, 200, { post_id: id, liked: !existing, like_count: count }); return;
    }

    const commentsMatch = /^\/api\/posts\/(\d+)\/comments$/.exec(path);
    if (commentsMatch) {
      const id = Number(commentsMatch[1]);
      if (method === 'GET') {
        const post = db.prepare('SELECT id FROM posts WHERE id = ?').get(id);
        if (!post) { sendError(res, 404, 'post not found'); return; }
        const rows = db.prepare('SELECT id, post_id, author_handle, body, created_at FROM comments WHERE post_id = ? ORDER BY created_at ASC, id ASC').all(id) as
          { id: number; post_id: number; author_handle: string; body: string; created_at: string }[];
        const comments = rows.map((c) => {
          const a = db.prepare('SELECT display_name FROM profiles WHERE handle = ?').get(c.author_handle) as { display_name: string } | undefined;
          return { ...c, author_display_name: a?.display_name ?? c.author_handle };
        });
        sendJson(res, 200, { comments }); return;
      }
      if (method === 'POST') {
        const me = authHandle(req);
        if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
        const post = db.prepare('SELECT id FROM posts WHERE id = ?').get(id);
        if (!post) { sendError(res, 404, 'post not found'); return; }
        const bodyJson = await readJson(req);
        const body = asStr(bodyJson.body).trim();
        if (!body || body.length > MAX_BODY) { sendError(res, 400, 'comment required, max 500 chars'); return; }
        const info = db.prepare('INSERT INTO comments (post_id, author_handle, body, created_at) VALUES (?, ?, ?, ?)').run(id, me, body, now());
        sendJson(res, 201, { id: Number(info.lastInsertRowid), post_id: id, author_handle: me, body, created_at: now() }); return;
      }
    }

    const delCommentMatch = /^\/api\/comments\/(\d+)$/.exec(path);
    if (delCommentMatch && method === 'DELETE') {
      const me = authHandle(req);
      if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
      const c = db.prepare('SELECT id, author_handle FROM comments WHERE id = ?').get(Number(delCommentMatch[1])) as { id: number; author_handle: string } | undefined;
      if (!c) { sendError(res, 404, 'comment not found'); return; }
      if (c.author_handle !== me) { sendError(res, 403, 'you can only delete your own comments'); return; }
      db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
      sendJson(res, 200, { deleted: true }); return;
    }

    const delPostMatch = /^\/api\/posts\/(\d+)$/.exec(path);
    if (delPostMatch && method === 'DELETE') {
      const me = authHandle(req);
      if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
      const p = db.prepare('SELECT id, author_handle, media_path FROM posts WHERE id = ?').get(Number(delPostMatch[1])) as { id: number; author_handle: string; media_path: string | null } | undefined;
      if (!p) { sendError(res, 404, 'post not found'); return; }
      if (p.author_handle !== me) { sendError(res, 403, 'you can only delete your own posts'); return; }
      db.prepare('DELETE FROM likes WHERE post_id = ?').run(p.id);
      db.prepare('DELETE FROM comments WHERE post_id = ?').run(p.id);
      db.prepare('DELETE FROM posts WHERE id = ?').run(p.id);
      if (p.media_path?.startsWith('/media/')) {
        try { unlinkSync(join(UPLOADS_DIR, basename(p.media_path))); } catch { /* file already gone */ }
      }
      sendJson(res, 200, { deleted: true }); return;
    }

    const followMatch = /^\/api\/follow\/([^/]+)$/.exec(path);
    if (followMatch && method === 'POST') {
      const me = authHandle(req);
      if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
      const target = decodeURIComponent(followMatch[1]).toLowerCase();
      if (target === me) { sendError(res, 400, 'you cannot follow yourself'); return; }
      if (!profileExists(target)) { sendError(res, 404, 'profile not found'); return; }
      const existing = db.prepare('SELECT 1 FROM follows WHERE follower = ? AND following = ?').get(me, target);
      if (existing) db.prepare('DELETE FROM follows WHERE follower = ? AND following = ?').run(me, target);
      else db.prepare('INSERT INTO follows (follower, following) VALUES (?, ?)').run(me, target);
      sendJson(res, 200, { handle: target, following: !existing }); return;
    }

    if (path === '/api/pillars' && method === 'GET') {
      const rows = db.prepare('SELECT number, slug, name, blurb, focus_json FROM pillars ORDER BY number ASC').all() as
        { number: number; slug: string; name: string; blurb: string; focus_json: string }[];
      sendJson(res, 200, { pillars: rows.map(pillarJson) }); return;
    }

    const pillarMatch = /^\/api\/pillars\/([^/]+)$/.exec(path);
    if (pillarMatch && method === 'GET') {
      const row = pillarRow(decodeURIComponent(pillarMatch[1]));
      if (!row) { sendError(res, 404, 'pillar not found'); return; }
      const members = db.prepare('SELECT handle, display_name, bio, profession, pillar, created_at FROM profiles WHERE pillar = ? ORDER BY created_at DESC').all(row.slug) as { handle: string }[];
      sendJson(res, 200, { ...pillarJson(row), members: members.map((m) => profileJson(m.handle)) }); return;
    }

    const seatMatch = /^\/api\/pillars\/([^/]+)\/secretariat$/.exec(path);
    if (seatMatch && method === 'POST') {
      const me = authHandle(req);
      if (!me) { sendError(res, 401, 'missing or unknown X-Profile-Handle'); return; }
      const slug = decodeURIComponent(seatMatch[1]);
      if (!pillarExists(slug)) { sendError(res, 404, 'pillar not found'); return; }
      const body = await readJson(req);
      const handle = asStr(body.handle).trim().toLowerCase();
      const action = asStr(body.action).trim();
      if (!profileExists(handle)) { sendError(res, 404, 'that handle is not a member — secretariats seat real members only'); return; }
      if (action === 'seat') db.prepare('INSERT OR IGNORE INTO secretariats (pillar_slug, handle) VALUES (?, ?)').run(slug, handle);
      else if (action === 'remove') db.prepare('DELETE FROM secretariats WHERE pillar_slug = ? AND handle = ?').run(slug, handle);
      else { sendError(res, 400, 'action must be "seat" or "remove"'); return; }
      sendJson(res, 200, { pillar: slug, secretariat: secretariatFor(slug) }); return;
    }

    sendError(res, 404, 'not found');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'server error';
    if (!res.headersSent) sendError(res, 500, msg);
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`Obsidian Social Network listening on http://localhost:${PORT}`);
  console.log(`Database: ${DB_PATH}`);
});
