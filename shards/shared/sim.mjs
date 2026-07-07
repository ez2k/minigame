// SHARDS core simulation — shared between the dedicated server (Node) and the browser (solo mode).
// No DOM / Node APIs here. Visual-only effects (particles, shake) are the renderer's job;
// the sim emits events in S.events for the client to consume.

export const WORLD = { w: 960, h: 600 };
export const MAX_PLAYERS = 4;
export const PLAYER_COLORS = [
  { c: "#ffce4a", ring: "#3a2f10" },
  { c: "#5fe6d0", ring: "#0f3a33" },
  { c: "#b98cff", ring: "#2a1a44" },
  { c: "#8fffa0", ring: "#1c3a22" },
];

const rand = (a, b) => a + Math.random() * (b - a);
const rint = (a, b) => Math.floor(rand(a, b + 1));
const dist2 = (a, b) => { const dx = a.x - b.x, dy = a.y - b.y; return dx * dx + dy * dy; };
const hyp = Math.hypot;

// ---- stage design: each stage has a distinct enemy roster and rising difficulty ----
export const STAGES = [
  { n: "침투",   pool: ["chaser", "chaser"],                                                    rate: 1.00, hp: 1.00, spd: 1.00, dur: 22, boss: false },
  { n: "교전",   pool: ["chaser", "chaser", "shooter"],                                         rate: 1.08, hp: 1.08, spd: 1.04, dur: 26, boss: false },
  { n: "저격전", pool: ["chaser", "shooter", "sniper"],                                         rate: 1.16, hp: 1.15, spd: 1.07, dur: 28, boss: false },
  { n: "군단",   pool: ["chaser", "swarm", "swarm", "shooter"],                                 rate: 1.26, hp: 1.20, spd: 1.10, dur: 28, boss: true  },
  { n: "분열체", pool: ["shooter", "splitter", "splitter", "sniper"],                           rate: 1.32, hp: 1.28, spd: 1.12, dur: 30, boss: false },
  { n: "중장갑", pool: ["tank", "shooter", "chaser", "sniper"],                                 rate: 1.38, hp: 1.38, spd: 1.14, dur: 32, boss: false },
  { n: "초토화", pool: ["bomber", "swarm", "splitter", "shooter"],                              rate: 1.46, hp: 1.48, spd: 1.18, dur: 32, boss: true  },
  { n: "총력전", pool: ["chaser", "shooter", "sniper", "tank", "splitter", "bomber", "swarm"],  rate: 1.56, hp: 1.62, spd: 1.22, dur: 38, boss: true  },
];
export function stageDef(idx) { // 0-based; endless escalation past the last defined stage
  if (idx < STAGES.length) return STAGES[idx];
  const base = STAGES[STAGES.length - 1], e = idx - STAGES.length + 1;
  return { n: "심연-" + e, pool: base.pool, rate: base.rate + e * 0.08, hp: base.hp + e * 0.16,
           spd: Math.min(1.7, base.spd + e * 0.04), dur: 36, boss: e % 2 === 1 };
}

export const BOT_TYPES = ["chaser", "shooter", "tank", "swarm", "sniper", "splitter", "bomber", "boss"];
const TI = {}; BOT_TYPES.forEach((t, i) => TI[t] = i);
// visual info per type, for the renderer (radius is fixed per type)
export const BOT_VIS = {
  chaser:  { r: 11, color: "#ff7a4d", ring: "#3a1a10" },
  shooter: { r: 13, color: "#ff5d5d", ring: "#3a1420" },
  tank:    { r: 22, color: "#b98cff", ring: "#2a1a44" },
  swarm:   { r: 7,  color: "#ff8ad0", ring: "#3a1428" },
  sniper:  { r: 12, color: "#7fd0ff", ring: "#123246" },
  splitter:{ r: 15, color: "#ffd24d", ring: "#3a2f10" },
  bomber:  { r: 18, color: "#ff9a3d", ring: "#3a2010" },
  boss:    { r: 34, color: "#c77dff", ring: "#3a1a5a" },
};

