// End-to-end check of dist/server.mjs on a throwaway data directory:
//   npm run build && node test/smoke.mjs
// Exercises every HTTP route, the shot feed and the tablet<->phone relay.
import { spawn } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import assert from 'assert/strict';
import WebSocket from 'ws';

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(join(tmpdir(), 'decenza-smoke-'));

const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/server.mjs'], {
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, UPLOAD_SIGNING_KEY: 'smoke-key', PUBLIC_API_BASE: BASE },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d; });
server.stderr.on('data', d => { serverLog += d; });

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function http(method, path, { body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (Buffer.isBuffer(body) || typeof body === 'string') init.body = body;
    else { init.body = JSON.stringify(body); init.headers['content-type'] ??= 'application/json'; }
  }
  const res = await fetch(path.startsWith('http') ? path : BASE + path, init);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text, headers: res.headers };
}

/** A WebSocket client that records every JSON message it receives. */
function client(query = '') {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/${query}`);
  const messages = [];
  ws.on('message', data => messages.push(JSON.parse(data.toString())));
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws, messages, opened,
    send: msg => ws.send(JSON.stringify(msg)),
    async waitFor(pred, what) {
      for (let i = 0; i < 100; i++) {
        const found = messages.find(pred);
        if (found) return found;
        await sleep(20);
      }
      throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(messages)}`);
    },
    count: pred => messages.filter(pred).length,
  };
}

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push(['ok', name]);
  } catch (error) {
    checks.push(['FAIL', name, error.message]);
  }
}

