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
const localPreview = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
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
// Upstream has no tempo API, so fall back to the #bpm field and our own tap hooks.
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
  bpm = Number(tempoInput.value) || bpm;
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
  const hintText = ja ? 'BPM ボタンを拍に合わせて3回叩くと測定、長押しで手入力。' : '跟着节拍点 BPM 按钮，至少三下测出速度；长按可手动输入。';
  if (hint.textContent !== hintText) hint.textContent = hintText;
  tempo.title = ja ? 'BPM ボタンで打拍、長押しで手入力' : '点按打拍测 BPM，长按手动输入';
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
  broadcast('wot', { i: id, b: poses[id].beats, v: bpm });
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
  broadcast('wote', {});
  if (queued) {
    start(queued);
    queued = undefined;
    if (elapsedBeats >= active.beats) active = undefined;
  }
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
    const [core, extra, local] = await Promise.all([
      fetchTechniques('./wotagei-public-poses.json'),
      fetchTechniques('./wotagei-extra-poses.json').catch(error => {
        console.warn('Extra wotagei motion:', error);
        return {};
      }),
      localPreview ? fetchTechniques('./wotagei-local-poses.json', { cache: 'no-store' }).catch(error => {
        console.warn('Local wotagei motion:', error);
        return {};
      }) : {},
    ]);
    poses = { ...core, ...extra, ...local };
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
  stage.x = playerX;
  stage.y = elevation;
  stage.z = playerZ;
  advance(now);
  updateCircle(now);
  updatePlayerGroup();
  if (!active) {
    drawCircleMembers(now);
    return null;
  }
  const frame = elapsedBeats / active.beats * (active.frames.length - 1);
  const first = active.frames[Math.floor(frame)], next = active.frames[Math.ceil(frame)];
  const weight = frame % 1;
  const points2d = first.map((point, joint) =>
    point.map((v, axis) => v + (next[joint][axis] - v) * weight));
  const yaw = active.turns ? turnAngle(active.frames, frame) : 0;
  // Weight shifts with planted feet: root the body on the ankles so the torso
  // sways instead of the feet sliding sideways across the stage.
  const rootX = active.root === 'feet' ? (points2d[10][0] + points2d[11][0]) * .5 : 0;
  let points = points2d.map(([x, y], joint) => [
    playerX - (x - rootX) * BODY_SCALE,
    elevation + .05 + (heelOf(points2d) - y) * BODY_SCALE,
    playerZ + DEPTH[joint] * Math.cos(yaw) + (joint % 2 ? -.12 : .12) * Math.sin(yaw),
  ]);
  points = blendTechnique(points, now);
  drawCircleMembers(now);
  return {points, hip: midpoint(points[6], points[7]), chest: midpoint(points[0], points[1]), yaw};
}

function heelOf(points) {
  return Math.max(points[10][1], points[11][1]);
}

// Ease from the previous technique pose when the active technique changes.
let lastTechniqueId;
let blendStart = 0;
let blendFrom = null;
function blendTechnique(points, now) {
  if (active && active.id !== lastTechniqueId) {
    lastTechniqueId = active.id;
    blendStart = now;
    blendFrom = lastPoints;
  }
  if (!active) {
    lastTechniqueId = undefined;
    blendFrom = null;
  }
  let result = points;
  if (blendFrom) {
    const k = Math.min(1, (now - blendStart) / 180);
    if (k >= 1) {
      blendFrom = null;
    } else {
      const e = k * k * (3 - 2 * k);
      result = points.map((point, joint) => [
        blendFrom[joint][0] + (point[0] - blendFrom[joint][0]) * e,
        blendFrom[joint][1] + (point[1] - blendFrom[joint][1]) * e,
        blendFrom[joint][2] + (point[2] - blendFrom[joint][2]) * e,
      ]);
    }
  }
  lastPoints = result;
  return result;
}
let lastPoints = null;

// ---------------------------------------------------------------------------
// 开圈: clear the floor, pull the camera to a 45 degree overhead view, and let
// the player plus a ring of added dancers do the same technique out of sync.
// ---------------------------------------------------------------------------
// 开圈 stays a localhost-only prototype: no button and no hooks on the public site.
const circleButton = localPreview ? document.createElement('button') : null;
if (circleButton) {
  circleButton.id = 'wotageiCircle';
  circleButton.type = 'button';
  circleButton.setAttribute('aria-pressed', 'false');
  circleButton.title = '开圈：长按退出';
  circleButton.textContent = '开圈';
  toggle.insertAdjacentElement('afterend', circleButton);
}
const CIRCLE_MAX = 16;
const CIRCLE_START = 5;
const CIRCLE_DEPTH = 1.5;
const CIRCLE_HOLD = 600;
const NEUTRAL_POSE = [
  [-.22, -.95], [.22, -.95], [-.36, -.55], [.36, -.55], [-.42, -.18], [.42, -.18],
  [-.1, 0], [.1, 0], [-.12, .55], [.12, .55], [-.14, 1.15], [.14, 1.15],
];