function botStats(type, th) {
  switch (type) {
    case "chaser": return { r: 11, hp: 2 + Math.floor(th * 0.4), speed: Math.min(300, 190 + th * 5), ranged: false, contact: 1, kamikaze: true, xp: 2 };
    case "shooter":return { r: 13, hp: 2 + Math.floor(th * 0.55), speed: Math.min(185, 120 + th * 3), ranged: true, fireEvery: Math.max(0.9, 1.6 - th * 0.025), bulletSpd: Math.min(360, 280 + th * 5), contact: 1, kamikaze: false, xp: 3 };
    case "tank":   return { r: 22, hp: 9 + Math.floor(th * 1.3), speed: Math.min(120, 66 + th * 1.2), ranged: true, fireEvery: Math.max(1.6, 2.4 - th * 0.025), bulletSpd: 240, spread3: true, contact: 1, kamikaze: false, xp: 6 };
    case "swarm":  return { r: 7, hp: 1, speed: Math.min(315, 220 + th * 5), ranged: false, contact: 1, kamikaze: true, xp: 1 };
    case "sniper": return { r: 12, hp: 3 + Math.floor(th * 0.5), speed: Math.min(150, 100 + th * 3), ranged: true, fireEvery: Math.max(1.6, 2.6 - th * 0.03), bulletSpd: Math.min(560, 430 + th * 8), sniper: true, contact: 1, kamikaze: false };
    case "splitter":return { r: 15, hp: 5 + Math.floor(th * 0.7), speed: Math.min(150, 90 + th * 3), ranged: false, contact: 1, kamikaze: false, split: 3 };
    case "bomber": return { r: 18, hp: 6 + Math.floor(th * 0.8), speed: Math.min(120, 70 + th * 2), ranged: false, contact: 1, kamikaze: true, deathRing: 12 };
    case "boss":   return { r: 34, hp: 70 + Math.floor(th * 10), speed: 58, ranged: true, fireEvery: 1.35, bulletSpd: 240, bossFire: true, contact: 2, kamikaze: false, xp: 30, boss: true };
  }
}

export const UPGRADES = [
  { id: "rate",  ic: "⟫", n: "연사 강화",   d: "발사 간격 −18%",       w: 3, max: p => p.fireRate <= 0.07, ap: p => p.fireRate *= 0.82 },
  { id: "multi", ic: "⋔", n: "다중 사격",   d: "탄환 +1, 스프레드",    w: 3, max: p => p.shots >= 7,       ap: p => { p.shots++; p.spread = Math.min(1.1, p.spread + 0.16); } },
  { id: "dmg",   ic: "✦", n: "위력 증가",   d: "탄환 피해 +1",         w: 3, max: p => p.dmg >= 9,         ap: p => p.dmg++ },
  { id: "pierce",ic: "➤", n: "관통탄",      d: "적 1명 더 관통",       w: 2, max: p => p.pierce >= 5,      ap: p => p.pierce++ },
  { id: "rear",  ic: "⇄", n: "후방 사격",   d: "뒤로도 발사",          w: 2, max: p => p.rear >= 3,        ap: p => p.rear++ },
  { id: "homing",ic: "◈", n: "유도 미사일", d: "자동 추적탄 발사",     w: 2, max: p => p.homing >= 5,      ap: p => p.homing++ },
  { id: "orbit", ic: "◍", n: "궤도 블레이드",d: "주위를 도는 칼날 +1", w: 2, max: p => p.orbiters >= 6,    ap: p => p.orbiters++ },
  { id: "spd",   ic: "»", n: "기동 강화",   d: "이동 속도 +30",        w: 2, max: p => p.speed >= 560,     ap: p => p.speed += 30 },
  { id: "armor", ic: "❤", n: "장갑 보강",   d: "최대 체력 +1, 회복",   w: 2, max: p => p.maxHp >= 14,      ap: p => { p.maxHp++; p.hp = Math.min(p.maxHp, p.hp + 2); } },
  { id: "velo",  ic: "↝", n: "탄속·크기",   d: "탄속·탄환 크기 증가",  w: 1, max: p => p.bulletR >= 9,     ap: p => { p.bulletSpd += 90; p.bulletR += 0.8; } },
  { id: "mag",   ic: "▤", n: "탄창 확장",   d: "탄창 +3발",            w: 3, max: p => p.magMax >= 24,     ap: p => { p.magMax += 3; p.mag = p.magMax; } },
  { id: "reload",ic: "↺", n: "신속 재장전", d: "재장전 시간 −25%",     w: 2, max: p => p.reloadTime <= 0.4,ap: p => p.reloadTime *= 0.75 },
];
export const UPG_BY_ID = {}; UPGRADES.forEach(u => UPG_BY_ID[u.id] = u);

