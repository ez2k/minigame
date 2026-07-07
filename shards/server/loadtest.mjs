// Arena load test: spawns N headless WebSocket clients that join the big arena,
// steer randomly and hold fire, while measuring per-client ingress bandwidth.
//
//   node loadtest.mjs [count] [seconds] [url]
//   e.g. node loadtest.mjs 200 60 ws://localhost:3000
//
// Watch the server's `[arena] ...` stat lines for tick timing and total egress.

import WebSocket from "ws";

const N = +(process.argv[2] || 200);
const SECS = +(process.argv[3] || 60);
const URL = process.argv[4] || "ws://localhost:3000";

let connected = 0, closed = 0, totalBytes = 0, totalMsgs = 0, errors = 0;
const clients = [];

function makeBot(i) {
  const ws = new WebSocket(URL);
  ws.binaryType = "arraybuffer";
  let dir = Math.random() * 6.283, timer = null, spawnTimer = null;
  ws.on("open", () => {
    connected++;
    ws.send(JSON.stringify({ t: "arena", name: "bot" + i }));
    timer = setInterval(() => {
      if (Math.random() < 0.04) dir = Math.random() * 6.283; // occasional new heading
      dir += (Math.random() - 0.5) * 0.4;
      if (ws.readyState === 1) ws.send(JSON.stringify({ t: "input", mx: Math.cos(dir), my: Math.sin(dir), fire: Math.random() < 0.85 }));
    }, 50);
    // pick upgrades + respawn opportunistically (server ignores when not applicable)
    spawnTimer = setInterval(() => {
      if (ws.readyState === 1) { ws.send(JSON.stringify({ t: "pick", i: Math.floor(Math.random() * 3) })); ws.send(JSON.stringify({ t: "spawn" })); }
    }, 3000 + Math.random() * 2000);
  });
  ws.on("message", d => { totalMsgs++; totalBytes += d.byteLength ?? d.length ?? 0; });
  ws.on("error", () => errors++);
  ws.on("close", () => { closed++; clearInterval(timer); clearInterval(spawnTimer); });
  clients.push(ws);
}

console.log(`connecting ${N} bots to ${URL} for ${SECS}s…`);
let spawned = 0;
const ramp = setInterval(() => { // ramp up 20/s to avoid a connect stampede
  for (let k = 0; k < 20 && spawned < N; k++) makeBot(spawned++);
  if (spawned >= N) clearInterval(ramp);
}, 1000);

let lastBytes = 0;
const rep = setInterval(() => {
  const dB = totalBytes - lastBytes; lastBytes = totalBytes;
  console.log(`bots=${connected - closed}/${N} ingress=${(dB / 10 / 1024 / 1024).toFixed(2)}MB/s ` +
    `avg/client=${(dB / 10 / 1024 / Math.max(1, connected - closed)).toFixed(1)}KB/s msgs=${totalMsgs} errors=${errors}`);
}, 10000);

setTimeout(() => {
  clearInterval(rep);
  console.log(`done: peak clients=${connected - closed}, total ingress=${(totalBytes / 1024 / 1024).toFixed(1)}MB over ${SECS}s, errors=${errors}`);
  for (const ws of clients) try { ws.close(); } catch {}
  setTimeout(() => process.exit(0), 1000);
}, SECS * 1000);
