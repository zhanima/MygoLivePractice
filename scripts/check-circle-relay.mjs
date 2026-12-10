// Regression for the relay-arbitrated 開圈 (circle): one room, one circle.
// Needs `python -m server.app` running and a full-access shell for Chrome.
// Usage: node scripts/check-circle-relay.mjs [pageRoot]
//   pageRoot defaults to http://127.0.0.1:8781/
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find(existsSync) || 'google-chrome';
const ROOT = (process.argv[2] || 'http://127.0.0.1:8781/').replace(/\/+$/, '') + '/';
const PORT = 9341;
const profile = mkdtempSync(join(tmpdir(), 'cdp-circle-'));
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = [];

async function waitJson(url, tries = 60, init = undefined) {
  for (let i = 0; i < tries; i++) {
    try {
      const response = await fetch(url, init);
      if (response.ok) return await response.json();
    } catch {}
    await sleep(300);
  }
  throw new Error('devtools not ready');
}

async function openPage(url) {
  const target = await waitJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, 60, { method: 'PUT' });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params?.exceptionDetails?.exception?.description || message.params?.exceptionDetails?.text);
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
      errors.push((message.params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' '));
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (reply.error) throw new Error(JSON.stringify(reply.error));
    if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.text);
    return reply.result?.result?.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  const until = async (expression, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        const value = await evaluate(expression);
        if (value) return value;
      } catch {}
      await sleep(200);
    }
    throw new Error(`timeout waiting for: ${expression}`);
  };
  return { id: target.id, ws, evaluate, until, bringToFront: () => send('Page.bringToFront'), close: () => ws.close() };
}

function assert(condition, message) {
  if (!condition) throw new Error('FAIL: ' + message);
  console.log('ok -', message);
}

// The circle button listens for pointerdown/pointerup (tap vs long press), so a
// plain .click() would never reach it.
const tapCircle = `(() => {
  const button = document.querySelector('#wotageiCircle');
  if (!button) return false;
  button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
  button.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
  return true;
})()`;
const openWotageiMenu = "document.querySelector('#wotageiToggle').click()";

const state = `(() => ({
  inRoom: !!window.__inRoom?.(),
  active: !!(window.__session && window.__session.active),
  owner: window.__session?.initiator || null,
  members: window.__session ? [...window.__session.members] : [],
  npcs: window.__circle ? window.__circle.npcs.length : -1,
  me: window.__myPid,
  stat: document.querySelector('#roomStat')?.textContent || '',
  circleLabel: document.querySelector('#wotageiCircle')?.textContent || '',
  dissolveVisible: !!document.querySelector('#wotageiDissolve') && !document.querySelector('#wotageiDissolve').hidden,
  npcsPosed: window.__circle ? window.__circle.npcs.every(npc => !!npc.rig.circlePose || !!npc.rig.circleActor) : false,
}))()`;

try {
  const host = await openPage(ROOT);
  await host.until('!!window.mygoWotagei');
  await host.until("!!document.querySelector('#roomMake')");
  await host.until('window.__mygoBackend === true');
  await host.evaluate("document.querySelector('#roomMake').click()");
  await host.until('!!window.__inRoom?.()');
  const invite = await host.evaluate("document.querySelector('#roomUrl').value");
  assert(/[?&]room=[a-z0-9]{4,12}/.test(invite), `host created a room (${invite})`);

  const guest = await openPage(invite);
  await guest.until('!!window.mygoWotagei');
  await guest.until("!document.querySelector('#roomJoin').hidden");
  await guest.evaluate("document.querySelector('#roomEnter').click()");
  await guest.until('!!window.__inRoom?.()');
  await host.until("document.querySelector('#roomStat')?.textContent.includes('2')");
  assert(true, 'guest joined the same room');

  // Both open a circle at the same moment: the relay must keep exactly one.
  await host.until("!!document.querySelector('#wotageiCircle')");
  await Promise.all([
    host.evaluate(`${openWotageiMenu}; ${tapCircle}`),
    guest.evaluate(`${openWotageiMenu}; ${tapCircle}`),
  ]);
  await sleep(1500);
  const hostAfterOpen = await host.evaluate(state);
  const guestAfterOpen = await guest.evaluate(state);
  console.log('host after open:', hostAfterOpen);
  console.log('guest after open:', guestAfterOpen);
  assert(hostAfterOpen.active && guestAfterOpen.active, 'both clients see an open circle');
  assert(hostAfterOpen.owner && hostAfterOpen.owner === guestAfterOpen.owner, 'one owner won the race');
  const winner = hostAfterOpen.owner === hostAfterOpen.me ? host : guest;
  const loser = winner === host ? guest : host;

  // The winner adds NPCs; both clients must render them.
  await winner.evaluate(tapCircle);
  await sleep(900);
  await winner.evaluate(tapCircle);
  await sleep(900);
  const withNpcs = await winner.evaluate(state);
  const guestNpcs = await loser.evaluate(state);
  console.log('npcs:', withNpcs.npcs, guestNpcs.npcs, 'labels:', withNpcs.circleLabel, guestNpcs.circleLabel);
  assert(withNpcs.npcs >= 2, 'owner added two NPCs');
  assert(guestNpcs.npcs === withNpcs.npcs, 'guest renders the same NPC count');

  // The other player joins the ring.
  await loser.until("document.querySelector('#wotageiCircle').textContent.includes('加入')");
  await loser.evaluate(tapCircle);
  await sleep(1200);
  const hostJoined = await host.evaluate(state);
  const guestJoined = await guest.evaluate(state);
  console.log('members:', hostJoined.members, guestJoined.members);
  assert(hostJoined.members.length === 2 && guestJoined.members.length === 2, 'both clients agree on circle members');
  assert(hostJoined.members.includes(hostJoined.me) && guestJoined.members.includes(guestJoined.me), 'both players are on the ring');

  // A joined guest can leave by pressing the same button they used to join.
  await loser.evaluate(tapCircle);
  await Promise.all([winner, loser].map(page =>
    page.until('window.__session.active && window.__session.members.size === 1 && window.__inRoom()')
  ));
  const afterGuestExit = await loser.evaluate(state);
  assert(!afterGuestExit.members.includes(afterGuestExit.me), 'guest left the circle and stayed in the room');
  await loser.evaluate(tapCircle);
  await Promise.all([winner, loser].map(page => page.until('window.__session.members.size === 2')));

  // The owner starts a technique; NPCs follow on the other client. A headless
  // background tab pauses requestAnimationFrame, so bring it to the front.
  await winner.evaluate(`document.querySelector('[data-technique="raisnake"]').click()`);
  await loser.bringToFront();
  await sleep(1400);
  assert((await loser.evaluate(state)).npcsPosed, 'guest NPCs follow the owner technique');

  // Only the owner may dissolve.
  assert(withNpcs.dissolveVisible, 'dissolve button is visible for the owner');
  await winner.evaluate("document.querySelector('#wotageiDissolve').click()");
  await sleep(1200);
  const hostClosed = await host.evaluate(state);
  const guestClosed = await guest.evaluate(state);
  assert(!hostClosed.active && !guestClosed.active, 'dissolve closed the circle on both clients');
  assert(hostClosed.npcs === 0 && guestClosed.npcs === 0, 'NPCs removed after dissolve');

  await host.close();
  await guest.close();
  const relevant = errors.filter(text => text && !/favicon/i.test(text));
  console.log('page errors:', relevant);
  assert(relevant.length === 0, 'no page errors during the circle session');
} finally {
  chrome.kill();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(0);