// ---------------------------------------------------------------------------

export function createGame() {
  return {
    players: [], bots: [], bullets: [], ebullets: [], missiles: [], orbs: [],
    kills: 0, level: 1, xp: 0, xpNext: 4, time: 0, spawnT: 0, threat: 0,
    stage: 1, stageT: 0, stageDur: STAGES[0].dur, curStage: STAGES[0], bossActive: false, bossPending: 0,
    botId: 0, eid: 0, events: [], over: false, started: false,
  };
}

export function addPlayer(S, id, name) {
  const i = S.players.length, ci = i % PLAYER_COLORS.length;
  const a = i * 2.4, off = i === 0 ? 0 : 52;
  const p = {
    id, name: name || ("P" + id), ci,
    x: WORLD.w / 2 + Math.cos(a) * off, y: WORLD.h / 2 + Math.sin(a) * off,
    vx: 0, vy: 0, r: 13, hp: 6, maxHp: 6, ang: 0, flash: 0, iframe: 0,
    fireCd: 0, fireRate: 0.16, shots: 1, spread: 0, dmg: 1, bulletSpd: 660, bulletR: 4.5, pierce: 0,
    speed: 340, rear: 0, homing: 0, homingCd: 0, orbiters: 0, orbAng: rand(0, 6.28),
    magMax: 6, mag: 6, reload: 0, reloadTime: 1.1, rapidT: 0, shieldT: 0,
    input: { mx: 0, my: 0, fire: false }, wantReload: false,
    pendingLevels: 0, choices: null, pickT: 0,
    down: 0, reviveP: 0, dead: false,
  };
  S.players.push(p);
  return p;
}
export function removePlayer(S, id) { S.players = S.players.filter(p => p.id !== id); }
export function findPlayer(S, id) { return S.players.find(p => p.id === id) || null; }
export function setInput(S, id, inp) {
  const p = findPlayer(S, id); if (!p) return;
  let mx = +inp.mx || 0, my = +inp.my || 0;
  const m = hyp(mx, my); if (m > 1) { mx /= m; my /= m; }
  p.input.mx = mx; p.input.my = my; p.input.fire = !!inp.fire;
  if (inp.reload) p.wantReload = true;
}

export function startGame(S) {
  S.started = true;
  for (let i = 0; i < 3; i++) spawnBot(S, "chaser");
  S.events.push({ e: "stage", n: 1, name: STAGES[0].n });
}

const alivePlayers = S => S.players.filter(p => !p.dead && p.down <= 0);
const presentPlayers = S => S.players.filter(p => !p.dead);

function nMul(S) { // difficulty scale by player count
  const n = Math.max(1, S.players.length);
  return { rate: 1 + 0.5 * (n - 1), hp: 1 + 0.4 * (n - 1) };
}

