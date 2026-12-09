import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Run with: node scripts/check-wotagei-pose.mjs
const asset = name => new URL('../assets/' + name, import.meta.url);
const makeElement = () => ({
  dataset: {},
  addEventListener() {}, append() {}, appendChild() {}, insertAdjacentElement() {}, setAttribute() {}, querySelectorAll: () => [],
  classList: { toggle() {}, add() {}, remove() {} },
});
const window = { addEventListener() {} };
const document = {
  body: makeElement(), head: makeElement(), documentElement: { lang: 'zh' },
  createElement: makeElement, getElementById: makeElement, querySelector: makeElement,
};
const publicPoses = JSON.parse(readFileSync(asset('wotagei-public-poses.json'), 'utf8'));
const extras = JSON.parse(readFileSync(asset('wotagei-extra-poses.json'), 'utf8'));
const source = readFileSync(asset('wotagei.js'), 'utf8').replace('import.meta.url', JSON.stringify(asset('wotagei.js').href));
const context = { window, document, THREE: { MeshLambertMaterial: class {} }, location: { hostname: 'localhost' }, URL, setTimeout: () => 0, console,
  fetch: async url => ({ ok: true, json: async () => url.pathname.endsWith('extra-poses.json') ? extras : publicPoses }),
};
runInNewContext(source + `
window.poseTest = {
  ready: loading,
  player(id, beat, x, z) {
    if (loadFailed) throw new Error("Pose loading failed");
    active = { id, ...poses[id] };
    elapsedBeats = beat;
    lastUpdate = 0;
    return pose(0, x, 0, z);
  },
  npc(id, beat, seat) {
    return npcTechniquePose(seat, { motion: poses[id], elapsed: beat });
  },
};
`, context);

const { ready, player, npc } = window.poseTest;
await ready;
const seats = [
  { x: 0, z: 1.3, phase: 0 },
  { x: -1.8, z: 3.2, phase: .17 },
  { x: 1.8, z: 3.2, phase: .34 },
];

const epsilon = 1e-9;
const close = (actual, expected, message) =>
  assert.ok(Math.abs(actual - expected) < epsilon, message + ': ' + actual + ' vs ' + expected);

const techniques = Object.entries(extras.techniques).filter(([, motion]) => motion.root === 'feet');
assert.ok(techniques.length > 0);
for (const [id, motion] of techniques) {
  const hips = [];
  for (let i = 0; i < motion.frames.length; i++) {
    const beat = i === motion.frames.length - 1
      ? motion.beats - 1e-12
      : i / (motion.frames.length - 1) * motion.beats;
    for (const seat of seats) {
      const reference = player(id, beat, seat.x, seat.z);
      const result = npc(id, beat - seat.phase, seat);
      for (const key of ['hip', 'chest']) {
        result[key].forEach((value, axis) => close(value, reference[key][axis], id + ' ' + key + ' frame ' + i));
      }
      for (let joint = 0; joint < result.points.length; joint++) {
        result.points[joint].forEach((value, axis) =>
          close(value, reference.points[joint][axis], id + ' joint ' + joint + ' frame ' + i));
      }
      close((result.points[10][0] + result.points[11][0]) / 2, seat.x, id + ' foot anchor');
      close(result.points[10][0] - result.points[11][0],
        (motion.frames[i][11][0] - motion.frames[i][10][0]) * .59, id + ' step width');
      close(result.points[10][1] - result.points[11][1],
        (motion.frames[i][11][1] - motion.frames[i][10][1]) * .59, id + ' relative foot lift');
    }
    hips.push(player(id, beat, 0, 0).hip[0]);
  }
  assert.ok(Math.max(...hips) - Math.min(...hips) > .05, id + ' keeps the lateral weight shift');
  console.log(id + ' — ' + motion.frames.length + ' frames at ' + seats.length + ' seats');
}
