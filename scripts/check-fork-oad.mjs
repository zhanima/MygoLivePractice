// Headless regression for the OAD button and the interrupt rules of feat/oad-grab.
// Needs a static server for the site root and Chrome. Usage:
//   python -m http.server 8783 --bind 127.0.0.1
//   node scripts/check-fork-oad.mjs http://127.0.0.1:8783/ [_tmp/screens]
// Runs on remote-debugging-port 9433 with a throw-away profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PAGE = process.argv[2] || 'http://127.0.0.1:8783/';
const OUT = process.argv[3] || null;
const PORT = Number(process.env.CDP_PORT) || 9433;
if (OUT) mkdirSync(OUT, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'fork-oad-cdp-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--window-size=1440,900',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitJson = async (url, tries = 80, init) => {
  for (let i = 0; i < tries; i++) {
    try {
      const response = await fetch(url, init);
      if (response.ok) return await response.json();
    } catch {}
    await sleep(250);
  }
  throw new Error('devtools not ready');
};
const target = await waitJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(PAGE)}`, 80, { method: 'PUT' });
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0;
const pending = new Map();
const errors = [];
let loaded = false;
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    errors.push(msg.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
  } else if (msg.method === 'Page.loadEventFired') {
    loaded = true;
  }
};
const send = (method, params = {}) => {
  const id = ++seq;
  return new Promise((resolve) => { pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
};
async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (reply.error) throw new Error(JSON.stringify(reply.error));
  if (reply.result.exceptionDetails) {
    throw new Error(reply.result.exceptionDetails.exception?.description || reply.result.exceptionDetails.text);
  }
  return reply.result.result.value;
}
async function shot(name) {
  if (!OUT) return;
  const reply = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(OUT, name), Buffer.from(reply.result.data, 'base64'));
}
const state = () => evaluate(`(() => {
  const status = document.querySelector('#wotageiStatus');
  const beats = document.querySelector('#wotageiBeats');
  const oad = document.querySelector('#wotageiOad');
  const box = oad && oad.getBoundingClientRect();
  return {
    status: status?.textContent ?? null,
    beats: beats?.value || beats?.textContent || null,
    oad: oad ? { text: oad.textContent.trim(), visible: !!(oad.offsetWidth || oad.offsetHeight),
      pressed: oad.getAttribute('aria-pressed'), width: box.width, height: box.height } : null,
    extras: [...document.querySelectorAll('#wotageiExtras [data-technique]')]
      .map((el) => ({ id: el.dataset.technique, label: el.textContent.trim() })),
  };
})()`);

await send('Runtime.enable');
await send('Page.enable');
await send('Page.navigate', { url: PAGE });
for (let i = 0; i < 100 && !loaded; i++) await sleep(200);
for (let i = 0; i < 80; i++) {
  if (await evaluate(`!!window.mygoWotagei && document.readyState === 'complete'`)) break;
  await sleep(250);
}
await evaluate(`document.querySelector('#heroSkip')?.click()`);
await sleep(500);
await evaluate(`document.querySelector('#tutSkip')?.click()`);
await sleep(400);
await evaluate(`(() => {
  const input = document.querySelector('#bpm');
  if (input) { input.value = '120'; input.dispatchEvent(new Event('input', { bubbles: true })); }
})()`);
await sleep(300);

const initial = await state();
assert.ok(initial.oad, '#wotageiOad is missing');
assert.equal(initial.oad.text, 'OAD');
assert.ok(initial.oad.visible, '#wotageiOad is not visible');
assert.ok(initial.oad.width > 0 && initial.oad.height > 0, '#wotageiOad has no box');
await shot('fork_oad_initial.png');

// Four presses from idle: 左/右/左/右, 2 beats each.
const cycle = [];
for (let i = 0; i < 4; i++) {
  await evaluate(`document.querySelector('#wotageiOad').click()`);
  await sleep(180);
  cycle.push(await state());
  if (i === 0) await shot('fork_oad_oad_left.png');
  if (i === 1) await shot('fork_oad_oad_right.png');
  await sleep(1250);
}
assert.deepEqual(cycle.map((entry) => entry.status),
  ['正在打 OAD 左', '正在打 OAD 右', '正在打 OAD 左', '正在打 OAD 右']);
assert.deepEqual(cycle.map((entry) => entry.beats), ['2 拍', '2 拍', '2 拍', '2 拍']);

// 抢不到包 lives only in the + menu and plays one 2-beat hit.
await evaluate(`document.querySelector('#wotageiToggle').click()`);
await sleep(350);
await evaluate(`document.querySelector('#wotageiMore').click()`);
await sleep(250);
const menu = await state();
assert.equal(menu.extras.length, 18);
assert.ok(menu.extras.some((entry) => entry.id === 'extra-抢不到包' && entry.label === '草拟马我抢不到包'));
assert.ok(!menu.extras.some((entry) => entry.id.startsWith('extra-oad')));
await shot('fork_oad_menu.png');
await evaluate(`(() => {
  const button = [...document.querySelectorAll('#wotageiExtras [data-technique]')]
    .find((el) => el.textContent.trim() === '草拟马我抢不到包');
  button.click();
})()`);
await sleep(200);
const grab = await state();
assert.equal(grab.status, '正在打 草拟马我抢不到包');
assert.equal(grab.beats, '2 拍');
await shot('fork_oad_grab.png');
await sleep(1300);

// The four common techniques keep queueing: single click waits, double click cuts in.
await evaluate(`document.querySelector('[data-technique="raisnake"]').click()`);
await sleep(200);
await evaluate(`document.querySelector('[data-technique="muramasa"]').click()`);
await sleep(200);
assert.equal((await state()).status, '接 村正');
await evaluate(`document.querySelector('[data-technique="muramasa"]').click()`);
await sleep(200);
assert.equal((await state()).status, '正在打 村正');
await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB', key: 'b', bubbles: true }))`);
await sleep(300);

