// Headless regression for 开圈: enter the circle, add dancers, play a technique, long-press out.\n// Needs the local preview on http://127.0.0.1:8765/ and a full-access shell (Chrome needs pipes).\n// Usage: node scripts/check-circle.mjs  (screenshots land in wotagei/out_play/daylight_pose_review)\n// Headless check for 开圈: enter, add dancers, play a technique, screenshot.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PAGE = process.argv[2] || 'http://127.0.0.1:8765/';
const OUT = 'wotagei/out_play/daylight_pose_review';
const PORT = 9334;
const profile = mkdtempSync(join(tmpdir(), 'cdp-circle-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1280,800', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitJson(url, tries = 80, init = undefined) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, init);
      if (r.ok) return await r.json();
    } catch {}
    await sleep(300);
  }
  throw new Error('devtools not ready');
}

await waitJson(`http://127.0.0.1:${PORT}/json/version`);
const target = await waitJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(PAGE)}`, 60, { method: 'PUT' });
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.text || 'exception');
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
};
function send(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve) => { pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
}
async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.text + ' ' + (reply.result.exceptionDetails.exception?.description || ''));
  return reply.result.result.value;
}
async function shot(name) {
  const reply = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(OUT, name), Buffer.from(reply.result.data, 'base64'));
}

await send('Runtime.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
for (let i = 0; i < 40; i++) {
  if (await evaluate(`!!window.mygoWotagei && !!window.__circle`)) break;
  await sleep(250);
}
await sleep(800);
await evaluate(`document.querySelector('#hero .heroGhost')?.click()`);
await sleep(900);
console.log('scene captured:', await evaluate(`!!__circle.scene`));
await shot('circle_0_before.png');

const tap = async (ms = 60) => {
  await evaluate(`(() => { const b = document.querySelector('#wotageiCircle');
    b.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})); })()`);
  await sleep(ms);
  await evaluate(`(() => { const b = document.querySelector('#wotageiCircle');
    b.dispatchEvent(new PointerEvent('pointerup', {bubbles:true})); })()`);
  await sleep(120);
};

await tap();
console.log('after enter:', await evaluate(`({on: __circle.on, count: __circle.count, label: document.querySelector('#wotageiCircle').textContent, center: __circle.center, crowd: __circle.crowd.length, player: __circle.player && [__circle.player.children.length, ...__circle.player.position.toArray().map(v => +v.toFixed(2))], debug: __circle.debug})`));
await sleep(900);
await shot('circle_default.png');
for (let i = 0; i < 8; i++) await tap();
console.log('after add:', await evaluate(`({on: __circle.on, count: __circle.count, members: __circle.members.length})`));

await evaluate(`document.querySelector('#wotageiToggle').click()`);
await sleep(200);
await evaluate(`document.querySelector('[data-technique="raisnake"]').click()`);
await sleep(1200);
console.log('look:', await evaluate(`({ on: __circle.on, members: __circle.members.length, crowd: __circle.crowd.length })`));
await shot('circle_1_playing.png');
console.log('playing:', await evaluate(`({status: document.querySelector('#wotageiStatus').textContent, offset: __circle.offset, members: __circle.members.length})`));

await sleep(1500);
await shot('circle_2_later.png');

await evaluate(`(() => { const b = document.querySelector('#wotageiCircle');
  b.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true})); })()`);
await sleep(800);
await evaluate(`(() => { const b = document.querySelector('#wotageiCircle');
  b.dispatchEvent(new PointerEvent('pointerup', {bubbles:true})); })()`);
await sleep(700);
console.log('after long press:', await evaluate(`({on: __circle.on, count: __circle.count, label: document.querySelector('#wotageiCircle').textContent, crowd: __circle.crowd.length})`));
await shot('circle_3_exit.png');
console.log('errors:', errors);
ws.close();
chrome.kill();
process.exit(0);