const circle = {
  on: false, count: 0, last: 0, pressAt: 0, radius: 2, playerFacing: Math.PI,
  offset: { x: 0, z: 0 }, target: { x: 0, z: 0 },
  center: { x: 0, z: 2.4 }, members: [], scene: null, crowd: [],
};
const stage = { x: 0, y: 0, z: 0 };

// The app owns the player rig, so move the player by regrouping its meshes: the
// ring transform is applied to one group, which keeps every normal action (jump,
// wave, clap...) working inside the circle instead of replacing the animation.
const playerGroup = new THREE.Group();
circle.player = playerGroup;
let playerGroupReady = false;
function capturePlayerMeshes() {
  if (playerGroupReady || !circle.scene) return;
  let anchor = null;
  circle.scene.traverse(object => {
    if (anchor || !object.isMesh || object.isInstancedMesh || object.geometry.type !== 'CylinderGeometry') return;
    const p = object.position;
    if (Math.abs(p.x - stage.x) > .3 || Math.abs(p.z - stage.z) > .35) return;
    if (p.y < 1.15 || p.y > 1.65) return;
    if (object.scale.y < .4 || object.scale.y > .8) return;
    anchor = object;
  });
  if (!anchor) return;
  const meshes = [anchor];
  circle.scene.traverse(object => {
    if (object === anchor || !object.isMesh || object.isInstancedMesh) return;
    const dx = object.position.x - anchor.position.x;
    const dy = object.position.y - anchor.position.y;
    const dz = object.position.z - anchor.position.z;
    if (Math.hypot(dx, dy, dz) > 1.0) return;
    const core = Math.abs(object.position.z - anchor.position.z) < .12;
    const hand = object.geometry.type === 'SphereGeometry' && object.position.y > .9 && object.position.y < 1.5;
    if (!core && !hand) return;
    if (object.geometry.type === 'BoxGeometry' && (object.scale.x > .3 || object.scale.z > .4)) return;
    meshes.push(object);
  });
  circle.anchor = anchor;
  circle.anchorBaseY = anchor.position.y;
  if (meshes.length < 8) {
    circle.debug = { stage: { x: stage.x, z: stage.z }, found: meshes.length };
    return;
  }
  circle.debug = {
    anchor: [anchor.position.x, anchor.position.y, anchor.position.z, anchor.scale.y],
    found: meshes.length,
  };
  circle.scene.add(playerGroup);
  for (const mesh of meshes) playerGroup.add(mesh);
  playerGroupReady = true;
}

function circleTurn() {
  const target = Math.hypot(circle.target.x, circle.target.z) || 1;
  const current = Math.hypot(circle.offset.x, circle.offset.z);
  return Math.min(1, current / target);
}

function updatePlayerGroup() {
  if (!circleButton) return;
  capturePlayerMeshes();
  if (!playerGroupReady) return;
  const angle = circle.on ? circle.playerFacing * circleTurn() : 0;
  const ox = circle.on ? circle.offset.x : 0;
  const oz = circle.on ? circle.offset.z : 0;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const px = stage.x, pz = stage.z;
  playerGroup.rotation.y = angle;
  playerGroup.position.set(px + ox - (px * cos + pz * sin), 0, pz + oz - (-px * sin + pz * cos));
}
const CIRCLE_UP = new THREE.Vector3(0, 1, 0);
const circleGeo = {
  torso: new THREE.CylinderGeometry(.13, .17, 1, 8),
  head: new THREE.SphereGeometry(.105, 12, 10),
  arm: new THREE.CylinderGeometry(.045, .05, 1, 6),
  leg: new THREE.CylinderGeometry(.06, .068, 1, 6),
  hand: new THREE.SphereGeometry(.05, 8, 6),
  foot: new THREE.BoxGeometry(.1, .06, .23),
};
const circleMat = new THREE.MeshLambertMaterial({ color: 0x64769b });
const circleSkin = new THREE.MeshLambertMaterial({ color: 0xe0bda4 });

