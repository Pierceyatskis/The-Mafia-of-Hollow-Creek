// Hollow Creek - multiplayer lobby + game server
// ------------------------------------------------
// Lobby (create/join/leave/roster) plus a server-authoritative game, driven by
// the pure-logic engine in game.js. Clients never see full state - only their
// own redacted view (see game.js's getPlayerView).

const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const G = require('./game.js');
const Profanity = require('./profanity.js');
const Scoring = require('./scoring.js');

const PORT = process.env.PORT || 8080;

// Phase durations. Server owns these - clients render a countdown from
// phaseEndsAt, they never run their own independent clock. Discussion and
// voting time are also host-configurable per room (see sanitizeDurationMs
// below and room.discussMs/room.voteMs) - these constants are just the
// defaults a room falls back to until the host picks something else.
const START_COUNTDOWN_MS = Number(process.env.START_COUNTDOWN_MS) || 9000;
const NIGHT_DURATION_MS = Number(process.env.NIGHT_DURATION_MS) || 60000;
const DAY_DISCUSS_DURATION_MS = Number(process.env.DAY_DISCUSS_DURATION_MS) || 90000;
// Once every living player has locked in their night choice, hold the night screen this long before resolving so the change to morning is a clean transition instead of an instant flash.
// Same idea for the day vote: results appear this long after the last vote is cast.
const DAY_VOTE_EARLY_RESOLVE_DELAY_MS = process.env.DAY_VOTE_EARLY_RESOLVE_DELAY_MS !== undefined ? Number(process.env.DAY_VOTE_EARLY_RESOLVE_DELAY_MS) : 1000;
const NIGHT_EARLY_RESOLVE_DELAY_MS = process.env.NIGHT_EARLY_RESOLVE_DELAY_MS !== undefined ? Number(process.env.NIGHT_EARLY_RESOLVE_DELAY_MS) : 3000;
const DAY_VOTE_DURATION_MS = Number(process.env.DAY_VOTE_DURATION_MS) || 105000; // was 45s - extended by an extra minute of actual voting time
const DAY_REVEAL_DURATION_MS = Number(process.env.DAY_REVEAL_DURATION_MS) || 12000;
const FARMER_REVENGE_DURATION_MS = Number(process.env.FARMER_REVENGE_DURATION_MS) || 40000;
const MIN_DISCUSS_SECONDS = 30, MAX_DISCUSS_SECONDS = 300;
const MIN_VOTE_SECONDS = 30, MAX_VOTE_SECONDS = 300;
// Voice/stage feature - off unless a host explicitly turns it on for their room.
const DEFAULT_VOICE_ENABLED = false;
const STAGE_TURN_SECONDS = 15;          // default - the host can change it per room (room.stageTurnMs)
const MIN_STAGE_TURN_SECONDS = 10, MAX_STAGE_TURN_SECONDS = 120;
function stageTurnMs(room) { return (room && room.stageTurnMs) || STAGE_TURN_SECONDS * 1000; }
const DONATE_SECONDS = 5;

// Clamps a host-supplied seconds value into range and converts to ms,
// falling back to the given default for anything not a finite number.
function sanitizeDurationMs(raw, minSeconds, maxSeconds, defaultMs) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return defaultMs;
  return Math.max(minSeconds, Math.min(maxSeconds, Math.round(n))) * 1000;
}

const TOGGLEABLE_ROLES = G.SPECIAL_ROLES.filter(r => r !== 'Mafia');

// Commit the running server was actually built from - lets the client
// show a version tag so it's possible to tell from the live page alone
// whether a push has rolled out yet, instead of guessing from a
// stale-looking screen. Railway sets RAILWAY_GIT_COMMIT_SHA on every
// deploy; falling back to `git rev-parse HEAD` covers local dev (and any
// other host that doesn't set that var but still ships the .git dir).
let GIT_SHA = process.env.RAILWAY_GIT_COMMIT_SHA || '';
if (!GIT_SHA) {
  try {
    GIT_SHA = require('child_process').execSync('git rev-parse HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch (e) {
    GIT_SHA = '';
  }
}

// ---- tiny static file server for the client page ----
const server = http.createServer((req, res) => {
  if (req.url === '/api/version') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ sha: GIT_SHA || null, short: GIT_SHA ? GIT_SHA.slice(0, 7) : null }));
    return;
  }
  // Ignore any ?query (cache-busting like tutorial.js?v=2) and never serve outside public/.
  let urlPath = '/';
  try { urlPath = decodeURIComponent((req.url || '/').split('?')[0].split('#')[0]); } catch (e) { urlPath = '/'; }
  if (urlPath === '/') urlPath = '/index.html';
  const publicDir = path.join(__dirname, 'public');
  const filePath = path.join(publicDir, urlPath);
  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    const MIME_TYPES = { '.js': 'application/javascript', '.mp3': 'audio/mpeg', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.css': 'text/css', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json' };
    const type = MIME_TYPES[ext] || 'text/html';
    res.writeHead(200, { 'Content-Type': type });
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server, maxPayload: 64 * 1024 });      // nothing legitimate is bigger than a few KB; the library default is 100 MB

// In-memory room store. Resets if the server restarts - that's a deliberate,
// documented decision for now (real persistence is a later step).
// Shape: { players: [{id, name, socket}], hostId, started, state, timer, phaseEndsAt,
//          nightSubmitted: Set, dayVoteSubmitted: Set }
const rooms = {};

function makeRoomCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O, avoids confusion
  let code;
  do {
    code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
  } while (rooms[code]);
  return code;
}

function makePlayerId() {
  return Math.random().toString(36).slice(2, 10);
}

// Names that would read as a pronoun or a stand-in inside chat, vote lines and
// "you" labels ("I think it's you", "he voted for me") - letters-only compare,
// so "You!", "he" and "No One" are all caught.
// Longest player name. The name strip on a player-grid tile is 98px of usable
// width (106px box minus 4px padding each side) in 11px bold uppercase Special
// Elite, which measures 6.4px per character on average and 7.4px for the
// widest letters (W). 14 characters is the most that keeps ordinary names
// ("Walt Pemberton", 95px) fully readable instead of cut off with an ellipsis,
// and even 13 W's in a row (96px) still fit. Client mirrors this.
const MAX_NAME_LENGTH = 14;
const CONFUSING_NAMES = new Set([
  'you', 'your', 'yours', 'yourself', 'me', 'my', 'mine', 'myself', 'i', 'im', 'ill', 'we', 'us', 'our', 'ours', 'ourselves',
  'he', 'him', 'his', 'himself', 'she', 'her', 'hers', 'herself', 'they', 'them', 'their', 'theirs', 'themselves',
  'it', 'its', 'itself', 'self', 'noone', 'nobody', 'everyone', 'everybody', 'someone', 'somebody', 'anyone', 'anybody',
  'all', 'none', 'unknown', 'host', 'owner', 'admin', 'moderator', 'mod', 'system', 'server'
]);
function isConfusingName(name) {
  return CONFUSING_NAMES.has(String(name || '').toLowerCase().replace(/[^a-z]/g, ''));
}
// "Host"/"Owner" are real badges the server hands out (see roster/gameState
// isHost/isOwner) - a player typing them into their own name must not be able
// to dress up as one, so those words (bare or bracketed) are stripped.
// The Tag of Shame: a visible red badge on a player's name. Handed out
// automatically when someone tries a banned name, and by the verified owner on
// request. Every reason shows the same word - UNAPPROVED - the key just records why.
const SHAME_LABELS = {
  confusing: 'Unapproved',  // tried a pronoun / stand-in name (You, me, he, No One...)
  offensive: 'Unapproved', // tried a name with language that is not allowed
  poser: 'Unapproved',     // tried to dress their name up as Host/Owner/Admin
  impostor: 'Unapproved',  // tried to be the owner without the code
  owner: 'Unapproved'       // applied by the owner
};
function shameLabel(room, id) {
  return SHAME_LABELS[room.shame && room.shame.get(id)] || null;
}
// Returns { name, shame } - shame is null for an ordinary name, otherwise the
// SHAME_LABELS key for why this one was replaced/stripped.
function checkName(raw, ownerKey) {
  let name = String(raw || '').replace(/[\u0000-\u001f]/g, '').trim();
  const stripped = name.replace(/[\[(<{]?\b(?:host|owner|admin|moderator)\b[\])>}]?/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH).trim();
  const triedBadge = /\b(?:host|owner|admin|moderator)\b/i.test(name);
  name = stripped;
  if (!name) return { name: 'Player ' + (100 + Math.floor(Math.random() * 900)), shame: triedBadge ? 'poser' : null };
  if (isConfusingName(name)) return { name: 'Player ' + (100 + Math.floor(Math.random() * 900)), shame: 'confusing' };
  if (!Profanity.isClean(name)) return { name: 'Player ' + (100 + Math.floor(Math.random() * 900)), shame: 'offensive' };
  // With OWNER_KEY configured the owner's name is reserved: anyone typing it
  // without the matching code gets a visibly different name instead of a
  // lookalike of the real one - and the Tag of Shame.
  if (name.toLowerCase() === OWNER_NAME && process.env.OWNER_KEY && !isOwnerIdentity(name, ownerKey)) return { name: name + ' 2', shame: 'impostor' };
  return { name, shame: triedBadge ? 'poser' : null };
}
function sanitizeName(raw, ownerKey) {
  return checkName(raw, ownerKey).name;
}
// Used by every way into a room: sanitizes, and parks the shame reason on the
// socket for createRoom/joinRoom to attach to the new player's id.
function nameForSocket(socket, raw) {
  const r = checkName(raw, socket.ownerKey);
  socket.pendingShame = r.shame;
  socket.ownerVerified = isOwnerIdentity(r.name, socket.ownerKey);
  return r.name;
}

// The Owner badge is for the game's owner, who plays as "Pierce". A username
// is something any client can type, so when OWNER_KEY is set on the server
// the badge ALSO requires that key (the owner's browser sends it - see the
// client's ownerKey handling); without OWNER_KEY set, the name alone earns it.
const OWNER_NAME = 'pierce';
function isOwnerIdentity(name, key) {
  if (String(name || '').trim().toLowerCase() !== OWNER_NAME) return false;
  const required = process.env.OWNER_KEY;
  return !required || String(key || '') === required;
}
function readOwnerKey(raw) {
  return typeof raw === 'string' ? raw.slice(0, 128) : '';
}

// Both values ride back out to every other client and land straight in an
// HTML attribute (avatarHTML's inline style="...background:COLOR;" and an
// <img src> built from IMG[avatarKey]) - strict allowlists here, not just
// truncation, so a hostile client can't break out of that attribute.
function sanitizeColor(raw) {
  const s = String(raw || '');
  return /^#[0-9a-fA-F]{3,8}$/.test(s) ? s : null;
}
// avatarOwner1 is the owner-only profile picture: accepted only for a verified
// owner (socket.ownerVerified, set when their name/key were checked), dropped
// to "no picture" for anyone else who asks for it.
const OWNER_AVATAR_KEYS = new Set(['avatarOwner1']);
function sanitizeAvatarKey(raw, ownerVerified) {
  const s = String(raw || '');
  if (OWNER_AVATAR_KEYS.has(s)) return ownerVerified ? s : null;
  return /^avatar[0-9]{1,3}$/.test(s) ? s : null;
}

// Fixed set, confirmed final - a kick or host-mute must pick one of these
// (an 'other' pick also carries a free-text note, sanitizeModerationNote below).
const MODERATION_REASON_LABELS = {
  'toxic': 'Toxic behavior',
  'inappropriate-name': 'Inappropriate name',
  'inappropriate-language': 'Inappropriate language',
  'other': 'Other'
};
function sanitizeModerationReason(raw) {
  const s = String(raw || '');
  return Object.prototype.hasOwnProperty.call(MODERATION_REASON_LABELS, s) ? s : null;
}
function sanitizeModerationNote(raw) {
  const note = String(raw || '').trim().slice(0, 200);
  return Profanity.isClean(note) ? note : '';
}

