const MIN_INTERVAL = 60_000 / 300;
const MAX_INTERVAL = 60_000 / 45;
const TEMPO_HISTORY = 7;
const DOUBLE_TAP_MS = 320;
const HINT_KEY = 'mygo.wotagei.bpm-hint-seen';
const BODY_SCALE = .59;
const DEPTH = [0, 0, -.08, -.115, -.16, -.215, .025, .025, -.075, -.075, 0, 0];

const toggle = document.querySelector('#wotageiToggle');
const actions = document.querySelector('#wotageiActions');
const more = document.querySelector('#wotageiMore');
const extras = document.querySelector('#wotageiExtras');
const hint = document.querySelector('#wotageiBpmHint');
const tempo = document.querySelector('#wotageiTempo');
const beats = document.querySelector('#wotageiBeats');
const status = document.querySelector('#wotageiStatus');
const names = {
  raisnake: ['雷蛇', '雷蛇'],
  longmao: ['龙茅', '龍茅'],
  muramasa: ['村正', '村正'],
  romance: ['罗曼斯', 'ロマンス'],
};
let poses;
let loading;
let loadFailed = false;
let requested;
let active;
let queued;
let elapsedBeats = 0;
let lastUpdate = 0;
let lastTap;
let lastTechniqueTap = { id: null, at: 0 };
const tempoInput = document.getElementById('bpm');
const stageTempo = window.mygoStageTempo ?? {
  read: () => Number(tempoInput?.value) || 140,
  setFromBeat(value) {
    const next = Math.round(value);
    bpm = next;
    if (tempoInput) {
      tempoInput.value = String(next);
      tempoInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    updateActions();
  },
};
let bpm = stageTempo.read();
let tempoEntered = false;
let hintSeen = false;
try { hintSeen = localStorage.getItem(HINT_KEY) === '1'; } catch {}
const intervals = [];

tempoInput?.addEventListener('input', () => {
  advance(performance.now());
  bpm = Number(tempoInput.value) || bpm;
  if (active) publishMotion();
  updateActions();
});

function japanese() {
  return document.documentElement.lang === 'ja';
}

function name(id) {
  return names[id]?.[japanese() ? 1 : 0] ?? poses[id].label;
}

function setStatus(message) {
  if (status.value !== message) status.value = message;
}

function updateActions() {
  const ja = japanese();
  for (const button of actions.querySelectorAll('[data-technique]')) {
    const id = button.dataset.technique;
    button.textContent = name(id);
    button.setAttribute('aria-pressed', String(active?.id === id));
    button.classList.toggle('queued', queued === id);
  }
  toggle.textContent = ja ? 'ヲタ芸' : '地下艺';
  actions.setAttribute('aria-label', toggle.textContent);
  const extraLabel = ja ? '追加のヲタ芸' : '更多地下艺';
  more.setAttribute('aria-label', extraLabel);
  more.title = extraLabel;
  extras.setAttribute('aria-label', extraLabel);
  const hintText = ja ? 'BPM ボタンを3回叩くと測定、押したまま左右に動かすと調整。' : '跟着节拍点 BPM 按钮，至少三下测出速度；按住左右滑动可微调。';
  if (hint.textContent !== hintText) hint.textContent = hintText;
  tempo.title = ja ? '振り・指差し・ジャンプで BPM 測定／押すとリセット' : '挥棒、指推或跳跃测 BPM，点此清空打拍记录';
  tempo.textContent = bpm + ' BPM';
  beats.value = active ? active.beats + ' 拍' : '— 拍';
  if (loadFailed) setStatus(ja ? '読込失敗・開き直して再試行' : '动作加载失败，重新打开可重试');
  else if (requested) setStatus(ja ? '読み込み中' : '加载中');
  else if (queued) setStatus((ja ? '次 ' : '接 ') + name(queued));
  else if (active) setStatus((ja ? '再生中 ' : '正在打 ') + name(active.id));
  else setStatus('');
}

function broadcast(kind, data) {
  try { window.__emitAct?.(kind, data); } catch {}
}

function start(id) {
  active = { id, ...poses[id] };
  if (!circleEnabled) broadcast('wot', { i: id, b: active.beats, v: bpm });
  if (!tempoEntered && !hintSeen) {
    hintSeen = true;
    try { localStorage.setItem(HINT_KEY, '1'); } catch {}
    hint.hidden = false;
    setTimeout(() => { hint.hidden = true; }, 6500);
  }
}

function advance(now) {
  if (!active || now <= lastUpdate) return;
  elapsedBeats += (now - lastUpdate) * bpm / 60_000;
  lastUpdate = now;
  if (elapsedBeats < active.beats) return;

  elapsedBeats -= active.beats;
  active = undefined;
  if (!circleEnabled) broadcast('wote', {});
  if (queued) {
    start(queued);
    queued = undefined;
    if (elapsedBeats >= active.beats) active = undefined;
  }
  publishMotion();
  updateActions();
}

async function fetchTechniques(path, options) {
  const response = await fetch(new URL(path, import.meta.url), options);
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return (await response.json()).techniques;
}

function addExtraButtons(motions) {
  for (const [id, motion] of Object.entries(motions)) {
    const button = document.createElement('button');
    button.className = 'b';
    button.type = 'button';
    button.dataset.technique = id;
    button.textContent = motion.label;
    extras.append(button);
  }
  more.hidden = !extras.childElementCount;
}

function showExtras(open) {
  extras.hidden = !open;
  more.setAttribute('aria-expanded', String(open));
}

async function loadPoses() {
  try {
    const [core, extra] = await Promise.all([
      fetchTechniques('../assets/wotagei-public-poses.json'),
      fetchTechniques('../assets/wotagei-extra-poses.json').catch(error => {
        console.warn('Extra wotagei motion:', error);
        return {};
      }),
    ]);
    poses = { ...core, ...extra };
    addExtraButtons(Object.fromEntries(Object.entries(poses).filter(([id]) => !names[id])));
    for (const [id, motion] of Object.entries(poses)) {
      motion.turns = id === 'extra-印度舞';
      if (!motion.reviewed) motion.frames = cleanTracking(motion.frames, motion.turns);
    }
    const id = requested;
    requested = undefined;
    if (id) selectTechnique(id);
  } catch (error) {
    requested = undefined;
    queued = undefined;
    loadFailed = true;
    console.error('Wotagei motion:', error);
  } finally {
    loading = undefined;
    updateActions();
  }
}

function ensurePoses() {
  if (poses || loading) return;
  loadFailed = false;
  loading = loadPoses();
  updateActions();
}

// Double tap: cut the current technique and start the new one right away.
function interruptTechnique(id) {
  if (!poses) {
    requested = id;
    queued = undefined;
    ensurePoses();
    updateActions();
    return;
  }
  const now = performance.now();
  elapsedBeats = 0;
  lastUpdate = now;
  queued = undefined;
  start(id);
  publishMotion();
  updateActions();
}

function selectTechnique(id) {
  if (!poses) {
    if (requested) queued = id;
    else requested = id;
    ensurePoses();
  } else {
    const now = performance.now();
    advance(now);
    if (active) {
      queued = id;
    } else {
      elapsedBeats = 0;
      lastUpdate = now;
      start(id);
    }
    publishMotion();
  }
  updateActions();
}

function acceptTap(now) {
  const interval = now - (lastTap ?? -Infinity);
  if (interval < MIN_INTERVAL) return;
  advance(now);
  lastTap = now;
  if (interval > MAX_INTERVAL) {
    intervals.length = 0;
  } else {
    intervals.push(interval);
    if (intervals.length > TEMPO_HISTORY) intervals.shift();
    if (intervals.length >= 2) {
      const sorted = [...intervals].sort((a, b) => a - b);
      const period = (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
      stageTempo.setFromBeat(60_000 / period);
    }
  }
  updateActions();
}

function midpoint(a, b) {
  return a.map((value, axis) => (value + b[axis]) * .5);
}

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const bilateral = [[0,1], [6,7], [2,3], [4,5], [8,9], [10,11]];

// Use both neighbors to identify isolated association errors and point spikes.
// When the two sides are genuinely crossing, the matched neighbors disagree,
// so their geometry cannot justify relabeling the current frame.
function cleanTracking(frames, turns = false) {
  const clean = frames.map(frame => [...frame]);
  const protectedFrames = frames.map((_, i) => turns && [i - 1, i, i + 1].some(index =>
    index >= 0 && index < frames.length && turnAngle(frames, index) > .35));
  for (let i = 1; i < frames.length - 1; i++) {
    if (protectedFrames[i]) continue;
    const before = frames[i - 1], current = frames[i], after = frames[i + 1];
    for (const [left, right] of bilateral) {
      if (distance(before[left], after[left]) > .26 || distance(before[right], after[right]) > .26) continue;
      const direct = distance(current[left], midpoint(before[left], after[left])) +
        distance(current[right], midpoint(before[right], after[right]));
      const swapped = distance(current[right], midpoint(before[left], after[left])) +
        distance(current[left], midpoint(before[right], after[right]));
      if (direct > .48 && swapped < .24 && swapped < direct * .48) {
        clean[i][left] = current[right];
        clean[i][right] = current[left];
      }
    }
  }
  return clean.map((frame, i) => {
    if (i === 0 || i === clean.length - 1 || protectedFrames[i]) return frame;
    const before = clean[i - 1], after = clean[i + 1];
    return frame.map((point, joint) => {
      const adjacent = distance(before[joint], after[joint]);
      const expected = midpoint(before[joint], after[joint]);
      const gap = distance(point, expected);
      const threshold = joint < 6 ? .50 : .34;
      const other = joint ^ 1;
      const coherent = distance(frame[other], midpoint(before[other], after[other])) < threshold;
      return coherent && adjacent < .24 && gap > threshold && gap > adjacent * 2.5 ? expected : point;
    });
  });
}

function turnAngle(frames, frame) {
  const aperture = (index) => {
    const joints = frames[Math.min(frames.length - 1, Math.max(0, index))];
    return (joints[0][0] - joints[1][0]) * .65 + (joints[6][0] - joints[7][0]) * .35;
  };
  const index = Math.floor(frame);
  const weight = frame - index;
  const facing = offset => (aperture(offset - 1) + 2 * aperture(offset) + aperture(offset + 1)) / 4;
  const width = facing(index) * (1 - weight) + facing(index + 1) * weight;
  return Math.acos(Math.max(-1, Math.min(1, width / .32)));
}

// Preserve each joint's projected trajectory. The lower ankle anchors the plane;
// only the Indian dance uses an estimated yaw to orient the stage rig.
function pose(now, playerX, elevation, playerZ) {
  advance(now);
  if (!active) return null;
  const { frames, beats: length, turns } = active;
  const frame = elapsedBeats / length * (frames.length - 1);
  const first = frames[Math.floor(frame)], next = frames[Math.ceil(frame)];
  const weight = frame % 1;
  const points2d = first.map((point, joint) =>
    point.map((v, axis) => v + (next[joint][axis] - v) * weight));
  const yaw = turns ? turnAngle(frames, frame) : 0;
  const heel = Math.max(points2d[10][1], points2d[11][1]);
  // Weight shifts with planted feet: root the body on the ankles so the torso
  // sways instead of the feet sliding sideways across the stage.
  const rootX = active.root === 'feet' ? (points2d[10][0] + points2d[11][0]) * .5 : 0;
  const points = points2d.map(([x, y], joint) => [
    playerX - (x - rootX) * BODY_SCALE,
    elevation + .05 + (heel - y) * BODY_SCALE,
    playerZ + DEPTH[joint] * Math.cos(yaw) + (joint % 2 ? -.12 : .12) * Math.sin(yaw),
  ]);
  return {points, hip: midpoint(points[6], points[7]), chest: midpoint(points[0], points[1]), yaw};
}

actions.addEventListener('click', event => {
  const button = event.target.closest('[data-technique]');
  if (!button) return;
  const id = button.dataset.technique;
  const now = performance.now();
  if (lastTechniqueTap.id === id && now - lastTechniqueTap.at < DOUBLE_TAP_MS) {
    lastTechniqueTap.at = 0;
    interruptTechnique(id);
  } else {
    lastTechniqueTap = { id, at: now };
    selectTechnique(id);
  }
});
more.addEventListener('click', () => showExtras(extras.hidden));
toggle.addEventListener('click', () => {
  actions.hidden = !actions.hidden;
  toggle.setAttribute('aria-expanded', String(!actions.hidden));
  if (actions.hidden) showExtras(false);
  else ensurePoses();
});
// Tap the BPM label to measure by hand; press and drag sideways to adjust it.
let tempoDrag = null;
function setTempoValue(value) {
  const next = Math.max(80, Math.min(220, Math.round(value)));
  tempoEntered = true;
  stageTempo.setFromBeat(next);
  if (bpm !== next) {
    advance(performance.now());
    bpm = next;
    if (active) publishMotion();
  }
  hint.hidden = true;
  updateActions();
}
tempo.addEventListener('pointerdown', event => {
  event.preventDefault();
  tempo.setPointerCapture?.(event.pointerId);
  tempoDrag = { x: event.clientX, base: bpm, moved: false, id: event.pointerId };
});
tempo.addEventListener('pointermove', event => {
  if (!tempoDrag || event.pointerId !== tempoDrag.id) return;
  const dx = event.clientX - tempoDrag.x;
  if (!tempoDrag.moved && Math.abs(dx) < 6) return;
  tempoDrag.moved = true;
  setTempoValue(tempoDrag.base + dx / 3);
});
tempo.addEventListener('pointerup', event => {
  if (!tempoDrag || event.pointerId !== tempoDrag.id) return;
  const moved = tempoDrag.moved;
  tempoDrag = null;
  if (moved) return;
  acceptTap(performance.now());
});
tempo.addEventListener('pointercancel', () => { tempoDrag = null; });
window.addEventListener('mygo:stage-tempo', ({detail}) => {
  advance(detail.now);
  bpm = detail.value;
  tempoEntered = true;
  hint.hidden = true;
  if (detail.source !== 'beat') {
    lastTap = undefined;
    intervals.length = 0;
  }
  updateActions();
});
window.addEventListener('langchange', updateActions);

// Each transition carries a wall-clock phase and the queued technique, so a
// room snapshot can start rendering without having seen the original event.
const remoteTechniques = new Map();
let localMotion = null;
let motionVersion = 0;

function publishMotion() {
  const now = Date.now();
  localMotion = { at: motionVersion = Math.max(motionVersion + 1, now),
    id: active?.id || null,
    start: now - elapsedBeats * 60_000 / bpm, bpm,
    next: active ? queued : undefined };
  if (!circleEnabled) return;
  if (window.__inRoom?.()) broadcast('wmotion', { motion: localMotion });
  acceptCircleMotion(selfPid(), localMotion);
  window.__syncPres?.();
}

function rememberMotion(pid, motion) {
  if (!motion || !Number.isFinite(motion.at) || !Number.isFinite(motion.start)
    || !(motion.bpm >= 45 && motion.bpm <= 300)) return;
  const previous = remoteTechniques.get(pid);
  if (previous && !previous.legacy && previous.at >= motion.at) return;
  remoteTechniques.set(pid, motion);
  acceptCircleMotion(pid, motion);
}

function peerAct(pid, kind, act) {
  if (kind === 'wmotion') rememberMotion(pid, act.motion);
  else if (kind === 'wot' && !remoteTechniques.has(pid)) {
    const now = Date.now();
    rememberMotion(pid, { id: act.i, at: now, start: now, bpm: act.v || bpm, legacy: true });
  } else if (kind === 'wote' && remoteTechniques.get(pid)?.legacy) remoteTechniques.delete(pid);
  else if (!circleEnabled) return;
  else if (kind === 'cstate' && pid === roomPlayers[0] && act.round?.by === pid) applyRound(act.round);
  else if (kind === 'cintent' && isAuthority()) reduceCircle(pid, act);
}

function motionFrame(state, now) {
  let motion = poses?.[state?.id];
  if (!motion) return null;
  let elapsed = Math.max(0, now - state.start) * state.bpm / 60_000;
  if (elapsed >= motion.beats) {
    elapsed -= motion.beats;
    motion = poses[state.next];
  }
  return motion && elapsed < motion.beats ? { motion, elapsed } : null;
}

function peerPose(pid, x, elevation, z, nowMs) {
  const playing = motionFrame(remoteTechniques.get(pid), Date.now());
  if (!playing) return null;
  const { motion, elapsed } = playing;
  const frame = elapsed / motion.beats * (motion.frames.length - 1);
  const first = motion.frames[Math.floor(frame)];
  const next = motion.frames[Math.min(motion.frames.length - 1, Math.ceil(frame))];
  const weight = frame % 1;
  const points2d = first.map((point, joint) =>
    point.map((v, axis) => v + (next[joint][axis] - v) * weight));
  const heel = Math.max(points2d[10][1], points2d[11][1]);
  const rootX = motion.root === 'feet' ? (points2d[10][0] + points2d[11][0]) * .5 : 0;
  const yaw = motion.turns ? turnAngle(motion.frames, frame) : 0;
  const points = points2d.map(([px, py], joint) => [
    x - (px - rootX) * BODY_SCALE,
    elevation + .05 + (heel - py) * BODY_SCALE,
    z + DEPTH[joint] * Math.cos(yaw) + (joint % 2 ? -.12 : .12) * Math.sin(yaw),
  ]);
  return { points, hip: midpoint(points[6], points[7]), chest: midpoint(points[0], points[1]), yaw };
}

// ---------------------------------------------------------------------------
// 开圈: a room-wide session with opt-in members. The opener
// decides which technique the NPCs perform; members stand on the ring and
// non-members keep their normal seat.
// ---------------------------------------------------------------------------
const circleEnabled = true;
const circleButton = circleEnabled ? document.createElement('button') : null;
const dissolveButton = circleEnabled ? document.createElement('button') : null;
if (circleButton) {
  circleButton.id = 'wotageiCircle';
  circleButton.type = 'button';
  circleButton.setAttribute('aria-pressed', 'false');
  circleButton.title = '开圈：点一下开圈/加人，长按退出';
  circleButton.textContent = '开圈';
  toggle.insertAdjacentElement('afterend', circleButton);
  dissolveButton.type = 'button';
  dissolveButton.id = 'wotageiDissolve';
  dissolveButton.textContent = '解散';
  dissolveButton.hidden = true;
  dissolveButton.addEventListener('click', () => {
    if (window.__inRoom?.()) sendCircle('dissolve');
    else closeCircle();
  });
  circleButton.insertAdjacentElement('afterend', dissolveButton);
}

const NEUTRAL_POSE = [
  [-.22, -.95], [.22, -.95], [-.36, -.55], [.36, -.55], [-.42, -.18], [.42, -.18],
  [-.1, 0], [.1, 0], [-.12, .55], [.12, .55], [-.14, 1.15], [.14, 1.15],
];
const CIRCLE_MAX = 19;
const CIRCLE_UP = new THREE.Vector3(0, 1, 0);
const circle = {
  on: false, npcs: [], radius: 1.8, center: { x: 0, z: 2.6 },
  seats: new Map(), scene: window.__scene ?? null, crowd: [],
};
const session = { active: false, initiator: null, members: new Set(), npcCount: 0 };
const selfPid = () => window.__myPid || 'me';
const myName = () => (document.querySelector('#meName')?.value || '有人').trim() || '有人';

const circleCss = document.createElement('style');
circleCss.textContent = [
  '#wotageiDissolve[hidden]{display:none}',
  '#wotageiCircle[aria-pressed="true"]{border-color:#77bbdd;color:#77bbdd;box-shadow:inset 0 -2px #77bbdd}',
  '#circleInvite{position:fixed;left:50%;top:80px;transform:translateX(-50%);z-index:80;display:none;',
  'background:rgba(14,10,26,.96);border:1px solid #77bbdd;border-radius:12px;padding:12px 16px;',
  'color:#eef6ff;font-size:13px;box-shadow:0 10px 30px #0009;text-align:center}',
  '#circleInvite.show{display:block}',
  '#circleInvite button{margin:8px 4px 0;padding:6px 14px;border-radius:999px;border:1px solid #475472;',
  'background:#263149;color:#fff;font:inherit;font-weight:700;cursor:pointer}',
  '#circleInvite button.primary{background:#ff7890;border-color:#ff7890}',
].join('');
document.head.appendChild(circleCss);
const invite = document.createElement('div');
invite.id = 'circleInvite';
invite.innerHTML = '<div id="circleInviteText">有人发起了开圈</div><button class="primary" id="circleJoinBtn" type="button">加入</button><button id="circleIgnoreBtn" type="button">忽略</button>';
document.body.appendChild(invite);

function segment(mesh, a, b) {
  const dir = b.clone().sub(a);
  const length = dir.length() || 1e-4;
  mesh.position.copy(a).add(b).multiplyScalar(.5);
  mesh.scale.set(mesh.userData.sx || 1, length, mesh.userData.sz || 1);
  mesh.quaternion.setFromUnitVectors(CIRCLE_UP, dir.multiplyScalar(1 / length));
}

const NPC_GREY = new THREE.MeshLambertMaterial({ color: 0x9aa3ad });
function makeNpc(spawnAt) {
  const rig = window.__makeRig ? window.__makeRig({ lite: true }) : null;
  if (!rig || !window.__scene) return null;
  rig.meshes.forEach(mesh => { mesh.material = NPC_GREY; });
  window.__scene.add(...rig.meshes);
  return {
    rig,
    phase: (circle.npcs.length * .17) % .5,
    rate: .6 + (circle.npcs.length % 7) * .13,
    amp: .09 + (circle.npcs.length % 5) * .018,
    idlePhase: circle.npcs.length * 2.4,
    spawnAt, x: 0, z: 0, facing: 0, target: null, entry: null,
  };
}
function removeNpc(npc) {
  if (!npc || !window.__scene) return;
  npc.rig.meshes.forEach(mesh => window.__scene.remove(mesh));
}

function memberOrder() {
  const initiator = session.initiator || selfPid();
  const others = [...session.members].filter(pid => pid !== initiator).sort();
  return [initiator, ...others];
}

function layoutCircle() {
  if (!session.active) {
    circle.seats.clear();
    return;
  }
  const members = memberOrder();
  const slots = members.length + session.npcCount;
  const radius = Math.min(4.0, Math.max(1.6, slots * .17));
  circle.radius = radius;
  const cx = 0, cz = .62 + .6 + radius;
  circle.center.x = cx;
  circle.center.z = cz;
  circle.seats.clear();
  const startAngle = Math.PI;
  const step = Math.PI * 2 / Math.max(1, slots);
  members.forEach((pid, index) => {
    const angle = startAngle + index * step;
    circle.seats.set(pid, {
      x: cx + Math.sin(angle) * radius,
      z: cz + Math.cos(angle) * radius,
      facing: Math.atan2(-Math.sin(angle), Math.cos(angle)),
    });
  });
  circle.npcs.forEach((npc, index) => {
    const angle = startAngle + (members.length + index) * step;
    npc.target = {
      x: cx + Math.sin(angle) * radius,
      z: cz + Math.cos(angle) * radius,
      facing: Math.atan2(-Math.sin(angle), Math.cos(angle)),
    };
  });
}

function syncNpcs(target, spawns = []) {
  while (circle.npcs.length < target) {
    const npc = makeNpc(spawns[circle.npcs.length] ?? Date.now());
    if (!npc) break;
    circle.npcs.push(npc);
  }
  while (circle.npcs.length > target) removeNpc(circle.npcs.pop());
  layoutCircle();
}

function idlePoints(npc, now) {
  const t = now / 1000 * npc.rate + npc.idlePhase;
  const sway = Math.sin(t) * npc.amp;
  const bob = Math.sin(t * 1.7 + 1.2) * npc.amp * .45;
  const pose = NEUTRAL_POSE.map(point => [...point]);
  pose[4][0] += sway * 1.3;
  pose[5][0] -= sway * 1.3;
  pose[2][0] += sway * .6;
  pose[3][0] -= sway * .6;
  pose[8][1] += bob;
  pose[9][1] += bob;
  pose[0][1] -= bob;
  pose[1][1] -= bob;
  return pose;
}

function techniquePoints(npc) {
  const now = Date.now();
  const playing = motionFrame(window.__inRoom?.() ? roomRound?.run : localMotion, now);
  if (!playing) return idlePoints(npc, performance.now());
  const { motion: { frames, beats }, elapsed } = playing;
  const total = frames.length;
  let position = (elapsed + npc.phase) % beats;
  if (position < 0) position += beats;
  const frame = position / beats * (total - 1);
  const first = frames[Math.floor(frame)];
  const next = frames[Math.min(total - 1, Math.ceil(frame))];
  const weight = frame % 1;
  return first.map((point, joint) =>
    point.map((v, axis) => v + (next[joint][axis] - v) * weight));
}

function rigPoints(points2d, x, z, facing) {
  const heel = Math.max(points2d[10][1], points2d[11][1]);
  const cos = Math.cos(facing), sin = Math.sin(facing);
  return points2d.map(([px, py], joint) => {
    const lx = -px * BODY_SCALE;
    const lz = DEPTH[joint];
    return new THREE.Vector3(
      x + lx * cos - lz * sin,
      .05 + (heel - py) * BODY_SCALE,
      z + lx * sin + lz * cos,
    );
  });
}

function poseRig(rig, points) {
  const hip = points[6].clone().add(points[7]).multiplyScalar(.5);
  const chest = points[0].clone().add(points[1]).multiplyScalar(.5);
  segment(rig.torso, hip, chest);
  const head = chest.clone().add(new THREE.Vector3(0, .21, 0));
  rig.headM.position.copy(head);
  rig.hairM.position.copy(head);
  for (const limb of rig.limbs) {
    const left = limb.s < 0;
    const shoulder = points[left ? 0 : 1], elbow = points[left ? 2 : 3], wrist = points[left ? 4 : 5];
    segment(limb.upper, shoulder, elbow);
    segment(limb.fore, elbow, wrist);
    limb.hand.position.copy(wrist);
    const hipJoint = points[left ? 6 : 7], knee = points[left ? 8 : 9], ankle = points[left ? 10 : 11];
    segment(limb.thigh, hipJoint, knee);
    segment(limb.shin, knee, ankle);
    limb.foot.position.copy(ankle).setY(Math.max(.03, ankle.y - .02));
  }
}

// The arena crowd is behind the rail at z=.62. Use its side and rear
// rows as entrances, picking the closest side to each destination.
function npcEntry(target, index) {
  const side = target.x < -.05 ? -1 : target.x > .05 ? 1 : index % 2 ? -1 : 1;
  return { x: side * (4.8 + index % 3 * .23), z: index % 2 ? 5.9 : 1.55 };
}

let lastNpcFrame = 0;
function drawNpcs(now) {
  const dt = Math.max(0, Math.min(.05, (now - lastNpcFrame) / 1000));
  lastNpcFrame = now;
  const wallTime = Date.now();
  circle.npcs.forEach((npc, index) => {
    const { target } = npc;
    if (!target) return;
    if (!npc.entry) {
      npc.entry = npcEntry(target, index);
      // A late viewer reconstructs how far this NPC has already walked.
      const distance = Math.hypot(target.x - npc.entry.x, target.z - npc.entry.z);
      const progress = Math.min(1, Math.max(0, (wallTime - npc.spawnAt) * .0026 / distance));
      npc.x = npc.entry.x + (target.x - npc.entry.x) * progress;
      npc.z = npc.entry.z + (target.z - npc.entry.z) * progress;
      npc.facing = progress === 1 ? target.facing : Math.atan2(npc.entry.x - target.x, target.z - npc.entry.z);
    }
    const dx = target.x - npc.x, dz = target.z - npc.z;
    const remaining = Math.hypot(dx, dz);
    const walking = wallTime >= npc.spawnAt && remaining > .025;
    if (walking) {
      const step = Math.min(1, dt * 2.6 / remaining);
      npc.x += dx * step;
      npc.z += dz * step;
    } else if (wallTime >= npc.spawnAt) {
      npc.x = target.x;
      npc.z = target.z;
    }
    const facing = walking && remaining > .35 ? Math.atan2(-dx, dz) : target.facing;
    const delta = facing - npc.facing;
    npc.facing += Math.atan2(Math.sin(delta), Math.cos(delta)) * Math.min(1, dt * 8);
    if (wallTime < npc.spawnAt) {
      npc.rig.meshes.forEach(mesh => { mesh.visible = false; });
      return;
    }
    npc.rig.meshes.forEach(mesh => { mesh.visible = true; });
    const pose = walking ? NEUTRAL_POSE : techniquePoints(npc);
    const points = rigPoints(pose, npc.x, npc.z, npc.facing);
    if (walking) {
      const stride = Math.sin((wallTime - npc.spawnAt) * .014) * Math.min(.21, remaining);
      const forwardX = -Math.sin(npc.facing), forwardZ = Math.cos(npc.facing);
      for (let side = 0; side < 2; side++) {
        const step = stride * (side ? -1 : 1);
        points[10 + side].x += forwardX * step;
        points[10 + side].z += forwardZ * step;
        points[10 + side].y += Math.max(0, step) * .52;
        points[8 + side].x += forwardX * step * .58;
        points[8 + side].z += forwardZ * step * .58;
        points[4 + side].x -= forwardX * step * .7;
        points[4 + side].z -= forwardZ * step * .7;
      }
    }
    poseRig(npc.rig, points);
  });
}

function circleLabel() {
  if (!circleButton) return;
  const member = session.members.has(selfPid());
  let label = '开圈';
  if (session.active) {
    if (session.initiator === selfPid()) label = '加人 ' + session.npcCount;
    else if (member) label = '圈中';
    else label = '加入';
  }
  dissolveButton.hidden = !session.active || session.initiator !== selfPid();
  circleButton.textContent = label;
  circleButton.setAttribute('aria-pressed', String(member));
  circleButton.title = session.active
    ? (member ? '长按退出开圈' : '点一下加入开圈')
    : '点一下开圈，长按退出';
}

function hideInvite() { invite.classList.remove('show'); }
function showInvite(name) {
  document.getElementById('circleInviteText').textContent = (name || '有人') + ' 发起了开圈';
  invite.classList.add('show');
}


let roomPlayers = [];
let inRoomRoster = false;
let roomRound = null;
let deferredOpen = false;

function roomPresence() {
  if (!circleEnabled) return {};
  return { round: roomRound, motion: localMotion };
}

function newerRound(a, b) {
  return a && (!b || a.rev > b.rev || (a.rev === b.rev && a.by > b.by));
}

function applyRound(round) {
  if (!newerRound(round, roomRound)) return;
  const previousId = roomRound?.id;
  if (round.id && previousId && previousId !== round.id) closeCircle();
  roomRound = round;
  if (!round.id) {
    closeCircle();
  } else {
    session.active = true;
    session.initiator = round.owner;
    session.members = new Set(round.members);
    session.npcCount = npcCount(round.count);
    circle.on = session.members.has(selfPid());
    if (circle.on) hideInvite();
    else if (round.id !== previousId) showInvite(round.name);
    syncNpcs(session.npcCount, round.spawns);
    circleLabel();
  }
  window.__syncPres?.();
}

function commitRound(state) {
  const round = { ...state, rev: (roomRound?.rev ?? 0) + 1, by: selfPid() };
  applyRound(round);
  broadcast('cstate', { round });
}

function isAuthority() { return roomPlayers[0] === selfPid(); }

function reduceCircle(pid, act) {
  if (!roomPlayers.includes(pid)) return;
  const round = roomRound;
  if (act.op === 'open') {
    if (round?.id || (round?.rev || 0) !== act.rev) return;
    commitRound({ id: act.request, owner: pid, name: act.name, members: [pid],
      count: 0, spawns: [], run: playerMotion(pid), runOwner: pid, baseline: 0 });
    return;
  }
  if (!round?.id || act.id !== round.id) return;
  if (act.op === 'dissolve' && pid === round.owner) {
    commitRound({ id: null });
  } else if (act.op === 'add' && pid === round.owner && round.count < CIRCLE_MAX) {
    const now = Date.now();
    const previous = round.spawns.at(-1) || 0;
    commitRound({ ...round, count: round.count + 1, spawns: [...round.spawns, Math.max(now, previous + 190)] });
  } else if (act.op === 'join' && !round.members.includes(pid)) {
    commitRound({ ...round, members: [...round.members, pid] });
  } else if (act.op === 'leave' && round.members.includes(pid)) {
    reconcileMembers(round.members.filter(member => member !== pid));
  }
}

function reconcileMembers(members) {
  const round = roomRound;
  const ordered = roomPlayers.filter(pid => members.includes(pid));
  if (!ordered.length) {
    commitRound({ id: null });
    return;
  }
  const owner = ordered.includes(round.owner) ? round.owner : ordered[0];
  const baseline = owner === round.owner ? round.baseline : playerMotion(owner)?.at ?? 0;
  commitRound({ ...round, members: ordered, owner, baseline });
}

function roomRoster(entries) {
  if (!circleEnabled || !entries.some(entry => entry.pid === selfPid())) return;
  if (!inRoomRoster && !roomRound && session.active) closeCircle();
  inRoomRoster = true;
  roomPlayers = entries.map(entry => entry.pid);
  let latest = roomRound;
  for (const { round } of entries) {
    if (newerRound(round, latest)) latest = round;
  }
  if (latest !== roomRound) applyRound(latest);
  for (const { pid, motion } of entries) {
    if (pid !== selfPid()) rememberMotion(pid, motion);
  }
  for (const pid of remoteTechniques.keys()) {
    if (!roomPlayers.includes(pid)) remoteTechniques.delete(pid);
  }
  if (isAuthority() && roomRound?.id) {
    const survivors = roomRound.members.filter(pid => roomPlayers.includes(pid));
    if (survivors.length !== roomRound.members.length) reconcileMembers(survivors);
    else acceptCircleMotion(roomRound.owner, playerMotion(roomRound.owner));
  }
  if (deferredOpen) {
    deferredOpen = false;
    if (!session.active) openCircle();
  }
}

function roomDisconnected() { roomPlayers = []; }

function leaveRoom() {
  if (session.active && session.members.has(selfPid())) leaveCircle();
  closeCircle();
  roomRound = null;
  roomPlayers = [];
  deferredOpen = false;
  inRoomRoster = false;
  remoteTechniques.clear();
}

function npcCount(value) {
  return Math.min(CIRCLE_MAX, Math.max(0, Math.trunc(Number(value)) || 0));
}

function sendCircle(op) {
  if (op === 'open' && !roomPlayers.length) {
    deferredOpen = true;
    return;
  }
  const act = { op, id: roomRound?.id, rev: roomRound?.rev || 0 };
  if (op === 'open') {
    act.request = crypto.randomUUID();
    act.name = myName();
  }
  if (isAuthority()) reduceCircle(selfPid(), act);
  else broadcast('cintent', act);
}

function openCircle() {
  if (session.active) return;
  if (window.__inRoom?.()) {
    sendCircle('open');
    return;
  }
  session.active = true;
  session.initiator = selfPid();
  session.members = new Set([selfPid()]);
  circle.on = true;
  syncNpcs(0);
  circleLabel();
}

function addNpc() {
  if (!session.active || session.initiator !== selfPid() || session.npcCount >= CIRCLE_MAX) return;
  if (window.__inRoom?.()) sendCircle('add');
  else {
    session.npcCount += 1;
    syncNpcs(session.npcCount);
    circleLabel();
  }
}

function joinCircle() {
  if (!session.active) return;
  hideInvite();
  sendCircle('join');
}

function leaveCircle() {
  if (!session.active) return;
  if (window.__inRoom?.()) sendCircle('leave');
  else closeCircle();
}

function closeCircle() {
  session.active = false;
  session.initiator = null;
  session.members.clear();
  session.npcCount = 0;
  circle.on = false;
  syncNpcs(0);
  hideInvite();
  circleLabel();
}

function playerMotion(pid) {
  return pid === selfPid() ? localMotion : remoteTechniques.get(pid);
}

function acceptCircleMotion(pid, motion) {
  if (!isAuthority() || !roomRound?.id || roomRound.owner !== pid || !motion) return;
  // Motion versions are comparable only within a player. On handoff, ignore
  // the successor's last state until they send a new transition.
  const previous = roomRound.runOwner === pid ? roomRound.run?.at : 0;
  if (motion.at <= Math.max(previous || 0, roomRound.baseline || 0)) return;
  commitRound({ ...roomRound, run: motion, runOwner: pid });
}

document.getElementById('circleJoinBtn').addEventListener('click', joinCircle);
document.getElementById('circleIgnoreBtn').addEventListener('click', hideInvite);

let circlePressAt = 0;
if (circleButton) {
  circleLabel();
  circleButton.addEventListener('pointerdown', event => {
    event.preventDefault();
    circlePressAt = performance.now();
  });
  circleButton.addEventListener('pointerup', () => {
    const held = performance.now() - circlePressAt;
    if (held >= 600) {
      if (session.active && session.members.has(selfPid())) leaveCircle();
      return;
    }
    if (!session.active) openCircle();
    else if (session.initiator === selfPid()) addNpc();
    else if (!session.members.has(selfPid())) joinCircle();
  });
}

const crowdMatrix = new THREE.Matrix4();
function openCrowd() {
  if (!circle.scene) return;
  circle.scene.traverse(object => {
    if (object.isInstancedMesh && !circle.crowd.includes(object)) circle.crowd.push(object);
  });
  const cx = circle.center.x, cz = circle.center.z;
  const rx = circle.radius + .9, rz = circle.radius + .9;
  for (const mesh of circle.crowd) {
    for (let index = 0; index < mesh.count; index++) {
      mesh.getMatrixAt(index, crowdMatrix);
      const elements = crowdMatrix.elements;
      const dx = elements[12] - cx;
      const dz = elements[14] - cz;
      const distance = Math.hypot(dx / rx, dz / rz) || 1e-3;
      if (distance >= 1) continue;
      const scale = 1 / distance;
      elements[12] = cx + dx * scale;
      elements[14] = cz + dz * scale;
      mesh.setMatrixAt(index, crowdMatrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }
}

let circleCameraActive = false;
function beforeRender(camera, defaultFov, now) {
  if (!circleEnabled) return;
  drawNpcs(now);
  if (session.active) {
    const radius = circle.radius;
    camera.up.set(0, 1, 0);
    camera.position.set(circle.center.x, 4.2 + radius * 1.1, circle.center.z + radius + 3.4);
    if (camera.fov !== 55) {
      camera.fov = 55;
      camera.updateProjectionMatrix();
    }
    camera.lookAt(circle.center.x, .7, circle.center.z - radius * .55);
  } else if (circleCameraActive) {
    camera.fov = defaultFov;
    camera.updateProjectionMatrix();
  }
  if (session.active) openCrowd();
  circleCameraActive = session.active;
}

function circleSeat(pid) {
  return circle.seats.get(pid);
}

window.mygoWotagei = { pose, peerPose, peerAct, circleSeat, beforeRender, roomRoster, roomPresence, roomDisconnected, leaveRoom };
updateActions();
ensurePoses();
