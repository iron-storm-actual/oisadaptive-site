// Obsidian Social Network — client (vanilla JS, no build step).
// Auth is handle-only: the claimed handle lives in localStorage and is sent
// as X-Profile-Handle. No passwords — the handle is the identity.
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const LS_HANDLE = 'obsidian_handle';
const LS_HANDLES = 'obsidian_handles';

let me = localStorage.getItem(LS_HANDLE) || null;
let pillars = [];
let feedScope = 'network';
let videoScope = 'network';
let videoObserver = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const timeFmt = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const pillarName = (slug) => pillars.find((p) => p.slug === slug)?.name || slug || '—';

function myHandles() {
  try { return JSON.parse(localStorage.getItem(LS_HANDLES) || '[]'); } catch { return []; }
}
function rememberHandle(h) {
  const list = myHandles();
  if (!list.includes(h)) list.push(h);
  localStorage.setItem(LS_HANDLES, JSON.stringify(list));
}
function headers(extra = {}) {
  return { ...(me ? { 'X-Profile-Handle': me } : {}), ...extra };
}
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: headers(opts.headers || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

// ------------------------------------------------------------ join gate
async function loadPillars() {
  const data = await api('/api/pillars');
  pillars = data.pillars;
  const opts = '<option value="">— No pillar yet —</option>' +
    pillars.map((p) => `<option value="${esc(p.slug)}">${p.number}. ${esc(p.name)}</option>`).join('');
  $('#join-pillar').innerHTML = opts;
  $('#edit-pillar').innerHTML = opts;
}

async function loadMemberCount() {
  const el = $('#member-count');
  if (!el) return;
  try {
    const s = await api('/api/stats');
    const n = s.members || 0;
    el.textContent = n > 0
      ? `${n} member${n === 1 ? '' : 's'} already here`
      : 'Be the first to claim a handle — the network is just opening.';
  } catch { el.textContent = ''; }
}

function showGate() {
  $('#join-gate').classList.remove('hidden');
  $('#app').classList.add('hidden');
}
function showApp() {
  $('#join-gate').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#composer-who').textContent = '@' + me;
  renderSwitcher();
  loadFeed();
}

$('#join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#join-error'); err.textContent = '';
  const handle = $('#join-handle').value.trim().toLowerCase();
  try {
    const p = await api('/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        handle,
        displayName: $('#join-name').value.trim(),
        bio: $('#join-bio').value.trim(),
        profession: $('#join-profession').value.trim(),
        pillar: $('#join-pillar').value,
      }),
    });
    me = p.handle;
    localStorage.setItem(LS_HANDLE, me);
    rememberHandle(me);
    loadMemberCount();
    showApp();
  } catch (ex) { err.textContent = ex.message; }
});

function renderSwitcher() {
  const sel = $('#profile-switcher');
  const list = myHandles();
  sel.innerHTML = list.map((h) => `<option value="${esc(h)}" ${h === me ? 'selected' : ''}>@${esc(h)}</option>`).join('') ||
    `<option value="${esc(me)}">@${esc(me)}</option>`;
}
$('#profile-switcher').addEventListener('change', (e) => {
  me = e.target.value;
  localStorage.setItem(LS_HANDLE, me);
  showApp();
});
$('#leave-btn').addEventListener('click', () => {
  localStorage.removeItem(LS_HANDLE);
  me = null;
  showGate();
});

// ------------------------------------------------------------ tabs
$$('#tabs .tab').forEach((btn) => btn.addEventListener('click', () => {
  $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b === btn));
  $$('.tab-pane').forEach((p) => p.classList.add('hidden'));
  $('#tab-' + btn.dataset.tab).classList.remove('hidden');
  if (btn.dataset.tab === 'videos') loadVideos();
  if (btn.dataset.tab === 'pillars') loadPillarGrid();
  if (btn.dataset.tab === 'people') loadPeople();
  if (btn.dataset.tab === 'groups') loadGroups();
  if (btn.dataset.tab === 'sessions') loadEvents();
  if (btn.dataset.tab === 'votes') loadVotes();
}));

// ------------------------------------------------------------ feed
function postCard(p) {
  const div = document.createElement('article');
  div.className = 'post';
  div.dataset.id = p.id;
  div.innerHTML = `
    <div class="post-head">
      <strong>${esc(p.author_display_name)}</strong>
      <span class="handle">@${esc(p.author_handle)}</span>
      ${p.author_pillar ? `<span class="chip">${esc(pillarName(p.author_pillar))}</span>` : ''}
      <time>${esc(timeFmt(p.created_at))}</time>
    </div>
    ${p.body ? `<p class="post-body">${esc(p.body)}</p>` : ''}
    ${p.kind === 'video' && p.media_path ? `<video src="${esc(p.media_path)}" controls preload="metadata" playsinline></video>` : ''}
    <div class="post-actions">
      <button class="btn-ghost like-btn ${p.liked_by_viewer ? 'liked' : ''}" data-id="${p.id}">♥ ${p.like_count}</button>
      <button class="btn-ghost comments-btn" data-id="${p.id}">💬 ${p.comment_count}</button>
      ${p.author_handle === me ? `<button class="btn-ghost delete-btn" data-id="${p.id}">Delete</button>` : ''}
    </div>
    <div class="comments hidden" data-comments-for="${p.id}"></div>`;
  return div;
}

async function loadFeed() {
  loadLiveNowBanner();
  const list = $('#feed-list');
  try {
    const data = await api(`/api/feed?scope=${feedScope}&viewer=${encodeURIComponent(me || '')}`);
    list.innerHTML = '';
    if (!data.posts.length) {
      list.innerHTML = `<p class="empty">${feedScope === 'following' ? 'Nobody you follow has posted yet — or you are not following anyone. Find people in the People tab.' : 'No posts yet. Be the first to post to the federation.'}</p>`;
      return;
    }
    data.posts.forEach((p) => list.appendChild(postCard(p)));
  } catch (ex) { list.innerHTML = `<p class="error">${esc(ex.message)}</p>`; }
}

$('#scope-network').addEventListener('click', () => { feedScope = 'network'; $('#scope-network').classList.add('active'); $('#scope-following').classList.remove('active'); loadFeed(); });
$('#scope-following').addEventListener('click', () => { feedScope = 'following'; $('#scope-following').classList.add('active'); $('#scope-network').classList.remove('active'); loadFeed(); });