function sanitizeRolesConfig(raw) {
  const roles = Object.assign({}, G.DEFAULT_ROLES_CONFIG);
  if (raw && typeof raw === 'object') {
    TOGGLEABLE_ROLES.forEach(r => {
      if (typeof raw[r] === 'boolean') roles[r] = raw[r];
    });
  }
  return roles;
}

function createRoom(socket, name, isPublic, avatarKey, color, initialVoiceEnabled, gameIconKey) {
  const code = makeRoomCode();
  const id = makePlayerId();
  // draftConfig: the host's in-progress (not yet started) setup-screen
  // choices - null until the host's client sends its first hostConfigUpdate.
  // Lets a waiting (non-host) player see live seat/mafia/role choices
  // instead of nothing at all before the game starts. Seeded with just
  // {voiceEnabled} when a quick-matcher's search created this room (see the
  // 'quick_match' handler) - otherwise a second searcher with the same mic
  // preference couldn't match into it until the host's client sent its own
  // first real edit.
  rooms[code] = {
    players: [{ id, name, socket, avatarKey, color, gameIconKey }], hostId: id, started: false, state: null, timer: null,
    phaseEndsAt: null, isPublic: !!isPublic, ownerIds: new Set(), shame: new Map(), lobbyChat: [],
    draftConfig: typeof initialVoiceEnabled === 'boolean' ? { voiceEnabled: initialVoiceEnabled } : null
  };
  if (isOwnerIdentity(name, socket.ownerKey)) rooms[code].ownerIds.add(id);
  if (socket.pendingShame) rooms[code].shame.set(id, socket.pendingShame);
  socket.pendingShame = null;
  socket.roomCode = code;
  socket.playerId = id;
  socket.send(JSON.stringify({ type: 'created', roomCode: code, playerId: id }));
  socket.send(JSON.stringify({ type: 'lobbyChatLog', entries: rooms[code].lobbyChat }));   // a brand-new lobby starts with an empty chat, never the previous room's
  broadcastRoster(code);
  return code;
}

function joinRoom(socket, code, name, avatarKey, color, gameIconKey) {
  const room = rooms[code];
  const id = makePlayerId();
  // Two people in one lobby with the same name would be indistinguishable in
  // chat and vote lines - the later arrival gets a number.
  const baseName = name;
  let suffix = 2;
  while (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) name = baseName.slice(0, MAX_NAME_LENGTH - 3) + ' ' + (suffix++);
  room.players.push({ id, name, socket, avatarKey, color, gameIconKey });
  if (isOwnerIdentity(baseName, socket.ownerKey)) room.ownerIds.add(id);
  if (socket.pendingShame) room.shame.set(id, socket.pendingShame);
  socket.pendingShame = null;
  socket.roomCode = code;
  socket.playerId = id;
  socket.send(JSON.stringify({ type: 'joined', roomCode: code, playerId: id }));
  socket.send(JSON.stringify({ type: 'lobbyChatLog', entries: room.lobbyChat }));
  // A player joining mid-setup should see the host's current choices right
  // away, not just whatever the next edit happens to broadcast.
  if (room.draftConfig) {
    socket.send(JSON.stringify(Object.assign({ type: 'configUpdate' }, room.draftConfig)));
  }
  broadcastRoster(code);
}




// One JSON message to everyone in the room with an open socket.
function cancelStartCountdown(room, notify) {
  if (!room.startTimer) return;
  clearTimeout(room.startTimer); room.startTimer = null; room.startsAt = null;
  if (notify) broadcastRoom(room, { type: 'startCancelled' });
}
function broadcastRoom(room, obj) {
  const m = JSON.stringify(obj);
  room.players.forEach(rp => { if (rp.socket.readyState === WebSocket.OPEN) rp.socket.send(m); });
}

// Each player's heat changes as the table accuses and defends, and chat lines don't
// trigger a full gameState, so push each player just their own (or, for the dead,
// the hottest player's) reading whenever a line moves it.
function sendHeat(room) {
  if (!room.started || !room.state) return;
  room.players.forEach(rp => {
    if (rp.socket.readyState !== WebSocket.OPEN) return;
    const seat = G.byId(room.state, rp.id);
    if (seat) rp.socket.send(JSON.stringify({ type: 'heat', heat: G.heatForView(room.state, seat) }));
  });
}

function broadcastRoster(code) {
  const room = rooms[code];
  if (!room) return;
  const roster = room.players.map(p => ({ id: p.id, name: p.name, isHost: p.id === room.hostId, isOwner: room.ownerIds.has(p.id), shame: shameLabel(room, p.id), avatarKey: p.avatarKey || null, color: p.color || null }));
  const msg = JSON.stringify({ type: 'roster', roomCode: code, players: roster, started: room.started, isPublic: !!room.isPublic, ownerPowers: !!process.env.OWNER_KEY });
  room.players.forEach(p => {
    if (p.socket.readyState === WebSocket.OPEN) p.socket.send(msg);
  });
}

function removePlayer(socket) {
  const code = socket.roomCode;
  const room = code ? rooms[code] : null;
  if (!room) return;
  const idx = room.players.findIndex(p => p.socket === socket);
  if (idx === -1) return;
  const wasHost = room.players[idx].id === room.hostId;
  const playerId = room.players[idx].id;
  room.players.splice(idx, 1);

  // A disconnected human keeps their seat in the game - see the 'rejoin'
  // handler, which finds this same seat by id and marks it connected again -
  // but must stop blocking resolution in the meantime: treat them like a
  // placeholder for early-resolution checks and fallback actions.
  if (room.started && room.state) {
    const sp = G.byId(room.state, playerId);
    if (sp) sp.connected = false;
    handlePlayerLeftStage(room, playerId);
  }

  if (room.players.length === 0) {
    // Pre-start, an empty room really is abandoned - nobody's seat holds any
    // real state yet, so there's nothing to come back to. Once started,
    // though, zero CONNECTED players doesn't mean zero real players: in a
    // solo game (the only real player, everyone else a placeholder) this is
    // the ONLY path a refresh or a momentary drop ever takes, since there's
    // no other human left in room.players to keep the room around while
    // they reconnect. Deleting it here used to strand that lone player mid-
    // game - room.timer would still be running toward the next phase, but
    // the 'rejoin' handler's `rooms[code]` lookup would already be gone by
    // the time their client tried to step back in, so their game just
    // vanished instead of resuming. Leave a started room alive - the seat
    // is already marked disconnected above, same as any other drop - and
    // let it keep resolving on its placeholder-driven timers same as usual.
    if (!room.started) {
      clearPhaseTimer(room);
      cancelStartCountdown(room, false);
      delete rooms[code];
      console.log(`Room ${code} closed (empty)`);
    }
    return;
  }
  if (wasHost) room.hostId = room.players[0].id;
  if (wasHost) cancelStartCountdown(room, true);   // a new host has to press Start again
  if (!room.started) broadcastRoster(code);
  else { if (wasHost) sendGameState(room); maybeEarlyResolve(room); }
}

function getRoomAndPlayer(socket) {
  const code = socket.roomCode;
  const room = code ? rooms[code] : null;
  if (!room) return { room: null, player: null };
  const player = room.players.find(p => p.id === socket.playerId);
  return { room, player };
}

// ---- game phase machine ----

function clearPhaseTimer(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
}

function sendGameState(room) {
  room.players.forEach(rp => {
    if (rp.socket.readyState !== WebSocket.OPEN) return;
    const view = G.getPlayerView(room.state, rp.id);
    // Merged mute state (self-muted OR host-muted) decorated on here rather
    // than in game.js, since muting is a voice/session concern, not a mafia
    // rule - see room.stage. Viewers only ever see this one boolean; which
    // of the two caused it is never exposed (see the 'hostMute'/'selfMuteToggle'
    // handlers below).
    if (room.stage) {
      view.players.forEach(p => {
        p.muted = room.stage.selfMuted.has(p.id) || room.stage.hostMuted.has(p.id);
      });
    }
    // Badges are server-assigned only: whoever currently hosts the room, and
    // the verified owner (kept in ownerIds so it survives a disconnect/rejoin).
    view.players.forEach(p => {
      p.isHost = p.id === room.hostId;
      p.isOwner = room.ownerIds.has(p.id);
      p.shame = shameLabel(room, p.id);
    });
    if (room.state.phase === 'night' && isFamilyVoter(G.byId(room.state, rp.id))) view.familyPicks = familyPicksFor(room);
    rp.socket.send(JSON.stringify({ type: 'gameState', view, phaseEndsAt: room.phaseEndsAt, ownerPowers: !!process.env.OWNER_KEY }));
  });
}

// Humans who still have a live, open socket - a disconnected human's seat
// stays in the game (see removePlayer) but no longer counts toward "has
// everyone submitted yet", so the rest of the table isn't stuck waiting on them.
function connectedLivingHumans(room) {
  return room.state.players.filter(p => p.alive && p.isHuman && p.connected !== false);
}

// Live spotlight tally - identity-free counts only (see G.spotlightCounts),
// so it's safe to send to every player regardless of who cast what.
function broadcastSpotlightCounts(room) {
  const counts = G.spotlightCounts(room.state);
  const msg = JSON.stringify({ type: 'spotlightCounts', counts });
  room.players.forEach(rp => {
    if (rp.socket.readyState === WebSocket.OPEN) rp.socket.send(msg);
  });
}

// Live "N of M have decided" counter for the night phase - counts only,
// never identities or choices, so it's safe to send to every player
// including ones who haven't acted yet themselves.
// Deliberately a no-op now. This used to broadcast "N of M have decided",
// which let anyone count how many players still had a night action to take -
// i.e. how many important roles were left. Nothing about night progress is
// revealed to clients any more; the phase simply ends once everyone has
// decided (or the timer runs out).
function broadcastNightProgress() {}

// Live "who has voted" list for the day vote - unlike night, the fact that
// someone has voted (not who they voted FOR) is meant to be public in real
// time, so every connected player's id who has submitted is sent to everyone,
// letting each client paint a checkmark over that player's avatar.
function broadcastDayVoteProgress(room) {
  const votedIds = connectedLivingHumans(room).filter(p => room.dayVoteSubmitted.has(p.id)).map(p => p.id);
  const msg = JSON.stringify({ type: 'dayVoteProgress', votedIds });
  room.players.forEach(rp => {
    if (rp.socket.readyState === WebSocket.OPEN) rp.socket.send(msg);
  });
}

// ---- voice/stage feature (floor control) ----
// A transport/session concern layered on top of the game (like
// room.draftConfig/room.dayVoteSubmitted), not a mafia rule - kept out of
// game.js entirely. See room.stage's shape in the 'start' handler.

