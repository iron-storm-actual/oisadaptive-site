// Obsidian Social Network — Council Chamber client (Phase 2, Milestone 1).
// Vanilla JS ES module, no bundler. LiveKit JS SDK pinned:
//   livekit-client@2.26.2 (latest stable, published 2026-12-02)
// One room: 'council-chamber'. The Diaspora Council (TENTATIVE name) convenes
// the 16 pillar secretariats here, Hollywood Squares style — a 3x3 grid,
// centre square = whoever holds the floor.
//
// Roles (enforced by the token — see POST /api/chamber/token):
//   chair    — runs the room, recognises speakers, controls the floor, mutes.
//   speaker  — holds the floor (granted by the chair via /api/chamber/floor).
//   panelist — speaks when recognised (mic live only while holding the floor).
//   audience — watches, raises a hand, submits written questions. The token
//              sets canPublish: false explicitly, so audience CANNOT publish
//              audio/video/data no matter what this client does.
// Floor discipline for panelists (mic live only while holding the floor) is
// enforced in this client; the chair can server-mute anyone via
// POST /api/chamber/mute. A modified client unmuting out of turn is a known
// Milestone 1 limitation — the hard server gate is the publish permission.
import { Room, RoomEvent, Track } from 'https://cdn.jsdelivr.net/npm/livekit-client@2.26.2/+esm';

const $ = (s) => document.querySelector(s);
const LS_HANDLE = 'obsidian_handle';
const CHAMBER_ROOM = 'council-chamber';
const PAGE_SIZE = 9; // 3x3 grid; centre tile is always the floor-holder.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let room = null;          // livekit Room, null when not joined
let myRole = null;        // effective role from the token endpoint
let myHandle = null;
let floorHolder = null;   // handle holding the floor (null = chair holds it)
let chairHandle = null;
let hands = new Set();    // handles with a raised hand
let page = 0;             // pager over the non-centre participants
let localMic = null;      // LocalAudioTrack
let localCam = null;      // LocalVideoTrack
let micOn = false;
let camOn = false;
let handRaised = false;
let speaking = new Set(); // identities currently speaking
let stateTimer = null;
let knownRoles = new Map(); // handle -> stored chamber role (from /api/chamber/state)

const me = () => localStorage.getItem(LS_HANDLE) || null;
const canPublish = () => myRole === 'chair' || myRole === 'speaker' || myRole === 'panelist';
const iHoldFloor = () => myRole === 'chair' || floorHolder === myHandle;
const maySpeak = () => canPublish() && iHoldFloor();