$('#composer-body').addEventListener('input', (e) => { $('#composer-count').textContent = `${e.target.value.length} / 500`; });
$('#composer-video').addEventListener('change', (e) => {
  const f = e.target.files[0];
  const prev = $('#composer-preview');
  if (!f) { $('#composer-video-name').textContent = ''; prev.classList.add('hidden'); prev.removeAttribute('src'); return; }
  $('#composer-video-name').textContent = `${f.name} (${(f.size / 1024 / 1024).toFixed(1)} MB)`;
  prev.src = URL.createObjectURL(f);
  prev.classList.remove('hidden');
});
$('#composer-post').addEventListener('click', async () => {
  const err = $('#composer-error'); err.textContent = '';
  const file = $('#composer-video').files[0];
  const body = $('#composer-body').value.trim();
  try {
    if (file && file.size > 25 * 1024 * 1024) throw new Error('Video max 25MB.');
    const fd = new FormData();
    if (file) { fd.append('kind', 'video'); fd.append('caption', body); fd.append('video', file); }
    else { fd.append('kind', 'text'); fd.append('body', body); }
    await api('/api/posts', { method: 'POST', body: fd });
    $('#composer-body').value = ''; $('#composer-count').textContent = '0 / 500';
    $('#composer-video').value = ''; $('#composer-video-name').textContent = '';
    const prev = $('#composer-preview'); prev.classList.add('hidden'); prev.removeAttribute('src');
    loadFeed();
  } catch (ex) { err.textContent = ex.message; }
});

// Feed actions (delegated): like / comments / delete
$('#feed-list').addEventListener('click', async (e) => {
  const likeBtn = e.target.closest('.like-btn');
  const delBtn = e.target.closest('.delete-btn');
  const comBtn = e.target.closest('.comments-btn');
  if (likeBtn) {
    const id = likeBtn.dataset.id;
    const r = await api(`/api/posts/${id}/like`, { method: 'POST' }).catch((ex) => alert(ex.message));
    if (r) { likeBtn.classList.toggle('liked', r.liked); likeBtn.textContent = `♥ ${r.like_count}`; }
  }
  if (delBtn) {
    if (!confirm('Delete this post?')) return;
    await api(`/api/posts/${delBtn.dataset.id}`, { method: 'DELETE' }).catch((ex) => alert(ex.message));
    loadFeed();
  }
  if (comBtn) {
    const box = document.querySelector(`[data-comments-for="${comBtn.dataset.id}"]`);
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) await renderComments(comBtn.dataset.id, box);
  }
});
$('#feed-list').addEventListener('submit', async (e) => {
  if (!e.target.matches('.comment-form')) return;
  e.preventDefault();
  const id = e.target.dataset.postId;
  const input = e.target.querySelector('input');
  if (!input.value.trim()) return;
  await api(`/api/posts/${id}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: input.value.trim() }) })
    .catch((ex) => alert(ex.message));
  input.value = '';
  await renderComments(id, document.querySelector(`[data-comments-for="${id}"]`));
  loadFeed();
});
$('#feed-list').addEventListener('click', async (e) => {
  const del = e.target.closest('.comment-delete');
  if (!del) return;
  await api(`/api/comments/${del.dataset.id}`, { method: 'DELETE' }).catch((ex) => alert(ex.message));
  await renderComments(del.dataset.postId, document.querySelector(`[data-comments-for="${del.dataset.postId}"]`));
  loadFeed();
});
async function renderComments(postId, box) {
  const data = await api(`/api/posts/${postId}/comments`);
  box.innerHTML = data.comments.map((c) => `
    <div class="comment"><span class="handle">@${esc(c.author_handle)}</span> ${esc(c.body)}
      ${c.author_handle === me ? `<button class="btn-ghost comment-delete" data-id="${c.id}" data-post-id="${postId}">Delete</button>` : ''}
    </div>`).join('') +
    `<form class="comment-form comment-row" data-post-id="${postId}">
       <input maxlength="500" placeholder="Write a comment…" required>
       <button class="btn-primary" type="submit">Reply</button>
     </form>`;
}

// ------------------------------------------------------------ videos
function videoSlide(p) {
  const div = document.createElement('div');
  div.className = 'video-slide';
  div.innerHTML = `
    <video src="${esc(p.media_path)}" loop playsinline preload="metadata"></video>
    <div class="video-rail">
      <button class="v-like ${p.liked_by_viewer ? 'liked' : ''}" data-id="${p.id}">♥ ${p.like_count}</button>
      <button class="v-comments" data-id="${p.id}">💬 ${p.comment_count}</button>
      <button class="v-mute" data-id="${p.id}">🔇 Muted</button>
      ${p.author_handle === me ? `<button class="v-delete" data-id="${p.id}">Delete</button>` : ''}
    </div>
    <div class="video-caption">
      <span class="handle">@${esc(p.author_handle)}</span> — ${esc(p.author_display_name)}
      ${p.body ? `<p>${esc(p.body)}</p>` : ''}
    </div>
    <div class="video-comments hidden" data-vcomments-for="${p.id}"></div>`;
  return div;
}
async function loadVideos() {
  const feed = $('#video-feed');
  if (videoObserver) { videoObserver.disconnect(); videoObserver = null; }
  try {
    const data = await api(`/api/videos?scope=${videoScope}&viewer=${encodeURIComponent(me || '')}`);
    feed.innerHTML = '';
    if (!data.posts.length) {
      feed.innerHTML = `<p class="empty">${videoScope === 'following' ? 'No videos from people you follow yet.' : 'No videos yet. Attach a video to a post and it lands here.'}</p>`;
      return;
    }
    data.posts.forEach((p) => feed.appendChild(videoSlide(p)));
    videoObserver = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        const v = en.target.querySelector('video');
        if (!v) return;
        if (en.isIntersecting && en.intersectionRatio > 0.5) v.play().catch(() => {});
        else v.pause();
      });
    }, { threshold: [0.5] });
    $$('.video-slide').forEach((s) => videoObserver.observe(s));
  } catch (ex) { feed.innerHTML = `<p class="error">${esc(ex.message)}</p>`; }
}
$('#vscope-network').addEventListener('click', () => { videoScope = 'network'; $('#vscope-network').classList.add('active'); $('#vscope-following').classList.remove('active'); loadVideos(); });
$('#vscope-following').addEventListener('click', () => { videoScope = 'following'; $('#vscope-following').classList.add('active'); $('#vscope-network').classList.remove('active'); loadVideos(); });
$('#video-feed').addEventListener('click', async (e) => {
  const slide = e.target.closest('.video-slide');
  const video = slide?.querySelector('video');
  const like = e.target.closest('.v-like');
  const mute = e.target.closest('.v-mute');
  const del = e.target.closest('.v-delete');
  const com = e.target.closest('.v-comments');
  if (like) {
    const r = await api(`/api/posts/${like.dataset.id}/like`, { method: 'POST' }).catch((ex) => alert(ex.message));
    if (r) { like.classList.toggle('liked', r.liked); like.textContent = `♥ ${r.like_count}`; }
    return;
  }
  if (mute && video) { video.muted = !video.muted; mute.textContent = video.muted ? '🔇 Muted' : '🔊 Sound'; return; }
  if (del) {
    if (!confirm('Delete this video?')) return;
    await api(`/api/posts/${del.dataset.id}`, { method: 'DELETE' }).catch((ex) => alert(ex.message));
    loadVideos(); return;
  }
  if (com) {
    const box = document.querySelector(`[data-vcomments-for="${com.dataset.id}"]`);
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) await renderComments(com.dataset.id, box);
    return;
  }
  if (video && e.target === video) { if (video.paused) video.play(); else video.pause(); }
});
$('#video-feed').addEventListener('submit', async (e) => {
  if (!e.target.matches('.comment-form')) return;
  e.preventDefault();
  const id = e.target.dataset.postId;
  const input = e.target.querySelector('input');
  await api(`/api/posts/${id}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: input.value.trim() }) })
    .catch((ex) => alert(ex.message));
  input.value = '';
  await renderComments(id, document.querySelector(`[data-vcomments-for="${id}"]`));
});