// Mints a fresh, short-lived TURN credential using coturn's REST-API-style
// mechanism (username = an expiry timestamp, password = HMAC-SHA1 of that
// username with the shared secret) - the secret itself never reaches a
// client, only ever this derived, time-limited pair. Falls back to a plain
// public STUN server (no relay, direct-P2P/same-network only) when the TURN
// env vars aren't configured, so local dev still works without a real droplet.
const TURN_CREDENTIAL_TTL_SECONDS = 3600;
function buildIceServers() {
  const host = process.env.TURN_HOST;
  const secret = process.env.TURN_SHARED_SECRET;
  if (!host || !secret) {
    return [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  const port = process.env.TURN_PORT || '3478';
  const tlsPort = process.env.TURN_TLS_PORT || '5349';
  const username = String(Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SECONDS);
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return [
    { urls: 'stun:' + host + ':' + port },
    { urls: 'turn:' + host + ':' + port, username, credential },
    { urls: 'turns:' + host + ':' + tlsPort + '?transport=tcp', username, credential }
  ];
}

function stageLivingCount(room) {
  return G.living(room.state).length;
}
function stageVoteOffThreshold(room) {
  return Math.floor(stageLivingCount(room) / 2) + 1; // simple majority of the living
}

// Clears the current turn's timer and per-turn tallies without touching who's
// speaking or queued - shared by startSpeakerTurn and the round-boundary resets.
function resetStageTurnTallies(room) {
  if (!room.stage) return;
  if (room.stage.turnTimer) { clearTimeout(room.stage.turnTimer); room.stage.turnTimer = null; }
  room.stage.turnDeadline = null;
  room.stage.donateUsedBy.clear();
  room.stage.voteOffStageVotes.clear();
  room.stage.reactedBy.clear();
}

// Fully resets the stage to idle/empty - the start of every new day round
// and the moment all votes are in (see beginDayDiscussPhase,
// resolveDayVotePhase, beginFarmerRevengeWait). Never touches
// selfMuted/hostMuted, which persist the whole game, not per-round.
function resetStage(room) {
  if (!room.stage) return;
  resetStageTurnTallies(room);
  room.stage.speakerId = null;
  room.stage.queue = [];
  room.stage.turnStartedAt = null;
  broadcastStageState(room);
}

function startSpeakerTurn(room, playerId) {
  resetStageTurnTallies(room);
  room.stage.speakerId = playerId;
  room.stage.turnStartedAt = Date.now();
  // resetStageTurnTallies just cleared the clock. Anyone still waiting means
  // this speaker is under the same time limit as the one before them - without
  // this, only the very first speaker (who had to be joined by someone ELSE
  // while on stage) ever got timed; everyone promoted from the queue after
  // them kept the stage indefinitely.
  if (room.stage.queue.length > 0) {
    room.stage.turnDeadline = Date.now() + stageTurnMs(room);
    room.stage.turnTimer = setTimeout(() => endSpeakerTurn(room), stageTurnMs(room));
  }
  broadcastStageState(room);
}

// If nobody's currently speaking and someone's waiting, promotes the front of
// the queue - one code path for both "first speaker of the round" and "next
// speaker after a turn ends", per the plan's design decision.
function advanceStageIfIdle(room) {
  if (!room.stage || room.stage.speakerId) return;
  if (!room.stage.queue.length) { broadcastStageState(room); return; }
  const nextId = room.stage.queue.shift();
  startSpeakerTurn(room, nextId);
}

// Ends whoever's currently speaking's turn - shared by Leave Stage, reaching
// the Vote Off Stage threshold, and timer expiry.
function endSpeakerTurn(room) {
  if (!room.stage) return;
  resetStageTurnTallies(room);
  room.stage.speakerId = null;
  advanceStageIfIdle(room);
}

// Called after every joinQueue - the speaker timer only starts once there's
// actual demand for the stage (a second person waiting); a solo speaker with
// an empty queue is never put under pressure.
function maybeStartStageTimer(room) {
  if (!room.stage || !room.stage.speakerId) return;
  if (room.stage.queue.length < 1 || room.stage.turnDeadline !== null) return;
  room.stage.turnDeadline = Date.now() + stageTurnMs(room);
  room.stage.turnTimer = setTimeout(() => endSpeakerTurn(room), stageTurnMs(room));
  broadcastStageState(room);
}

// Personalized per recipient (like sendGameState) since `you` is specific to
// each viewer - a dedicated, frequent broadcast (every queue join/leave/
// donate/vote-off-stage click) kept separate from the heavier gameState
// payload, same reasoning as dayVoteProgress vs the full gameState.
function broadcastStageState(room) {
  if (!room.stage) return;
  const threshold = stageVoteOffThreshold(room);
  const count = room.stage.voteOffStageVotes.size;
  const reactionCounts = { up: 0, down: 0, smile: 0 };
  room.stage.reactedBy.forEach(r => { if (reactionCounts[r] !== undefined) reactionCounts[r]++; });
  room.players.forEach(rp => {
    if (rp.socket.readyState !== WebSocket.OPEN) return;
    rp.socket.send(JSON.stringify({
      type: 'stageState',
      speakerId: room.stage.speakerId,
      queue: room.stage.queue,
      turnDeadline: room.stage.turnDeadline,
      voteOffStageCount: count,
      voteOffStageThreshold: threshold,
      reactions: reactionCounts,
      you: {
        votedOffStage: room.stage.voteOffStageVotes.has(rp.id),
        donated: room.stage.donateUsedBy.has(rp.id),
        reaction: room.stage.reactedBy.get(rp.id) || null
      }
    }));
  });
}

// Called from removePlayer on disconnect - a dropped speaker or queued
// player must not permanently freeze the stage for everyone else.
function handlePlayerLeftStage(room, playerId) {
  if (!room.stage) return;
  if (room.stage.speakerId === playerId) { endSpeakerTurn(room); return; }
  const idx = room.stage.queue.indexOf(playerId);
  if (idx !== -1) { room.stage.queue.splice(idx, 1); broadcastStageState(room); }
}

// Called after any submission or disconnect that might complete the current
// phase's set of expected actions, so the round resolves the moment everyone
// who's still here has acted instead of always waiting out the full timer.
function maybeEarlyResolve(room) {
  if (!room.started || !room.state) return;
  if (room.state.phase === 'night') {
    if (connectedLivingHumans(room).every(p => room.nightSubmitted.has(p.id))) {
      if (NIGHT_EARLY_RESOLVE_DELAY_MS <= 0) { resolveNightPhase(room); return; }
      // The token is this night's own submission set: if the normal night timer wins the race (or a new night begins) the delayed resolve below is a no-op.
      if (!room.nightEarlyPending) {
        const token = room.nightSubmitted;
        room.nightEarlyPending = token;
        setTimeout(() => {
          if (room.nightEarlyPending === token) room.nightEarlyPending = null;
          if (room.started && room.state && room.state.phase === 'night' && room.nightSubmitted === token) resolveNightPhase(room);
        }, NIGHT_EARLY_RESOLVE_DELAY_MS);
      }
      broadcastNightProgress(room);
      return;
    }
    broadcastNightProgress(room);
  } else if (room.state.phase === 'day-vote') {
    // Silenced blocks speaking only, not voting - every living connected
    // human is eligible to vote, silenced or not.
    const eligible = connectedLivingHumans(room);
    // Broadcast BEFORE checking for early resolve, not after - the old order
    // meant whoever cast the LAST vote (the only voter, in a solo game -
    // every game a solo player plays) never got a dayVoteProgress broadcast
    // for their own submission, since the early-resolve branch returned
    // before broadcastDayVoteProgress ever ran. Their own checkmark on the
    // town board never appeared as a result.
    broadcastDayVoteProgress(room);
    if (eligible.every(p => room.dayVoteSubmitted.has(p.id))) {
      if (DAY_VOTE_EARLY_RESOLVE_DELAY_MS <= 0) { resolveDayVotePhase(room); return; }
      // Everyone is in: give the last ballot a beat to land in the box before the results appear.
      if (!room.dayVoteEarlyPending) {
        const token = room.dayVoteSubmitted;
        room.dayVoteEarlyPending = token;
        setTimeout(() => {
          if (room.dayVoteEarlyPending === token) room.dayVoteEarlyPending = null;
          // Still the same vote phase, and nobody changed their mind into an unfinished state meanwhile.
          if (room.started && room.state && room.state.phase === 'day-vote' && room.dayVoteSubmitted === token
              && connectedLivingHumans(room).every(p => room.dayVoteSubmitted.has(p.id))) resolveDayVotePhase(room);
        }, DAY_VOTE_EARLY_RESOLVE_DELAY_MS);
      }
      return;
    }
  }
}

// The family can see each other's kill picks (tentative while choosing, locked once confirmed) so they can agree before dawn.
function isFamilyVoter(sp) { return !!sp && sp.alive && sp.align === 'mafia' && sp.role !== 'Hitman'; }
function familyPicksFor(room) {
  if (!room.state) return [];
  return room.state.players.filter(p => isFamilyVoter(p) && G.mafiaVoters(room.state).some(v => v.id === p.id)).map(p => {
    const pick = room.familyPicks && room.familyPicks[p.id];
    return { id: p.id, targetId: pick ? pick.targetId : null, locked: !!(pick && pick.locked), auto: !p.isHuman };
  });
}
function broadcastFamilyPicks(room) {
  const picks = familyPicksFor(room);
  room.players.forEach(rp => {
    const rsp = G.byId(room.state, rp.id);
    if (isFamilyVoter(rsp) && rp.socket.readyState === WebSocket.OPEN) rp.socket.send(JSON.stringify({ type: 'familyPicks', picks }));
  });
}

function beginNightPhase(room) {
  room.state.phase = 'night';
  room.nightSubmitted = new Set();
  room.familyPicks = {};   // mafia kill picks, live: playerId -> {targetId, locked}
  room.nightEarlyPending = null;
  room.phaseEndsAt = Date.now() + NIGHT_DURATION_MS;
  clearPhaseTimer(room);
  room.timer = setTimeout(() => resolveNightPhase(room), NIGHT_DURATION_MS);
  sendGameState(room);
  broadcastNightProgress(room);
}

function resolveNightPhase(room) {
  clearPhaseTimer(room);
  const result = G.resolveNight(room.state);
  room.lastNightResult = result; // held onto so scoring can see this round's night outcome once the day vote also resolves
  // No sendGameState here - beginDayDiscussPhase (or endGame) sends the next
  // broadcast momentarily with the correct phaseEndsAt already set. Sending
  // here too would double-broadcast the same transition with a stale timer,
  // which is what caused the client's phase-transition screen to flicker.
  if (result.gameOver) { endGame(room); return; }
  beginDayDiscussPhase(room);
}

// Runs scoring.js once the round is fully resolved (night + day, including
// farmer revenge if it fired), before the client advances to the next round.
// Each real player gets ONLY their own breakdown - never anyone else's.
function finishRoundScoring(room, dayResult, revengeResult) {
  const night = room.state.night;
  const roundInput = { night, nightResult: room.lastNightResult || {}, dayResult, revengeResult: revengeResult || null };
  // the big, rare payouts plus the steady per-round streams (taking part, good reads, defending, surviving, winning)
  const roundScores = Scoring.mergeScores(Scoring.scoreRound(room.state, roundInput), Scoring.scoreRoundExtras(room.state, roundInput));
  // every seat's running total after this round - the end-of-game points graph is drawn from these
  room.allCum = room.allCum || {}; room.scoreRounds = room.scoreRounds || [];
  Object.keys(roundScores).forEach(id => { room.allCum[id] = (room.allCum[id] || 0) + (roundScores[id] ? roundScores[id].total : 0); });
  room.scoreRounds.push({ night, cum: Object.assign({}, room.allCum) });
  room.players.forEach(rp => {
    const entry = roundScores[rp.id];
    room.cumulativeScores[rp.id] = (room.cumulativeScores[rp.id] || 0) + (entry ? entry.total : 0);
    if (rp.socket.readyState === WebSocket.OPEN) {
      rp.socket.send(JSON.stringify({
        type: 'roundScore', night,
        total: entry ? entry.total : 0,
        breakdown: entry ? entry.breakdown : [],
        cumulativeTotal: room.cumulativeScores[rp.id]
      }));
    }
  });
}

function beginDayDiscussPhase(room) {
  const discussMs = room.discussMs || DAY_DISCUSS_DURATION_MS;
  room.state.phase = 'day-discuss';
  // The morning post. Anything due today lands now, whether or not the people involved are still alive.
  G.deliverMail(room.state).forEach(m => {
    const rp = room.players.find(q => q.id === m.toId);
    const from = G.byId(room.state, m.fromId);
    if (rp && rp.socket.readyState === WebSocket.OPEN) {
      rp.socket.send(JSON.stringify({ type: 'mailArrived', id: m.id, fromId: m.fromId, fromName: from ? from.name : 'Someone', text: m.text, sentNight: m.sentNight }));
    }
  });
  room.state.spotlights = {};
  room.phaseEndsAt = Date.now() + discussMs;
  clearPhaseTimer(room);
  room.timer = setTimeout(() => beginDayVotePhase(room), discussMs);
  resetStage(room);
  sendGameState(room);
  broadcastSpotlightCounts(room);
}

function beginDayVotePhase(room) {
  const voteMs = room.voteMs || DAY_VOTE_DURATION_MS;
  room.state.phase = 'day-vote';
  room.dayVoteSubmitted = new Set();
  room.dayVoteEarlyPending = null;
  room.phaseEndsAt = Date.now() + voteMs;
  clearPhaseTimer(room);
  room.timer = setTimeout(() => resolveDayVotePhase(room), voteMs);
  sendGameState(room);
  broadcastDayVoteProgress(room);
}

function resolveDayVotePhase(room) {
  clearPhaseTimer(room);
  // The exact moment the stage stops being live (5g) - covers both the
  // farmer-revenge and the straight-to-reveal paths below, since both
  // start from here.
  resetStage(room);
  const result = G.resolveDayVote(room.state);
  // No sendGameState here - see the note in resolveNightPhase. Whichever of
  // beginFarmerRevengeWait/endGame/beginDayRevealPhase runs next sends the
  // real broadcast with its own correct phaseEndsAt.
  if (result.farmerRevengePending) { room.lastDayResult = result; beginFarmerRevengeWait(room); return; }
  finishRoundScoring(room, result, null);
  if (result.gameOver) { endGame(room); return; }
  beginDayRevealPhase(room);
}

function beginFarmerRevengeWait(room) {
  room.state.phase = 'farmer-revenge';
  room.phaseEndsAt = Date.now() + FARMER_REVENGE_DURATION_MS;
  clearPhaseTimer(room);
  room.timer = setTimeout(() => {
    const farmerId = room.state.farmerRevengePending;
    const result = G.resolveFarmerRevenge(room.state, farmerId, null);
    finishRoundScoring(room, room.lastDayResult, result);
    if (result.gameOver) { endGame(room); return; }
    beginDayRevealPhase(room);
  }, FARMER_REVENGE_DURATION_MS);
  sendGameState(room);
}

function beginDayRevealPhase(room) {
  room.state.phase = 'day-reveal';
  room.phaseEndsAt = Date.now() + DAY_REVEAL_DURATION_MS;
  clearPhaseTimer(room);
  room.timer = setTimeout(() => {
    G.startNextNight(room.state);
    beginNightPhase(room);
  }, DAY_REVEAL_DURATION_MS);
  sendGameState(room);
}

function endGame(room) {
  clearPhaseTimer(room);
  room.phaseEndsAt = null;
  sendGameState(room);
  // The full story of the game for the end screen: winners, every role, points per round, awards.
  room.lastSummary = G.buildGameSummary(room.state, room.scoreRounds || []);
  broadcastRoom(room, { type: 'gameSummary', summary: room.lastSummary });
  // Each real player's total across the whole just-finished game, so the
  // client can fold it into its own local (Task 21) average-score tracking.
  room.players.forEach(rp => {
    if (rp.socket.readyState === WebSocket.OPEN) {
      rp.socket.send(JSON.stringify({ type: 'finalScore', total: room.cumulativeScores[rp.id] || 0 }));
    }
  });
}

function sanitizeNightAction(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  ['kill', 'investigate', 'protect', 'hideBehind', 'bounty', 'silence', 'vigilanteKill', 'consigliereInvestigate', 'morticianInvestigate', 'frameTarget', 'cultConvert'].forEach(k => {
    if (typeof a[k] === 'string') out[k] = a[k];
  });
  return out;
}

// A phone that loses signal or gets its tab frozen never sends a close frame, so
// without this its seat looks connected forever and blocks early resolution.
// Ping everyone on a timer; a socket that never answered the last ping is dropped
// (which runs the normal close path and marks the seat disconnected).
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS) || 20000;
const heartbeat = setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.isAlive === false) { try { client.terminate(); } catch (e) {} return; }
    client.isAlive = false;
    try { client.ping(); } catch (e) {}
  });
}, HEARTBEAT_MS);
if (heartbeat.unref) heartbeat.unref();
wss.on('close', () => clearInterval(heartbeat));

