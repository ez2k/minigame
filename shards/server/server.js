// SHARDS dedicated multiplayer server.
// - Serves the game's static files (the parent shards/ directory) over HTTP
// - Runs server-authoritative game rooms over WebSocket on the same port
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
  createGame, startGame, addPlayer, removePlayer,
  setInput, pickUpgrade, update, MAX_PLAYERS,
} from "../shared/sim.mjs";

const PORT = process.env.PORT || 3000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATIC_ROOT = path.join(__dirname, "..");

const TICK_MS = 33;      // 30Hz simulation
const SNAP_EVERY = 2;    // broadcast every 2nd tick (~15Hz)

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

// ---- rooms ----
const rooms = new Map(); // code -> room
let nextPid = 1;

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no confusable 0/O/1/I/L
function genCode() {
  for (;;) {
    let c = "";
    for (let i = 0; i < 5; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function makeRoom() {
  const room = {
    code: genCode(), clients: new Map(), hostPid: 0,
    game: null, timer: null, lastTick: 0, tickN: 0,
  };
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

function snapshot(S) {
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
  const order = [...room.clients.keys()];
  for (const pid of order) addPlayer(room.game, pid, room.clients.get(pid).playerName);
  startGame(room.game);
  roomSend(room, { t: "begin", players: room.game.players.map(p => ({ pid: p.id, name: p.name, ci: p.ci })) });
  room.lastTick = Date.now(); room.tickN = 0;
  clearInterval(room.timer);
  room.timer = setInterval(() => tick(room), TICK_MS);
}
function tick(room) {
  const S = room.game;
  const now = Date.now();
  let dt = (now - room.lastTick) / 1000; room.lastTick = now;
  if (dt > 0.1) dt = 0.1;
  update(S, dt);
  room.tickN++;
  if (room.tickN % SNAP_EVERY === 0 || S.over) roomSend(room, snapshot(S));
  if (S.over) {
    clearInterval(room.timer); room.timer = null;
    roomSend(room, { t: "over", kills: S.kills, time: Math.floor(S.time), stage: S.stage, level: S.level });
  }
}
function closeRoom(room) {
  clearInterval(room.timer);
  rooms.delete(room.code);
}

// ---- websocket ----
const wss = new WebSocketServer({ server: httpServer });
wss.on("connection", ws => {
  ws.isAlive = true;
  ws.on("pong", () => ws.isAlive = true);
  ws.pid = ++nextPid; ws.room = null; ws.playerName = "P" + ws.pid;

  ws.on("message", raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (typeof m !== "object" || !m) return;
    const room = ws.room;
    switch (m.t) {
      case "create": {
        if (room) return;
        ws.playerName = String(m.name || "").slice(0, 10) || ws.playerName;
        const r = makeRoom();
        r.clients.set(ws.pid, ws); r.hostPid = ws.pid; ws.room = r;
        ws.send(JSON.stringify({ t: "created", code: r.code, you: ws.pid }));
        sendLobby(r);
        break;
      }
      case "join": {
        if (room) return;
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
      case "start": case "again": {
        if (!room || room.hostPid !== ws.pid) return;
        if (room.game && room.game.started && !room.game.over) return;
        beginGame(room);
        break;
      }
      case "input": {
        if (room && room.game) setInput(room.game, ws.pid, m);
        break;
      }
      case "pick": {
        if (room && room.game) pickUpgrade(room.game, ws.pid, m.i | 0);
        break;
      }
      case "leave": {
        leaveRoom(ws);
        break;
      }
    }
  });

  ws.on("close", () => leaveRoom(ws));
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