function makeCircleMember() {
  const group = new THREE.Group();
  const part = (geo, mat) => {
    const mesh = new THREE.Mesh(geo, mat);
    group.add(mesh);
    return mesh;
  };
  const member = {
    group,
    torso: part(circleGeo.torso, circleMat),
    head: part(circleGeo.head, circleSkin),
    upper: [part(circleGeo.arm, circleMat), part(circleGeo.arm, circleMat)],
    fore: [part(circleGeo.arm, circleSkin), part(circleGeo.arm, circleSkin)],
    hand: [part(circleGeo.hand, circleSkin), part(circleGeo.hand, circleSkin)],
    thigh: [part(circleGeo.leg, circleMat), part(circleGeo.leg, circleMat)],
    shin: [part(circleGeo.leg, circleMat), part(circleGeo.leg, circleMat)],
    foot: [part(circleGeo.foot, circleMat), part(circleGeo.foot, circleMat)],
    phase: Math.random() * .3 - .15,
    speed: Math.random() * .1 - .05,
    idleRate: .5 + Math.random() * 1.1,
    idlePhase: Math.random() * Math.PI * 2,
    idleAmp: .1 + Math.random() * .08,
    idleArm: 1.1 + Math.random() * .9,
    jitter: .94 + Math.random() * .12,
    angle: 0,
    x: 0,
    z: 0,
    facing: 0,
  };
  group.traverse(object => { object.frustumCulled = false; });
  return member;
}

function placeCircleSegment(mesh, a, b) {
  const dir = b.clone().sub(a);
  const length = dir.length() || 1e-4;
  mesh.position.copy(a).add(b).multiplyScalar(.5);
  mesh.scale.set(1, length, 1);
  mesh.quaternion.setFromUnitVectors(CIRCLE_UP, dir.multiplyScalar(1 / length));
}

function layoutCircle() {
  const total = circle.members.length + 1;
  const rx = Math.min(4.6, 1.3 + total * .18);
  const rz = Math.min(2.2, 1.05 + total * .075);
  circle.rx = rx;
  circle.rz = rz;
  circle.radius = Math.max(rx, rz);
  circle.center.x = stage.x;
  circle.center.z = stage.z + CIRCLE_DEPTH + rz;
  const playerAngle = Math.PI;
  circle.members.forEach((member, index) => {
    const angle = playerAngle + (index + 1) / total * Math.PI * 2;
    member.angle = angle;
    member.x = circle.center.x + Math.sin(angle) * rx;
    member.z = circle.center.z + Math.cos(angle) * rz;
    member.facing = Math.atan2(circle.center.x - member.x, -(circle.center.z - member.z));
  });
  circle.target.x = 0;
  circle.target.z = CIRCLE_DEPTH;
  circle.playerFacing = Math.atan2(0, -rz);
}

function idlePose(member, now) {
  const t = now / 1000 * member.idleRate + member.idlePhase;
  const amp = member.idleAmp;
  const sway = Math.sin(t) * amp;
  const slow = Math.sin(t * .53 + 1.7) * amp;
  const bob = Math.sin(t * 1.7 + .8) * amp * .5;
  const pose = NEUTRAL_POSE.map(point => [...point]);
  pose[6][0] += slow * .7;
  pose[7][0] += slow * .7;
  pose[8][0] += slow * .45;
  pose[9][0] += slow * .45;
  pose[4][0] += sway * member.idleArm;
  pose[5][0] -= sway * member.idleArm;
  pose[2][0] += sway * member.idleArm * .55;
  pose[3][0] -= sway * member.idleArm * .55;
  pose[4][1] -= Math.abs(sway) * .6;
  pose[5][1] -= Math.abs(sway) * .6;
  pose[8][1] += bob;
  pose[9][1] += bob;
  pose[0][1] -= bob * .8;
  pose[1][1] -= bob * .8;
  return pose;
}

function sampleTechnique(member, now) {
  if (!active) return idlePose(member, now);
  const progress = Math.min(1, Math.max(0, elapsedBeats / active.beats));
  const drift = (member.phase + member.speed * elapsedBeats) * (1 - progress);
  const total = active.frames.length;
  const beats = active.beats;
  let position = (elapsedBeats + drift) % beats;
  if (position < 0) position += beats;
  const frame = position / beats * (total - 1);
  const first = active.frames[Math.floor(frame)];
  const next = active.frames[Math.min(total - 1, Math.ceil(frame))];
  const weight = frame % 1;
  return first.map((point, joint) =>
    point.map((v, axis) => v + (next[joint][axis] - v) * weight));
}