function spawnBot(S, type, at) {
  const th = S.threat, st = botStats(type, th), cs = S.curStage, nm = nMul(S);
  st.hp = Math.max(1, Math.round(st.hp * cs.hp * nm.hp));
  st.speed = st.speed * cs.spd;
  if (st.bulletSpd) st.bulletSpd = st.bulletSpd * Math.min(1.35, cs.spd);
  if (st.fireEvery) st.fireEvery = Math.max(0.5, st.fireEvery / Math.min(1.5, cs.rate));
  let x, y;
  if (at) { x = at.x; y = at.y; }
  else {
    const e = rint(0, 3);
    if (e === 0) { x = rand(0, WORLD.w); y = -24; } else if (e === 1) { x = WORLD.w + 24; y = rand(0, WORLD.h); }
    else if (e === 2) { x = rand(0, WORLD.w); y = WORLD.h + 24; } else { x = -24; y = rand(0, WORLD.h); }
  }
  S.bots.push(Object.assign({ id: ++S.botId, type, ti: TI[type], x, y, vx: 0, vy: 0, orbCd: 0,
    fireCd: st.fireEvery ? rand(0.3, st.fireEvery) : 0, maxHp: st.hp }, st));
}

function pickType(S) { const pool = S.curStage.pool; return pool[rint(0, pool.length - 1)]; }

function advanceStage(S) {
  S.stage++;
  const d = stageDef(S.stage - 1);
  S.curStage = d; S.stageDur = d.dur; S.stageT = 0;
  S.events.push({ e: "stage", n: S.stage, name: d.n });
  if (d.boss) { S.events.push({ e: "bw" }); S.bossPending = 1.9; }
}

function spawnBullet(S, p, ang) {
  const nx = p.x + Math.cos(ang) * p.r, ny = p.y + Math.sin(ang) * p.r;
  S.bullets.push({ id: ++S.eid, x: nx, y: ny, vx: Math.cos(ang) * p.bulletSpd, vy: Math.sin(ang) * p.bulletSpd,
    r: p.bulletR, life: 2.2, dmg: p.dmg, pierce: p.pierce, hit: [] });
}
function fireMain(S, p) {
  const n = p.shots, spread = p.spread;
  for (let i = 0; i < n; i++) { const off = (n > 1) ? (-spread / 2 + spread * (i / (n - 1))) : 0; spawnBullet(S, p, p.ang + off); }
  if (p.rear > 0) { for (let i = 0; i < p.rear; i++) { const off = (p.rear > 1) ? (-0.25 + 0.5 * (i / (p.rear - 1))) : 0; spawnBullet(S, p, p.ang + Math.PI + off); } }
  p.vx -= Math.cos(p.ang) * 40; p.vy -= Math.sin(p.ang) * 40;
}
function launchMissile(S, p) {
  const a = rand(0, 6.283);
  S.missiles.push({ id: ++S.eid, x: p.x, y: p.y, vx: Math.cos(a) * 160, vy: Math.sin(a) * 160, r: 5, life: 3.5, dmg: 2 + p.homing });
}
function enemyBullet(S, b, ang) {
  S.ebullets.push({ id: ++S.eid, x: b.x, y: b.y, vx: Math.cos(ang) * b.bulletSpd, vy: Math.sin(ang) * b.bulletSpd, r: 5, life: 3 });
}
function nearestBot(S, from) { let nb = null, bd = Infinity; for (const b of S.bots) { const d = dist2(b, from); if (d < bd) { bd = d; nb = b; } } return nb; }
function nearestAlive(S, from) { let np = null, bd = Infinity; for (const p of alivePlayers(S)) { const d = dist2(p, from); if (d < bd) { bd = d; np = p; } } return np; }

