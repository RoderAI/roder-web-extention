import { compareOutline } from './test-semantics.mjs';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
const dir = resolve('dist');
const server = http.createServer((_, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(
    '<title>Sample</title><main><h1>Local test</h1><input id="field" aria-label="Recipe"><button onclick="document.querySelector(\'h1\').textContent=\'Done\'">Apply</button></main><select id="choice"><option>One</option><option>Two</option></select><input type="file" id="upload"><video></video>',
  );
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const wss = new WebSocketServer({ server });
const browser = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
});
try {
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  const ext = new URL(worker.url()).host;
  const page = browser.pages()[0];
  await page.goto('http://127.0.0.1:' + port);
  const panel = await browser.newPage();
  await panel.setViewportSize({ width: 360, height: 700 });
  await panel.goto('chrome-extension://' + ext + '/sidepanel.html');
  const connected = once(wss, 'connection');
  wss.on('connection', (socket) =>
    socket.on('message', (data) => {
      const frame = JSON.parse(data);
      if (frame.method === 'thread/list')
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: frame.id,
            result: { data: [{ id: 'demo', name: 'Test thread' }] },
          }),
        );
      if (frame.method === 'thread/read')
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { thread: { turns: [] } } }));
      if (frame.method === 'turn/start') {
        assert.equal(frame.params.threadId, 'demo');
        assert.equal(frame.params.input[0].text, 'Inspect this page');
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {} }));
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'item/completed',
            params: {
              threadId: 'demo',
              event: { item: { type: 'agentMessage', text: 'Here is the result' } },
            },
          }),
        );
      }
    }),
  );
  await panel.evaluate(
    (endpoint) =>
      chrome.runtime.sendMessage({ type: 'connect', settings: { endpoint, token: 'local-test' } }),
    'ws://127.0.0.1:' + port,
  );
  const [socket] = await connected;
  await page.bringToFront();
  let seq = 0;
  function call(type, args = {}, ok = true) {
    const id = 'test' + ++seq;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('timeout ' + type)), 6000);
      const receive = (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type !== 'command/result' || msg.id !== id) return;
        clearTimeout(timeout);
        socket.off('message', receive);
        console.log(type, msg.ok, msg.error ?? '', msg.result?.preview?.length);
        if (msg.ok !== ok) reject(Error(msg.error ?? type));
        else resolve(msg.result);
      };
      socket.on('message', receive);
      socket.send(JSON.stringify({ type, id, ...args }));
    });
  }
  const { tabs } = await call('tabs/list');
  const tabId = tabs.find((t) => t.title === 'Sample').id;
  const snap = await call('page/snapshot', { tabId });
  assert.match(snap.preview, /^data:image\/jpeg;base64,/);
  assert.ok(snap.snapshot.controls.length >= 3);
  const tree = await call('page/domSnapshot', { tabId, selector: 'main' });
  assert.equal(tree.tree, await page.locator('main').ariaSnapshot());
  console.log('Matched Playwright', tree.tree);
  await call('page/type', { tabId, role: 'textbox', name: 'Recipe', text: 'Pasta' });
  assert.equal((await call('page/getText', { tabId, selector: '#field' })).text, 'Pasta');
  await call('page/select', { tabId, selector: '#choice', value: 'Two' });
  const clicked = await call('page/click', { tabId, role: 'button', name: 'Apply' });
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<button hidden>Apply</button><button>Duplicate</button><button>Duplicate</button>',
    );
    setTimeout(() => (document.querySelector('h1').textContent = 'Saved'), 250);
  });
  await call('page/waitFor', { tabId, role: 'heading', name: 'Saved' });
  await call('page/waitFor', { tabId, role: 'heading', name: 'Done', state: 'hidden' });
  await call('page/waitFor', { tabId, role: 'heading', name: 'Missing', timeoutMs: 50 }, false);
  await call('page/click', { tabId, role: 'button', name: 'Duplicate' }, false);
  assert.equal((await call('page/getText', { tabId, role: 'button', name: 'Apply' })).text, 'Apply');
  assert.match(clicked.observation.text, /Done/);
  await compareOutline(page, call, tabId);
  await panel.locator('.browser-activity img').waitFor({ timeout: 3000 });
  await panel.getByLabel('Flash thread').selectOption('demo');
  await panel.getByPlaceholder('Message Roder…').fill('Inspect this page');
  await panel.getByLabel('Send message').click();
  await panel.getByText('Here is the result').waitFor({ timeout: 3000 });
  assert.equal(await panel.getByText('Inspect this page', { exact: true }).count(), 1);
  if (process.env.PANEL_SCREENSHOT) await panel.screenshot({ path: process.env.PANEL_SCREENSHOT });
  const { dataUrl } = await call('page/screenshot', {
    tabId,
    region: { x: 0, y: 0, width: 100, height: 80 },
  });
  assert.equal(Buffer.from(dataUrl.split(',')[1], 'base64').readUInt32BE(16), 100);
  await page.evaluate(() => {
    const track = document.querySelector('video').addTextTrack('captions');
    track.mode = 'hidden';
    track.addCue(new VTTCue(12, 14, 'Sample caption'));
  });
  assert.deepEqual((await call('page/captions', { tabId })).cues, ['[12s] Sample caption']);
  await call('history/search', { query: 'Sample' }, false);
  await call('bookmarks/search', { query: 'Sample' }, false);
  await call('page/download', { tabId, url: 'https://example.invalid/file' }, false);
  await panel
    .locator('input[type=file]')
    .setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('Example') });
  await panel.waitForFunction(() => document.querySelector('textarea').value.includes('fileRef '));
  const fileRef = (await panel.locator('textarea').inputValue()).trim().split(' ').at(-1);
  await call('page/upload', { tabId, selector: '#upload', fileRef });
  assert.equal(await page.evaluate(() => document.querySelector('#upload').files[0].text()), 'Example');
  await call('page/upload', { tabId, selector: '#upload', fileRef }, false);
  await call('page/keypress', { tabId, key: 'Tab' });
  await call('page/scroll', { tabId, dy: 50 });
  const refreshed = await call('tab/reload', { tabId });
  assert.match(refreshed.observation.text, /Local test/);
  assert.ok(refreshed.preview);
  await call('page/click', { tabId, ref: snap.snapshot.controls[1].ref }, false);
  const opened = await call('tab/open', { url: 'http://127.0.0.1:' + port });
  assert.ok(opened.preview);
  await call('tab/close', { tabId: opened.tabId });
  await call('tab/activate', { tabId });
  await panel.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'updateSettings', settings: { showPreviews: false } }),
  );
  assert.equal((await call('page/snapshot', { tabId })).preview, undefined);
  await call('session/mode', { mode: 'observe' });
  await call('page/click', { tabId, text: 'Apply' }, false);
  await call('tab/reload', { tabId }, false);
  await panel.bringToFront();
  await call('page/screenshot', { tabId }, false);
} finally {
  await browser.close();
  wss.close();
  server.close();
}