function drawCircleMembers(now) {
  if (!circleButton || !circle.on) return;
  const useFeet = active && active.root === 'feet';
  // No technique: mirror the player's own actions (jump, crouch) so the ring moves with them.
  const mirrorY = !active && circle.anchor ? (circle.anchor.position.y - circle.anchorBaseY) : 0;
  for (const member of circle.members) {
    const local = sampleTechnique(member, now);
    const rootX = useFeet ? (local[10][0] + local[11][0]) * .5 : 0;
    const heel = Math.max(local[10][1], local[11][1]);
    const cos = Math.cos(member.facing), sin = Math.sin(member.facing);
    const points = local.map(([x, y], joint) => {
      const lx = -(x - rootX) * BODY_SCALE * member.jitter;
      const lz = DEPTH[joint];
      return new THREE.Vector3(
        member.x + lx * cos - lz * sin,
        .05 + mirrorY + (heel - y) * BODY_SCALE * member.jitter,
        member.z + lx * sin + lz * cos,
      );
    });
    const hip = points[6].clone().add(points[7]).multiplyScalar(.5);
    const chest = points[0].clone().add(points[1]).multiplyScalar(.5);
    placeCircleSegment(member.torso, hip, chest);
    member.head.position.copy(chest).add(new THREE.Vector3(0, .21, 0));
    for (let side = 0; side < 2; side++) {
      const shoulder = points[side], elbow = points[2 + side], wrist = points[4 + side];
      placeCircleSegment(member.upper[side], shoulder, elbow);
      placeCircleSegment(member.fore[side], elbow, wrist);
      member.hand[side].position.copy(wrist);
      const hipJoint = points[6 + side], knee = points[8 + side], ankle = points[10 + side];
      placeCircleSegment(member.thigh[side], hipJoint, knee);
      placeCircleSegment(member.shin[side], knee, ankle);
      member.foot[side].position.copy(ankle).setY(Math.max(.03, ankle.y - .02));
      member.foot[side].rotation.y = member.facing;
    }
  }
}

function updateCircle(now) {
  if (!circleButton) return;
  const delta = circle.last ? Math.min(.1, (now - circle.last) / 1000) : 0;
  circle.last = now;
  const k = Math.min(1, delta * 5);
  circle.offset.x += (circle.target.x - circle.offset.x) * k;
  circle.offset.z += (circle.target.z - circle.offset.z) * k;
}

function circleLabel() {
  circleButton.textContent = circle.on ? '加人 ' + circle.count : '开圈';
  circleButton.setAttribute('aria-pressed', String(circle.on));
  circleButton.title = circle.on ? '点一下加一个人，长按退出开圈' : '开圈：长按退出';
}

function findStageScene(scene) {
  if (circle.scene) return;
  circle.scene = scene;
  scene.traverse(object => {
    if (object.isInstancedMesh && object.count > 20 && circle.crowd.length < 8) circle.crowd.push(object);
  });
}

