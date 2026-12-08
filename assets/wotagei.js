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
  bpm = next;
  tempoEntered = true;
  stageTempo.setFromBeat(next);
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
// Peers in the same room replay the technique we broadcast.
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
