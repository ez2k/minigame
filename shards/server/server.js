// SHARDS dedicated multiplayer server.
// - Serves the game's static files (the parent shards/ directory) over HTTP
// - Coop rooms (up to 4 players, JSON snapshots) — room codes, host starts
// - One big arena (up to ~200 players): AOI-filtered binary snapshots,
//   drop-in/drop-out, respawn, leaderboard, minimap feed
//
//   cd shards/server && npm install && node server.js
//   → play at http://localhost:3000
//
// PORT env var overrides the port. See README.md for deployment notes.

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { WebSocketServer } from "ws";
import {
  createGame, startGame, addPlayer, removePlayer, findPlayer,
  setInput, pickUpgrade, update, Grid, MAX_PLAYERS, MAX_ARENA_PLAYERS,
} from "../shared/sim.mjs";

const PORT = process.env.PORT || 3000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATIC_ROOT = path.join(__dirname, "..");

const TICK_MS = 33;        // 30Hz simulation
const SNAP_EVERY = 2;      // broadcast every 2nd tick (~15Hz)
const VIEW_HW = 840;       // AOI half-extent (view 1280x800 + margin)
const VIEW_HH = 620;
const ORB_KINDS = ["health", "rapid", "shield", "bomb"];

// ---- static file serving ----
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".json": "application/json", ".ico": "image/x-icon",
};
const httpServer = http.createServer(async (req, res) => {
  try {
    let urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (urlPath === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    if (urlPath.endsWith("/")) urlPath += "index.html";
    const file = path.normalize(path.join(STATIC_ROOT, urlPath));
    if (!file.startsWith(STATIC_ROOT)) { res.writeHead(403); res.end(); return; }
    const data = await readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  }
});

let nextPid = 1;

// =========================================================================
// coop rooms (JSON protocol — unchanged)
// =========================================================================
const rooms = new Map(); // code -> room

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no confusable 0/O/1/I/L
function genCode() {
  for (;;) {
    let c = "";
    for (let i = 0; i < 5; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}
function makeRoom() {
  const room = { code: genCode(), clients: new Map(), hostPid: 0, game: null, timer: null, lastTick: 0, tickN: 0 };
  rooms.set(room.code, room);
  return room;
}
function roomSend(room, obj, exceptPid) {
  const msg = JSON.stringify(obj);
  for (const [pid, ws] of room.clients) if (pid !== exceptPid && ws.readyState === ws.OPEN) ws.send(msg);
}
function sendLobby(room) {
  const players = [...room.clients.entries()].map(([pid, ws], i) => ({ pid, name: ws.playerName, ci: i % 4 }));
  roomSend(room, { t: "lobby", players, host: room.hostPid, started: !!(room.game && room.game.started) });
}
const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
function coopSnapshot(S) {
  return {
    t: "snap",
    st: [r1(S.time), S.kills, S.stage, S.level, r1(S.xp), r1(S.xpNext)],
    pl: S.players.map(p => [p.id, r1(p.x), r1(p.y), r2(p.ang), r1(p.hp), p.maxHp, p.mag, p.magMax,
      r2(p.reload), r2(p.reloadTime), r1(p.shieldT), r1(p.rapidT), p.orbiters, r1(p.down), r2(p.reviveP),
      p.dead ? 1 : 0, Math.round(p.speed)]),
    bo: S.bots.map(b => [b.id, b.ti, r1(b.x), r1(b.y), r1(b.hp), b.maxHp, r2(Math.min(b.fireCd || 0, 9))]),
    bu: S.bullets.map(b => [b.id, r1(b.x), r1(b.y), Math.round(b.vx), Math.round(b.vy), r1(b.r)]),
    eb: S.ebullets.map(b => [b.id, r1(b.x), r1(b.y), Math.round(b.vx), Math.round(b.vy)]),
    mi: S.missiles.map(m => [m.id, r1(m.x), r1(m.y), Math.round(m.vx), Math.round(m.vy)]),
    or: S.orbs.map(o => [o.id, r1(o.x), r1(o.y), o.kind, r1(o.life)]),
    ev: S.events.splice(0),
  };
}
function beginGame(room) {
  room.game = createGame();
  for (const pid of room.clients.keys()) addPlayer(room.game, pid, room.clients.get(pid).playerName);
  startGame(room.game);
  roomSend(room, { t: "begin", players: room.game.players.map(p => ({ pid: p.id, name: p.name, ci: p.ci })) });
  room.lastTick = Date.now(); room.tickN = 0;
  clearInterval(room.timer);
  room.timer = setInterval(() => coopTick(room), TICK_MS);
}
function coopTick(room) {
  const S = room.game;
  const now = Date.now();
  let dt = (now - room.lastTick) / 1000; room.lastTick = now;
  if (dt > 0.1) dt = 0.1;
  update(S, dt);
  room.tickN++;
  if (room.tickN % SNAP_EVERY === 0 || S.over) roomSend(room, coopSnapshot(S));
  if (S.over) {
    clearInterval(room.timer); room.timer = null;
    roomSend(room, { t: "over", kills: S.kills, time: Math.floor(S.time), stage: S.stage, level: S.level });
  }
}
function closeRoom(room) { clearInterval(room.timer); rooms.delete(room.code); }

// =========================================================================
// big arena (binary protocol + AOI)
// =========================================================================
const arena = {
  game: null, clients: new Map(), timer: null, lastTick: 0, tickN: 0, evRing: [],
  // transient per-snap grids for cheap AOI queries of non-gridded entities
  buGrid: new Grid(512), ebGrid: new Grid(512), miGrid: new Grid(512), orGrid: new Grid(512),
  // stats
  stat: { tickSum: 0, tickMax: 0, ticks: 0, bytes: 0, since: Date.now() },
};
function ensureArena() {
  if (!arena.game) { arena.game = createGame({ mode: "arena" }); startGame(arena.game); arena.game.events.length = 0; }
  if (!arena.timer) { arena.lastTick = Date.now(); arena.tickN = 0; arena.timer = setInterval(arenaTick, TICK_MS); }
}
function arenaShutdown() {
  clearInterval(arena.timer); arena.timer = null; arena.game = null; arena.evRing = [];
}
function arenaBroadcast(obj, exceptPid) {
  const msg = JSON.stringify(obj);
  for (const [pid, ws] of arena.clients) if (pid !== exceptPid && ws.readyState === ws.OPEN) ws.send(msg);
}

function arenaTick() {
  const S = arena.game;
  const now = Date.now();
  let dt = (now - arena.lastTick) / 1000; arena.lastTick = now;
  if (dt > 0.1) dt = 0.1;
  const t0 = performance.now();
  update(S, dt);
  // remember last position of each client's ship (death camera), then drop dead entities
  for (const p of S.players) {
    const ws = arena.clients.get(p.id);
    if (ws) { ws.lastX = p.x; ws.lastY = p.y; }
  }
  S.players = S.players.filter(p => !p.dead);
  arena.tickN++;

  {
    // transient grids over churny entity lists
    arena.buGrid.clear(); for (const b of S.bullets) arena.buGrid.insert(b);
    arena.ebGrid.clear(); for (const b of S.ebullets) arena.ebGrid.insert(b);
    arena.miGrid.clear(); for (const m of S.missiles) arena.miGrid.insert(m);
    arena.orGrid.clear(); for (const o of S.orbs) arena.orGrid.insert(o);
    // stagger clients across ticks: each still gets ~15Hz snapshots, but the
    // encoding cost is spread out instead of spiking every 2nd tick.
    // A client sending at tick T needs the events of ticks (T-SNAP_EVERY, T],
    // so per-tick event batches are kept in a small ring buffer.
    const phase = arena.tickN % SNAP_EVERY;
    arena.evRing[phase] = S.events.splice(0);
    const events = [];
    for (let k = SNAP_EVERY - 1; k >= 0; k--) {
      const b = arena.evRing[(phase - k + SNAP_EVERY * 2) % SNAP_EVERY];
      if (b) events.push(...b);
    }
    for (const [pid, ws] of arena.clients) {
      if (pid % SNAP_EVERY !== phase || ws.readyState !== ws.OPEN) continue;
      const buf = encodeArenaSnap(S, pid, ws, events);
      ws.send(buf);
      arena.stat.bytes += buf.length;
    }
  }
  const el = performance.now() - t0;
  arena.stat.tickSum += el; arena.stat.ticks++; if (el > arena.stat.tickMax) arena.stat.tickMax = el;
}

// binary snapshot (little-endian). Layout mirrors the client decoder in index.html.
function encodeArenaSnap(S, pid, ws, events) {
  const me = findPlayer(S, pid);
  const cx = me ? me.x : (ws.lastX ?? S.w / 2), cy = me ? me.y : (ws.lastY ?? S.h / 2);
  const x0 = cx - VIEW_HW, x1 = cx + VIEW_HW, y0 = cy - VIEW_HH, y1 = cy + VIEW_HH;
  const inR = e => e.x >= x0 && e.x <= x1 && e.y >= y0 && e.y <= y1;

  const buf = Buffer.allocUnsafe(65536);
  let o = 0;
  buf.writeUInt8(1, o); o += 1;
  buf.writeFloatLE(S.time, o); o += 4;
  buf.writeUInt8(Math.min(255, S.stage), o); o += 1;
  buf.writeUInt8(me ? Math.min(255, me.level) : 0, o); o += 1;
  buf.writeUInt16LE(me ? Math.min(65535, me.kills) : 0, o); o += 2;
  buf.writeFloatLE(me ? me.xp : 0, o); o += 4;
  buf.writeFloatLE(me ? me.xpNext : 1, o); o += 4;

  // players
  const pls = [];
  S.playerGrid.eachRect(x0, y0, x1, y1, p => { if (inR(p)) pls.push(p); });
  if (me && !pls.includes(me)) pls.push(me);
  const pn = Math.min(64, pls.length);
  buf.writeUInt8(pn, o); o += 1;
  for (let i = 0; i < pn; i++) {
    const p = pls[i], self = p.id === pid;
    buf.writeUInt16LE(p.id & 0xffff, o); o += 2;
    buf.writeUInt8(p.ci, o); o += 1;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(p.x * 10))), o); o += 2;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(p.y * 10))), o); o += 2;
    buf.writeInt8(Math.round(p.ang / Math.PI * 127), o); o += 1;
    buf.writeUInt8(Math.round(Math.max(0, p.hp / p.maxHp) * 255), o); o += 1;
    buf.writeUInt8((p.shieldT > 0 ? 1 : 0) | (p.rapidT > 0 ? 2 : 0) | (self ? 4 : 0), o); o += 1;
    buf.writeUInt8(p.orbiters, o); o += 1;
    if (self) {
      buf.writeUInt8(Math.min(255, Math.ceil(p.hp)), o); o += 1;
      buf.writeUInt8(p.maxHp, o); o += 1;
      buf.writeUInt8(p.mag, o); o += 1;
      buf.writeUInt8(p.magMax, o); o += 1;
      buf.writeUInt8(p.reload > 0 ? Math.min(255, Math.round(p.reload / p.reloadTime * 255)) : 0, o); o += 1;
      buf.writeUInt8(Math.min(255, Math.round(p.reloadTime * 10)), o); o += 1;
      buf.writeUInt8(Math.min(255, Math.round(Math.max(0, p.shieldT) * 10)), o); o += 1;
      buf.writeUInt8(Math.min(255, Math.round(Math.max(0, p.rapidT) * 10)), o); o += 1;
      buf.writeUInt8(Math.min(255, Math.round(p.speed / 4)), o); o += 1;
    }
  }

  // bots
  const bots = [];
  S.botGrid.eachRect(x0, y0, x1, y1, b => { if (inR(b)) bots.push(b); });
  const bn = Math.min(400, bots.length);
  buf.writeUInt16LE(bn, o); o += 2;
  for (let i = 0; i < bn; i++) {
    const b = bots[i];
    buf.writeUInt32LE(b.id, o); o += 4;
    buf.writeUInt8(b.ti, o); o += 1;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(b.x * 10))), o); o += 2;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(b.y * 10))), o); o += 2;
    buf.writeUInt8(Math.round(Math.max(0, b.hp / b.maxHp) * 255), o); o += 1;
    buf.writeUInt8(Math.min(255, Math.round((b.fireCd || 0) * 20)), o); o += 1;
  }

  // bullets
  const bus = [];
  arena.buGrid.eachRect(x0, y0, x1, y1, b => { if (inR(b)) bus.push(b); });
  const bun = Math.min(1500, bus.length);
  buf.writeUInt16LE(bun, o); o += 2;
  for (let i = 0; i < bun; i++) {
    const b = bus[i];
    buf.writeUInt32LE(b.id, o); o += 4;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(b.x * 10))), o); o += 2;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(b.y * 10))), o); o += 2;
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(b.vx))), o); o += 2;
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(b.vy))), o); o += 2;
    buf.writeUInt8(Math.min(255, Math.round(b.r * 10)), o); o += 1;
  }

  // ebullets + missiles (same shape)
  for (const [grid, list] of [[arena.ebGrid, "eb"], [arena.miGrid, "mi"]]) {
    const arr = [];
    grid.eachRect(x0, y0, x1, y1, b => { if (inR(b)) arr.push(b); });
    const n = Math.min(800, arr.length);
    buf.writeUInt16LE(n, o); o += 2;
    for (let i = 0; i < n; i++) {
      const b = arr[i];
      buf.writeUInt32LE(b.id, o); o += 4;
      buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(b.x * 10))), o); o += 2;
      buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(b.y * 10))), o); o += 2;
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(b.vx))), o); o += 2;
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(b.vy))), o); o += 2;
    }
  }

  // orbs
  const ors = [];
  arena.orGrid.eachRect(x0, y0, x1, y1, e => { if (inR(e)) ors.push(e); });
  const orn = Math.min(200, ors.length);
  buf.writeUInt16LE(orn, o); o += 2;
  for (let i = 0; i < orn; i++) {
    const e = ors[i];
    buf.writeUInt32LE(e.id, o); o += 4;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(e.x * 10))), o); o += 2;
    buf.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(e.y * 10))), o); o += 2;
    buf.writeUInt8(Math.max(0, ORB_KINDS.indexOf(e.kind)), o); o += 1;
    buf.writeUInt8(Math.min(255, Math.round(Math.max(0, e.life) * 10)), o); o += 1;
  }

  // events: global (stage/bw) + mine (lvl/up/ph/dead/it) + nearby (has x,y in rect)
  const evs = [];
  for (const ev of events) {
    if (ev.e === "stage" || ev.e === "bw") { evs.push(ev); continue; }
    if (ev.pid === pid) { evs.push(ev); continue; }
    if (ev.x !== undefined && ev.x >= x0 && ev.x <= x1 && ev.y >= y0 && ev.y <= y1) {
      if (ev.e === "lvl" || ev.e === "up") continue; // personal-only
      evs.push(ev);
    }
  }
  const evBuf = evs.length ? Buffer.from(JSON.stringify(evs)) : null;
  const evLen = evBuf ? evBuf.length : 0;
  buf.writeUInt16LE(evLen, o); o += 2;
  if (evBuf) { evBuf.copy(buf, o); o += evLen; }

  return Uint8Array.prototype.slice.call(buf, 0, o); // own copy — safe to hand to ws
}