// ------------------------------------------------------------ pillars
async function loadPillarGrid() {
  const grid = $('#pillar-grid');
  const data = await api('/api/pillars');
  pillars = data.pillars;
  grid.innerHTML = '';
  pillars.forEach((p) => {
    const card = document.createElement('article');
    card.className = 'card pillar-card';
    card.innerHTML = `
      <div class="num">PILLAR ${p.number}</div>
      <h3>${esc(p.name)}</h3>
      <p class="muted">${esc(p.blurb)}</p>
      <div class="chips">${p.focus.map((f) => `<span class="chip">${esc(f)}</span>`).join('')}</div>
      <p><strong>${p.member_count}</strong> member${p.member_count === 1 ? '' : 's'} · Secretariat: ${p.secretariat.length ? p.secretariat.map((s) => '@' + esc(s.handle)).join(', ') : 'seats open'}</p>`;
    card.addEventListener('click', () => openPillar(p.slug));
    grid.appendChild(card);
  });
}
async function openPillar(slug) {
  const detail = $('#pillar-detail');
  const data = await api(`/api/pillars/${slug}`);
  detail.classList.remove('hidden');
  detail.innerHTML = `
    <div class="card">
      <h3>Pillar ${data.number} — ${esc(data.name)}</h3>
      <p>${esc(data.blurb)}</p>
      <div class="chips">${data.focus.map((f) => `<span class="chip">${esc(f)}</span>`).join('')}</div>
      <div class="secretariat">
        <h4>Secretariat</h4>
        ${data.secretariat.length
          ? data.secretariat.map((s) => `<p><strong>@${esc(s.handle)}</strong> — ${esc(s.display_name)}${s.profession ? ` (${esc(s.profession)})` : ''} <button class="btn-ghost seat-remove" data-handle="${esc(s.handle)}">Remove</button></p>`).join('')
          : '<p class="muted">No seats filled yet. Seats are filled by OIS outreach — real members of this network, seated as pillar heads. No leaders are appointed here by default.</p>'}
        <div class="comment-row">
          <input id="seat-handle" placeholder="handle to seat (must be a member)" autocomplete="off">
          <button class="btn-primary" id="seat-btn">Seat member</button>
        </div>
        <p id="seat-error" class="error"></p>
      </div>
      <div class="seat-vote-link">
        <h4>Seat vote (advisory)</h4>
        <p class="muted">The public signals rapport with candidates for this chair. Advisory only — seats are filled by OIS outreach.</p>
        <button class="btn-primary" id="goto-seat-vote">See candidates &amp; vote</button>
      </div>
      <h4>Members (${data.members.length})</h4>
      ${data.members.length ? data.members.map((m) => `
        <div class="member-row"><div class="who"><span class="handle">@${esc(m.handle)}</span> — ${esc(m.display_name)}${m.profession ? ` · ${esc(m.profession)}` : ''}</div></div>`).join('')
        : '<p class="muted">No members in this pillar yet.</p>'}
    </div>`;
  detail.scrollIntoView({ behavior: 'smooth' });
  $('#seat-btn').addEventListener('click', async () => {
    const h = $('#seat-handle').value.trim().toLowerCase();
    try { await api(`/api/pillars/${slug}/secretariat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: h, action: 'seat' }) }); await openPillar(slug); loadPillarGrid(); }
    catch (ex) { $('#seat-error').textContent = ex.message; }
  });
  $('#goto-seat-vote').addEventListener('click', () => showVotesTab(slug));
  detail.querySelectorAll('.seat-remove').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/pillars/${slug}/secretariat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: b.dataset.handle, action: 'remove' }) });
    await openPillar(slug); loadPillarGrid();
  }));
}

// ------------------------------------------------------------ people
let peopleCache = [];
async function loadPeople(q = '') {
  const list = $('#people-list');
  try {
    const data = await api(`/api/profiles${q ? '?q=' + encodeURIComponent(q) : ''}`);
    peopleCache = data.profiles;
    // Follow state needs the feed's following info; fetch per-person via profile view is heavy,
    // so derive from a following-scoped feed is unreliable — instead show Follow buttons that
    // toggle and reflect the server response.
    list.innerHTML = '';
    if (!peopleCache.length) { list.innerHTML = '<p class="empty">No members match. The network starts empty — invite the federation in.</p>'; return; }
    peopleCache.forEach((p) => {
      if (p.handle === me) return;
      const row = document.createElement('div');
      row.className = 'card member-row';
      row.innerHTML = `
        <div class="who"><span class="handle">@${esc(p.handle)}</span> — ${esc(p.display_name)}
          <div class="muted">${esc(p.profession || '')}${p.pillar ? ` · ${esc(pillarName(p.pillar))}` : ''}</div>
          ${p.bio ? `<div>${esc(p.bio)}</div>` : ''}</div>
        <span class="muted">${p.counts.followers} followers · ${p.counts.posts} posts</span>
        <button class="btn-ghost follow-btn" data-handle="${esc(p.handle)}">Follow</button>`;
      list.appendChild(row);
    });
    if (!list.children.length) list.innerHTML = '<p class="empty">Only you here so far.</p>';
  } catch (ex) { list.innerHTML = `<p class="error">${esc(ex.message)}</p>`; }
}
$('#people-search').addEventListener('input', (e) => loadPeople(e.target.value.trim()));
$('#people-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('.follow-btn');
  if (!btn) return;
  const r = await api(`/api/follow/${btn.dataset.handle}`, { method: 'POST' }).catch((ex) => alert(ex.message));
  if (r) btn.textContent = r.following ? 'Following ✓' : 'Follow';
});

// ------------------------------------------------------------ edit profile
$('#edit-profile-btn').addEventListener('click', async () => {
  const p = await api(`/api/profiles/${me}`);
  $('#edit-name').value = p.display_name;
  $('#edit-bio').value = p.bio || '';
  $('#edit-profession').value = p.profession || '';
  $('#edit-pillar').value = p.pillar || '';
  $('#edit-error').textContent = '';
  $('#edit-dialog').showModal();
});
$('#edit-save').addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    await api(`/api/profiles/${me}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      displayName: $('#edit-name').value.trim(), bio: $('#edit-bio').value.trim(),
      profession: $('#edit-profession').value.trim(), pillar: $('#edit-pillar').value,
    }) });
    $('#edit-dialog').close();
    loadFeed();
  } catch (ex) { $('#edit-error').textContent = ex.message; }
});