// Push the instanced crowd outward so the middle becomes the open circle. The
// app rewrites these matrices every frame, so this runs after its own update and
// only ever moves a body from inside the ring to its edge (idempotent).
const crowdMatrix = new THREE.Matrix4();
function openCrowd() {
  const cx = circle.center.x;
  const cz = circle.center.z;
  const rx = (circle.rx || circle.radius) + 1.0;
  const rz = (circle.rz || circle.radius) + 1.0;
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

function enterCircle() {
  circle.on = true;
  circle.count = CIRCLE_START;
  layoutCircle();
  syncCircleMembers();
  circleLabel();
}

function addCircleMember() {
  if (!circle.on || circle.count >= CIRCLE_MAX) return;
  circle.count += 1;
  layoutCircle();
  syncCircleMembers();
  circleLabel();
}

function syncCircleMembers() {
  if (!circle.scene) return;
  while (circle.members.length < circle.count) {
    const member = makeCircleMember();
    circle.scene.add(member.group);
    circle.members.push(member);
  }
  while (circle.members.length > circle.count) {
    const member = circle.members.pop();
    circle.scene.remove(member.group);
  }
  layoutCircle();
}

function exitCircle() {
  circle.on = false;
  circle.count = 0;
  if (circle.scene) syncCircleMembers();
  circle.members.length = 0;
  circle.target.z = 0;
  circle.target.x = 0;
  circleLabel();
}

if (circleButton) {
  circleLabel();
  circleButton.addEventListener('pointerdown', event => {
    circle.pressAt = performance.now();
    event.preventDefault();
  });
  circleButton.addEventListener('pointerup', () => {
    const held = performance.now() - circle.pressAt;
    if (held >= CIRCLE_HOLD) {
      if (circle.on) exitCircle();
      return;
    }
    if (!circle.on) enterCircle();
    else addCircleMember();
  });
  circleButton.addEventListener('pointercancel', () => { circle.pressAt = 0; });
  circleButton.addEventListener('contextmenu', event => event.preventDefault());
}

// The bundled app owns its renderer, so drive the camera from the one lookAt it
// calls each frame and grab the scene the first time it updates its matrices.
// Public builds skip both hooks entirely; 开圈 is localhost-only for now.
const circleTarget = new THREE.Vector3();
const lookAtOriginal = THREE.Object3D.prototype.lookAt;
const updateWorldOriginal = THREE.Object3D.prototype.updateMatrixWorld;
if (circleButton) {
  THREE.Object3D.prototype.lookAt = function (target, ...rest) {
    if (this.isPerspectiveCamera && this.far === 80) {
      if (circle.on) {
        this.up.set(0, 1, 0);
        const rx = circle.rx || 2.2, rz = circle.rz || 2;
        this.position.set(circle.center.x, 5.4 + rx * .85, circle.center.z + rx * .85 + 3.4);
        this.fov = 55;
        this.updateProjectionMatrix();
        circleTarget.set(circle.center.x, .5, circle.center.z - rz * .6);
        openCrowd();
        return lookAtOriginal.call(this, circleTarget, ...rest);
      }
    }
    return lookAtOriginal.call(this, target, ...rest);
  };
  THREE.Object3D.prototype.updateMatrixWorld = function (force) {
    if (this.isScene && !circle.scene) {
      findStageScene(this);
      syncCircleMembers();
    }
    return updateWorldOriginal.call(this, force);
  };
}

window.__circle = circle;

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
// Tap the BPM label to measure by hand; hold it to type a value.
let tempoHold = 0;
let tempoPressed = false;
function setTempoValue(value) {
  const next = Math.max(80, Math.min(220, Math.round(value)));
  bpm = next;
  tempoEntered = true;
  stageTempo.setFromBeat(next);
  hint.hidden = true;
  updateActions();
}
function manualTempo() {
  const text = window.prompt('手动输入 BPM（80–220）', String(bpm));
  if (text == null) return;
  const value = Number(text);
  if (Number.isFinite(value)) setTempoValue(value);
}
tempo.addEventListener('pointerdown', event => {
  event.preventDefault();
  tempoPressed = true;
  clearTimeout(tempoHold);
  tempoHold = setTimeout(() => {
    tempoPressed = false;
    manualTempo();
  }, 600);
});
tempo.addEventListener('pointerup', () => {
  clearTimeout(tempoHold);
  if (!tempoPressed) return;
  tempoPressed = false;
  acceptTap(performance.now());
});
tempo.addEventListener('pointercancel', () => {
  clearTimeout(tempoHold);
  tempoPressed = false;
});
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
// Peers in the same room replay the technique we broadcast, so a room can do 龙茅 together.
const remoteTechniques = new Map();

function peerAct(pid, kind, act) {
  if (kind === 'wot') remoteTechniques.set(pid, { id: act.i, at: performance.now(), bpm: act.v || bpm });
  else if (kind === 'wote') remoteTechniques.delete(pid);
}

function peerPose(pid, x, elevation, z, nowMs) {
  const state = remoteTechniques.get(pid);
  if (!state || !poses) return null;
  const motion = poses[state.id];
  if (!motion) {
    remoteTechniques.delete(pid);
    return null;
  }
  const elapsed = (nowMs - state.at) * (state.bpm || bpm) / 60_000;
  if (elapsed < 0) return null;
  if (elapsed >= motion.beats) {
    remoteTechniques.delete(pid);
    return null;
  }
  const frame = elapsed / motion.beats * (motion.frames.length - 1);
  const first = motion.frames[Math.floor(frame)];
  const next = motion.frames[Math.min(motion.frames.length - 1, Math.ceil(frame))];
  const weight = frame % 1;
  const points2d = first.map((point, joint) =>
    point.map((v, axis) => v + (next[joint][axis] - v) * weight));
  const heel = Math.max(points2d[10][1], points2d[11][1]);
  const rootX = motion.root === 'feet' ? (points2d[10][0] + points2d[11][0]) * .5 : 0;
  const points = points2d.map(([px, py], joint) => [
    x - (px - rootX) * BODY_SCALE,
    elevation + .05 + (heel - py) * BODY_SCALE,
    z + DEPTH[joint],
  ]);
  return { points, hip: midpoint(points[6], points[7]), chest: midpoint(points[0], points[1]), yaw: 0 };
}

window.mygoWotagei = { pose, peerPose, peerAct };
window.__remote = remoteTechniques;
updateActions();
ensurePoses();
