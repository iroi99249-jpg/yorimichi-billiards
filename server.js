'use strict';
/*
 * よりみちビリヤード — 依存ゼロNodeサーバー
 * - 部屋コードで2人対戦、3人目からは観戦（次の対戦に交代キューあり）
 * - 1人でもCPU対戦可
 * - 物理・ルール判定はサーバー権威。SSEで状態配信、POSTで操作。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 4173;
const W = 1000, H = 500, R = 11.5;
const POCKETS = [
  { x: 0, y: 0, r: 25 }, { x: W / 2, y: 0, r: 22 }, { x: W, y: 0, r: 25 },
  { x: 0, y: H, r: 25 }, { x: W / 2, y: H, r: 22 }, { x: W, y: H, r: 25 },
];
const rooms = new Map();

const uid = () => crypto.randomBytes(12).toString('hex');
const pubId = () => crypto.randomBytes(4).toString('hex');
function roomCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''); }
  while (rooms.has(c));
  return c;
}
const cleanName = (n) => String(n || 'ゲスト').replace(/[<>&"']/g, '').trim().slice(0, 12) || 'ゲスト';
const groupOf = (n) => (n === 0 ? 'cue' : n === 8 ? 'eight' : n < 8 ? 'solid' : 'stripe');

function rackBalls() {
  const balls = [{ n: 0, x: 250, y: H / 2, vx: 0, vy: 0, active: true, spinX: 0, spinY: 0 }];
  const rows = [[1], [9, 2], [10, 8, 3], [4, 14, 7, 11], [5, 13, 6, 15, 12]];
  const dx = (2 * R + 0.3) * 0.866, dy = 2 * R + 0.3;
  rows.forEach((row, i) => row.forEach((n, j) => {
    balls.push({ n, x: 720 + i * dx, y: H / 2 + (j - i / 2) * dy, vx: 0, vy: 0, active: true, spinX: 0, spinY: 0 });
  }));
  return balls.sort((a, b) => a.n - b.n);
}

function newRoom(hostName) {
  const host = { id: uid(), pub: pubId(), name: cleanName(hostName), role: 'player', slot: 0, group: null, cpu: false, connected: true };
  const room = {
    code: roomCode(), hostPub: host.pub, players: [host], phase: 'lobby',
    balls: rackBalls(), turn: 0, breaker: 0, openTable: true, ballInHand: false,
    winner: null, message: '相手が入るのを待っています。CPU対戦でも始められます。',
    shot: null, clients: new Set(), version: 0, lastStamp: null, queue: [],
    cpuTimer: null, movingSince: 0, lastActive: Date.now(), rematchVotes: [],
  };
  rooms.set(room.code, room);
  return { room, me: host };
}

const slotPlayer = (room, slot) => room.players.find(p => p.role === 'player' && p.slot === slot);
const remaining = (room, group) => room.balls.filter(b => b.active && groupOf(b.n) === group).length;

function publicState(room) {
  return {
    code: room.code, phase: room.phase, turn: room.turn, openTable: room.openTable,
    ballInHand: room.ballInHand, winner: room.winner, message: room.message,
    hostPub: room.hostPub, queue: room.queue, lastStamp: room.lastStamp,
    table: { w: W, h: H, r: R },
    players: room.players.map(p => ({
      pub: p.pub, name: p.name, role: p.role, slot: p.slot, group: p.group,
      cpu: !!p.cpu, connected: p.connected,
      remaining: p.group ? remaining(room, p.group) : null,
    })),
    balls: room.balls.map(b => ({
      n: b.n, x: Math.round(b.x * 10) / 10, y: Math.round(b.y * 10) / 10,
      vx: Math.round(b.vx), vy: Math.round(b.vy), active: b.active,
    })),
    version: room.version,
  };
}
function broadcast(room) {
  room.version++;
  room.lastActive = Date.now();
  const data = `data: ${JSON.stringify(publicState(room))}\n\n`;
  for (const res of room.clients) { try { res.write(data); } catch (_) {} }
}

function startGame(room, breaker) {
  room.balls = rackBalls();
  room.phase = 'aiming';
  room.breaker = breaker; room.turn = breaker;
  room.openTable = true; room.ballInHand = false; room.winner = null;
  room.shot = null; room.rematchVotes = [];
  room.players.forEach(p => { p.group = null; });
  const p = slotPlayer(room, breaker);
  room.message = `${p ? p.name : ''} のブレイクショット！`;
  broadcast(room);
  maybeCpu(room);
}

function findCueSpot(room) {
  const cue = room.balls[0];
  for (const x of [250, 200, 300, 150, 350, 500, 120]) {
    for (const y of [250, 200, 300, 150, 350, 100, 400]) {
      if (room.balls.every(b => b.n === 0 || !b.active || Math.hypot(b.x - x, b.y - y) > 2 * R + 2)) {
        cue.x = x; cue.y = y; cue.vx = cue.vy = 0; cue.active = true; return;
      }
    }
  }
  cue.x = 250; cue.y = 250; cue.active = true;
}

function validPlacement(room, x, y) {
  if (!(x >= R && x <= W - R && y >= R && y <= H - R)) return false;
  if (POCKETS.some(p => Math.hypot(p.x - x, p.y - y) < p.r + 2)) return false;
  return room.balls.every(b => b.n === 0 || !b.active || Math.hypot(b.x - x, b.y - y) >= 2 * R + 1);
}

function shoot(room, angle, power, spinX, spinY) {
  const cue = room.balls[0];
  const speed = 140 + Math.pow(power, 1.25) * 1380;
  cue.vx = Math.cos(angle) * speed;
  cue.vy = Math.sin(angle) * speed;
  cue.spinX = Math.max(-1, Math.min(1, spinX || 0));
  cue.spinY = Math.max(-1, Math.min(1, spinY || 0));
  const shooter = slotPlayer(room, room.turn);
  room.shot = {
    shooterSlot: room.turn, firstContact: null, pocketed: [], scratch: false,
    railAfterContact: false, isBreak: room.balls.filter(b => b.active).length === 16 && room.openTable && !room.shotCount,
    groupBefore: shooter ? shooter.group : null,
    remainingBefore: shooter && shooter.group ? remaining(room, shooter.group) : null,
  };
  room.shotCount = (room.shotCount || 0) + 1;
  room.phase = 'moving';
  room.movingSince = Date.now();
  room.message = '';
  broadcast(room);
}

function settleShot(room) {
  const shot = room.shot; room.shot = null;
  room.balls.forEach(b => { b.vx = 0; b.vy = 0; b.spinX = 0; b.spinY = 0; });
  const shooter = slotPlayer(room, shot.shooterSlot);
  const opponent = slotPlayer(room, 1 - shot.shooterSlot);
  const pocketed = shot.pocketed.filter(n => n !== 0);
  const eightDown = pocketed.includes(8);

  // ファウル判定
  let foul = null;
  if (shot.scratch) foul = 'スクラッチ（手玉が落ちた）';
  else if (shot.firstContact === null) foul = 'どの球にも当たらなかった';
  else if (shot.groupBefore && shot.remainingBefore > 0 && groupOf(shot.firstContact) !== shot.groupBefore) foul = '相手の球に先に当たった';
  else if (shot.groupBefore && shot.remainingBefore === 0 && shot.firstContact !== 8) foul = '8ボールに先に当たらなかった';
  else if (!shot.groupBefore && shot.firstContact === 8) foul = 'オープンテーブルで8ボールに先に当たった';
  else if (!pocketed.length && !shot.railAfterContact) foul = '当たった後にクッションにも入らなかった';

  // 8ボール決着
  if (eightDown) {
    const cleared = shot.groupBefore && shot.remainingBefore === 0;
    const win = cleared && !foul;
    room.phase = 'finished';
    room.winner = win ? shot.shooterSlot : 1 - shot.shooterSlot;
    const winnerP = slotPlayer(room, room.winner);
    room.message = win
      ? `🎱 ${winnerP.name} の勝ち！8ボールを決めた！`
      : `🎱 ${shooter.name} が8ボールを落としてしまった… ${winnerP.name} の勝ち！`;
    broadcast(room);
    return;
  }

  // グループ決定（ブレイクでは決めない）
  let assignedMsg = '';
  if (room.openTable && !shot.isBreak && pocketed.length && !foul) {
    const g = groupOf(pocketed[0]);
    if (g === 'solid' || g === 'stripe') {
      shooter.group = g;
      if (opponent) opponent.group = g === 'solid' ? 'stripe' : 'solid';
      room.openTable = false;
      assignedMsg = `${shooter.name} は${g === 'solid' ? 'ソリッド（1〜7）' : 'ストライプ（9〜15）'}！`;
    }
  }

  const ownPocketed = pocketed.some(n => {
    const g = groupOf(n);
    if (shot.groupBefore) return g === shot.groupBefore;
    return g === 'solid' || g === 'stripe';
  });
  const continueTurn = !foul && ownPocketed;
  room.turn = continueTurn ? shot.shooterSlot : 1 - shot.shooterSlot;
  room.phase = 'aiming';
  room.ballInHand = !!foul;
  if (shot.scratch || !room.balls[0].active) findCueSpot(room);

  const turnP = slotPlayer(room, room.turn);
  const parts = [];
  if (pocketed.length) parts.push(`${pocketed.join('・')}番が入った！`);
  if (assignedMsg) parts.push(assignedMsg);
  if (foul) parts.push(`ファウル：${foul}。${turnP.name} は手玉を好きな位置に置ける。`);
  else if (continueTurn) parts.push(`${turnP.name} の番が続く。`);
  else parts.push(`次は ${turnP.name} の番。`);
  if (turnP && turnP.group && remaining(room, turnP.group) === 0) parts.push('次は8ボールを狙う番！');
  room.message = parts.join(' ');
  broadcast(room);
  maybeCpu(room);
}

/* ---------- 物理 ---------- */
function stepPhysics(room, dt) {
  const balls = room.balls.filter(b => b.active);
  for (const b of balls) {
    // スピン（手玉のみ）：横回転はクッション後、前後は接触後に効く簡易モデル
    if (b.n === 0 && (b.spinX || b.spinY)) {
      const sp = Math.hypot(b.vx, b.vy);
      if (sp > 1) {
        const ux = b.vx / sp, uy = b.vy / sp;
        // spinY>0 前進（押し）、<0 後退（引き）を接触後の低速域で強く
        const follow = b.spinY * (room.shot && room.shot.firstContact !== null ? 260 : 25);
        b.vx += ux * follow * dt; b.vy += uy * follow * dt;
        // spinX は進行方向と直交する曲がり
        b.vx += -uy * b.spinX * 55 * dt; b.vy += ux * b.spinX * 55 * dt;
      }
      b.spinX *= Math.pow(0.35, dt); b.spinY *= Math.pow(0.5, dt);
    }
    b.x += b.vx * dt; b.y += b.vy * dt;
    // 転がり摩擦
    const sp = Math.hypot(b.vx, b.vy);
    if (sp > 0) {
      const dec = 62 * dt + sp * 0.14 * dt;
      const ns = Math.max(0, sp - dec);
      if (ns < 4) { b.vx = 0; b.vy = 0; } else { b.vx *= ns / sp; b.vy *= ns / sp; }
    }
  }
  // ポケット
  for (const b of balls) {
    if (!b.active) continue;
    for (const p of POCKETS) {
      if (Math.hypot(b.x - p.x, b.y - p.y) < p.r) {
        b.active = false; b.vx = b.vy = 0;
        if (room.shot) {
          room.shot.pocketed.push(b.n);
          if (b.n === 0) room.shot.scratch = true;
        }
        break;
      }
    }
  }
  // クッション
  for (const b of balls) {
    if (!b.active) continue;
    let hitRail = false;
    if (b.x < R) { b.x = R; b.vx = Math.abs(b.vx) * 0.84; hitRail = true; if (b.n === 0) b.vy += b.spinX * 90; }
    if (b.x > W - R) { b.x = W - R; b.vx = -Math.abs(b.vx) * 0.84; hitRail = true; if (b.n === 0) b.vy -= b.spinX * 90; }
    if (b.y < R) { b.y = R; b.vy = Math.abs(b.vy) * 0.84; hitRail = true; if (b.n === 0) b.vx -= b.spinX * 90; }
    if (b.y > H - R) { b.y = H - R; b.vy = -Math.abs(b.vy) * 0.84; hitRail = true; if (b.n === 0) b.vx += b.spinX * 90; }
    if (hitRail && room.shot && room.shot.firstContact !== null) room.shot.railAfterContact = true;
  }
  // 球同士
  for (let i = 0; i < balls.length; i++) {
    for (let j = i + 1; j < balls.length; j++) {
      const a = balls[i], c = balls[j];
      if (!a.active || !c.active) continue;
      const dx = c.x - a.x, dy = c.y - a.y;
      const d2 = dx * dx + dy * dy, min = 2 * R;
      if (d2 >= min * min || d2 === 0) continue;
      const d = Math.sqrt(d2), nx = dx / d, ny = dy / d;
      const overlap = (min - d) / 2;
      a.x -= nx * overlap; a.y -= ny * overlap;
      c.x += nx * overlap; c.y += ny * overlap;
      const rvx = c.vx - a.vx, rvy = c.vy - a.vy;
      const vn = rvx * nx + rvy * ny;
      if (vn < 0) {
        const impulse = -(1 + 0.96) * vn / 2;
        a.vx -= impulse * nx; a.vy -= impulse * ny;
        c.vx += impulse * nx; c.vy += impulse * ny;
        if (room.shot && room.shot.firstContact === null) {
          if (a.n === 0) room.shot.firstContact = c.n;
          else if (c.n === 0) room.shot.firstContact = a.n;
        }
      }
    }
  }
}