function arenaJoin(ws, name) {
  if (arena.clients.size >= MAX_ARENA_PLAYERS) {
    ws.send(JSON.stringify({ t: "err", m: "아레나가 가득 찼습니다. (최대 " + MAX_ARENA_PLAYERS + "명)" }));
    return;
  }
  ensureArena();
  ws.playerName = String(name || "").slice(0, 10) || ws.playerName;
  ws.arena = true;
  arena.clients.set(ws.pid, ws);
  const p = addPlayer(arena.game, ws.pid, ws.playerName);
  ws.lastX = p.x; ws.lastY = p.y;
  ws.send(JSON.stringify({
    t: "arena-join", you: ws.pid, w: arena.game.w, h: arena.game.h,
    roster: [...arena.clients.entries()].map(([id, c]) => ({ pid: id, name: c.playerName, ci: id % 4 })),
  }));
  arenaBroadcast({ t: "pj", pid: ws.pid, name: ws.playerName, ci: ws.pid % 4 }, ws.pid);
}
function arenaLeave(ws) {
  if (!ws.arena) return;
  ws.arena = false;
  arena.clients.delete(ws.pid);
  if (arena.game) removePlayer(arena.game, ws.pid);
  arenaBroadcast({ t: "pl", pid: ws.pid });
  if (arena.clients.size === 0) arenaShutdown();
}