// ---- message rate limits and the language filter ----
// Every socket gets a generous overall budget (enough for voice-chat setup chatter, far too small for a flood) and a much smaller one for
// anything that puts words in front of other players. Messages over budget are dropped; a socket that keeps hammering is disconnected.
const TEXT_TYPES = new Set(['dayChat', 'lobbyChat', 'mafiaChat', 'cultChat', 'ghostChat', 'whisper', 'poll']);
function takeToken(bucket, capacity, perSecond, now) {
  bucket.tokens = Math.min(capacity, (bucket.tokens === undefined ? capacity : bucket.tokens) + ((now - (bucket.at || now)) / 1000) * perSecond);
  bucket.at = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}
function tellBlocked(socket, message) { try { socket.send(JSON.stringify({ type: 'chatBlocked', message })); } catch (e) {} }
// true = let the message through
function rateOk(socket, msg) {
  const now = Date.now();
  socket.rate = socket.rate || { all: {}, text: {}, drops: 0 };
  if (!takeToken(socket.rate.all, 400, 80, now)) {
    if (++socket.rate.drops > 600) { try { socket.close(1008, 'Too many messages'); } catch (e) {} }
    return false;
  }
  if (REPORTED_CHAT_TYPES.has(msg.type) && isConductMuted(socket)) { tellBlocked(socket, "You're muted for the rest of this game. The host can lift it."); return false; }
  if (TEXT_TYPES.has(msg.type)) {
    if (!takeToken(socket.rate.text, 5, 0.7, now)) { tellBlocked(socket, "You're sending messages too fast. Give it a few seconds."); return false; }
    const body = String(msg.text || msg.question || '').trim().toLowerCase();
    if (body && body === socket.rate.lastBody && now - socket.rate.lastBodyAt < 6000) { tellBlocked(socket, 'You just said that. Try something different.'); return false; }
    socket.rate.lastBody = body; socket.rate.lastBodyAt = now;
  }
  return true;
}
// Reports and repeat language offences end in the same place: the player is muted (voice on the Stage, and public chat) for the rest of the game, and the host can lift it.
const REPORTED_CHAT_TYPES = new Set(['dayChat', 'lobbyChat', 'whisper', 'poll', 'ghostChat']);
const STRIKES_BEFORE_MUTE = Number(process.env.STRIKES_BEFORE_MUTE) || 6, MAX_REPORTS_PER_PLAYER = 3;
function reportsNeeded(room) {
  const others = Math.max(0, room.players.length - 1);       // everyone except the person being reported
  return others <= 1 ? 1 : Math.max(2, Math.ceil(others * 0.4));
}
function muteForConduct(room, targetId, reason, why) {
  if (!room.reportMuted) room.reportMuted = new Set();
  if (room.reportMuted.has(targetId)) return;
  room.reportMuted.add(targetId);
  if (room.started && room.stage) room.stage.hostMuted.set(targetId, { reason: reason || 'toxic', note: '' });
  const target = room.players.find(p => p.id === targetId);
  if (target && target.socket.readyState === WebSocket.OPEN) target.socket.send(JSON.stringify({ type: 'reportMuted', message: "You've been muted for the rest of this game (" + why + "). The host can lift it." }));
  broadcastRoom(room, { type: 'reportAction', targetId, name: target ? target.name : 'A player', message: (target ? target.name : 'A player') + ' was muted (' + why + '). The host can lift it.' });
  if (room.started && room.stage) sendGameState(room);
  console.log(`${target ? target.name : targetId} was muted - ${why}`);
}
function isConductMuted(socket) {
  const { room, player } = getRoomAndPlayer(socket);
  return !!(room && player && room.reportMuted && room.reportMuted.has(player.id));
}
// true = the text is fine; false = it was blocked and the sender has been told
function cleanOrBlock(socket, ...texts) {
  for (const t of texts) {
    if (t && !Profanity.isClean(t)) {
      socket.strikes = (socket.strikes || 0) + 1;
      tellBlocked(socket, "That message has language that isn't allowed here, so it wasn't sent.");
      const { room, player } = getRoomAndPlayer(socket);
      if (room && player) {
        if (!room.strikes) room.strikes = new Map();
        const n = (room.strikes.get(player.id) || 0) + 1; room.strikes.set(player.id, n);
        if (n >= STRIKES_BEFORE_MUTE) muteForConduct(room, player.id, 'inappropriate-language', 'repeated language that is not allowed');
      }
      return false;
    }
  }
  return true;
}