// ------------------------------------------------------------ api helpers
async function chamberApi(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { ...(me() ? { 'X-Profile-Handle': me() } : {}), ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}
function setStatus(msg, isError = false) {
  const el = $('#chamber-status');
  el.textContent = msg;
  el.classList.toggle('error', isError);
}

// ------------------------------------------------------------ participants
// identity -> { identity, handle, name, role, isLocal, audio, video, joinedAt }
const participants = new Map();
let joinSeq = 0;

function roleOf(handle) {
  if (!handle) return 'audience';
  if (handle === myHandle && myRole) return myRole;
  if (knownRoles.has(handle)) return knownRoles.get(handle);
  if (handle === chairHandle) return 'chair';
  if (handle === floorHolder) return 'speaker';
  return 'audience'; // no stored row means audience — the default
}
// The grid holds the seats (chair, speaker, panelists). Audience members
// join the room to watch; they are listed below, not given a square.
function gridEligible(rec) {
  return rec.handle ? roleOf(rec.handle) !== 'audience' : false;
}
function upsertParticipant(p, isLocal = false) {
  const handle = p.metadata || null;
  const existing = participants.get(p.identity);
  const rec = existing || { identity: p.identity, joinedAt: joinSeq++, audio: null, video: null };
  rec.handle = handle;
  rec.name = p.name || handle || p.identity.slice(0, 8);
  rec.isLocal = isLocal;
  rec.role = handle ? roleOf(handle) : 'audience';
  participants.set(p.identity, rec);
  return rec;
}
function removeParticipant(identity) {
  participants.delete(identity);
  speaking.delete(identity);
}
function orderedParticipants() {
  // Centre first, then everyone else in join order. Audience is not seated.
  const all = [...participants.values()].filter(gridEligible);
  const centreHandle = floorHolder || chairHandle;
  const centre = all.find((p) => p.handle && p.handle === centreHandle);
  const rest = all.filter((p) => p !== centre).sort((a, b) => a.joinedAt - b.joinedAt);
  return { centre: centre || null, rest };
}
function pageCount() {
  const { rest } = orderedParticipants();
  return Math.max(1, Math.ceil(rest.length / (PAGE_SIZE - 1)));
}

// ------------------------------------------------------------ grid
function renderGrid() {
  const grid = $('#chamber-grid');
  const { centre, rest } = orderedParticipants();
  const pages = pageCount();
  if (page >= pages) page = pages - 1;
  const slice = rest.slice(page * (PAGE_SIZE - 1), (page + 1) * (PAGE_SIZE - 1));
  // Centre tile goes 5th in DOM order (the middle of the 3x3) when there are
  // at least 4 others on the page; with fewer, it sits after them.
  const tiles = slice.map((p) => tileHtml(p, false));
  if (centre) tiles.splice(Math.min(4, tiles.length), 0, tileHtml(centre, true));
  grid.innerHTML = tiles.join('') ||
    (participants.size
      ? '<p class="empty">The seats are empty — the chair and panelists take the squares; the audience watches from the list below.</p>'
      : '<p class="empty">Nobody in the room yet. Join to take a square.</p>');
  // Attach live video tracks to their tiles.
  [...participants.values()].forEach((rec) => {
    if (!rec.video) return;
    const slot = grid.querySelector(`[data-tile="${esc(rec.identity)}"] .tile-video`);
    if (slot && !slot.srcObject) rec.video.attach(slot);
  });
  $('#chamber-page-label').textContent =
    `Page ${page + 1} of ${pages} — ${participants.size} in the room${rest.length + (centre ? 1 : 0) > PAGE_SIZE ? ' — 9 on screen, the rest a tap away' : ''}`;
  $('#chamber-prev').disabled = page <= 0;
  $('#chamber-next').disabled = page >= pages - 1;
  renderPeople();
}
function tileHtml(rec, isCentre) {
  const role = rec.handle ? roleOf(rec.handle) : 'audience';
  const raised = rec.handle && hands.has(rec.handle);
  const isSpeaking = speaking.has(rec.identity);
  const initials = (rec.name || '?').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  return `<div class="chamber-tile${isCentre ? ' centre' : ''}${isSpeaking ? ' speaking' : ''}${rec.isLocal ? ' self' : ''}" data-tile="${esc(rec.identity)}">
    ${rec.video ? '<video class="tile-video" autoplay muted playsinline></video>'
      : `<div class="tile-avatar">${esc(initials)}</div>`}
    <div class="tile-meta">
      <strong>${esc(rec.name)}</strong>
      ${rec.handle ? `<span class="handle">@${esc(rec.handle)}</span>` : ''}
      <span class="chip role-${role}">${role.toUpperCase()}</span>
      ${isCentre ? '<span class="chip floor-badge">FLOOR</span>' : ''}
      ${rec.isLocal ? '<span class="chip">YOU</span>' : ''}
      ${raised ? '<span class="chip hand-badge">✋ HAND</span>' : ''}
      ${rec.audio && rec.audio.isMuted ? '<span class="chip">MUTED</span>' : ''}
    </div>
  </div>`;
}
function renderPeople() {
  const list = $('#chamber-people');
  const rows = [...participants.values()].sort((a, b) => a.joinedAt - b.joinedAt);
  list.innerHTML = rows.length ? rows.map((p) => {
    const raised = p.handle && hands.has(p.handle);
    const isChair = p.handle === chairHandle;
    const isFloor = p.handle && p.handle === floorHolder;
    const controls = (myRole === 'chair' && !p.isLocal && p.handle) ? `
      <span class="chair-controls">
        ${!isFloor ? `<button class="btn-ghost" data-act="floor" data-handle="${esc(p.handle)}">Grant floor</button>` : ''}
        <button class="btn-ghost" data-act="panelist" data-handle="${esc(p.handle)}">Panelist</button>
        <button class="btn-ghost" data-act="audience" data-handle="${esc(p.handle)}">Audience</button>
        <button class="btn-ghost" data-act="mute" data-handle="${esc(p.handle)}">Mute</button>
      </span>` : '';
    return `<div class="member-row"><div class="who"><span class="handle">@${esc(p.handle || p.identity.slice(0, 8))}</span> — ${esc(p.name)}
      <span class="chip role-${p.handle ? roleOf(p.handle) : 'audience'}">${(p.handle ? roleOf(p.handle) : 'audience').toUpperCase()}</span>
      ${isFloor ? '<span class="chip floor-badge">FLOOR</span>' : ''}${raised ? '<span class="chip hand-badge">✋</span>' : ''}
      ${p.isLocal ? '<span class="chip">YOU</span>' : ''}</div>${controls}</div>`;
  }).join('') : '<p class="muted">Nobody in the room yet.</p>';
  $('#chair-panel').classList.toggle('hidden', myRole !== 'chair');
  if (myRole === 'chair') {
    $('#chamber-floor-label').textContent = floorHolder ? `Floor: @${floorHolder}` : 'Floor: the chair';
  }
}

// ------------------------------------------------------------ floor + hands
function applyFloorRule() {
  // Panelists/speakers may only have a live mic while holding the floor.
  // The chair may always speak. Audience has no mic track at all.
  if (!localMic) return;
  const allowed = maySpeak();
  if (!allowed && micOn) {
    localMic.mute();
    micOn = false;
    $('#chamber-mic').textContent = '🎙️ Mic off — waiting for the floor';
    $('#chamber-mic').disabled = true;
  } else if (allowed) {
    $('#chamber-mic').disabled = false;
  }
}
async function broadcast(msg) {
  if (!room || !canPublish()) return;
  try {
    await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable: true });
  } catch (e) { /* data publish is best-effort for floor/hand signals */ }
}
function onData(payload, participant) {
  let msg;
  try { msg = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
  if (msg.type === 'hand' && msg.handle) {
    if (msg.raised) hands.add(msg.handle); else hands.delete(msg.handle);
    renderGrid();
  }
  if (msg.type === 'floor') {
    floorHolder = msg.holder || null;
    applyFloorRule();
    renderGrid();
  }
  if (msg.type === 'mute-request' && msg.target === myHandle && localMic) {
    localMic.mute();
    micOn = false;
    $('#chamber-mic').textContent = '🎙️ Mic off';
    renderGrid();
  }
}

// ------------------------------------------------------------ state
async function refreshState() {
  try {
    const s = await chamberApi('/api/chamber/state');
    chairHandle = s.chair;
    knownRoles = new Map(s.roles.map((r) => [r.handle, r.role]));
    floorHolder = (s.roles.find((r) => r.role === 'speaker') || {}).handle || null;
    const qs = $('#chamber-questions');
    qs.innerHTML = s.questions.length ? s.questions.map((q) =>
      `<div class="comment"><span class="handle">@${esc(q.author_handle)}</span> ${esc(q.body)}</div>`).join('')
      : '<p class="muted">No written questions yet. Audience members can submit one below.</p>';
    // Re-derive roles on tiles, then re-apply the floor rule.
    [...participants.values()].forEach((rec) => { if (rec.handle) rec.role = roleOf(rec.handle); });
    applyFloorRule();
    renderGrid();
  } catch (e) { /* state refresh is best-effort while in the room */ }
}

// ------------------------------------------------------------ join / leave
async function joinChamber() {
  const handle = me();
  if (!handle) { setStatus('Claim a handle first — the chamber is for members.', true); return; }
  if (room) return;
  setStatus('Joining the chamber…');
  try {
    const requested = $('#chamber-role').value;
    const res = await chamberApi('/api/chamber/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: CHAMBER_ROOM, role: requested }),
    });
    myRole = res.role;
    myHandle = handle;
    const state = await chamberApi('/api/chamber/state');
    chairHandle = state.chair;
    knownRoles = new Map(state.roles.map((r) => [r.handle, r.role]));
    floorHolder = (state.roles.find((r) => r.role === 'speaker') || {}).handle || null;

    room = new Room({ adaptiveStream: true, dynacast: true });
    room.on(RoomEvent.ParticipantConnected, (p) => { upsertParticipant(p); renderGrid(); });
    room.on(RoomEvent.ParticipantDisconnected, (p) => { removeParticipant(p.identity); renderGrid(); });
    room.on(RoomEvent.TrackSubscribed, (track, _pub, p) => {
      const rec = upsertParticipant(p);
      if (track.kind === Track.Kind.Audio) rec.audio = track;
      if (track.kind === Track.Kind.Video) rec.video = track;
      renderGrid();
    });
    room.on(RoomEvent.TrackUnsubscribed, (track, _pub, p) => {
      const rec = participants.get(p.identity);
      if (!rec) return;
      if (track.kind === Track.Kind.Audio) rec.audio = null;
      if (track.kind === Track.Kind.Video) rec.video = null;
      renderGrid();
    });
    room.on(RoomEvent.TrackMuted, (_pub, p) => renderGrid());
    room.on(RoomEvent.TrackUnmuted, (_pub, p) => renderGrid());
    room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      speaking = new Set(speakers.map((s) => s.identity));
      renderGrid();
    });
    room.on(RoomEvent.DataReceived, onData);
    room.on(RoomEvent.Disconnected, () => { leaveChamber(true); });

    await room.connect(res.url, res.token);
    upsertParticipant(room.localParticipant, true);
    // Existing participants (already in the room when we joined).
    room.remoteParticipants.forEach((p) => upsertParticipant(p));

    if (myRole !== 'audience') {
      // Publish mic + camera muted/off to start; the toggles bring them up.
      // The floor rule keeps a panelist muted until the chair grants the floor.
      try {
        localMic = await room.localParticipant.createAudioTrack();
        await room.localParticipant.publishTrack(localMic);
        await localMic.mute();
      } catch (e) { localMic = null; }
      try {
        localCam = await room.localParticipant.createVideoTrack();
        await room.localParticipant.publishTrack(localCam);
        await localCam.mute();
      } catch (e) { localCam = null; }
    }
    applyFloorRule();
    await refreshState();
    renderGrid();

    $('#chamber-join').classList.add('hidden');
    $('#chamber-role').disabled = true;
    $('#chamber-leave').classList.remove('hidden');
    $('#chamber-mic').classList.remove('hidden');
    $('#chamber-cam').classList.remove('hidden');
    $('#chamber-hand').classList.remove('hidden');
    $('#chamber-mic').disabled = !maySpeak();
    $('#chamber-mic').textContent = maySpeak() ? '🎙️ Mic off' : '🎙️ Mic off — waiting for the floor';
    $('#chamber-cam').disabled = !canPublish();
    const note = requested !== myRole
      ? `Joined as ${myRole} — you asked for ${requested}${myRole === 'audience' && chairHandle ? `; the chair is @${chairHandle}` : ''}.`
      : `Joined as ${myRole}.`;
    setStatus(`${note} ${myRole === 'chair' ? 'You hold the chair — grant the floor from the participant list.' : ''}`);
    stateTimer = setInterval(refreshState, 20000);
  } catch (e) {
    room = null;
    myRole = null;
    setStatus(`Could not join: ${e.message}`, true);
  }
}