// leaderboard every 2s
setInterval(() => {
  if (!arena.game || arena.clients.size === 0) return;
  const ranked = [...arena.game.players].sort((a, b) => b.kills - a.kills);
  const top = ranked.slice(0, 10).map(p => [p.name, p.kills, p.level]);
  for (const [pid, ws] of arena.clients) {
    if (ws.readyState !== ws.OPEN) continue;
    const idx = ranked.findIndex(p => p.id === pid);
    ws.send(JSON.stringify({ t: "lb", top, me: idx >= 0 ? [idx + 1, ranked[idx].kills] : null, n: arena.clients.size }));
  }
}, 2000);

// minimap positions every 1s
setInterval(() => {
  if (!arena.game || arena.clients.size === 0) return;
  const S = arena.game;
  const pts = S.players.map(p => [Math.round(p.x / 25), Math.round(p.y / 25)]);
  const bosses = S.bots.filter(b => b.boss).map(b => [Math.round(b.x / 25), Math.round(b.y / 25)]);
  arenaBroadcast({ t: "map", p: pts, b: bosses });
}, 1000);

// stats log every 5s
setInterval(() => {
  const s = arena.stat;
  if (arena.game && s.ticks > 0) {
    const secs = (Date.now() - s.since) / 1000;
    console.log(`[arena] players=${arena.clients.size} bots=${arena.game.bots.length} bullets=${arena.game.bullets.length} ` +
      `eb=${arena.game.ebullets.length} tick avg=${(s.tickSum / s.ticks).toFixed(2)}ms max=${s.tickMax.toFixed(1)}ms ` +
      `out=${(s.bytes / secs / 1024).toFixed(0)}KB/s (${(s.bytes / secs / 1024 / Math.max(1, arena.clients.size)).toFixed(1)}KB/s/client)`);
  }
  arena.stat = { tickSum: 0, tickMax: 0, ticks: 0, bytes: 0, since: Date.now() };
}, 5000);