try {
  for (let i = 0; i < 100; i++) {
    try { if ((await http('GET', '/healthz')).status === 200) break; } catch { /* not up yet */ }
    await sleep(50);
  }

  await check('preflight and unknown route', async () => {
    const pre = await http('OPTIONS', '/v1/shots');
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
    assert.equal((await http('GET', '/v1/nope')).status, 404);
  });

  const feed = client();
  await feed.opened;

  const shot = { city: 'Copenhagen', country_code: 'DK', profile: 'Default', software_name: 'Decenza',
    software_version: '1.0', machine_model: 'DE1', idempotency_key: 'smoke-1' };
  let eventId;
  await check('ingest, idempotency and shot broadcast', async () => {
    const first = await http('POST', '/v1/shots', { body: shot });
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.ok, true);
    eventId = first.json.event_id;
    const again = await http('POST', '/v1/shots', { body: shot });
    assert.equal(again.json.event_id, eventId);
    const broadcast = await feed.waitFor(m => m.type === 'shot', 'shot broadcast');
    assert.equal(broadcast.city, first.json.resolved ? broadcast.city : shot.city);
  });

  await check('stats and recent shots', async () => {
    const stats = await http('GET', '/v1/stats');
    assert.equal(stats.status, 200, stats.text);
    assert.equal(stats.json.shots_today, 1);
    const recent = await http('GET', '/v1/shots/recent?limit=5');
    assert.equal(recent.status, 200, recent.text);
    assert.equal(JSON.stringify(recent.json).includes('Copenhagen'), true);
  });

  await check('rejects invalid shot', async () => {
    assert.equal((await http('POST', '/v1/shots', { body: '{not json', headers: { 'content-type': 'application/json' } })).status, 400);
  });

  const device = { 'x-device-id': 'smoke-device' };
  let entryId;
  await check('library create (multipart with thumbnail), list, get, download, flag', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
    const boundary = 'smokeboundary';
    const entry = JSON.stringify({ version: 1, type: 'theme', tags: ['smoke'], appVersion: '1.0', data: { colour: 'red' } });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="entry"\r\n\r\n${entry}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="thumbnail_full"; filename="t.png"\r\nContent-Type: image/png\r\n\r\n`),
      png,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const created = await http('POST', '/v1/library/entries', {
      body, headers: { ...device, 'content-type': `multipart/form-data; boundary=${boundary}` } });
    assert.equal(created.status, 201, created.text);
    entryId = created.json.id;
    assert.match(created.json.thumbnailFullUrl, new RegExp(`${entryId}_full\\.png$`));
    assert.deepEqual(readFileSync(join(dataDir, 'public', 'library', 'thumbnails', `${entryId}_full.png`)), png);

    const dup = await http('POST', '/v1/library/entries', {
      body, headers: { ...device, 'content-type': `multipart/form-data; boundary=${boundary}` } });
    assert.equal(dup.status, 409, dup.text);

    const list = await http('GET', '/v1/library/entries?type=theme');
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.entries.some(e => e.id === entryId), true);
    const got = await http('GET', `/v1/library/entries/${entryId}`);
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(got.json.data, { colour: 'red' });
    const dl = await http('POST', `/v1/library/entries/${entryId}/download`);
    assert.equal(dl.status, 200, dl.text);
    assert.equal((await http('POST', '/v1/library/entries/missing/download')).status, 404);
    const flag = await http('POST', `/v1/library/entries/${entryId}/flag`, { body: { reason: 'spam' } });
    assert.equal(flag.status, 200, flag.text);
  });

  await check('library delete: owner only, thumbnails removed, deletion logged', async () => {
    const before = new Date(Date.now() - 1000).toISOString();
    assert.equal((await http('DELETE', `/v1/library/entries/${entryId}`, { headers: { 'x-device-id': 'other' } })).status, 403);
    const del = await http('DELETE', `/v1/library/entries/${entryId}`, { headers: device });
    assert.equal(del.status, 200, del.text);
    await sleep(100);
    assert.equal(existsSync(join(dataDir, 'public', 'library', 'thumbnails', `${entryId}_full.png`)), false);
    const list = await http('GET', `/v1/library/entries?since=${encodeURIComponent(before)}`);
    assert.equal(list.status, 200, list.text);
    assert.deepEqual(list.json.deletedIds, [entryId]);
  });

  await check('translation upload URL, PUT, list, get, bad signature', async () => {
    const signed = await http('GET', '/v1/translations/upload-url?lang=pt-BR');
    assert.equal(signed.status, 200, signed.text);
    const translation = JSON.stringify({ language: 'pt-br', displayName: 'Portuguese', nativeName: 'Português', strings: { a: 'b' } });
    const put = await http('PUT', signed.json.url, { body: translation, headers: { 'content-type': 'application/json' } });
    assert.equal(put.status, 200, put.text);
    const forged = signed.json.url.replace(/sig=[0-9a-f]{4}/, 'sig=0000');
    assert.equal((await http('PUT', forged, { body: translation, headers: { 'content-type': 'application/json' } })).status, 403);
    const langs = await http('GET', '/v1/translations/languages');
    assert.deepEqual(langs.json.languages, [{ code: 'pt-br', name: 'Portuguese', nativeName: 'Português' }]);
    const got = await http('GET', '/v1/translations/languages/pt-BR');
    assert.equal(got.text, translation);
    assert.equal((await http('GET', '/v1/translations/languages/xx')).status, 404);
  });

  await check('relay: presence, command, response, status, device state, disconnect', async () => {
    const tablet = client('?device_id=dev-1&role=device');
    await tablet.opened;
    tablet.send({ action: 'register', device_id: 'dev-1', role: 'device', pairing_token: 'tok' });
    await tablet.waitFor(m => m.type === 'registered', 'tablet registered');
    await tablet.waitFor(m => m.type === 'controllers' && m.count === 0, 'initial count 0');

    tablet.send({ action: 'status_push', state: 'Sleep', phase: 'Sleep', temperature: 20, waterLevelMl: 500,
      isHeating: false, isReady: false, isAwake: false });

    const phone = client('?device_id=dev-1&role=controller');
    await phone.opened;
    await tablet.waitFor(m => m.type === 'controllers' && m.count === 1, 'count 1 after phone connects');
    phone.send({ action: 'register', device_id: 'dev-1', role: 'controller', pairing_token: 'tok' });
    await phone.waitFor(m => m.type === 'registered', 'phone registered');

    const shotsBefore = feed.count(m => m.type === 'shot');
    const shotRes = await http('POST', '/v1/shots', { body: { ...shot, idempotency_key: 'smoke-2' } });
    assert.equal(shotRes.status, 200, shotRes.text);
    await feed.waitFor(() => feed.count(m => m.type === 'shot') > shotsBefore, 'second shot on the map feed');
    assert.equal(tablet.count(m => m.type === 'shot') + phone.count(m => m.type === 'shot'), 0, 'relay clients got a shot');

    phone.send({ action: 'command', device_id: 'dev-1', pairing_token: 'tok', command: 'status' });
    const cmd = await tablet.waitFor(m => m.type === 'relay_command', 'relay_command at tablet');
    assert.equal(cmd.command, 'status');
    await phone.waitFor(m => m.type === 'command_sent', 'command_sent');
    tablet.send({ action: 'command_response', command_id: cmd.command_id, success: true, data: { ok: 1 } });
    await phone.waitFor(m => m.type === 'relay_response' && m.command_id === cmd.command_id, 'relay_response');

    tablet.send({ action: 'status_push', state: 'Idle', phase: 'Ready', temperature: 93, waterLevelMl: 500,
      isHeating: false, isReady: true, isAwake: true });
    await phone.waitFor(m => m.type === 'relay_status' && m.isAwake === true, 'relay_status');

    const state = await http('GET', '/v1/device-state?device_id=dev-1&pairing_token=tok');
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.isAwake, true);
    assert.equal((await http('GET', '/v1/device-state?device_id=dev-1&pairing_token=wrong')).status, 403);

    tablet.send({ action: 'binary_relay', data: 'AAEC' });
    await phone.waitFor(m => m.type === 'binary_relay' && m.data === 'AAEC', 'binary_relay JSON');

    phone.ws.close();
    await tablet.waitFor(m => m.type === 'controllers' && m.count === 0 && tablet.count(x => x.type === 'controllers') >= 4,
      'count 0 after phone leaves');
    tablet.ws.close();
  });

  await check('screensaver export file', async () => {
    const path = join(dataDir, 'public', 'api', 'shots-latest.json');
    for (let i = 0; i < 50 && !existsSync(path); i++) await sleep(50);
    const out = JSON.parse(readFileSync(path, 'utf-8'));
    assert.ok(Array.isArray(out.shots));
  });

  feed.ws.close();
} finally {
  server.kill('SIGTERM');
  await new Promise(r => server.once('exit', r));
  rmSync(dataDir, { recursive: true, force: true });
}

for (const [status, name, detail] of checks) console.log(`${status.padEnd(4)} ${name}${detail ? `\n     ${detail}` : ''}`);
const failed = checks.filter(c => c[0] === 'FAIL').length;
if (failed) {
  console.log(`\n${failed} failed. Server log:\n${serverLog}`);
  process.exit(1);
}
console.log(`\nAll ${checks.length} checks passed.`);