async function leaveChamber(disconnected = false) {
  if (room && !disconnected) {
    try { await room.disconnect(); } catch { /* already gone */ }
  }
  room = null;
  myRole = null;
  myHandle = null;
  floorHolder = null;
  hands = new Set();
  handRaised = false;
  speaking = new Set();
  page = 0;
  localMic = null;
  localCam = null;
  micOn = false;
  camOn = false;
  participants.clear();
  if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
  renderGrid();
  $('#chamber-join').classList.remove('hidden');
  $('#chamber-role').disabled = false;
  $('#chamber-leave').classList.add('hidden');
  $('#chamber-mic').classList.add('hidden');
  $('#chamber-cam').classList.add('hidden');
  $('#chamber-hand').classList.add('hidden');
  $('#chamber-hand').textContent = '✋ Raise hand';
  $('#chair-panel').classList.add('hidden');
  if (!disconnected) setStatus('Left the chamber.');
}

// ------------------------------------------------------------ controls
$('#chamber-join').addEventListener('click', joinChamber);
$('#chamber-leave').addEventListener('click', () => leaveChamber());
$('#chamber-prev').addEventListener('click', () => { if (page > 0) { page--; renderGrid(); } });
$('#chamber-next').addEventListener('click', () => { page++; renderGrid(); });