// ------------------------------------------------------------ boot
(async () => {
  await loadPillars();
  loadMemberCount();
  if (me) {
    // Verify the stored handle still exists (fresh DB = re-join).
    try { await api(`/api/profiles/${me}`); showApp(); }
    catch { me = null; localStorage.removeItem(LS_HANDLE); showGate(); }
  } else showGate();
})();

// Groups — JS to APPEND to app/app.js (after the edit-profile section, before
// the boot IIFE, or at the very end of the file — function declarations are
// hoisted, so placement at the end is safe).
//
// TAB-LOAD CALL: in the tabs click handler (the `$$('#tabs .tab')` block),
// add one line alongside the existing calls:
//   if (btn.dataset.tab === 'videos') loadVideos();
//   if (btn.dataset.tab === 'pillars') loadPillarGrid();
//   if (btn.dataset.tab === 'people') loadPeople();
//   if (btn.dataset.tab === 'groups') loadGroups();
//
// Reuses the existing helpers: esc(), api(), timeFmt(), pillarName().
// The create-form pillar <select> is filled by loadGroups() from the global
// `pillars` array (loaded at boot by loadPillars()).

// ------------------------------------------------------------ groups
let groupsCache = [];
let currentGroupId = null;

async function loadGroups() {
  const list = $('#group-list');
  const detail = $('#group-detail');
  detail.classList.add('hidden');
  currentGroupId = null;
  // Pillar options for the create form (filled once pillars are loaded).
  const pillarSel = $('#group-create-pillar');
  if (pillarSel && !pillarSel.options.length) {
    pillarSel.innerHTML = '<option value="">— No pillar —</option>' +
      pillars.map((p) => `<option value="${esc(p.slug)}">Pillar ${p.number} — ${esc(p.name)}</option>`).join('');
  }
  try {
    const data = await api(`/api/groups?viewer=${encodeURIComponent(me || '')}`);
    groupsCache = data.groups;
    list.innerHTML = '';
    if (!groupsCache.length) {
      list.innerHTML = '<p class="empty">No groups yet. The 16 pillar groups appear here once the network is live — or start a cohort or topic group above.</p>';
      return;
    }
    groupsCache.forEach((g) => {
      const card = document.createElement('article');
      card.className = 'card pillar-card';
      card.innerHTML = `
        <div class="num">${g.kind === 'pillar' ? `PILLAR ${pillars.find((p) => p.slug === g.pillar_slug)?.number ?? ''}`.trim() : g.kind.toUpperCase()}</div>
        <h3>${esc(g.name)}</h3>
        ${g.description ? `<p class="muted">${esc(g.description)}</p>` : ''}
        <div class="chips">
          <span class="chip">${g.visibility === 'private' ? 'Private' : 'Public'}</span>
          ${g.pillar_slug ? `<span class="chip">${esc(pillarName(g.pillar_slug))}</span>` : ''}
          ${g.is_member ? '<span class="chip">Member ✓</span>' : ''}
          ${g.is_admin ? '<span class="chip">Admin</span>' : ''}
        </div>
        <p><strong>${g.member_count}</strong> member${g.member_count === 1 ? '' : 's'}</p>`;
      card.addEventListener('click', () => openGroup(g.id));
      list.appendChild(card);
    });
  } catch (ex) { list.innerHTML = `<p class="error">${esc(ex.message)}</p>`; }
}

