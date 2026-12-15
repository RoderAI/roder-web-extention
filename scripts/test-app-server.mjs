import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import http from 'node:http';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
if (!process.argv[2]) throw Error('Pass the absolute path to roder-flash');
const dir = resolve('dist'),
  temp = mkdtempSync('/tmp/rd-chrome-');
const server = http.createServer((_, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(
    "<title>Fixture</title><h1>Ready</h1><button onclick=\"document.querySelector('h1').textContent='Done'\">Apply</button>",
  );
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const token = randomBytes(24).toString('hex'),
  endpoint = 'ws://127.0.0.1:' + (40000 + Math.floor(Math.random() * 10000));
const app = spawn(
  process.argv[2],
  ['app-server', '--remote', '--listen', endpoint, '--auth-token', 'env:TEST_TOKEN'],
  {
    env: {
      PATH: process.env.PATH,
      HOME: temp,
      RODER_CONFIG_DIR: temp,
      RODER_DATA_DIR: temp,
      TEST_TOKEN: token,
    },
    cwd: temp,
  },
);
let output = '';
app.stderr.on('data', (chunk) => (output += chunk));
const browser = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: ['--disable-extensions-except=' + dir, '--load-extension=' + dir],
});
try {
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  const ext = new URL(worker.url()).host;
  const page = browser.pages()[0];
  for (let i = 0; i < 160 && app.exitCode === null && !output.includes(endpoint); i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  if (app.exitCode !== null) throw Error(output.split('\n')[0]);
  const panel = await browser.newPage();
  await panel.goto('chrome-extension://' + ext + '/sidepanel.html');
  await page.goto(
    endpoint.replace('ws:', 'http:') +
      '/pair#roder-pair=' +
      Buffer.from(JSON.stringify({ endpoint, token })).toString('base64url'),
  );
  await panel.locator('.badge.connected').waitFor({ timeout: 8000 });
  console.log('paired');
  await page.goto('http://127.0.0.1:' + port);
  await page.bringToFront();
  const socket = new WebSocket(endpoint, ['roder.remote.v1', 'bearer.' + token]);
  await once(socket, 'open');
  let seq = 0;
  function call(method, params = {}) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('timeout ' + method)), 12000);
      const receive = (raw) => {
        const msg = JSON.parse(raw);
        if (msg.id !== id) return;
        clearTimeout(timeout);
        socket.off('message', receive);
        console.log(method, msg.error ?? 'ok');
        if (msg.error) reject(Error(msg.error.message));
        else resolve(msg.result);
      };
      socket.on('message', receive);
      socket.send(JSON.stringify({ jsonrpc: '2.0', method, id, params }));
    });
  }
  const status = await call('chrome/status');
  assert.ok(status.connected);
  assert.equal(status.mode, 'control');
  await call('thread/list', { limit: 5 });
  const { tabs } = await call('chrome/tabs/list');
  const tabId = tabs.find((t) => t.title === 'Fixture').id;
  const snap = await call('chrome/page/snapshot', { tabId });
  assert.match(snap.preview, /^data:image\/jpeg;base64,/);
  const outline = await call('chrome/page/action', { tabId, action: 'domSnapshot' });
  assert.equal(outline.tree, await page.locator('body').ariaSnapshot());
  const clicked = await call('chrome/page/action', { tabId, action: 'click', role: 'button', name: 'Apply' });
  const waited = await call('chrome/page/action', {
    tabId,
    action: 'waitFor',
    role: 'heading',
    name: 'Done',
  });
  assert.equal(waited.state, 'visible');
  assert.match(clicked.observation.text, /Done/);
  await panel.locator('.browser-activity img').waitFor({ timeout: 3000 });
  console.log('live app-server preview OK');
  const { workspace } = await call('workspace/create', { roots: [{ path: temp }] });
  const { thread } = await call('thread/start', {
    workspaceId: workspace.id,
    rootId: workspace.defaultRootId,
    model: 'mock',
    modelProvider: 'mock',
  });
  await panel.bringToFront();
  await panel.getByLabel('Refresh threads').click();
  await panel.getByLabel('Flash thread').selectOption(thread.id, { timeout: 5000 });
  await panel.getByPlaceholder('Message Roder…').fill('Hello test');
  await panel.getByLabel('Send message').click();
  await panel.locator('.live-message.agent, [role=alert]').first().waitFor({ timeout: 10000 });
  assert.equal(
    await panel.locator('[role=alert]').count(),
    0,
    await panel
      .locator('[role=alert]')
      .first()
      .textContent({ timeout: 200 })
      .catch(() => undefined),
  );
  console.log('side chat delivered');
  const history = await panel.evaluate(
    (threadId) => chrome.runtime.sendMessage({ type: 'readThread', threadId }),
    thread.id,
  );
  assert.ok(history.data.some((m) => m.text === 'Hello test'));
  await panel.getByLabel('New thread').click();
  await panel.getByLabel('Workspace for new thread').selectOption(workspace.id, { timeout: 4000 });
  await panel.waitForFunction(
    (id) =>
      document.querySelector('[aria-label="Flash thread"]').value !== id ||
      document.querySelector('[role=alert]'),
    thread.id,
    { timeout: 5000 },
  );
  assert.equal(
    await panel.locator('[role=alert]').count(),
    0,
    await panel
      .locator('[role=alert]')
      .first()
      .textContent({ timeout: 200 })
      .catch(() => undefined),
  );
  console.log('thread history and creation passed');
  socket.close();
} finally {
  app.kill();
  await browser.close();
  server.close();
  rmSync(temp, { recursive: true, force: true });
}