// OAD cuts in over 雷蛇 instead of queueing.
await evaluate(`document.querySelector('[data-technique="raisnake"]').click()`);
await sleep(220);
assert.equal((await state()).status, '正在打 雷蛇');
await evaluate(`document.querySelector('#wotageiOad').click()`);
await sleep(180);
const cutIn = await state();
assert.equal(cutIn.status, '正在打 OAD 左');
assert.equal(cutIn.oad.pressed, 'true');
await shot('fork_oad_interrupt_oad.png');
await sleep(1300);

// Clap (B and the pad button) only interrupts, without starting a technique.
await evaluate(`document.querySelector('[data-technique="raisnake"]').click()`);
await sleep(220);
assert.equal((await state()).status, '正在打 雷蛇');
await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyB', key: 'b', bubbles: true }))`);
await sleep(200);
const clap = await state();
assert.equal(clap.status, '');
assert.equal(clap.beats, '— 拍');
await shot('fork_oad_clap.png');
await sleep(500);
await evaluate(`document.querySelector('[data-technique="raisnake"]').click()`);
await sleep(220);
await evaluate(`document.querySelector('#cClap').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))`);
await sleep(200);
assert.equal((await state()).status, '');

// While OAD is playing the next press queues the next slice.
await sleep(400);
await evaluate(`document.querySelector('#wotageiOad').click()`);
await sleep(120);
await evaluate(`document.querySelector('#wotageiOad').click()`);
await sleep(150);
assert.ok((await state()).status.startsWith('接 OAD '));
await sleep(1300);
assert.ok((await state()).status.startsWith('正在打 OAD '));

assert.deepEqual(errors, []);
console.log('PASS: OAD 左/右/左/右 2 拍, 抢不到包 in menu, interrupt over 雷蛇, clap interrupt, OAD queue');
ws.close();
chrome.kill();
process.exit(0);