wss.on('connection', (socket) => {
  socket.isAlive = true;
  socket.on('error', () => {});     // an oversized or malformed frame must close that one connection, never take the server down
  socket.on('pong', () => { socket.isAlive = true; });
  socket.on('message', (raw) => {
    socket.isAlive = true;
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    // Client-side liveness probe after a tab comes back from the background.
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ping') { try { socket.send(JSON.stringify({ type: 'pong' })); } catch (e) {} return; }
    if (!rateOk(socket, msg)) return;

    // A socket asking to create/join/quick-match while still seated in a
    // previous room (the client should always send 'leave' first, but never
    // trust that alone) would otherwise leave a phantom, un-cleanable player
    // behind in that old room. Leave it cleanly before starting a new one.
    if ((msg.type === 'create' || msg.type === 'join' || msg.type === 'quick_match') && socket.roomCode && rooms[socket.roomCode]) {
      removePlayer(socket);
    }

    if (msg.type === 'create' || msg.type === 'join' || msg.type === 'quick_match' || msg.type === 'rejoin') socket.ownerKey = readOwnerKey(msg.ownerKey);

    if (msg.type === 'create') {
      const name = nameForSocket(socket, msg.name);
      const code = createRoom(socket, name, msg.isPublic, sanitizeAvatarKey(msg.avatarKey, socket.ownerVerified), sanitizeColor(msg.color), undefined, sanitizeAvatarKey(msg.gameIconKey));
      console.log(`Room ${code} created by ${name}${msg.isPublic ? ' (public)' : ''}`);
    }

    else if (msg.type === 'join') {
      const code = (msg.roomCode || '').toUpperCase();
      const room = rooms[code];
      if (!room) {
        socket.send(JSON.stringify({ type: 'error', message: 'No room with that code.' }));
        return;
      }
      if (room.started) {
        socket.send(JSON.stringify({ type: 'error', message: 'That game has already started.' }));
        return;
      }
      if (room.startTimer) {
        socket.send(JSON.stringify({ type: 'error', message: 'That game is about to start. Try again in a moment.' }));
        return;
      }
      if (room.players.length >= G.MAX_PLAYERS) {
        socket.send(JSON.stringify({ type: 'error', message: 'That room is full.' }));
        return;
      }
      const name = nameForSocket(socket, msg.name);
      joinRoom(socket, code, name, sanitizeAvatarKey(msg.avatarKey, socket.ownerVerified), sanitizeColor(msg.color), sanitizeAvatarKey(msg.gameIconKey));
      console.log(`${name} joined room ${code}`);
    }

    else if (msg.type === 'quick_match') {
      const name = nameForSocket(socket, msg.name);
      const avatarKey = sanitizeAvatarKey(msg.avatarKey, socket.ownerVerified);
      const color = sanitizeColor(msg.color);
      const gameIconKey = sanitizeAvatarKey(msg.gameIconKey);
      // A searcher who didn't state a preference is treated as "without mic"
      // (matches DEFAULT_VOICE_ENABLED=false) rather than matching anything.
      const wantsVoice = msg.micPreference === 'with';
      const openCode = Object.keys(rooms).find(c => {
        const r = rooms[c];
        if (!r.isPublic || r.started || r.players.length >= G.MAX_PLAYERS) return false;
        const roomWantsVoice = r.draftConfig ? !!r.draftConfig.voiceEnabled : DEFAULT_VOICE_ENABLED;
        return roomWantsVoice === wantsVoice;
      });
      if (openCode) {
        joinRoom(socket, openCode, name, avatarKey, color, gameIconKey);
        socket.send(JSON.stringify({ type: 'quickMatchResult', matched: true, roomCode: openCode }));
        console.log(`${name} quick-matched into room ${openCode}`);
      } else {
        const code = createRoom(socket, name, true, avatarKey, color, wantsVoice, gameIconKey);
        socket.send(JSON.stringify({ type: 'quickMatchResult', matched: false, roomCode: code }));   // nobody was waiting: the client explains it is hosting a new public room
        console.log(`Room ${code} created via quick-match by ${name}`);
      }
    }

    else if (msg.type === 'leave') {
      removePlayer(socket);
    }

    else if (msg.type === 'shame') {
      // The verified owner can hang (or lift) the Tag of Shame on anyone in
      // their room. Owner powers need OWNER_KEY configured: a moderation
      // action must not be grantable by just typing a name.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      if (!process.env.OWNER_KEY || !room.ownerIds.has(player.id)) {
        socket.send(JSON.stringify({ type: 'error', message: 'Only the verified owner can do that.' }));
        return;
      }
      const targetId = String(msg.targetId || '');
      if (!targetId || targetId === player.id || room.ownerIds.has(targetId)) return;
      const inRoom = room.players.some(p => p.id === targetId) || (room.started && room.state && G.byId(room.state, targetId) && G.byId(room.state, targetId).isHuman);
      if (!inRoom) return;
      if (msg.on === false) room.shame.delete(targetId); else room.shame.set(targetId, 'owner');
      if (room.started) sendGameState(room); else broadcastRoster(socket.roomCode);
    }

    else if (msg.type === 'rejoin') {
      // A refreshed/reloaded tab trying to step back into the exact seat it
      // had a moment ago - see the client's ACTIVE_SESSION_KEY/loadActiveSession.
      // Pre-start, a seat isn't durable game state yet, so this just falls
      // through to a normal joinRoom (a fresh id, but the same room) rather
      // than trying to preserve identity that doesn't mean anything yet.
      // Once started, the real seat lives in room.state.players (game.js),
      // marked connected:false by removePlayer on the original disconnect -
      // reconnecting means finding that same seat again and marking it
      // connected, not creating a new one.
      const code = (msg.roomCode || '').toUpperCase();
      const room = rooms[code];
      if (!room) {
        socket.send(JSON.stringify({ type: 'rejoinFailed', message: 'That room no longer exists.' }));
        return;
      }
      const name = nameForSocket(socket, msg.name);
      const avatarKey = sanitizeAvatarKey(msg.avatarKey, socket.ownerVerified);
      const color = sanitizeColor(msg.color);
      const gameIconKey = sanitizeAvatarKey(msg.gameIconKey);

      if (!room.started) {
        // A lobby seat is reclaimable too. This used to fall straight through to joinRoom, which hands
        // out a FRESH id - so a phone that dropped and came back sat down a second time next to its own
        // stale entry, and joinRoom's duplicate-name rule renamed it "Dex 2", then "Dex 3"... Every
        // flaky connection added another copy. Step back into the existing seat instead.
        const prevId = String(msg.playerId || '');
        const seat = prevId ? room.players.find(p => p.id === prevId) : null;
        if (seat) {
          const stale = seat.socket;
          seat.socket = socket;
          seat.avatarKey = avatarKey; seat.color = color; seat.gameIconKey = gameIconKey;
          if (stale && stale !== socket) {
            // the old connection loses the seat first, so its close handler can't take the new one with it
            stale.roomCode = null; stale.playerId = null;
            if (stale.readyState === WebSocket.OPEN) { try { stale.close(); } catch (e) {} }
          }
          socket.roomCode = code;
          socket.playerId = prevId;
          socket.pendingShame = null;
          if (isOwnerIdentity(seat.name, socket.ownerKey)) room.ownerIds.add(prevId);
          socket.send(JSON.stringify({ type: 'joined', roomCode: code, playerId: prevId }));
          socket.send(JSON.stringify({ type: 'lobbyChatLog', entries: room.lobbyChat }));
          if (room.draftConfig) socket.send(JSON.stringify(Object.assign({ type: 'configUpdate' }, room.draftConfig)));
          broadcastRoster(code);
          console.log(`${seat.name} stepped back into their lobby seat in room ${code}`);
          return;
        }
        if (room.players.length >= G.MAX_PLAYERS) {
          socket.send(JSON.stringify({ type: 'rejoinFailed', message: 'That room is full.' }));
          return;
        }
        joinRoom(socket, code, name, avatarKey, color, gameIconKey);
        return;
      }

      const playerId = String(msg.playerId || '');
      const sp = G.byId(room.state, playerId);
      if (!sp || !sp.isHuman) {
        socket.send(JSON.stringify({ type: 'rejoinFailed', message: 'Your seat in that game is gone.' }));
        return;
      }
      sp.connected = true;
      const existingEntry = room.players.find(p => p.id === playerId);
      if (existingEntry) { existingEntry.socket = socket; }
      else { room.players.push({ id: playerId, name: sp.name, socket, avatarKey, color, gameIconKey }); }
      if (isOwnerIdentity(sp.name, socket.ownerKey)) room.ownerIds.add(playerId);
      socket.pendingShame = null;
      socket.roomCode = code;
      socket.playerId = playerId;
      socket.send(JSON.stringify({ type: 'rejoined', roomCode: code, playerId, started: true, voiceEnabled: !!room.voiceEnabled }));
      sendGameState(room);
      if (room.state.gameOver && room.lastSummary) socket.send(JSON.stringify({ type: 'gameSummary', summary: room.lastSummary }));
      if (room.stage) broadcastStageState(room);
      console.log(`${sp.name} reconnected to room ${code}`);
    }

    else if (msg.type === 'kick') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      if (player.id !== room.hostId) {
        socket.send(JSON.stringify({ type: 'error', message: 'Only the host can remove a player.' }));
        return;
      }
      const reason = sanitizeModerationReason(msg.reason);
      if (!reason) {
        socket.send(JSON.stringify({ type: 'error', message: 'Choose a reason before removing a player.' }));
        return;
      }
      const note = reason === 'other' ? sanitizeModerationNote(msg.note) : '';
      const targetId = String(msg.targetId || '');
      if (!targetId || targetId === room.hostId) return;
      const target = room.players.find(p => p.id === targetId);
      if (!target) return;
      const label = MODERATION_REASON_LABELS[reason] + (note ? ': ' + note : '');
      if (target.socket.readyState === WebSocket.OPEN) {
        target.socket.send(JSON.stringify({ type: 'kicked', message: 'The host removed you from the room.', reason: label }));
      }
      removePlayer(target.socket);
      target.socket.close();
      console.log(`${target.name} was kicked from room ${socket.roomCode} - reason: ${label}`);
    }

    else if (msg.type === 'hostMute') {
      // Stops voice transmission without removing the player - independent
      // of selfMuteToggle below (a host-mute and a self-mute are two
      // separate flags, merged into one 'muted' boolean only when sent to
      // clients - see sendGameState).
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      if (player.id !== room.hostId) return;
      const reason = sanitizeModerationReason(msg.reason);
      if (!reason) return;
      const note = reason === 'other' ? sanitizeModerationNote(msg.note) : '';
      const targetId = String(msg.targetId || '');
      if (!targetId || targetId === room.hostId) return;
      const target = room.players.find(p => p.id === targetId);
      if (!target) return;
      room.stage.hostMuted.set(targetId, { reason, note });
      console.log(`${target.name} was muted in room ${socket.roomCode} - reason: ${MODERATION_REASON_LABELS[reason]}${note ? ': ' + note : ''}`);
      sendGameState(room);
    }

    else if (msg.type === 'hostUnmute') {
      // A no-op if the target isn't actually host-muted - deliberately safe
      // to call unconditionally from a client that only ever sees the merged
      // 'muted' boolean and can't tell which flag caused it (see index.html's
      // moderation tab).
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      if (player.id !== room.hostId) return;
      room.stage.hostMuted.delete(String(msg.targetId || ''));
      if (room.reportMuted) room.reportMuted.delete(String(msg.targetId || ''));
      if (room.reports) room.reports.delete(String(msg.targetId || ''));
      if (room.strikes) room.strikes.delete(String(msg.targetId || ''));
      sendGameState(room);
    }

    else if (msg.type === 'selfMuteToggle') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      if (room.stage.selfMuted.has(player.id)) room.stage.selfMuted.delete(player.id);
      else room.stage.selfMuted.add(player.id);
      sendGameState(room);
    }

    else if (msg.type === 'joinQueue') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage || !room.voiceEnabled) return;
      if (room.state.phase !== 'day-discuss' && room.state.phase !== 'day-vote') return;
      const sp = G.byId(room.state, player.id);
      // Silenced blocks requesting the floor, same rule as text chat.
      if (!sp || !sp.alive || sp.silencedToday) return;
      if (room.stage.speakerId === player.id || room.stage.queue.includes(player.id)) return;
      room.stage.queue.push(player.id);
      if (!room.stage.speakerId) {
        advanceStageIfIdle(room); // stage was idle - this player is promoted immediately
      } else {
        maybeStartStageTimer(room); // starts the speaker timer if this is the first person to queue up
        broadcastStageState(room);
      }
    }

    else if (msg.type === 'leaveQueue') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      const idx = room.stage.queue.indexOf(player.id);
      if (idx === -1) return;
      room.stage.queue.splice(idx, 1);
      broadcastStageState(room);
    }

    else if (msg.type === 'leaveStage') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      if (room.stage.speakerId !== player.id) return;
      endSpeakerTurn(room);
    }

    else if (msg.type === 'donateTime') {
      // Any LIVING player can donate, queued or not - eliminated players are
      // spectators and have no say over the stage.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      const donor = G.byId(room.state, player.id);
      if (!donor || !donor.alive) return;
      if (!room.stage.speakerId || room.stage.speakerId === player.id) return;
      if (room.stage.turnDeadline === null) return; // timer hasn't started yet - nothing to donate to
      if (room.stage.donateUsedBy.has(player.id)) return; // max 5s per person per turn, spent in one press
      room.stage.donateUsedBy.add(player.id);
      room.stage.turnDeadline += DONATE_SECONDS * 1000;
      clearTimeout(room.stage.turnTimer);
      room.stage.turnTimer = setTimeout(() => endSpeakerTurn(room), room.stage.turnDeadline - Date.now());
      broadcastStageState(room);
    }

    else if (msg.type === 'voteOffStage') {
      // Threshold is living players only (confirmed with the user, not
      // all-connected) - see stageVoteOffThreshold.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      if (!room.stage.speakerId || room.stage.speakerId === player.id) return;
      const sp = G.byId(room.state, player.id);
      if (!sp || !sp.alive) return;
      room.stage.voteOffStageVotes.add(player.id);
      if (room.stage.voteOffStageVotes.size >= stageVoteOffThreshold(room)) {
        room.players.forEach(rp => { if (rp.socket.readyState === WebSocket.OPEN) rp.socket.send(JSON.stringify({ type: 'stageKicked', speakerId: room.stage.speakerId })); });
        endSpeakerTurn(room);
      } else {
        broadcastStageState(room);
      }
    }

    else if (msg.type === 'retractVoteOffStage') {
      // Retractable/changeable before the threshold is reached, same
      // pattern as a day-vote can be changed before that phase resolves.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      room.stage.voteOffStageVotes.delete(player.id);
      broadcastStageState(room);
    }

    else if (msg.type === 'stageReaction') {
      // GAP_COMPARISON Item 4 - real synced reactions, same pattern as the
      // vote-off-stage tally above: one reaction per living player per
      // turn, clicking your current reaction again clears it, cleared for
      // everyone the moment the turn changes (resetStageTurnTallies).
      // reaction is never trusted beyond this fixed set.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.stage) return;
      if (!room.stage.speakerId || room.stage.speakerId === player.id) return;
      if (!['up', 'down', 'smile'].includes(msg.reaction)) return;
      const sp = G.byId(room.state, player.id);
      if (!sp || !sp.alive) return;
      if (room.stage.reactedBy.get(player.id) === msg.reaction) {
        room.stage.reactedBy.delete(player.id);
      } else {
        room.stage.reactedBy.set(player.id, msg.reaction);
      }
      broadcastStageState(room);
    }

    else if (msg.type === 'requestIceConfig') {
      // Mints a fresh credential per request rather than caching one
      // server-side per room - cheap to generate, and avoids ever handing a
      // client a credential that's already stale.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      socket.send(JSON.stringify({ type: 'iceConfig', iceServers: buildIceServers() }));
    }

    else if (msg.type === 'voiceOffer' || msg.type === 'voiceAnswer' || msg.type === 'voiceIceCandidate') {
      // Pure relay between two specific players, same shape as whisper -
      // the server never inspects the SDP/candidate payload itself, just
      // routes it to the right socket. fromId is set here, from the
      // authenticated sender, never trusted from the client's own payload.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || !room.started || !room.voiceEnabled) return;
      const targetId = String(msg.targetId || '');
      const target = room.players.find(p => p.id === targetId);
      if (!target || target.socket.readyState !== WebSocket.OPEN) return;
      target.socket.send(JSON.stringify(Object.assign({}, msg, { fromId: player.id })));
    }

    else if (msg.type === 'hostConfigUpdate') {
      // Lets a waiting (non-host) player see the setup screen's seats/mafia
      // count/roles live, as the host adjusts them - purely informational,
      // never itself starts or validates a game (that's still `start`'s job).
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || room.started) return;
      if (player.id !== room.hostId) return;

      let playerCount = Number(msg.playerCount);
      if (!Number.isFinite(playerCount)) playerCount = G.MIN_PLAYERS;
      playerCount = Math.max(G.MIN_PLAYERS, Math.min(G.MAX_PLAYERS, Math.round(playerCount)));

      let mafiaCount = Number(msg.mafiaCount);
      if (!Number.isFinite(mafiaCount)) mafiaCount = 0;
      mafiaCount = Math.max(0, Math.min(G.MAX_MAFIA_COUNT, Math.round(mafiaCount)));

      const roles = sanitizeRolesConfig(msg.roles);
      const discussMs = sanitizeDurationMs(msg.discussSeconds, MIN_DISCUSS_SECONDS, MAX_DISCUSS_SECONDS, DAY_DISCUSS_DURATION_MS);
      const voteMs = sanitizeDurationMs(msg.voteSeconds, MIN_VOTE_SECONDS, MAX_VOTE_SECONDS, DAY_VOTE_DURATION_MS);
      const speakerMs = sanitizeDurationMs(msg.speakerSeconds, MIN_STAGE_TURN_SECONDS, MAX_STAGE_TURN_SECONDS, STAGE_TURN_SECONDS * 1000);
      const voiceEnabled = !!msg.voiceEnabled;
      room.draftConfig = { quickMode: !!msg.quickMode, playerCount, mafiaCount, roles, discussSeconds: discussMs / 1000, voteSeconds: voteMs / 1000, speakerSeconds: speakerMs / 1000, voiceEnabled };
      room.players.forEach(rp => {
        if (rp.socket.readyState === WebSocket.OPEN) {
          rp.socket.send(JSON.stringify(Object.assign({ type: 'configUpdate' }, room.draftConfig)));
        }
      });
    }

    else if (msg.type === 'start') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      if (player.id !== room.hostId) {
        socket.send(JSON.stringify({ type: 'error', message: 'Only the host can start the game.' }));
        return;
      }
      if (room.started || room.startTimer) return;

      // Dry run so a bad setup (too few seats, impossible role mix) is reported right away rather than after the countdown.
      let startRoles = [];
      {
        let pc = Number(msg.playerCount); if (!Number.isFinite(pc)) pc = 8; pc = Math.round(pc);
        let mc = Number(msg.mafiaCount); if (!Number.isFinite(mc)) mc = 1; mc = Math.max(0, Math.min(G.MAX_MAFIA_COUNT, Math.round(mc)));
        try {
          const dry = G.createGame(room.players.map(p => ({ id: p.id, name: p.name, avatarKey: p.avatarKey, gameIconKey: p.gameIconKey, color: p.color })), { playerCount: pc, mafiaCount: mc, roles: sanitizeRolesConfig(msg.roles) });
          // Which roles are in the game (never who holds them) - the role pool is fixed by the setup, only the dealing is random.
          const counts = {};
          dry.players.forEach(p => { counts[p.role] = (counts[p.role] || 0) + 1; });
          startRoles = Object.keys(counts).map(role => ({ role, count: counts[role] }));
        } catch (e) {
          socket.send(JSON.stringify({ type: 'error', message: e.message }));
          return;
        }
      }

      // The game begins START_COUNTDOWN_MS after the host presses Start; everyone in the room sees the countdown and the lobby is locked meanwhile.
      room.startsAt = Date.now() + START_COUNTDOWN_MS;
      broadcastRoom(room, { type: 'startCountdown', endsAt: room.startsAt, seconds: Math.round(START_COUNTDOWN_MS / 1000), startedAt: Date.now(), roles: startRoles });
      room.startTimer = setTimeout(() => {
        room.startTimer = null; room.startsAt = null;
        if (room.started || !rooms[socket.roomCode]) return;
        let playerCount = Number(msg.playerCount);
        if (!Number.isFinite(playerCount)) playerCount = 8;
        playerCount = Math.round(playerCount);

        let mafiaCount = Number(msg.mafiaCount);
        if (!Number.isFinite(mafiaCount)) mafiaCount = 1;
        mafiaCount = Math.max(0, Math.min(G.MAX_MAFIA_COUNT, Math.round(mafiaCount)));

        const roles = sanitizeRolesConfig(msg.roles);
        const seats = room.players.map(p => ({ id: p.id, name: p.name, avatarKey: p.avatarKey, gameIconKey: p.gameIconKey, color: p.color }));
        const config = { playerCount, mafiaCount, roles };
        // Host-configurable per room (Accessibility/Settings follow-up) - kept
        // on the room so every phase for the rest of this room's life (this
        // game and any "play again" rematch) uses the same chosen durations
        // instead of always falling back to the module-wide defaults.
        room.discussMs = sanitizeDurationMs(msg.discussSeconds, MIN_DISCUSS_SECONDS, MAX_DISCUSS_SECONDS, DAY_DISCUSS_DURATION_MS);
        room.voteMs = sanitizeDurationMs(msg.voteSeconds, MIN_VOTE_SECONDS, MAX_VOTE_SECONDS, DAY_VOTE_DURATION_MS);
        room.stageTurnMs = sanitizeDurationMs(msg.speakerSeconds, MIN_STAGE_TURN_SECONDS, MAX_STAGE_TURN_SECONDS, STAGE_TURN_SECONDS * 1000);
        room.voiceEnabled = !!msg.voiceEnabled;
        // Floor-control state for the voice/stage feature - a transport/session
        // concern layered on top of the game, not a mafia rule, so it lives
        // here rather than in game.js's state. selfMuted/hostMuted persist the
        // whole game (rebuilt fresh only here, on a brand new start/play-again);
        // everything else is per-round or per-turn, reset in beginDayDiscussPhase
        // and startSpeakerTurn respectively.
        room.stage = {
          speakerId: null, queue: [], turnDeadline: null, turnStartedAt: null, turnTimer: null,
          donateUsedBy: new Set(), voteOffStageVotes: new Set(),
          selfMuted: new Set(), hostMuted: new Map(), reactedBy: new Map()
        };

        let state;
        try {
          state = G.createGame(seats, config);
        } catch (e) {
          socket.send(JSON.stringify({ type: 'error', message: e.message }));
          broadcastRoom(room, { type: 'startCancelled' });
          return;
        }

        room.started = true;
        room.reports = new Map(); room.reportMuted = new Set(); room.strikes = new Map();      // reports and language strikes are per game
        room.scoreRounds = []; room.allCum = {}; room.lastSummary = null;
        room.lobbyChat = [];   // the lobby chat belongs to that waiting period only - never carries into a game or the next lobby
        room.state = state;
        room.cumulativeScores = {};
        room.lastNightResult = null;
        room.lastDayResult = null;
        room.lastConfig = config; // remembered so "Play again" can offer the same presets
        console.log(`Room ${socket.roomCode} started with ${seats.length} real player(s), ${room.state.players.length} total seats`);
        beginNightPhase(room);
      }, START_COUNTDOWN_MS);
    }

    // ---- player reports: private, one per reporter per target, a few per game; enough of them mute the reported player until the host lifts it ----
    else if (msg.type === 'report') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      const reason = sanitizeModerationReason(msg.reason);
      const targetId = String(msg.targetId || '');
      const target = room.players.find(p => p.id === targetId);
      if (!reason || !target || target.id === player.id) { socket.send(JSON.stringify({ type: 'reportAck', ok: false, message: "That player can't be reported." })); return; }
      if (!room.reports) room.reports = new Map();
      const mine = [...room.reports.values()].filter(m => m.has(player.id)).length;
      const forTarget = room.reports.get(targetId) || new Map();
      if (forTarget.has(player.id)) { socket.send(JSON.stringify({ type: 'reportAck', ok: false, message: "You've already reported " + target.name + '.' })); return; }
      if (mine >= MAX_REPORTS_PER_PLAYER) { socket.send(JSON.stringify({ type: 'reportAck', ok: false, message: "You've used your reports for this game. Tell the host if something is wrong." })); return; }
      forTarget.set(player.id, reason); room.reports.set(targetId, forTarget);
      const need = reportsNeeded(room), have = forTarget.size;
      const label = MODERATION_REASON_LABELS[reason];
      socket.send(JSON.stringify({ type: 'reportAck', ok: true, message: 'Report sent. Thank you. (' + have + ' of ' + need + ' needed to mute ' + target.name + ')' }));
      const host = room.players.find(p => p.id === room.hostId);
      if (host && host.id !== player.id && host.socket.readyState === WebSocket.OPEN) host.socket.send(JSON.stringify({ type: 'reportNotice', targetId, message: target.name + ' was reported for: ' + label + ' (' + have + ' of ' + need + ')' }));
      console.log(`${target.name} was reported in room ${socket.roomCode} - ${label} (${have}/${need})`);
      if (have >= need) {
        const counts = {}; forTarget.forEach(r => { counts[r] = (counts[r] || 0) + 1; });
        const top = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
        muteForConduct(room, targetId, top, 'reported by other players');
      }
    }

    else if (msg.type === 'playAgain') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      if (player.id !== room.hostId) {
        socket.send(JSON.stringify({ type: 'error', message: 'Only the host can start a new game.' }));
        return;
      }
      if (!room.started || !room.state || !room.state.gameOver) return;
      clearPhaseTimer(room);
      room.started = false;
      room.state = null;
      room.phaseEndsAt = null;
      room.cumulativeScores = {};
      room.lastNightResult = null;
      room.lastDayResult = null;
      room.lobbyChat = [];   // fresh lobby chat for the next game
      room.scoreRounds = []; room.allCum = {}; room.lastSummary = null;
      // Same room, same players, same host - just back to the lobby with
      // last game's presets pre-filled so the host doesn't have to redo them.
      room.players.forEach(rp => {
        if (rp.socket.readyState === WebSocket.OPEN) {
          rp.socket.send(JSON.stringify({ type: 'returnToLobby', roomCode: socket.roomCode, config: room.lastConfig || null }));
        }
      });
      broadcastRoom(room, { type: 'lobbyChatLog', entries: [] });
      broadcastRoster(socket.roomCode);
      console.log(`Room ${socket.roomCode} returned to lobby for another round`);
    }

    else if (msg.type === 'nightAction') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || room.state.phase !== 'night') return;
      const sp = G.byId(room.state, player.id);
      if (!sp || !sp.alive || !sp.isHuman) return;
      const sanitized = sanitizeNightAction(msg.action);
      room.state.pendingNightVotes[player.id] = sanitized;
      // A role with two actions (e.g. the Godfather's kill + silence) sends each one as it is confirmed. A partial send
      // is kept (so a kill confirmed before the clock runs out still counts) but does not count as "done" yet.
      if (msg.partial) {
        if (isFamilyVoter(sp) && sanitized.kill) {
          room.familyPicks = room.familyPicks || {};
          room.familyPicks[player.id] = { targetId: sanitized.kill, locked: true };
          broadcastFamilyPicks(room);
        }
        return;
      }
      if (sp.role === 'Doctor' && sanitized.protect) {
        G.recordLivingCountSnapshot(room.state, player.id, sp.role, 'protect');
      }
      if (sp.role === 'Coward' && sanitized.hideBehind) {
        G.recordLivingCountSnapshot(room.state, player.id, sp.role, 'hideBehind');
      }
      room.nightSubmitted.add(player.id);
      if (isFamilyVoter(sp) && sanitized.kill) {
        room.familyPicks = room.familyPicks || {};
        room.familyPicks[player.id] = { targetId: sanitized.kill, locked: true };
        broadcastFamilyPicks(room);
      }
      maybeEarlyResolve(room);
    }

    // A family member's pick while still choosing (before Confirm) - shown to the rest of the family only.
    else if (msg.type === 'familyPick') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || room.state.phase !== 'night') return;
      const sp = G.byId(room.state, player.id);
      if (!isFamilyVoter(sp)) return;
      const existing = room.familyPicks && room.familyPicks[player.id];
      if (existing && existing.locked) return;
      const t = msg.targetId ? G.byId(room.state, String(msg.targetId)) : null;
      room.familyPicks = room.familyPicks || {};
      if (t && t.alive && t.align !== 'mafia' && t.id !== sp.id) room.familyPicks[player.id] = { targetId: t.id, locked: false };
      else delete room.familyPicks[player.id];
      broadcastFamilyPicks(room);
    }

    else if (msg.type === 'dayChat') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started) return;
      if (room.state.phase !== 'day-discuss' && room.state.phase !== 'day-vote') return;
      const sp = G.byId(room.state, player.id);
      if (!sp || !sp.alive || sp.silencedToday) return;
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!text) return;
      if (!cleanOrBlock(socket, text)) return;
      // Purely mechanical accusation tag: the sender optionally marks the
      // message as directed at another living player. No judgment of the
      // message content - just "who tagged whom, and when" for scoring.js.
      const rawTargetId = msg.targetId ? String(msg.targetId) : null;
      const targetSp = rawTargetId ? G.byId(room.state, rawTargetId) : null;
      const targetId = (targetSp && targetSp.alive && targetSp.id !== player.id) ? targetSp.id : null;
      // replyTo is just a display snapshot the client captured when the
      // sender hit "Reply" on an earlier line - not a reference/lookup, so
      // there's nothing to validate against except shape and length.
      const rawReply = msg.replyTo;
      const replyTo = (rawReply && typeof rawReply === 'object' && typeof rawReply.name === 'string' && typeof rawReply.text === 'string' && Profanity.isClean(rawReply.name) && Profanity.isClean(rawReply.text))
        ? { name: String(rawReply.name).slice(0, 40), text: String(rawReply.text).slice(0, 120) }
        : null;
      // Simple rule-based content classification (accusation/defense/
      // role_claim/question/suspicion/trust_statement/no_gameplay_meaning) -
      // separate from the mechanical targetId tag above. Now read by the
      // Case File's per-player event feed (role_claim/defense entries).
      // Context is the short thread this message landed in - the explicit
      // reply-to line (if the sender hit Reply) and the last few day-chat
      // lines before it - so a bare "I am" answering an earlier "who's the
      // doctor?" still resolves to a role claim.
      const recentTexts = room.state.chatLog.slice(-6).map(e => e.text);
      const analysis = G.analyzeChatMessage(text, room.state.players.map(p => p.name), {
        replyToText: replyTo ? replyTo.text : null,
        recentTexts
      });
      let category = analysis.category;
      // What stance this line takes, worked out from what was typed (no
      // dropdown tag needed): ACCUSING someone, DEFENDING someone (or
      // themselves), SUPPORTING another player's line, or asking a question OF
      // someone. A bare agreement ("I agree", "same") adopts the stance of the
      // ONE line it answers - the explicit Reply, else the message right before
      // it - so an "I agree" after "slow down" backs that, not an older
      // accusation. Resolved before this entry is pushed so it only ever sees
      // earlier lines.
      let accusedId = targetId;               // a manual tag still counts if a client sends one
      let defendedId = null, supportedId = null, askedId = null;
      let inferred = false, agreedWithId = null;
      const livingNamed = (name, includeSelf) => room.state.players.filter(p => p.name === name && p.alive && (includeSelf || p.id !== player.id))[0];
      if (!accusedId && category === 'accusation' && analysis.target) {
        const named = livingNamed(analysis.target, false);
        if (named) { accusedId = named.id; inferred = true; }
      } else if (category === 'defense' || category === 'trust_statement') {
        const named = analysis.target ? livingNamed(analysis.target, true) : null;
        defendedId = named ? named.id : (category === 'defense' ? player.id : null);  // no one named = defending themselves
        if (defendedId) category = 'defense';
      } else if (category === 'question' && analysis.target) {
        const named = livingNamed(analysis.target, false);
        if (named) askedId = named.id;
      }
      if (!accusedId && !defendedId && category !== 'role_claim') {
        const agreed = G.detectAgreement(room.state, text, replyTo, player.id);
        if (agreed) {
          agreedWithId = agreed.agreedWithId; inferred = true;
          if (agreed.kind === 'accusation') { accusedId = agreed.targetId; category = 'accusation'; }
          else if (agreed.kind === 'defense') { defendedId = agreed.targetId; category = 'defense'; }
          else { supportedId = agreed.agreedWithId; category = 'support'; }
        }
      }
      // night: same round number voteHistory/accusationLog already stamp
      // their own entries with, so the Case File can sort/group a chat-
      // derived event (a role claim, a defense) alongside those without
      // having to reverse-engineer a round from a raw timestamp.
      const entry = { playerId: player.id, name: sp.name, text, ts: Date.now(), targetId: accusedId, replyTo, category, night: room.state.night };
      if (category === 'role_claim') { const cr = G.extractClaimedRole(text, { replyToText: replyTo ? replyTo.text : null, recentTexts }); if (cr) entry.claimedRole = cr; }
      if (inferred) entry.inferred = true;
      if (agreedWithId) entry.agreedWithId = agreedWithId;
      if (defendedId) entry.defendedId = defendedId;
      if (supportedId) entry.supportedId = supportedId;
      if (askedId) entry.askedId = askedId;
      room.state.chatLog.push(entry);
      if (accusedId) G.recordAccusation(room.state, player.id, accusedId, inferred ? { inferred: true, agreedWithId } : undefined);
      broadcastRoom(room, Object.assign({ type: 'chatMsg' }, entry));
      if (accusedId || defendedId || supportedId) sendHeat(room);
    }

    // ---- lobby chat (before the game starts) ----
    else if (msg.type === 'lobbyChat') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player || room.started) return;
      const text = String(msg.text || '').trim().slice(0, 140);
      if (!text) return;
      if (!cleanOrBlock(socket, text)) return;
      const now = Date.now();
      if (socket.lastLobbyChatAt && now - socket.lastLobbyChatAt < 300) return; // flood guard
      socket.lastLobbyChatAt = now;
      const p = room.players.find(rp => rp.id === player.id);
      const entry = { playerId: player.id, name: p ? p.name : 'Player', text, ts: now };
      room.lobbyChat.push(entry);
      if (room.lobbyChat.length > 100) room.lobbyChat.shift();
      broadcastRoom(room, Object.assign({ type: 'lobbyChatMsg' }, entry));
    }

    // ---- polls: in the lobby (host only) and in day chat (any living, unsilenced player, one per day) ----
    else if (msg.type === 'poll') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      const question = String(msg.question || '').trim().slice(0, 120);
      if (!question) return;
      let options = Array.isArray(msg.options) ? msg.options.map(o => String(o || '').trim().slice(0, 40)).filter(Boolean).slice(0, 4) : [];
      if (!cleanOrBlock(socket, question, ...options)) return;
      if (options.length < 2) options = ['Yes', 'No'];
      let name, log, night = 0;
      if (!room.started) {
        if (player.id !== room.hostId) { socket.send(JSON.stringify({ type: 'error', message: 'Only the host can start a poll in the lobby.' })); return; }
        const p = room.players.find(rp => rp.id === player.id);
        name = p ? p.name : 'Host'; log = room.lobbyChat;
      } else {
        if (room.state.phase !== 'day-discuss' && room.state.phase !== 'day-vote') return;
        const sp = G.byId(room.state, player.id);
        if (!sp || !sp.alive || sp.silencedToday) return;
        night = room.state.night;
        if (room.state.chatLog.some(e => e.kind === 'poll' && e.playerId === player.id && e.night === night)) {
          socket.send(JSON.stringify({ type: 'error', message: 'You can only ask one poll per day.' }));
          return;
        }
        name = sp.name; log = room.state.chatLog;
      }
      const poll = { kind: 'poll', id: makePlayerId(), playerId: player.id, name, question, options: options.map(t => ({ text: t, voters: [] })), ts: Date.now(), night };
      log.push(poll);
      if (!room.started && log.length > 100) log.shift();
      broadcastRoom(room, { type: 'pollMsg', poll });
    }

    else if (msg.type === 'pollVote') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !player) return;
      const pollId = String(msg.pollId || '');
      const poll = [room.lobbyChat].concat(room.state ? [room.state.chatLog] : []).reduce((found, l) => found || l.find(e => e.kind === 'poll' && e.id === pollId), null);
      if (!poll) return;
      const idx = Number(msg.option);
      if (!Number.isInteger(idx) || idx < 0 || idx >= poll.options.length) return;
      if (room.started) {
        // In a game only living players vote, and only while that day's poll is still live.
        const sp = G.byId(room.state, player.id);
        if (!sp || !sp.alive || poll.night !== room.state.night || (room.state.phase !== 'day-discuss' && room.state.phase !== 'day-vote')) return;
      } else if (poll.night !== 0) return;
      const already = poll.options[idx].voters.includes(player.id);
      poll.options.forEach(o => { o.voters = o.voters.filter(id => id !== player.id); });
      if (!already) poll.options[idx].voters.push(player.id);   // tapping your own choice again retracts it
      broadcastRoom(room, { type: 'pollUpdate', pollId, options: poll.options });
    }

    else if (msg.type === 'typing') {
      // Ephemeral presence relay for the "X is typing..." indicator - never
      // persisted anywhere (not chatLog, not getPlayerView). playerId/name
      // are always server-set from the authenticated socket, same as every
      // other relay in this file (whisper, voice signaling) - never trust
      // a client-asserted identity.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started) return;
      if (room.state.phase !== 'day-discuss' && room.state.phase !== 'day-vote') return;
      const sp = G.byId(room.state, player.id);
      if (!sp || !sp.alive || sp.silencedToday) return;
      room.players.forEach(rp => {
        if (rp.id !== player.id && rp.socket.readyState === WebSocket.OPEN) {
          rp.socket.send(JSON.stringify({ type: 'typingIndicator', playerId: player.id, name: sp.name }));
        }
      });
    }

    else if (msg.type === 'mafiaChat') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || room.state.phase !== 'night') return;
      const sp = G.byId(room.state, player.id);
      // PREBETA Phase 2 Task 4 - Hitman is mafia-aligned but explicitly cut
      // out of this channel entirely: never receives it, never participates.
      if (!sp || !sp.alive || sp.align !== 'mafia' || sp.role === 'Hitman') return;
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!text) return;
      if (!cleanOrBlock(socket, text)) return;
      const entry = { playerId: player.id, name: sp.name, text, ts: Date.now() };
      room.state.mafiaChatLog.push(entry);
      // Scoped strictly to players whose CURRENT align is 'mafia' - never to
      // town-aligned players, and never broadcast wider than the room's own
      // connected sockets (placeholders have no socket to reach anyway).
      // Hitman excluded here too, on the receiving end.
      room.players.forEach(rp => {
        const rsp = G.byId(room.state, rp.id);
        if (rsp && rsp.align === 'mafia' && rsp.role !== 'Hitman' && rp.socket.readyState === WebSocket.OPEN) {
          rp.socket.send(JSON.stringify(Object.assign({ type: 'mafiaChatMsg' }, entry)));
        }
      });
    }

    else if (msg.type === 'cultChat') {
      // PREBETA Phase 2 Task 5 - same double-sided scoping pattern as
      // mafiaChat above (checked here on send, re-checked per recipient on
      // broadcast below), just a different roster: CURRENT align==='cult'.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || room.state.phase !== 'night') return;
      const sp = G.byId(room.state, player.id);
      if (!sp || !sp.alive || sp.align !== 'cult') return;
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!text) return;
      if (!cleanOrBlock(socket, text)) return;
      const entry = { playerId: player.id, name: sp.name, text, ts: Date.now() };
      room.state.cultChatLog.push(entry);
      room.players.forEach(rp => {
        const rsp = G.byId(room.state, rp.id);
        if (rsp && rsp.align === 'cult' && rp.socket.readyState === WebSocket.OPEN) {
          rp.socket.send(JSON.stringify(Object.assign({ type: 'cultChatMsg' }, entry)));
        }
      });
    }

    else if (msg.type === 'ghostChat') {
      // PREBETA Task 9 - a private channel for eliminated players. Not
      // scoped to any single phase the way mafiaChat (night only) or
      // whisper (day-vote only) are - it persists for the rest of the game
      // once a player is eliminated, so no room.state.phase check here.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started) return;
      const sp = G.byId(room.state, player.id);
      if (!sp || sp.alive) return;
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!text) return;
      if (!cleanOrBlock(socket, text)) return;
      const entry = { playerId: player.id, name: sp.name, text, ts: Date.now() };
      room.state.ghostChatLog.push(entry);
      // Scoped strictly to players whose CURRENT alive status is false -
      // never sent to a living player under any circumstance, re-checked per
      // recipient here at broadcast time (same double-sided pattern as
      // mafiaChat/whisper above).
      room.players.forEach(rp => {
        const rsp = G.byId(room.state, rp.id);
        if (rsp && !rsp.alive && rp.socket.readyState === WebSocket.OPEN) {
          rp.socket.send(JSON.stringify(Object.assign({ type: 'ghostChatMsg' }, entry)));
        }
      });
    }

    else if (msg.type === 'dayVote') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || room.state.phase !== 'day-vote') return;
      const sp = G.byId(room.state, player.id);
      // Silenced blocks speaking (see dayChat above), never voting.
      if (!sp || !sp.alive || !sp.isHuman) return;
      const targetId = msg.targetId ? String(msg.targetId) : null;
      // PREBETA Task 6 - Mayor Ability 1: revealing to double this round's
      // vote is submitted together with the vote itself, not as a separate
      // action. recordMayorReveal is a no-op (returns false) for anyone who
      // isn't a not-yet-revealed Mayor, so this is safe to call unconditionally.
      if (msg.revealMayor === true) G.recordMayorReveal(room.state, player.id);
      G.recordDayVoteSubmission(room.state, player.id, targetId);
      room.dayVoteSubmitted.add(player.id);
      maybeEarlyResolve(room);
    }

    else if (msg.type === 'spotlight') {
      // A live discussion-time signal, not a vote - never blocks/early-
      // resolves anything, can be set and withdrawn as often as the
      // discussion moves. Valid during both day sub-phases, same as chat.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || (room.state.phase !== 'day-discuss' && room.state.phase !== 'day-vote')) return;
      const sp = G.byId(room.state, player.id);
      if (!sp || !sp.alive || !sp.isHuman) return;
      const targetId = msg.targetId ? String(msg.targetId) : null;
      if (targetId) {
        const target = G.byId(room.state, targetId);
        if (!target || !target.alive || target.id === player.id) return;
      }
      G.recordSpotlight(room.state, player.id, targetId);
      broadcastSpotlightCounts(room);
    }

    // ---- the post: one letter per recipient per round, delivered a round later ----
    else if (msg.type === 'sendMail') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started) return;
      const sp = G.byId(room.state, player.id);
      const deny = (message) => socket.send(JSON.stringify({ type: 'mailAck', ok: false, message }));
      if (!sp || !sp.alive) { deny("You can't write once you're out of the game."); return; }
      const targetId = String(msg.targetId || '');
      const target = G.byId(room.state, targetId);
      if (!target || target.id === player.id) { deny("That player can't be written to."); return; }
      if (!target.alive) { deny("They're gone - there's no one left to read it."); return; }
      if (G.mailAlreadySentThisRound(room.state, player.id, target.id)) { deny('You have already posted a letter to ' + target.name + ' this round.'); return; }
      if (G.mailSentCountThisRound(room.state, player.id) >= G.MAIL_PER_ROUND) { deny('You have posted all ' + G.MAIL_PER_ROUND + ' of your letters for this round.'); return; }
      const text = String(msg.text || '').trim().slice(0, 400);
      if (!text) return;
      if (!rateOk(socket, 'text')) return;
      if (!cleanOrBlock(socket, text)) return;
      const entry = G.postLetter(room.state, player.id, target.id, text);
      socket.send(JSON.stringify({ type: 'mailAck', ok: true, toId: target.id, toName: target.name, deliverNight: entry.deliverNight,
        message: 'Posted to ' + target.name + '. It arrives on the morning of day ' + entry.deliverNight + '.' }));
      sendGameState(room);
    }

    else if (msg.type === 'whisper') {
      // Bug 14: previously had no server implementation at all - the
      // multiplayer client hard-disabled the whisper tab unconditionally.
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || (room.state.phase !== 'day-discuss' && room.state.phase !== 'day-vote')) return;
      const sp = G.byId(room.state, player.id);
      // Whispering is speaking - silenced blocks it, same as dayChat.
      if (!sp || !sp.alive || sp.silencedToday) return;
      const targetId = msg.targetId ? String(msg.targetId) : null;
      const targetSp = targetId ? G.byId(room.state, targetId) : null;
      if (!targetSp || !targetSp.alive || targetSp.id === player.id) return;
      const usedByPlayer = room.state.whisperLog.filter(w => w.fromId === player.id).length;
      if (usedByPlayer >= 3) {
        socket.send(JSON.stringify({ type: 'error', message: "You're out of whispers for this round." }));
        return;
      }
      const text = String(msg.text || '').trim().slice(0, 140);
      if (!text) return;
      if (!cleanOrBlock(socket, text)) return;
      const entry = { fromId: player.id, toId: targetSp.id, text, ts: Date.now() };
      room.state.whisperLog.push(entry);
      // The full whisper thread is still delivered privately - only the
      // sender and the target ever get this message.
      const targetPlayer = room.players.find(rp => rp.id === targetSp.id);
      if (targetPlayer && targetPlayer.socket.readyState === WebSocket.OPEN) {
        targetPlayer.socket.send(JSON.stringify(Object.assign({ type: 'whisperMsg' }, entry)));
      }
      socket.send(JSON.stringify(Object.assign({ type: 'whisperMsg' }, entry)));

      // Everyone else still gets to know a whisper happened, just not what
      // was said - drop it into the general chat log as an announcement.
      // The stored entry keeps the real text (getPlayerView redacts it per
      // viewer on resync, same scoping as whisperLog above), but the live
      // broadcast below has to redact it per-socket itself too - this push
      // goes straight to the wire, not through getPlayerView, so sending
      // the raw entry to everyone would leak the text to bystanders.
      // `kind` (not `type`) so it doesn't collide with the chatMsg envelope's
      // own `type` field once the two get merged below.
      const announceEntry = { kind: 'whisperAnnounce', fromId: player.id, fromName: sp.name, toId: targetSp.id, toName: targetSp.name, text, ts: entry.ts, night: room.state.night };
      room.state.chatLog.push(announceEntry);
      room.players.forEach(rp => {
        if (rp.socket.readyState !== WebSocket.OPEN) return;
        const canSeeText = rp.id === player.id || rp.id === targetSp.id;
        const payload = canSeeText ? announceEntry : Object.assign({}, announceEntry, { text: undefined });
        rp.socket.send(JSON.stringify(Object.assign({ type: 'chatMsg' }, payload)));
      });
    }

    else if (msg.type === 'farmerRevenge') {
      const { room, player } = getRoomAndPlayer(socket);
      if (!room || !room.started || room.state.phase !== 'farmer-revenge') return;
      if (room.state.farmerRevengePending !== player.id) return;
      clearPhaseTimer(room);
      const targetId = msg.targetId ? String(msg.targetId) : null;
      // PREBETA Phase 2 Task 4 - this mechanism is now shared between Farmer
      // and Hitman (see resolveDayVote), so the role recorded here has to be
      // whoever's ACTUALLY triggering it, not a hardcoded 'Farmer' - it only
      // ever feeds a scoring breakdown line's display text
      // ("<role> blind guess paid off"), never a branching decision, but a
      // Hitman's revenge showing up labeled "Farmer" there would be wrong.
      const revengeRole = G.byId(room.state, player.id).role;
      G.recordLivingCountSnapshot(room.state, player.id, revengeRole, 'farmerRevenge');
      const result = G.resolveFarmerRevenge(room.state, player.id, targetId);
      finishRoundScoring(room, room.lastDayResult, result);
      if (result.gameOver) { endGame(room); } else { beginDayRevealPhase(room); }
    }
  });

  socket.on('close', () => {
    removePlayer(socket);
  });
});

server.listen(PORT, () => {
  console.log(`Hollow Creek server running at http://localhost:${PORT}`);
  console.log(`Open that address in a browser to test - open it in a few tabs to simulate multiple players.`);
});

// Test-only introspection - never imported in production (this file is
// always the process entry point, run directly via `node server.js`).
// test-server.js requires this module in-process specifically to verify
// server-internal state that's no longer observable over the wire, like a
// private role's log, now that those are correctly scoped off the public
// case file (see game.js's detectiveLog/consigliereLog/morticianLog).
module.exports = { rooms };