// =========================================================================
// websocket routing
// =========================================================================
const wss = new WebSocketServer({ server: httpServer });
wss.on("connection", ws => {
  ws.isAlive = true;
  ws.on("pong", () => ws.isAlive = true);
  ws.pid = ++nextPid; ws.room = null; ws.arena = false; ws.playerName = "P" + ws.pid;

  ws.on("message", raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (typeof m !== "object" || !m) return;
    const room = ws.room;
    switch (m.t) {
      case "create": {
        if (room || ws.arena) return;
        ws.playerName = String(m.name || "").slice(0, 10) || ws.playerName;
        const r = makeRoom();
        r.clients.set(ws.pid, ws); r.hostPid = ws.pid; ws.room = r;
        ws.send(JSON.stringify({ t: "created", code: r.code, you: ws.pid }));
        sendLobby(r);
        break;
      }
      case "join": {
        if (room || ws.arena) return;
        const r = rooms.get(String(m.code || "").trim().toUpperCase());
        if (!r) { ws.send(JSON.stringify({ t: "err", m: "그런 방이 없습니다." })); return; }
        if (r.game && r.game.started && !r.game.over) { ws.send(JSON.stringify({ t: "err", m: "게임이 이미 진행 중입니다." })); return; }
        if (r.clients.size >= MAX_PLAYERS) { ws.send(JSON.stringify({ t: "err", m: "방이 가득 찼습니다. (최대 " + MAX_PLAYERS + "명)" })); return; }
        ws.playerName = String(m.name || "").slice(0, 10) || ws.playerName;
        r.clients.set(ws.pid, ws); ws.room = r;
        ws.send(JSON.stringify({ t: "joined", code: r.code, you: ws.pid }));
        sendLobby(r);
        break;
      }
      case "arena": {
        if (room || ws.arena) return;
        arenaJoin(ws, m.name);
        break;
      }
      case "spawn": { // arena respawn
        if (!ws.arena || !arena.game) return;
        if (!findPlayer(arena.game, ws.pid)) {
          const p = addPlayer(arena.game, ws.pid, ws.playerName);
          ws.lastX = p.x; ws.lastY = p.y;
        }
        break;
      }
      case "start": case "again": {
        if (!room || room.hostPid !== ws.pid) return;
        if (room.game && room.game.started && !room.game.over) return;
        beginGame(room);
        break;
      }
      case "input": {
        if (ws.arena && arena.game) setInput(arena.game, ws.pid, m);
        else if (room && room.game) setInput(room.game, ws.pid, m);
        break;
      }
      case "pick": {
        if (ws.arena && arena.game) pickUpgrade(arena.game, ws.pid, m.i | 0);
        else if (room && room.game) pickUpgrade(room.game, ws.pid, m.i | 0);
        break;
      }
      case "leave": {
        leaveRoom(ws); arenaLeave(ws);
        break;
      }
    }
  });

  ws.on("close", () => { leaveRoom(ws); arenaLeave(ws); });
});

function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  room.clients.delete(ws.pid);
  if (room.game) removePlayer(room.game, ws.pid);
  if (room.clients.size === 0) { closeRoom(room); return; }
  if (room.hostPid === ws.pid) room.hostPid = [...room.clients.keys()][0];
  sendLobby(room);
}

// heartbeat: drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 20000);

httpServer.listen(PORT, () => {
  console.log(`SHARDS dedicated server on http://localhost:${PORT}`);
});