$('#chamber-mic').addEventListener('click', async () => {
  if (!localMic || !maySpeak()) return;
  if (micOn) { await localMic.mute(); micOn = false; $('#chamber-mic').textContent = '🎙️ Mic off'; }
  else { await localMic.unmute(); micOn = true; $('#chamber-mic').textContent = '🎙️ Mic on'; }
  renderGrid();
});
$('#chamber-cam').addEventListener('click', async () => {
  if (!localCam) return;
  if (camOn) { await localCam.mute(); camOn = false; $('#chamber-cam').textContent = '📷 Camera off'; }
  else { await localCam.unmute(); camOn = true; $('#chamber-cam').textContent = '📷 Camera on'; }
  renderGrid();
});
$('#chamber-hand').addEventListener('click', async () => {
  handRaised = !handRaised;
  if (handRaised) hands.add(myHandle); else hands.delete(myHandle);
  $('#chamber-hand').textContent = handRaised ? '✋ Hand raised — lower it' : '✋ Raise hand';
  await broadcast({ type: 'hand', handle: myHandle, raised: handRaised });
  renderGrid();
});

// Chair controls (delegated from the participant list).
$('#chamber-people').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn || myRole !== 'chair') return;
  const handle = btn.dataset.handle;
  const act = btn.dataset.act;
  try {
    if (act === 'floor') {
      await chamberApi('/api/chamber/floor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle }) });
      floorHolder = handle;
      await broadcast({ type: 'floor', holder: handle });
      setStatus(`Floor granted to @${handle}.`);
    } else if (act === 'panelist' || act === 'audience') {
      await chamberApi('/api/chamber/role', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle, role: act }) });
      if (act === 'audience' && floorHolder === handle) {
        floorHolder = null;
        await broadcast({ type: 'floor', holder: null });
      }
      setStatus(`@${handle} is now ${act}. They re-join (or refresh their token) to pick it up.`);
    } else if (act === 'mute') {
      const r = await chamberApi('/api/chamber/mute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle }) });
      await broadcast({ type: 'mute-request', target: handle });
      setStatus(r.note || `@${handle} muted (${r.muted.length} audio track${r.muted.length === 1 ? '' : 's'}).`);
    }
    await refreshState();
  } catch (ex) { setStatus(ex.message, true); }
});
$('#chamber-clear-floor').addEventListener('click', async () => {
  if (myRole !== 'chair') return;
  try {
    await chamberApi('/api/chamber/floor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: null }) });
    floorHolder = null;
    await broadcast({ type: 'floor', holder: null });
    await refreshState();
    setStatus('Floor cleared — back to the chair.');
  } catch (ex) { setStatus(ex.message, true); }
});

// Written questions (audience → council).
$('#chamber-ask').addEventListener('click', async () => {
  const input = $('#chamber-question');
  const text = input.value.trim();
  if (!text) return;
  try {
    await chamberApi('/api/chamber/questions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: text }) });
    input.value = '';
    await refreshState();
  } catch (ex) { setStatus(ex.message, true); }
});

// ------------------------------------------------------------ boot
(async () => {
  try { await refreshState(); } catch { /* chamber state loads when joined */ }
  renderGrid();
  if (!me()) setStatus('Claim a handle on the network first, then join the chamber.');
})();