async function openGroup(id) {
  const detail = $('#group-detail');
  currentGroupId = id;
  try {
    const g = await api(`/api/groups/${id}?viewer=${encodeURIComponent(me || '')}`);
    detail.classList.remove('hidden');
    detail.innerHTML = `
      <div class="card">
        <h3>${esc(g.name)}</h3>
        <p>${esc(g.description || '')}</p>
        <div class="chips">
          <span class="chip">${g.kind === 'pillar' ? 'Pillar group' : g.kind === 'cohort' ? 'Cohort' : 'Topic'}</span>
          <span class="chip">${g.visibility === 'private' ? 'Private' : 'Public'}</span>
          ${g.pillar_slug ? `<span class="chip">${esc(pillarName(g.pillar_slug))}</span>` : ''}
        </div>
        <p><strong>${g.members.length}</strong> member${g.members.length === 1 ? '' : 's'}</p>
        <div class="composer-row">
          ${g.is_member
            ? `<button class="btn-ghost" id="group-leave-btn">Leave group</button>`
            : `<button class="btn-primary" id="group-join-btn">Join group</button>`}
          <button class="btn-ghost" id="group-back-btn">← All groups</button>
        </div>
        <p id="group-detail-error" class="error"></p>
        ${g.is_admin ? `
          <div class="comment-row">
            <input id="group-add-handle" placeholder="handle to add (must be a member)" autocomplete="off">
            <button class="btn-primary" id="group-add-btn">Add member</button>
          </div>
          <p id="group-add-error" class="error"></p>` : ''}
        <h4>Members</h4>
        ${g.members.length ? g.members.map((m) => `
          <div class="member-row"><div class="who"><span class="handle">@${esc(m.handle)}</span> — ${esc(m.display_name)}
            ${m.role === 'admin' ? '<span class="chip">Admin</span>' : ''}</div>
            <span class="muted">joined ${esc(timeFmt(m.joined_at))}</span></div>`).join('')
          : '<p class="muted">No members yet — be the first to join.</p>'}
        <h4>Discussion</h4>
        ${g.is_member ? `
          <div class="comment-row">
            <input id="group-post-body" maxlength="500" placeholder="Say something to the group (500 characters max)…" autocomplete="off">
            <button class="btn-primary" id="group-post-btn">Post</button>
          </div>
          <p id="group-post-error" class="error"></p>` : '<p class="muted">Join the group to post in the discussion.</p>'}
        <div id="group-post-list" class="feed-list"></div>
        <h4>Polls</h4>
        <div id="group-polls"></div>
      </div>`;
    renderGroupPosts(g.posts);
    renderGroupPolls($('#group-polls'), id);
    detail.scrollIntoView({ behavior: 'smooth' });

    $('#group-back-btn').addEventListener('click', () => { detail.classList.add('hidden'); currentGroupId = null; });
    const joinBtn = $('#group-join-btn');
    if (joinBtn) joinBtn.addEventListener('click', async () => {
      try { await api(`/api/groups/${id}/join`, { method: 'POST' }); loadGroups(); await openGroup(id); }
      catch (ex) { $('#group-detail-error').textContent = ex.message; }
    });
    const leaveBtn = $('#group-leave-btn');
    if (leaveBtn) leaveBtn.addEventListener('click', async () => {
      if (!confirm('Leave this group?')) return;
      try { await api(`/api/groups/${id}/leave`, { method: 'POST' }); loadGroups(); await openGroup(id); }
      catch (ex) { $('#group-detail-error').textContent = ex.message; }
    });
    const addBtn = $('#group-add-btn');
    if (addBtn) addBtn.addEventListener('click', async () => {
      const h = $('#group-add-handle').value.trim().toLowerCase();
      try {
        await api(`/api/groups/${id}/members`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: h }) });
        loadGroups(); await openGroup(id);
      } catch (ex) { $('#group-add-error').textContent = ex.message; }
    });
    const postBtn = $('#group-post-btn');
    if (postBtn) postBtn.addEventListener('click', async () => {
      const input = $('#group-post-body');
      if (!input.value.trim()) return;
      try {
        await api(`/api/groups/${id}/posts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: input.value.trim() }) });
        await openGroup(id);
      } catch (ex) { $('#group-post-error').textContent = ex.message; }
    });
  } catch (ex) {
    detail.classList.remove('hidden');
    detail.innerHTML = `<div class="card"><p class="error">${esc(ex.message)}</p></div>`;
  }
}

function renderGroupPosts(posts) {
  const list = $('#group-post-list');
  if (!list) return;
  if (!posts.length) {
    list.innerHTML = '<p class="empty">No discussion yet. The first word in the room is yours.</p>';
    return;
  }
  list.innerHTML = '';
  posts.forEach((p) => {
    const div = document.createElement('article');
    div.className = 'post';
    div.innerHTML = `
      <div class="post-head">
        <strong>${esc(p.author_display_name)}</strong>
        <span class="handle">@${esc(p.author_handle)}</span>
        <time>${esc(timeFmt(p.created_at))}</time>
      </div>
      <p class="post-body">${esc(p.body)}</p>`;
    list.appendChild(div);
  });
}

$('#group-create-btn').addEventListener('click', async () => {
  const err = $('#group-create-error'); err.textContent = '';
  const name = $('#group-create-name').value.trim();
  try {
    const g = await api('/api/groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        description: $('#group-create-description').value.trim(),
        kind: $('#group-create-kind').value,
        pillar_slug: $('#group-create-pillar').value,
        visibility: $('#group-create-visibility').value,
      }),
    });
    $('#group-create-name').value = '';
    $('#group-create-description').value = '';
    loadGroups();
    openGroup(g.id);
  } catch (ex) { err.textContent = ex.message; }
});

// Events / scheduled sessions — frontend JS for the Obsidian Social Network, Phase 1 MVP.
// APPEND this whole section to the end of app/app.js (after the boot IIFE).
// Reuses the existing helpers: esc, api, headers (via api), timeFmt, pillarName.
// No new globals leak beyond the ones below; no change to identity/auth —
// `me` (localStorage handle, X-Profile-Handle) is the only auth, as elsewhere.
//
// TAB-LOAD HOOK — add ONE line to the existing tabs click handler in app.js:
//   $$('#tabs .tab').forEach((btn) => btn.addEventListener('click', () => {
//     ...
//     if (btn.dataset.tab === 'videos') loadVideos();
//     if (btn.dataset.tab === 'pillars') loadPillarGrid();
//     if (btn.dataset.tab === 'people') loadPeople();
//     if (btn.dataset.tab === 'sessions') loadEvents();   // <-- ADD THIS LINE
//   }));
//
// FEED BANNER HOOK — add ONE line at the top of the existing loadFeed() body:
//     loadLiveNowBanner();
// (loadLiveNowBanner is defined below; it no-ops when the #live-now-banner
// slot is absent, so the feed keeps working if the HTML snippet is not applied.)

// ------------------------------------------------------------ sessions
let eventFilter = { pillar: '', group: '' };
let currentEventId = null;

function fillEventPillars() {
  const opts = '<option value="">— No pillar —</option>' +
    pillars.map((p) => `<option value="${esc(p.slug)}">${p.number}. ${esc(p.name)}</option>`).join('');
  const formSel = $('#event-pillar');
  if (formSel) {
    const cur = formSel.value;
    formSel.innerHTML = opts;
    formSel.value = cur;
  }
  const filterSel = $('#event-pillar-filter');
  if (filterSel) {
    const cur = filterSel.value;
    filterSel.innerHTML = '<option value="">All pillars</option>' +
      pillars.map((p) => `<option value="${esc(p.slug)}">${p.number}. ${esc(p.name)}</option>`).join('');
    filterSel.value = cur;
  }
}
// Group picker (Milestone 1 fix): the group selects are populated from
// /api/groups now that Groups exists — no more raw group-id input.
async function fillEventGroups() {
  const formSel = $('#event-group');
  const filterSel = $('#event-group-filter');
  if (!formSel && !filterSel) return;
  try {
    const data = await api('/api/groups');
    const opts = data.groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
    if (formSel) {
      const cur = formSel.value;
      formSel.innerHTML = '<option value="">— No group —</option>' + opts;
      formSel.value = cur;
    }
    if (filterSel) {
      const cur = filterSel.value;
      filterSel.innerHTML = '<option value="">All groups</option>' + opts;
      filterSel.value = cur;
    }
  } catch { /* group selects stay as-is; events still work ungrouped */ }
}


function eventTimeRange(e) {
  return e.ends_at ? `${timeFmt(e.starts_at)} – ${timeFmt(e.ends_at)}` : timeFmt(e.starts_at);
}
function eventStatusChip(e) {
  if (e.is_live) return '<span class="live-badge">● LIVE NOW</span>';
  if (e.status === 'done') return '<span class="chip">Done</span>';
  if (e.status === 'cancelled') return '<span class="chip">Cancelled</span>';
  return '';
}
function eventCard(e) {
  const div = document.createElement('article');
  div.className = 'card event-card';
  div.dataset.id = e.id;
  div.innerHTML = `
    <div class="post-head">
      <strong>${esc(e.title)}</strong>
      ${eventStatusChip(e)}
      <time>${esc(eventTimeRange(e))}</time>
    </div>
    ${e.pillar_name ? `<span class="chip">${esc(e.pillar_name)}</span>` : ''}
    ${e.group_id !== null && e.group_id !== undefined ? `<span class="chip">Group #${esc(e.group_id)}</span>` : ''}
    <span class="muted">by @${esc(e.created_by)}</span>
    ${e.description ? `<p class="post-body">${esc(e.description)}</p>` : ''}
    <p class="muted">Going ${e.rsvp_counts.going} · Maybe ${e.rsvp_counts.maybe} · Not going ${e.rsvp_counts.not}${e.my_rsvp ? ` · You: ${esc(e.my_rsvp)}` : ''}</p>`;
  div.addEventListener('click', () => openEvent(e.id));
  return div;
}

function renderEventList(el, events, emptyText) {
  if (!el) return;
  el.innerHTML = '';
  if (!events.length) { el.innerHTML = `<p class="empty">${esc(emptyText)}</p>`; return; }
  events.forEach((e) => el.appendChild(eventCard(e)));
}

async function loadEvents() {
  fillEventPillars();
  fillEventGroups();
  const base = new URLSearchParams();
  if (eventFilter.pillar) base.set('pillar', eventFilter.pillar);
  if (eventFilter.group) base.set('group', eventFilter.group);
  if (me) base.set('viewer', me);
  try {
    const [up, past] = await Promise.all([
      api(`/api/events?scope=upcoming&${base.toString()}`),
      api(`/api/events?scope=past&${base.toString()}`),
    ]);
    renderEventList($('#events-upcoming'), up.events, 'No sessions scheduled yet. Schedule the first one above — that is how the Council convenes.');
    renderEventList($('#events-past'), past.events, 'No past sessions yet.');
  } catch (ex) {
    const up = $('#events-upcoming');
    if (up) up.innerHTML = `<p class="error">${esc(ex.message)}</p>`;
  }
}

// "Live now" banner on the Feed tab. Shows the first live session (and how
// many more are live); hidden when nothing is live. There is NO push/email
// service on this stack — this banner plus the Upcoming list IS the MVP
// reminder (see INTEGRATION.md). No-op if the slot was not added to the HTML.
async function loadLiveNowBanner() {
  const slot = $('#live-now-banner');
  if (!slot) return;
  try {
    const data = await api('/api/events?scope=upcoming');
    const live = (data.events || []).filter((e) => e.is_live);
    if (!live.length) { slot.classList.add('hidden'); slot.innerHTML = ''; return; }
    const e = live[0];
    slot.classList.remove('hidden');
    slot.innerHTML = `
      <span class="live-badge">● LIVE NOW</span>
      <strong>${esc(e.title)}</strong>
      <span class="muted">${esc(eventTimeRange(e))}</span>
      ${live.length > 1 ? `<span class="muted">+ ${live.length - 1} more live</span>` : ''}
      <button class="btn-primary" id="live-now-open">View session</button>`;
    $('#live-now-open').addEventListener('click', () => {
      const tab = document.querySelector('#tabs .tab[data-tab="sessions"]');
      if (tab) tab.click();
      openEvent(e.id);
    });
  } catch { slot.classList.add('hidden'); slot.innerHTML = ''; }
}

function renderEventDetail(e) {
  const detail = $('#event-detail');
  if (!detail) return;
  const isCreator = e.created_by === me;
  detail.classList.remove('hidden');
  detail.innerHTML = `
    <div class="card">
      <div class="post-head">
        <h3>${esc(e.title)}</h3>
        ${eventStatusChip(e)}
      </div>
      <p><strong>${esc(eventTimeRange(e))}</strong>
        ${e.pillar_name ? ` · <span class="chip">${esc(e.pillar_name)}</span>` : ''}
        ${e.group_id !== null && e.group_id !== undefined ? ` · <span class="chip">Group #${esc(e.group_id)}</span>` : ''}
      </p>
      <p class="muted">Scheduled by @${esc(e.created_by)}${e.creator_display_name && e.creator_display_name !== e.created_by ? ` (${esc(e.creator_display_name)})` : ''} · ${esc(timeFmt(e.created_at))}</p>
      ${e.description ? `<p>${esc(e.description)}</p>` : ''}
      <h4>Agenda</h4>
      ${e.agenda ? `<p class="event-agenda">${esc(e.agenda)}</p>` : '<p class="muted">No agenda posted yet.</p>'}
      <h4>Who is coming</h4>
      <p>Going <strong>${e.rsvp_counts.going}</strong> · Maybe <strong>${e.rsvp_counts.maybe}</strong> · Not going <strong>${e.rsvp_counts.not}</strong></p>
      <div class="rsvp-row">
        <button class="btn-ghost rsvp-btn ${e.my_rsvp === 'going' ? 'active' : ''}" data-status="going">Going</button>
        <button class="btn-ghost rsvp-btn ${e.my_rsvp === 'maybe' ? 'active' : ''}" data-status="maybe">Maybe</button>
        <button class="btn-ghost rsvp-btn ${e.my_rsvp === 'not' ? 'active' : ''}" data-status="not">Not going</button>
      </div>
      <p class="muted">One RSVP per member — change it any time before the session ends. “Not going” is how you withdraw.</p>
      ${isCreator ? `
        <h4>Session controls (creator only)</h4>
        <div class="rsvp-row">
          <button class="btn-ghost event-status-btn" data-status="live">Mark live</button>
          <button class="btn-ghost event-status-btn" data-status="done">Mark done</button>
          <button class="btn-ghost event-status-btn" data-status="cancelled">Cancel session</button>
          <button class="btn-ghost event-status-btn" data-status="scheduled">Reopen (scheduled)</button>
        </div>
        <p class="muted">There is no delete — cancel a session instead, so the record stays public.</p>` : ''}
      <p id="event-detail-error" class="error"></p>
    </div>`;
  detail.scrollIntoView({ behavior: 'smooth' });
}

async function openEvent(id) {
  currentEventId = id;
  try {
    const e = await api(`/api/events/${id}?viewer=${encodeURIComponent(me || '')}`);
    renderEventDetail(e);
  } catch (ex) {
    const detail = $('#event-detail');
    if (detail) { detail.classList.remove('hidden'); detail.innerHTML = `<p class="error">${esc(ex.message)}</p>`; }
  }
}

// Create form: datetime-local gives local time; new Date(v).toISOString()
// converts it to the ISO UTC the API stores.
$('#event-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#event-error'); err.textContent = '';
  const startsVal = $('#event-starts').value;
  const endsVal = $('#event-ends').value;
  const groupVal = $('#event-group').value.trim();
  try {
    if (!startsVal) throw new Error('Start date and time are required.');
    const ev = await api('/api/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: $('#event-title').value.trim(),
        description: $('#event-description').value.trim(),
        agenda: $('#event-agenda').value.trim(),
        group_id: groupVal === '' ? null : Number(groupVal),
        pillar_slug: $('#event-pillar').value || null,
        starts_at: new Date(startsVal).toISOString(),
        ends_at: endsVal ? new Date(endsVal).toISOString() : null,
      }),
    });
    e.target.reset();
    await loadEvents();
    loadLiveNowBanner();
    openEvent(ev.id);
  } catch (ex) { err.textContent = ex.message; }
});

$('#event-pillar-filter').addEventListener('change', (e) => { eventFilter.pillar = e.target.value; loadEvents(); });
$('#event-group-filter').addEventListener('change', (e) => { eventFilter.group = e.target.value.trim(); loadEvents(); });

// Detail actions (delegated): RSVP buttons + creator status buttons.
$('#event-detail').addEventListener('click', async (e) => {
  const rsvpBtn = e.target.closest('.rsvp-btn');
  const statusBtn = e.target.closest('.event-status-btn');
  if (!currentEventId) return;
  const errEl = $('#event-detail-error');
  try {
    if (rsvpBtn) {
      const ev = await api(`/api/events/${currentEventId}/rsvp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: rsvpBtn.dataset.status }),
      });
      renderEventDetail(ev);
      loadEvents();
      loadLiveNowBanner();
    }
    if (statusBtn) {
      if (statusBtn.dataset.status === 'cancelled' && !confirm('Cancel this session? It stays listed as cancelled.')) return;
      const ev = await api(`/api/events/${currentEventId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: statusBtn.dataset.status }),
      });
      renderEventDetail(ev);
      loadEvents();
      loadLiveNowBanner();
    }
  } catch (ex) { if (errEl) errEl.textContent = ex.message; else alert(ex.message); }
});

// Votes — frontend JS (Milestone 1, Dec 6, 2026)
// APPEND to the end of app/app.js (after the boot IIFE). Reuses the
// existing helpers: esc, api, timeFmt, pillarName, $, $$, me, pillars,
// loadPillars.
//
// TAB-LOAD CALL: in the tabs click handler in app.js, add one line
// alongside the existing ones:
//   if (btn.dataset.tab === 'videos') loadVideos();
//   if (btn.dataset.tab === 'pillars') loadPillarGrid();
//   if (btn.dataset.tab === 'people') loadPeople();
//   if (btn.dataset.tab === 'votes') loadVotes();   <-- ADD

// ------------------------------------------------------------ seat vote
let votePillarSlug = null;

async function loadVotes() {
  const sel = $('#vote-pillar-select');
  if (!pillars.length) {
    try { await loadPillars(); } catch { /* select stays empty; error shows on vote load */ }
  }
  sel.innerHTML = pillars.map((p) => `<option value="${esc(p.slug)}">${p.number}. ${esc(p.name)}</option>`).join('');
  if (votePillarSlug) sel.value = votePillarSlug;
  votePillarSlug = sel.value || null;
  if (votePillarSlug) await loadSeatVote(votePillarSlug);
}

$('#vote-pillar-select').addEventListener('change', (e) => {
  votePillarSlug = e.target.value;
  loadSeatVote(votePillarSlug);
});

async function loadSeatVote(slug) {
  const list = $('#seat-vote-list');
  const summary = $('#seat-vote-summary');
  $('#cand-pillar-name').textContent = pillarName(slug);
  try {
    const data = await api(`/api/pillars/${slug}/candidates?viewer=${encodeURIComponent(me || '')}`);
    summary.textContent = data.total_votes === 0
      ? 'No votes yet — be the first to signal rapport.'
      : `${data.total_votes} vote${data.total_votes === 1 ? '' : 's'} cast. Your vote: ${data.my_vote ? '@' + data.my_vote : 'none yet'}.`;
    if (!data.candidates.length) {
      list.innerHTML = '<p class="empty">No candidates have declared for this seat yet. Stand for it below.</p>';
      return;
    }
    list.innerHTML = '';
    data.candidates.forEach((c) => {
      const card = document.createElement('article');
      card.className = 'card candidate-card';
      card.innerHTML = `
        <h4>@${esc(c.handle)} — ${esc(c.display_name)}</h4>
        ${c.profession ? `<p class="muted">${esc(c.profession)}</p>` : ''}
        <p>${esc(c.statement)}</p>
        ${c.schooling ? `<p><strong>Schooling:</strong> ${esc(c.schooling)}</p>` : ''}
        ${c.background ? `<p><strong>Background:</strong> ${esc(c.background)}</p>` : ''}
        <p><strong>Part of the pillar:</strong> ${esc(c.pillar_part)}</p>
        ${c.mentorship ? `<p><strong>Offers:</strong> ${esc(c.mentorship)}</p>` : ''}
        <p class="muted">Declared ${esc(timeFmt(c.created_at))}</p>
        <div class="vote-row">
          <span class="vote-count">${c.vote_count} vote${c.vote_count === 1 ? '' : 's'}</span>
          <button class="btn-primary vote-btn ${c.voted_by_viewer ? 'voted' : ''}" data-handle="${esc(c.handle)}">${c.voted_by_viewer ? 'Your vote ✓' : 'Vote'}</button>
          ${c.handle === me ? `<button class="btn-ghost withdraw-cand-btn" data-handle="${esc(c.handle)}">Withdraw candidacy</button>` : ''}
        </div>`;
      list.appendChild(card);
    });
  } catch (ex) { list.innerHTML = `<p class="error">${esc(ex.message)}</p>`; }
}

$('#seat-vote-list').addEventListener('click', async (e) => {
  const voteBtn = e.target.closest('.vote-btn');
  const wdBtn = e.target.closest('.withdraw-cand-btn');
  if (voteBtn) {
    try {
      await api(`/api/pillars/${votePillarSlug}/seat-vote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ candidate_handle: voteBtn.dataset.handle }),
      });
      await loadSeatVote(votePillarSlug);
    } catch (ex) { alert(ex.message); }
  }
  if (wdBtn) {
    if (!confirm('Withdraw your candidacy for this seat? Votes cast for you will be removed.')) return;
    try {
      await api(`/api/pillars/${votePillarSlug}/candidates`, { method: 'DELETE' });
      await loadSeatVote(votePillarSlug);
    } catch (ex) { alert(ex.message); }
  }
});

