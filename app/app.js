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
