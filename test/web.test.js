import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startWebServer } from '../src/web.js';

const tempDirs = [];
const activeServers = [];

function makeTempDir(prefix = 'commitx-web-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    await new Promise((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startTempServer(projectDir) {
  const started = await startWebServer({ projectDir, port: 0 });
  activeServers.push(started.server);
  return started;
}

describe('CommitX Optional Local Web Vault', () => {
  it('serves whitelisted frontend assets and blocks static path traversal', async () => {
    const dir = makeTempDir();
    const { url } = await startTempServer(dir);

    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type'), /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /COMMITX/);

    const cssRes = await fetch(`${url}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type'), /text\/css/);

    const jsRes = await fetch(`${url}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type'), /application\/javascript/);

    // Traversal & non-whitelisted files are blocked
    const evil1 = await fetch(`${url}/../package.json`);
    assert.equal(evil1.status, 404);
    const evil2 = await fetch(`${url}/%2e%2e/cli.js`);
    assert.equal(evil2.status, 404);
  });

  it('drives init, push, inspect, verify, and two-pass restore via the same CommitXEngine', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>v1</h1>');
    const { url } = await startTempServer(dir);

    // 1. Uninitialized state
    const state0 = await (await fetch(`${url}/api/state`)).json();
    assert.equal(state0.initialized, false);
    assert.equal(state0.projectRun.type, 'html');

    // 2. Init local store
    const initRes = await (
      await fetch(`${url}/api/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storageType: 'local' }),
      })
    ).json();
    assert.equal(initRes.ok, true);
    assert.equal(initRes.created, true);
    assert.equal(initRes.state.initialized, true);
    assert.equal(initRes.state.status.diff.added.includes('index.html'), true);

    // 3. Push verified snapshot
    const pushRes = await (
      await fetch(`${url}/api/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(pushRes.ok, true);
    assert.equal(pushRes.created, true);
    const snap1Id = pushRes.snapshot.id;

    // 4. Modify working file & inspect snapshot diff
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>v2-modified</h1>');
    const inspectRes = await (await fetch(`${url}/api/snapshot/${snap1Id}`)).json();
    assert.equal(inspectRes.ok, true);
    assert.deepEqual(inspectRes.diffVsWorking.modified, ['index.html']);

    // 5. Verify SHA-256 integrity
    const verifyRes = await (
      await fetch(`${url}/api/verify/${snap1Id}`, { method: 'POST' })
    ).json();
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.verifiedFiles, 1);

    // 6. Two-pass restore reverts file to v1
    const restoreRes = await (
      await fetch(`${url}/api/restore/${snap1Id}`, { method: 'POST' })
    ).json();
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restoredCount, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), '<h1>v1</h1>');
  });

  it('refuses corrupted objects, malformed IDs, and bad JSON cleanly with proper HTTP codes', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'data.txt'), 'original');
    const { url } = await startTempServer(dir);

    await fetch(`${url}/api/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ storageType: 'local' }),
    });
    const pushData = await (
      await fetch(`${url}/api/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'baseline' }),
      })
    ).json();
    const snapId = pushData.snapshot.id;

    // Malformed JSON body -> HTTP 400
    const badJson = await fetch(`${url}/api/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badJson.status, 400);

    // Malformed snapshot ID -> HTTP 400
    const badId = await fetch(`${url}/api/snapshot/not-valid-hex`);
    assert.equal(badId.status, 400);

    // Corrupt object on disk -> verify & restore refuse with HTTP 422 and touch nothing!
    fs.writeFileSync(path.join(dir, 'data.txt'), 'live edit');
    const hash = pushData.snapshot.files['data.txt'];
    fs.writeFileSync(
      path.join(dir, '.commitx', 'objects', hash.slice(0, 2), hash.slice(2)),
      'TAMPERED'
    );

    const verifyCorrupt = await fetch(`${url}/api/verify/${snapId}`, { method: 'POST' });
    assert.equal(verifyCorrupt.status, 422);
    const verifyBody = await verifyCorrupt.json();
    assert.equal(verifyBody.code, 'CORRUPTED_OBJECT');

    const restoreCorrupt = await fetch(`${url}/api/restore/${snapId}`, { method: 'POST' });
    assert.equal(restoreCorrupt.status, 422);
    assert.equal(fs.readFileSync(path.join(dir, 'data.txt'), 'utf8'), 'live edit');
  });
});