$('#candidate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#candidate-error'); err.textContent = '';
  try {
    await api(`/api/pillars/${votePillarSlug}/candidates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        statement: $('#cand-statement').value.trim(),
        pillar_part: $('#cand-pillar-part').value.trim(),
        schooling: $('#cand-schooling').value.trim(),
        background: $('#cand-background').value.trim(),
        mentorship: $('#cand-mentorship').value.trim(),
      }),
    });
    e.target.reset();
    await loadSeatVote(votePillarSlug);
  } catch (ex) { err.textContent = ex.message; }
});

// Jump to the Votes tab with a pillar pre-selected. Called by the
// seat-vote link on the pillar detail view — see INTEGRATION.md § Pillar
// detail hook. (The tab button itself goes through the normal tabs click
// handler, which calls loadVotes(); this function mirrors that handler's
// show/hide so a pillar link can land directly on the right seat-vote.)
function showVotesTab(slug) {
  votePillarSlug = slug || votePillarSlug;
  $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'votes'));
  $$('.tab-pane').forEach((p) => p.classList.add('hidden'));
  $('#tab-votes').classList.remove('hidden');
  loadVotes();
}

// ------------------------------------------------------------ polls (group context)
// HOOK FOR THE GROUPS FEATURE: renderGroupPolls(container, groupId) renders
// a group's polls — list + vote buttons + public ballot record + create
// form — inside any element the Groups tab passes in. Same-script scope,
// so Groups code calls it directly, no import needed:
//   renderGroupPolls(document.querySelector('#group-polls'), groupId);
// The Groups tab owns when to call it (e.g. when a group is opened); this
// function owns fetching, rendering, voting, and creating.
async function renderGroupPolls(container, groupId) {
  if (!container) return;
  container.dataset.groupId = groupId;
  if (!container.dataset.pollsBound) {
    container.dataset.pollsBound = '1';
    container.addEventListener('click', async (e) => {
      const voteBtn = e.target.closest('.poll-vote-btn');
      const closeBtn = e.target.closest('.poll-close-btn');
      if (voteBtn) {
        try {
          await api(`/api/polls/${voteBtn.dataset.pollId}/vote`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ option_id: Number(voteBtn.dataset.optionId) }),
          });
          await renderGroupPolls(container, container.dataset.groupId);
        } catch (ex) { alert(ex.message); }
      }
      if (closeBtn) {
        if (!confirm('Close this vote? No more ballots can be cast.')) return;
        try {
          await api(`/api/polls/${closeBtn.dataset.pollId}/close`, { method: 'POST' });
          await renderGroupPolls(container, container.dataset.groupId);
        } catch (ex) { alert(ex.message); }
      }
    });
    container.addEventListener('submit', async (e) => {
      if (!e.target.matches('.poll-create-form')) return;
      e.preventDefault();
      const errEl = e.target.querySelector('.poll-create-error');
      errEl.textContent = '';
      const options = e.target.querySelector('.poll-create-options').value
        .split('\n').map((s) => s.trim()).filter(Boolean);
      const quorumVal = e.target.querySelector('.poll-create-quorum').value.trim();
      try {
        await api(`/api/groups/${container.dataset.groupId}/polls`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question: e.target.querySelector('.poll-create-question').value.trim(),
            options,
            quorum: quorumVal === '' ? null : Number(quorumVal),
          }),
        });
        e.target.reset();
        await renderGroupPolls(container, container.dataset.groupId);
      } catch (ex) { errEl.textContent = ex.message; }
    });
  }
  try {
    const data = await api(`/api/groups/${groupId}/polls?viewer=${encodeURIComponent(me || '')}`);
    if (!data.polls.length) {
      container.innerHTML = `
        <p class="empty">No polls in this group yet. Ask the group a question — every ballot is a public record.</p>
        ${pollCreateFormHtml()}`;
      return;
    }
    container.innerHTML = data.polls.map((p) => pollCardHtml(p)).join('') + pollCreateFormHtml();
  } catch (ex) { container.innerHTML = `<p class="error">${esc(ex.message)}</p>`; }
}

function pollCardHtml(p) {
  const pct = (v) => (p.total_ballots ? Math.round((v / p.total_ballots) * 100) : 0);
  const quorumLine = p.quorum === null
    ? ''
    : ` · Quorum ${p.total_ballots}/${p.quorum} ${p.quorum_met ? '— met ✓' : '— not yet met'}`;
  return `
  <article class="card poll-card">
    <h4>${esc(p.question)}</h4>
    <p class="muted">Asked by @${esc(p.created_by)} · ${esc(timeFmt(p.created_at))} · ${p.status === 'open' ? 'Open' : 'Closed'}${quorumLine}</p>
    <div class="poll-options">
      ${p.options.map((o) => `
        <button class="btn-ghost poll-vote-btn ${p.my_ballot === o.id ? 'my-ballot' : ''}"
          data-poll-id="${p.id}" data-option-id="${o.id}" ${p.status !== 'open' ? 'disabled' : ''}>
          ${esc(o.label)} — ${o.votes} vote${o.votes === 1 ? '' : 's'} (${pct(o.votes)}%)${p.my_ballot === o.id ? ' · your ballot ✓' : ''}
        </button>`).join('')}
    </div>
    <details class="ballot-list">
      <summary>Ballots (${p.total_ballots}) — public record</summary>
      ${p.ballots.length
        ? p.ballots.map((b) => `<p><span class="handle">@${esc(b.handle)}</span> voted <strong>${esc(b.option_label)}</strong> · ${esc(timeFmt(b.created_at))}</p>`).join('')
        : '<p class="muted">No ballots yet.</p>'}
    </details>
    ${p.created_by === me && p.status === 'open'
      ? `<button class="btn-ghost poll-close-btn" data-poll-id="${p.id}">Close vote</button>` : ''}
  </article>`;
}

function pollCreateFormHtml() {
  return `
  <form class="card poll-create-form">
    <h4>Ask this group a question</h4>
    <label>Question <input class="poll-create-question" maxlength="300" required placeholder="What should the group decide?"></label>
    <label>Options — one per line, 2 to 10
      <textarea class="poll-create-options" rows="3" required placeholder="Yes&#10;No&#10;Abstain"></textarea>
    </label>
    <label>Quorum (optional — number of ballots needed for the vote to count)
      <input class="poll-create-quorum" type="number" min="1" step="1" placeholder="Leave blank for no quorum">
    </label>
    <p class="poll-create-error error"></p>
    <button class="btn-primary" type="submit">Create poll</button>
  </form>`;
}
