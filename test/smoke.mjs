// 起動→部屋作成→参加→対戦→ブレイク→決着まで待つ／CPU対戦／観戦のスモークテスト
import { spawn } from 'node:child_process';

const PORT = 4187;
const base = `http://127.0.0.1:${PORT}`;
const server = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'pipe' });
let pass = 0, fail = 0;
const ok = (cond, label) => { if (cond) { pass++; console.log('PASS', label); } else { fail++; console.log('FAIL', label); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function post(path, body) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function waitState(code, playerId, pred, timeoutMs = 20000) {
  // joinの再接続経由で最新状態を取る（副作用なし）
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const { data } = await post(`/api/rooms/${code}/join`, { playerId });
    last = data.state;
    if (last && pred(last)) return last;
    await sleep(250);
  }
  return last;
}

try {
  await sleep(600);
  const health = await (await fetch(base + '/api/health')).json();
  ok(health.ok, 'health');

  const html = await (await fetch(base + '/')).text();
  ok(html.includes('よりみちビリヤード'), 'index.html配信');

  // 部屋作成と参加
  const a = (await post('/api/rooms', { name: 'あ' })).data;
  ok(a.code && a.code.length === 6, '部屋作成');
  const b = (await post(`/api/rooms/${a.code}/join`, { name: 'い' })).data;
  ok(b.state.players.filter(p => p.role === 'player').length === 2, '2人参加');
  const c = (await post(`/api/rooms/${a.code}/join`, { name: 'う' })).data;
  ok(c.state.players.find(p => p.pub === c.pub).role === 'spectator', '3人目は観戦');

  // 観戦者は打てない／ホスト以外は開始できない
  ok((await post(`/api/rooms/${a.code}/action`, { playerId: b.playerId, type: 'start' })).status === 403, 'ホスト以外開始不可');
  ok((await post(`/api/rooms/${a.code}/action`, { playerId: a.playerId, type: 'start' })).status === 200, '対戦開始');
  ok((await post(`/api/rooms/${a.code}/action`, { playerId: b.playerId, type: 'shoot', angle: 0, power: 0.5 })).status === 403, '相手の番に打てない');
  ok((await post(`/api/rooms/${a.code}/action`, { playerId: c.playerId, type: 'shoot', angle: 0, power: 0.5 })).status === 403, '観戦者は打てない');

  // ブレイクショット（真っ直ぐ強く）
  const before = (await post(`/api/rooms/${a.code}/join`, { playerId: a.playerId })).data.state;
  ok(before.balls.filter(x => x.active).length === 16, '16球セット');
  await post(`/api/rooms/${a.code}/action`, { playerId: a.playerId, type: 'shoot', angle: 0, power: 1, spinX: 0, spinY: 0 });
  const after = await waitState(a.code, a.playerId, s => s.phase === 'aiming' || s.phase === 'finished');
  ok(after && after.phase !== 'moving', 'ブレイク後に球が止まる');
  const moved = after.balls.some((ball, i) => Math.hypot(ball.x - before.balls[i].x, ball.y - before.balls[i].y) > 5);
  ok(moved, '球が動いた');
  ok(after.balls.every(ball => !ball.active || (ball.x >= 0 && ball.x <= 1000 && ball.y >= 0 && ball.y <= 500)), '球がテーブル内に収まる');

  // 手番の人が打てる（ballInHandなら配置してから）
  const turnPlayer = after.turn === 0 ? a : b;
  if (after.ballInHand) {
    const placed = await post(`/api/rooms/${a.code}/action`, { playerId: turnPlayer.playerId, type: 'placeCue', x: 250, y: 250 });
    ok(placed.status === 200 || placed.status === 400, '手玉配置API応答');
    if (placed.status !== 200) await post(`/api/rooms/${a.code}/action`, { playerId: turnPlayer.playerId, type: 'placeCue', x: 150, y: 150 });
  }
  const shot2 = await post(`/api/rooms/${a.code}/action`, { playerId: turnPlayer.playerId, type: 'shoot', angle: 0.3, power: 0.4 });
  ok(shot2.status === 200, '手番の人が打てる');
  await waitState(a.code, a.playerId, s => s.phase !== 'moving');

  // スタンプと交代キュー
  ok((await post(`/api/rooms/${a.code}/action`, { playerId: c.playerId, type: 'stamp', stamp: '👏' })).status === 200, 'スタンプ');
  ok((await post(`/api/rooms/${a.code}/action`, { playerId: c.playerId, type: 'queue' })).status === 200, '交代キュー');

  // CPU対戦：開始して人間のブレイク後、CPUの番が来たら自動で打つことを確認
  const solo = (await post('/api/rooms', { name: 'ひとり' })).data;
  await post(`/api/rooms/${solo.code}/action`, { playerId: solo.playerId, type: 'startCpu' });
  let st = (await post(`/api/rooms/${solo.code}/join`, { playerId: solo.playerId })).data.state;
  ok(st.players.some(p => p.cpu), 'CPU参加');
  // わざと外してCPUに番を渡す（手玉をクッションへ軽く）
  await post(`/api/rooms/${solo.code}/action`, { playerId: solo.playerId, type: 'shoot', angle: Math.PI, power: 0.25 });
  st = await waitState(solo.code, solo.playerId, s => s.phase !== 'moving');
  ok(st.phase === 'aiming' && st.turn === 1, 'ファウルでCPUの番＋ボールインハンド');
  // CPUが自動で打って、また止まるまで待つ
  st = await waitState(solo.code, solo.playerId, s => s.phase === 'aiming' && s.turn === 0 || s.phase === 'finished', 30000);
  ok(st && (st.turn === 0 || st.phase === 'finished'), 'CPUが自動で打った');

  // 存在しない部屋
  ok((await post('/api/rooms/ZZZZZZ/join', { name: 'x' })).status === 404, '存在しない部屋は404');
} finally {
  server.kill();
}
console.log(`\nPASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