let tickCount = 0;
setInterval(() => {
  tickCount++;
  for (const room of rooms.values()) {
    if (room.phase !== 'moving') continue;
    for (let s = 0; s < 4; s++) stepPhysics(room, 1 / 240);
    const moving = room.balls.some(b => b.active && (b.vx !== 0 || b.vy !== 0));
    if (!moving || Date.now() - room.movingSince > 30000) settleShot(room);
    else if (tickCount % 2 === 0) broadcast(room); // 約30fps
  }
  // 古い部屋の掃除（2時間）
  if (tickCount % 3600 === 0) {
    for (const [code, room] of rooms) if (Date.now() - room.lastActive > 2 * 3600e3) rooms.delete(code);
  }
}, 1000 / 60);

/* ---------- CPU ---------- */
function segClear(room, x1, y1, x2, y2, exclude) {
  for (const b of room.balls) {
    if (!b.active || exclude.includes(b.n)) continue;
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    let t = ((b.x - x1) * dx + (b.y - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    if (Math.hypot(b.x - (x1 + dx * t), b.y - (y1 + dy * t)) < 2 * R + 1) return false;
  }
  return true;
}
function cpuPlan(room) {
  const cpu = slotPlayer(room, room.turn);
  const cue = room.balls[0];
  let targets;
  if (!cpu.group) targets = room.balls.filter(b => b.active && b.n !== 0 && b.n !== 8);
  else if (remaining(room, cpu.group) > 0) targets = room.balls.filter(b => b.active && groupOf(b.n) === cpu.group);
  else targets = room.balls.filter(b => b.active && b.n === 8);
  let best = null;
  for (const t of targets) {
    for (const p of POCKETS) {
      const pd = Math.hypot(p.x - t.x, p.y - t.y);
      const ux = (p.x - t.x) / pd, uy = (p.y - t.y) / pd;
      const gx = t.x - ux * 2 * R, gy = t.y - uy * 2 * R;
      if (gx < R || gx > W - R || gy < R || gy > H - R) continue;
      const cd = Math.hypot(gx - cue.x, gy - cue.y);
      const cut = Math.abs(Math.atan2(gy - cue.y, gx - cue.x) - Math.atan2(uy, ux));
      const cutDeg = Math.min(cut, Math.PI * 2 - cut) * 180 / Math.PI;
      if (cutDeg > 72) continue;
      if (!segClear(room, cue.x, cue.y, gx, gy, [0, t.n])) continue;
      if (!segClear(room, t.x, t.y, p.x, p.y, [0, t.n])) continue;
      const score = cd + pd + cutDeg * 6;
      if (!best || score < best.score) best = { score, angle: Math.atan2(gy - cue.y, gx - cue.x), dist: cd + pd, gx, gy, ux, uy };
    }
  }
  if (best) {
    const err = (Math.random() + Math.random() - 1) * 0.007;
    return { angle: best.angle + err, power: Math.max(0.28, Math.min(0.82, best.dist / 1500)), best };
  }
  // 狙える球がない：最寄りの対象球へ軽く当てる
  const t = targets.sort((a, b) => Math.hypot(a.x - cue.x, a.y - cue.y) - Math.hypot(b.x - cue.x, b.y - cue.y))[0];
  if (t) return { angle: Math.atan2(t.y - cue.y, t.x - cue.x), power: 0.32, best: null };
  return { angle: 0, power: 0.5, best: null };
}
function maybeCpu(room) {
  if (room.phase !== 'aiming') return;
  const p = slotPlayer(room, room.turn);
  if (!p || !p.cpu || room.cpuTimer) return;
  room.cpuTimer = setTimeout(() => {
    room.cpuTimer = null;
    if (room.phase !== 'aiming') return;
    const cur = slotPlayer(room, room.turn);
    if (!cur || !cur.cpu) return;
    if (room.ballInHand) {
      // 狙いやすい位置に置く試行
      const cue = room.balls[0];
      let placed = false;
      const plan0 = cpuPlan(room);
      if (plan0.best) {
        const bx = plan0.best.gx - Math.cos(plan0.angle) * 190;
        const by = plan0.best.gy - Math.sin(plan0.angle) * 190;
        if (validPlacement(room, bx, by)) { cue.x = bx; cue.y = by; placed = true; }
      }
      if (!placed && !validPlacement(room, cue.x, cue.y)) findCueSpot(room);
      room.ballInHand = false;
    }
    const plan = cpuPlan(room);
    shoot(room, plan.angle, plan.power, 0, 0);
  }, 1000);
}

/* ---------- HTTP ---------- */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (_) { resolve({}); } });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true, rooms: rooms.size });

  if (req.method === 'POST' && url.pathname === '/api/rooms') {
    const body = await readBody(req);
    const { room, me } = newRoom(body.name);
    return sendJson(res, 200, { code: room.code, playerId: me.id, pub: me.pub, state: publicState(room) });
  }

  if (parts[0] === 'api' && parts[1] === 'rooms' && parts[2]) {
    const room = rooms.get(parts[2].toUpperCase());
    if (!room) return sendJson(res, 404, { error: '部屋が見つかりません。コードを確認してね。' });

    if (req.method === 'POST' && parts[3] === 'join') {
      const body = await readBody(req);
      // 再接続
      const existing = room.players.find(p => p.id === body.playerId);
      if (existing) { existing.connected = true; broadcast(room); return sendJson(res, 200, { code: room.code, playerId: existing.id, pub: existing.pub, state: publicState(room) }); }
      const playerCount = room.players.filter(p => p.role === 'player').length;
      const canPlay = playerCount < 2 && room.phase === 'lobby';
      const me = { id: uid(), pub: pubId(), name: cleanName(body.name), role: canPlay ? 'player' : 'spectator', slot: canPlay ? playerCount : null, group: null, cpu: false, connected: true };
      room.players.push(me);
      if (canPlay) room.message = `${me.name} が入った！ホストが対戦を始められます。`;
      broadcast(room);
      return sendJson(res, 200, { code: room.code, playerId: me.id, pub: me.pub, state: publicState(room) });
    }

    if (req.method === 'GET' && parts[3] === 'events') {
      const me = room.players.find(p => p.id === url.searchParams.get('playerId'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(publicState(room))}\n\n`);
      room.clients.add(res);
      if (me) { me.connected = true; broadcast(room); }
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (_) {} }, 25000);
      req.on('close', () => {
        clearInterval(hb); room.clients.delete(res);
        if (me) { me.connected = false; broadcast(room); }
      });
      return;
    }

    if (req.method === 'POST' && parts[3] === 'action') {
      const body = await readBody(req);
      const me = room.players.find(p => p.id === body.playerId);
      if (!me) return sendJson(res, 403, { error: '参加者として認識できませんでした。入り直してね。' });
      const type = body.type;

      if (type === 'stamp') {
        const allowed = ['👏', '😲', '🔥', '😂', '🎱', '👍'];
        if (allowed.includes(body.stamp)) {
          room.lastStamp = { name: me.name, stamp: body.stamp, seq: Date.now() + Math.random() };
          broadcast(room);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (type === 'queue') {
        if (me.role !== 'spectator') return sendJson(res, 400, { error: '観戦中の人だけ交代待ちできます。' });
        const i = room.queue.indexOf(me.pub);
        if (i >= 0) room.queue.splice(i, 1); else room.queue.push(me.pub);
        broadcast(room);
        return sendJson(res, 200, { ok: true });
      }
      if (type === 'leave') {
        const wasPlayer = me.role === 'player';
        room.players = room.players.filter(p => p !== me);
        room.queue = room.queue.filter(q => q !== me.pub);
        if (room.hostPub === me.pub && room.players.length) room.hostPub = room.players[0].pub;
        if (wasPlayer && (room.phase === 'aiming' || room.phase === 'moving')) {
          const other = room.players.find(p => p.role === 'player');
          room.phase = 'finished'; room.winner = other ? other.slot : null;
          room.message = `${me.name} が退出したため、${other ? other.name : ''} の勝ち。`;
        } else if (room.phase === 'lobby') {
          // 空きスロットを詰める
          room.players.filter(p => p.role === 'player').forEach((p, i) => { p.slot = i; });
          room.message = '相手が入るのを待っています。CPU対戦でも始められます。';
        }
        broadcast(room);
        return sendJson(res, 200, { ok: true });
      }
      if (type === 'start' || type === 'startCpu') {
        if (me.pub !== room.hostPub) return sendJson(res, 403, { error: '対戦を始められるのはホストだけです。' });
        if (room.phase !== 'lobby' && room.phase !== 'finished') return sendJson(res, 400, { error: '対戦中です。' });
        if (type === 'startCpu') {
          room.players = room.players.filter(p => !p.cpu);
          if (room.players.filter(p => p.role === 'player').length >= 2) return sendJson(res, 400, { error: 'すでに2人そろっています。' });
          room.players.push({ id: 'cpu-' + uid(), pub: pubId(), name: 'CPUクマ', role: 'player', slot: 1, group: null, cpu: true, connected: true });
        } else {
          room.players = room.players.filter(p => !p.cpu);
          if (room.players.filter(p => p.role === 'player').length < 2) return sendJson(res, 400, { error: '相手がまだ入っていません。' });
        }
        room.shotCount = 0;
        startGame(room, 0);
        return sendJson(res, 200, { ok: true });
      }
      if (type === 'rematch') {
        if (room.phase !== 'finished') return sendJson(res, 400, { error: 'まだ対戦が終わっていません。' });
        if (me.role !== 'player' && me.pub !== room.hostPub) return sendJson(res, 403, { error: '再戦できるのは対戦者かホストです。' });
        // 交代待ちがいたら敗者（またはCPU）と交代
        const nextPub = room.queue.shift();
        if (nextPub) {
          const next = room.players.find(p => p.pub === nextPub);
          const loserSlot = room.winner === null ? 1 : 1 - room.winner;
          const loser = slotPlayer(room, loserSlot);
          if (next) {
            if (loser) {
              if (loser.cpu) room.players = room.players.filter(p => p !== loser);
              else { loser.role = 'spectator'; loser.slot = null; loser.group = null; }
            }
            next.role = 'player'; next.slot = loserSlot; next.group = null;
          }
        }
        if (room.players.filter(p => p.role === 'player').length < 2) return sendJson(res, 400, { error: '対戦相手がいません。' });
        room.shotCount = 0;
        startGame(room, room.winner === null ? 0 : 1 - room.breaker);
        return sendJson(res, 200, { ok: true });
      }
      if (type === 'placeCue') {
        if (room.phase !== 'aiming' || !room.ballInHand) return sendJson(res, 400, { error: 'いまは手玉を置けません。' });
        if (me.role !== 'player' || me.slot !== room.turn) return sendJson(res, 403, { error: 'あなたの番ではありません。' });
        const x = Number(body.x), y = Number(body.y);
        if (!validPlacement(room, x, y)) return sendJson(res, 400, { error: 'そこには置けません（球やポケットに近すぎます）。' });
        const cue = room.balls[0];
        cue.x = x; cue.y = y; cue.active = true; cue.vx = cue.vy = 0;
        room.ballInHand = false;
        room.message = `${me.name} の番。狙って打ってね。`;
        broadcast(room);
        return sendJson(res, 200, { ok: true });
      }
      if (type === 'shoot') {
        if (room.phase !== 'aiming') return sendJson(res, 400, { error: '球が止まるまで待ってね。' });
        if (room.ballInHand) return sendJson(res, 400, { error: '先に手玉を置く位置を決めてね。' });
        if (me.role !== 'player' || me.slot !== room.turn) return sendJson(res, 403, { error: 'あなたの番ではありません。' });
        const angle = Number(body.angle), power = Number(body.power);
        if (!Number.isFinite(angle) || !Number.isFinite(power)) return sendJson(res, 400, { error: 'ショット情報が不正です。' });
        shoot(room, angle, Math.max(0.03, Math.min(1, power)), Number(body.spinX) || 0, Number(body.spinY) || 0);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 400, { error: '不明な操作です。' });
    }
  }

  // 静的ファイル
  const filePath = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : url.pathname);
  if (!filePath.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

server.listen(PORT, () => console.log(`billiards listening on ${PORT}`));