function genChoices(p) {
  const avail = UPGRADES.filter(u => !u.max(p)), pool = avail.slice(), chosen = [];
  while (chosen.length < 3 && pool.length) {
    let tot = pool.reduce((s, u) => s + u.w, 0), r = rand(0, tot), idx = 0;
    for (let i = 0; i < pool.length; i++) { r -= pool[i].w; if (r <= 0) { idx = i; break; } }
    chosen.push(pool.splice(idx, 1)[0]);
  }
  return chosen.map(u => u.id);
}
function ensureChoices(S, p) {
  while (!p.choices && p.pendingLevels > 0) {
    p.pendingLevels--;
    const ch = genChoices(p);
    if (!ch.length) continue; // everything maxed
    p.choices = ch; p.pickT = 0;
    S.events.push({ e: "lvl", pid: p.id, level: S.level, ch });
  }
}
export function pickUpgrade(S, pid, idx) {
  const p = findPlayer(S, pid);
  if (!p || !p.choices) return;
  const id = p.choices[Math.max(0, Math.min(p.choices.length - 1, idx | 0))];
  const u = UPG_BY_ID[id];
  if (u && !u.max(p)) u.ap(p);
  p.choices = null;
  S.events.push({ e: "up", pid, uid: id });
  ensureChoices(S, p);
}

function killBot(S, b) {
  if (b.dead) return; b.dead = true;
  S.bots = S.bots.filter(x => x !== b);
  S.kills++;
  S.events.push({ e: "k", x: Math.round(b.x), y: Math.round(b.y), b: b.boss ? 1 : 0 });
  if (b.split) for (let i = 0; i < b.split; i++) spawnBot(S, "swarm", { x: b.x + rand(-16, 16), y: b.y + rand(-16, 16) });
  if (b.deathRing) for (let i = 0; i < b.deathRing; i++) {
    const a = i / b.deathRing * 6.283;
    S.ebullets.push({ id: ++S.eid, x: b.x, y: b.y, vx: Math.cos(a) * 250, vy: Math.sin(a) * 250, r: 5, life: 2.4 });
  }
  if (b.boss) {
    S.bossActive = false;
    for (const p of alivePlayers(S)) p.hp = Math.min(p.maxHp, p.hp + 3);
    S.orbs.push({ id: ++S.eid, x: b.x - 32, y: b.y, r: 9, life: 14, kind: "health" }, { id: ++S.eid, x: b.x + 32, y: b.y, r: 9, life: 14, kind: "health" },
      { id: ++S.eid, x: b.x, y: b.y - 32, r: 9, life: 14, kind: "shield" }, { id: ++S.eid, x: b.x, y: b.y + 32, r: 9, life: 14, kind: "bomb" });
  } else if (Math.random() < 0.13) {
    const r = Math.random();
    const kind = r < 0.55 ? "health" : r < 0.75 ? "rapid" : r < 0.92 ? "shield" : "bomb";
    S.orbs.push({ id: ++S.eid, x: b.x, y: b.y, r: 8, life: 9, kind });
  }
  // shared team XP -> team level; every present player gets an upgrade choice
  S.xp += Math.max(1, Math.round(b.maxHp * 0.8));
  while (S.xp >= S.xpNext) {
    S.xp -= S.xpNext; S.xpNext = Math.round(S.xpNext * 1.12 + 4); S.level++;
    for (const p of presentPlayers(S)) p.pendingLevels++;
  }
  for (const p of presentPlayers(S)) ensureChoices(S, p);
}

function applyItem(S, p, kind, o) {
  if (kind === "rapid") p.rapidT = 6;
  else if (kind === "shield") p.shieldT = 4;
  else if (kind === "bomb") { for (const b of [...S.bots]) { b.hp -= 6; if (b.hp <= 0) killBot(S, b); } }
  else p.hp = Math.min(p.maxHp, p.hp + 1);
  S.events.push({ e: "it", kind, x: Math.round(o.x), y: Math.round(o.y), pid: p.id });
}

function hurtPlayer(S, p, dmg, dx, dy) {
  p.hp -= dmg; p.iframe = 0.9;
  const dm = hyp(dx, dy) || 1; p.vx -= dx / dm * 160; p.vy -= dy / dm * 160;
  S.events.push({ e: "ph", pid: p.id, x: Math.round(p.x), y: Math.round(p.y) });
  if (p.hp <= 0) {
    p.hp = 0; p.down = 15; p.reviveP = 0; p.input.fire = false;
    S.events.push({ e: "down", pid: p.id });
    // solo (or nobody left to revive): down is death
    if (S.players.filter(o => o !== p && !o.dead).length === 0) { p.down = 0; p.dead = true; S.events.push({ e: "dead", pid: p.id }); }
  }
}

function gameOverCheck(S) {
  if (S.over) return;
  if (S.players.length && alivePlayers(S).length === 0) {
    // nobody standing: downed players can't be revived
    for (const p of S.players) if (!p.dead) { p.dead = true; p.down = 0; S.events.push({ e: "dead", pid: p.id }); }
    S.over = true;
    S.events.push({ e: "over", kills: S.kills, time: Math.floor(S.time), stage: S.stage, level: S.level });
  }
}

export function update(S, dt) {
  if (S.over || !S.started) return;
  S.time += dt; S.spawnT += dt; S.threat = S.time / 13;

  // stage progression + boss climaxes
  S.stageT += dt;
  if (S.bossPending > 0) { S.bossPending -= dt; if (S.bossPending <= 0 && !S.bossActive) { spawnBot(S, "boss"); S.bossActive = true; } }
  if (S.stageT >= S.stageDur && !S.bossActive && S.bossPending <= 0) advanceStage(S);

  const cs = S.curStage, nm = nMul(S);
  const target = Math.min(40, Math.floor((4 + Math.floor(S.time / 6) + S.stage * 2) * nm.rate));
  const interval = Math.max(0.18, (1.1 - S.threat * 0.04) / (cs.rate * nm.rate));
  if (S.bots.length < target && S.spawnT > interval) {
    S.spawnT = 0; const t = pickType(S);
    if (t === "swarm") { const k = rint(2, 3); for (let i = 0; i < k; i++) spawnBot(S, "swarm"); }
    else spawnBot(S, t);
  }

  // players
  for (const p of S.players) {
    if (p.dead) continue;
    const downed = p.down > 0;
    let ax = 0, ay = 0, cap = p.speed;
    if (!downed) {
      ax = p.input.mx; ay = p.input.my;
      const m = hyp(ax, ay);
      if (m > 0.05) cap = p.speed * Math.min(1, m); else { ax = 0; ay = 0; }
    }
    p.vx += ax * 2600 * dt; p.vy += ay * 2600 * dt;
    const fr = Math.pow(0.0016, dt); p.vx *= fr; p.vy *= fr;
    const sp = hyp(p.vx, p.vy); if (sp > cap) { p.vx = p.vx / sp * cap; p.vy = p.vy / sp * cap; }
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.x = Math.max(p.r, Math.min(WORLD.w - p.r, p.x)); p.y = Math.max(p.r, Math.min(WORLD.h - p.r, p.y));

    const nb = nearestBot(S, p);
    if (nb) p.ang = Math.atan2(nb.y - p.y, nb.x - p.x);
    else if (hyp(p.vx, p.vy) > 10) p.ang = Math.atan2(p.vy, p.vx);
    if (p.iframe > 0) p.iframe -= dt;
    if (p.shieldT > 0) p.shieldT -= dt;
    if (p.rapidT > 0) p.rapidT -= dt;
    p.orbAng += dt * 3.2;

    if (!downed) {
      p.fireCd -= dt;
      if (p.wantReload) { p.wantReload = false; if (p.reload <= 0 && p.mag < p.magMax) p.reload = p.reloadTime; }
      if (p.reload > 0) { p.reload -= dt; if (p.reload <= 0) p.mag = p.magMax; }
      if (p.reload <= 0 && p.mag > 0 && p.fireCd <= 0 && p.input.fire && nb) {
        p.fireCd = (p.rapidT > 0 ? p.fireRate * 0.5 : p.fireRate); p.mag--; fireMain(S, p);
        if (p.mag <= 0) p.reload = p.reloadTime; // auto reload when empty
      }
      if (p.homing > 0) { p.homingCd -= dt; if (p.homingCd <= 0) { p.homingCd = Math.max(0.6, 1.6 - p.homing * 0.18); launchMissile(S, p); } }
    } else {
      p.wantReload = false;
      // bleed-out + revive by a nearby standing teammate
      p.down -= dt;
      let near = false;
      for (const o of alivePlayers(S)) if (dist2(o, p) < 70 * 70) { near = true; break; }
      if (near) { p.reviveP += dt; if (p.reviveP >= 2.5) { p.down = 0; p.reviveP = 0; p.hp = Math.ceil(p.maxHp / 2); p.iframe = 2; S.events.push({ e: "rev", pid: p.id }); } }
      else p.reviveP = Math.max(0, p.reviveP - dt);
      if (p.down <= 0 && p.hp <= 0) { p.dead = true; S.events.push({ e: "dead", pid: p.id }); }
    }

    // upgrade auto-pick timeout (multiplayer keeps running; solo pauses updates so this never fires there)
    if (p.choices) { p.pickT += dt; if (p.pickT > 12) pickUpgrade(S, p.id, 0); }
  }

  // bots
  for (const b of S.bots) {
    const tp = nearestAlive(S, b);
    if (tp) {
      const dx = tp.x - b.x, dy = tp.y - b.y, dm = hyp(dx, dy) || 1;
      if (b.kamikaze) { b.vx += (dx / dm) * 1400 * dt; b.vy += (dy / dm) * 1400 * dt; }
      else {
        const want = b.sniper ? 300 : (b.boss ? 230 : 180), dir = dm > want ? 1 : -0.7;
        b.vx += (dx / dm) * dir * 900 * dt + (-dy / dm) * 200 * dt;
        b.vy += (dy / dm) * dir * 900 * dt + (dx / dm) * 200 * dt;
      }
      if (b.ranged) {
        b.fireCd -= dt;
        if (b.fireCd <= 0) {
          b.fireCd = b.fireEvery; const a = Math.atan2(dy, dx);
          if (b.bossFire) { for (let k = -2; k <= 2; k++) enemyBullet(S, b, a + k * 0.22); }
          else if (b.spread3) { for (let k = -1; k <= 1; k++) enemyBullet(S, b, a + k * 0.18); }
          else if (b.sniper) enemyBullet(S, b, a);
          else enemyBullet(S, b, a + rand(-0.1, 0.1));
        }
      }
    }
    const bf = Math.pow(0.002, dt); b.vx *= bf; b.vy *= bf;
    const bs = hyp(b.vx, b.vy); if (bs > b.speed) { b.vx = b.vx / bs * b.speed; b.vy = b.vy / bs * b.speed; }
    b.x += b.vx * dt; b.y += b.vy * dt;
    b.x = Math.max(b.r, Math.min(WORLD.w - b.r, b.x)); b.y = Math.max(b.r, Math.min(WORLD.h - b.r, b.y));
    if (b.orbCd > 0) b.orbCd -= dt;
    for (const p of alivePlayers(S)) {
      if (dist2(b, p) < (b.r + p.r) * (b.r + p.r)) {
        if (p.iframe <= 0 && p.shieldT <= 0) hurtPlayer(S, p, b.contact, p.x - b.x, p.y - b.y);
        if (b.kamikaze) { b.hp = 0; killBot(S, b); }
        break;
      }
    }
  }

  // orbiter blades (per player)
  for (const p of alivePlayers(S)) {
    if (p.orbiters <= 0) continue;
    for (let i = 0; i < p.orbiters; i++) {
      const a = p.orbAng + i * (6.283 / p.orbiters), ox = p.x + Math.cos(a) * 44, oy = p.y + Math.sin(a) * 44;
      for (const b of S.bots) {
        if (b.orbCd <= 0 && (b.x - ox) ** 2 + (b.y - oy) ** 2 < (b.r + 9) ** 2) {
          b.hp -= 2; b.orbCd = 0.28;
          S.events.push({ e: "h", x: Math.round(ox), y: Math.round(oy), c: 1 });
          if (b.hp <= 0) killBot(S, b);
        }
      }
    }
  }

  // player bullets
  for (const bu of S.bullets) {
    bu.x += bu.vx * dt; bu.y += bu.vy * dt; bu.life -= dt;
    for (const b of S.bots) {
      if (bu.hit.includes(b.id)) continue;
      if (dist2(bu, b) < (b.r + bu.r) * (b.r + bu.r)) {
        b.hp -= bu.dmg; bu.hit.push(b.id);
        S.events.push({ e: "h", x: Math.round(bu.x), y: Math.round(bu.y) });
        b.vx += bu.vx * 0.03; b.vy += bu.vy * 0.03;
        if (b.hp <= 0) killBot(S, b);
        if (bu.pierce > 0) bu.pierce--; else { bu.life = 0; break; }
      }
    }
  }
  S.bullets = S.bullets.filter(b => b.life > 0 && b.x > -40 && b.x < WORLD.w + 40 && b.y > -40 && b.y < WORLD.h + 40);

  // homing missiles
  for (const m of S.missiles) {
    const t = nearestBot(S, m);
    if (t) {
      const a = Math.atan2(t.y - m.y, t.x - m.x), ca = Math.atan2(m.vy, m.vx);
      let da = a - ca; while (da > Math.PI) da -= 6.283; while (da < -Math.PI) da += 6.283;
      const na = ca + Math.max(-4 * dt, Math.min(4 * dt, da)), spd = hyp(m.vx, m.vy) + 300 * dt;
      m.vx = Math.cos(na) * spd; m.vy = Math.sin(na) * spd;
    }
    m.x += m.vx * dt; m.y += m.vy * dt; m.life -= dt;
    let hitb = false;
    for (const b of S.bots) { if (dist2(m, b) < (b.r + m.r) * (b.r + m.r)) { hitb = true; break; } }
    if (hitb) {
      for (const b2 of [...S.bots]) { if ((b2.x - m.x) ** 2 + (b2.y - m.y) ** 2 < 70 * 70) { b2.hp -= m.dmg; if (b2.hp <= 0) killBot(S, b2); } }
      S.events.push({ e: "x", x: Math.round(m.x), y: Math.round(m.y) });
      m.life = 0;
    }
  }
  S.missiles = S.missiles.filter(m => m.life > 0);

  // enemy bullets
  for (const bu of S.ebullets) {
    bu.x += bu.vx * dt; bu.y += bu.vy * dt; bu.life -= dt;
    for (const p of alivePlayers(S)) {
      if (p.iframe <= 0 && p.shieldT <= 0 && dist2(bu, p) < (p.r + bu.r) * (p.r + bu.r)) { bu.life = 0; hurtPlayer(S, p, 1, bu.vx, bu.vy); break; }
    }
  }
  S.ebullets = S.ebullets.filter(b => b.life > 0 && b.x > -40 && b.x < WORLD.w + 40 && b.y > -40 && b.y < WORLD.h + 40);

  // item orbs
  for (const o of S.orbs) {
    const p = nearestAlive(S, o);
    if (p) {
      const dx = p.x - o.x, dy = p.y - o.y, dm = hyp(dx, dy) || 1;
      if (dm < 80) { o.x += dx / dm * 180 * dt; o.y += dy / dm * 180 * dt; }
      if (dm < p.r + o.r) { o.dead = true; applyItem(S, p, o.kind || "health", o); }
    }
    o.life -= dt;
  }
  S.orbs = S.orbs.filter(o => !o.dead && o.life > 0);

  gameOverCheck(S);
}
