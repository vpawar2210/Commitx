import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import http from 'node:http';
import { initProject, loadProject } from '../src/storage.js';
import { startWebServer, startDemoWebServer, computeUnifiedDiff } from '../src/web.js';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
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

async function startIsolatedServer(projectDir, extra = {}) {
  const authDir = makeTempDir('commitx-auth-dir-');
  const authFilePath = path.join(authDir, 'web-auth.json');
  const started = await startWebServer({
    projectDir,
    port: 0,
    authFilePath,
    includeRegistry: false,
    ...extra,
  });
  activeServers.push(started.server);
  return { ...started, authFilePath };
}

function extractCookiePair(setCookieHeader) {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header');
  return setCookieHeader.split(';')[0];
}

describe('CommitX Offline Read-Only GitHub-Style Web Vault', () => {
  it('binds strictly to 127.0.0.1, serves local assets with strict CSP, and blocks path traversal', async () => {
    const dir = makeTempDir();
    const { url, host } = await startIsolatedServer(dir);

    assert.equal(host, '127.0.0.1');
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const htmlRes = await fetch(`${url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type'), /text\/html/);
    assert.match(htmlRes.headers.get('content-security-policy'), /default-src 'self'/);
    const html = await htmlRes.text();
    assert.match(html, /COMMITX/);
    assert.match(html, /name="viewport"/);

    const cssRes = await fetch(`${url}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type'), /text\/css/);
    const css = await cssRes.text();
    assert.match(css, /@media\s*\(max-width:/);

    const jsRes = await fetch(`${url}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type'), /application\/javascript/);

    // Static traversal & non-whitelisted files are blocked
    assert.equal((await fetch(`${url}/../package.json`)).status, 404);
    assert.equal((await fetch(`${url}/%2e%2e/cli.js`)).status, 404);
  });

  it('bundles all web assets locally with zero external URLs, CDNs, or Google Fonts', () => {
    for (const fileName of ['index.html', 'styles.css', 'app.js']) {
      const content = fs.readFileSync(path.join(WEB_DIR, fileName), 'utf8');
      assert.equal(
        /https?:\/\//i.test(content),
        false,
        `Found external URL in web/${fileName}`
      );
      assert.equal(/fonts\.googleapis|cdn\.|unpkg|jsdelivr/i.test(content), false);
    }
  });

  it('enforces scrypt login, HttpOnly SameSite=Strict session cookies, logout, and read-only API', async () => {
    const dir = makeTempDir();
    initProject(dir, { storageType: 'local', maxSizeMb: 25, register: false });
    const { url, authFilePath } = await startIsolatedServer(dir);

    // Before setup: status reports not configured, /api/repos returns 401
    const status0 = await (await fetch(`${url}/api/auth/status`)).json();
    assert.equal(status0.configured, false);
    assert.equal(status0.authenticated, false);
    assert.equal((await fetch(`${url}/api/repos`)).status, 401);

    // Setup creates scrypt account & sets HttpOnly SameSite=Strict cookie
    const setupRes = await fetch(`${url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'vjdev', password: 'vault-password-123' }),
    });
    assert.equal(setupRes.status, 201);
    const setCookie = setupRes.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = extractCookiePair(setCookie);

    // Stored credentials file uses scrypt and never stores plaintext password
    const storedAuth = JSON.parse(fs.readFileSync(authFilePath, 'utf8'));
    assert.equal(storedAuth.algorithm, 'scrypt');
    assert.equal(JSON.stringify(storedAuth).includes('vault-password-123'), false);

    // Second setup attempt is rejected with 409
    const dupSetup = await fetch(`${url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'other', password: 'other-password' }),
    });
    assert.equal(dupSetup.status, 409);

    // Authenticated GET /api/repos succeeds
    const reposRes = await fetch(`${url}/api/repos`, { headers: { Cookie: cookie } });
    assert.equal(reposRes.status, 200);
    const reposBody = await reposRes.json();
    assert.equal(reposBody.repos.length, 1);
    assert.equal(reposBody.repos[0].maxSizeMb, 25);

    // Read-only enforcement: POST /api/repos is refused with 405 READ_ONLY
    const writeAttempt = await fetch(`${url}/api/repos`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(writeAttempt.status, 405);

    // Logout clears cookie and revokes session immediately
    const logoutRes = await fetch(`${url}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await fetch(`${url}/api/repos`, { headers: { Cookie: cookie } })).status, 401);

    // Wrong password rejected with 401; correct password logs back in
    const badLogin = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'vjdev', password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'vjdev', password: 'vault-password-123' }),
    });
    assert.equal(goodLogin.status, 200);
    const newCookie = extractCookiePair(goodLogin.headers.get('set-cookie'));
    assert.equal((await fetch(`${url}/api/repos`, { headers: { Cookie: newCookie } })).status, 200);
  });

  it('serves GitHub-style repo list, file tree, verified file viewer, commit history, and line diffs', async () => {
    const dir = makeTempDir('commitx-gh-');
    initProject(dir, { storageType: 'local', register: false });

    // Commit 1
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'const v = 1;\nconsole.log(v);\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n');
    const loaded1 = loadProject(dir);
    const c1 = loaded1.engine.commit(loaded1.workspace.scan(), { message: 'Initial commit' }).snapshot;

    // Commit 2: modify src/app.js, add binary file, remove README.md
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'const v = 2;\nconsole.log(v);\nconsole.log("done");\n');
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    fs.rmSync(path.join(dir, 'README.md'));
    const loaded2 = loadProject(dir);
    const c2 = loaded2.engine.commit(loaded2.workspace.scan()).snapshot;

    const { url } = await startIsolatedServer(dir);
    const setupRes = await fetch(`${url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tester', password: 'secret-password' }),
    });
    const cookie = extractCookiePair(setupRes.headers.get('set-cookie'));
    const headers = { Cookie: cookie };

    // 1. Repositories list
    const { repos } = await (await fetch(`${url}/api/repos`, { headers })).json();
    assert.equal(repos.length, 1);
    const repoId = repos[0].id;
    assert.equal(repos[0].commitCount, 2);

    // 2. File browser at root and inside src/
    const rootTree = await (await fetch(`${url}/api/repos/${repoId}`, { headers })).json();
    assert.equal(rootTree.tree.entries.some((e) => e.type === 'dir' && e.name === 'src'), true);
    assert.equal(rootTree.tree.entries.some((e) => e.type === 'file' && e.name === 'bin.dat'), true);

    const srcTree = await (await fetch(`${url}/api/repos/${repoId}?dir=src`, { headers })).json();
    assert.equal(srcTree.tree.entries.length, 1);
    assert.equal(srcTree.tree.entries[0].path, 'src/app.js');

    // Browse historical commit c1 -> README.md exists there!
    const oldTree = await (await fetch(`${url}/api/repos/${repoId}?ref=${c1.id}`, { headers })).json();
    assert.equal(oldTree.tree.entries.some((e) => e.name === 'README.md'), true);

    // 3. Verified text & binary file viewer + hostile path rejection
    const textFile = await (
      await fetch(`${url}/api/repos/${repoId}/file?path=src/app.js`, { headers })
    ).json();
    assert.equal(textFile.verified, true);
    assert.equal(textFile.binary, false);
    assert.match(textFile.content, /const v = 2;/);

    const binFile = await (
      await fetch(`${url}/api/repos/${repoId}/file?path=bin.dat`, { headers })
    ).json();
    assert.equal(binFile.binary, true);
    assert.equal(binFile.content, null);

    const evilPath = await fetch(`${url}/api/repos/${repoId}/file?path=../secret`, { headers });
    assert.equal(evilPath.status, 400);

    // 4. Commit history
    const { commits } = await (await fetch(`${url}/api/repos/${repoId}/commits`, { headers })).json();
    assert.deepEqual(
      commits.map((c) => c.id),
      [c2.id, c1.id]
    );
    assert.deepEqual(commits[0].stats, { added: 1, modified: 1, removed: 1 });

    // 5. Commit detail & unified line-by-line diff
    const commitDetail = await (
      await fetch(`${url}/api/repos/${repoId}/commits/${c2.id}`, { headers })
    ).json();
    assert.equal(commitDetail.stats.filesChanged, 3);
    assert.equal(commitDetail.stats.insertions >= 2, true);
    assert.equal(commitDetail.stats.deletions >= 2, true);

    const appDiff = commitDetail.files.find((f) => f.path === 'src/app.js');
    assert.equal(appDiff.status, 'modified');
    assert.equal(appDiff.hunks.length >= 1, true);
    assert.equal(
      appDiff.hunks[0].lines.some((l) => l.type === 'del' && l.text === 'const v = 1;'),
      true
    );
    assert.equal(
      appDiff.hunks[0].lines.some((l) => l.type === 'add' && l.text === 'const v = 2;'),
      true
    );

    // 6. Corrupt object on disk -> read-only web viewer refuses with 422 CORRUPTED_OBJECT!
    const appHash = c2.files['src/app.js'];
    fs.writeFileSync(
      path.join(dir, '.commitx', 'objects', appHash.slice(0, 2), appHash.slice(2)),
      'CORRUPTED OBJECT BYTES'
    );
    const corruptFileRes = await fetch(`${url}/api/repos/${repoId}/file?path=src/app.js`, { headers });
    assert.equal(corruptFileRes.status, 422);
    assert.equal((await corruptFileRes.json()).code, 'CORRUPTED_OBJECT');

    const corruptDiffRes = await fetch(`${url}/api/repos/${repoId}/commits/${c2.id}`, { headers });
    assert.equal(corruptDiffRes.status, 422);
  });

  it('computes accurate unified line diffs with insertions, deletions, and context', () => {
    const diff = computeUnifiedDiff('a\nb\nc\n', 'a\nb-edited\nc\nd\n');
    assert.equal(diff.insertions, 2);
    assert.equal(diff.deletions, 1);
    assert.equal(diff.hunks.length, 1);
    assert.equal(diff.hunks[0].lines.some((l) => l.type === 'del' && l.text === 'b'), true);
    assert.equal(diff.hunks[0].lines.some((l) => l.type === 'add' && l.text === 'b-edited'), true);
    assert.equal(diff.hunks[0].lines.some((l) => l.type === 'add' && l.text === 'd'), true);
  });

  it('serves a styled offline HTML 404 page on made-up URLs and rejects ../../ API paths', async () => {
    const dir = makeTempDir();
    const { url } = await startIsolatedServer(dir);

    const notFound = await fetch(`${url}/this-page-does-not-exist`);
    assert.equal(notFound.status, 404);
    assert.match(notFound.headers.get('content-type'), /text\/html/);
    assert.match(notFound.headers.get('content-security-policy'), /default-src 'self'/);
    const html = await notFound.text();
    assert.match(html, /404/);

    // Index page sends no-store so browser Back button after logout cannot serve cached pages
    const rootRes = await fetch(`${url}/`);
    assert.match(rootRes.headers.get('cache-control'), /no-store/);

    // Hostile ../../ path on /api/file is rejected
    const badApi = await fetch(`${url}/api/file?path=../../package.json`);
    assert.equal(badApi.status >= 400 && badApi.status < 500, true);
  });

  it('locks login with HTTP 429 and Retry-After after 10 rapid wrong passwords', async () => {
    const dir = makeTempDir();
    const { url } = await startIsolatedServer(dir);

    await fetch(`${url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'good-password' }),
    });

    const statuses = [];
    let lastRetryAfter = null;
    for (let i = 0; i < 10; i += 1) {
      const res = await fetch(`${url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: `wrong-${i}` }),
      });
      statuses.push(res.status);
      if (res.status === 429) {
        lastRetryAfter = res.headers.get('retry-after');
      }
    }

    assert.equal(statuses.includes(401), true);
    assert.equal(statuses.includes(429), true);
    assert.ok(Number(lastRetryAfter) > 0);
  });

  it('handles an empty repository cleanly and loads 100+ snapshots fast', async () => {
    const emptyDir = makeTempDir('commitx-empty-web-');
    initProject(emptyDir, { storageType: 'local', register: false });

    const heavyDir = makeTempDir('commitx-100-web-');
    initProject(heavyDir, { storageType: 'local', register: false });

    for (let i = 1; i <= 105; i += 1) {
      fs.writeFileSync(path.join(heavyDir, 'counter.txt'), `iteration ${i}\n`);
      const loaded = loadProject(heavyDir);
      loaded.engine.commit(loaded.workspace.scan(), { message: `Commit #${i}` });
    }

    const { url } = await startIsolatedServer(emptyDir, { repoDirs: [emptyDir, heavyDir] });
    const setupRes = await fetch(`${url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bench', password: 'bench-password' }),
    });
    const cookie = extractCookiePair(setupRes.headers.get('set-cookie'));
    const headers = { Cookie: cookie };

    const t0 = Date.now();
    const { repos } = await (await fetch(`${url}/api/repos`, { headers })).json();
    assert.equal(repos.length, 2);

    const emptyRepo = repos.find((r) => r.commitCount === 0);
    const heavyRepo = repos.find((r) => r.commitCount === 105);
    assert.ok(emptyRepo);
    assert.ok(heavyRepo);

    const emptyDetail = await (await fetch(`${url}/api/repos/${emptyRepo.id}`, { headers })).json();
    assert.equal(emptyDetail.activeCommit, null);
    assert.deepEqual(emptyDetail.tree.entries, []);

    const heavyCommits = await (
      await fetch(`${url}/api/repos/${heavyRepo.id}/commits`, { headers })
    ).json();
    assert.equal(heavyCommits.commits.length, 105);
    assert.equal(heavyCommits.commits[0].message, 'Commit #105');

    const elapsedMs = Date.now() - t0;
    assert.equal(elapsedMs < 25000, true, `Expected 105-commit web load < 25000ms, took ${elapsedMs}ms`);
  });

  it('matches CLI history and diff output identically against web API commits and commit diffs', async () => {
    const dir = makeTempDir('commitx-parity-');
    const homeDir = makeTempDir('commitx-parity-home-');
    const env = { ...process.env, COMMITX_HOME: homeDir, NO_COLOR: '1' };

    initProject(dir, { storageType: 'local', register: false });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'line 1\n');
    fs.writeFileSync(path.join(dir, 'old.txt'), 'remove me\n');
    const c1 = loadProject(dir).engine.commit(loadProject(dir).workspace.scan(), {
      message: 'First commit',
    }).snapshot;

    fs.writeFileSync(path.join(dir, 'a.txt'), 'line 1\nline 2\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'added file\n');
    fs.rmSync(path.join(dir, 'old.txt'));
    const c2 = loadProject(dir).engine.commit(loadProject(dir).workspace.scan(), {
      message: 'Second commit',
    }).snapshot;

    // CLI history & diff
    const cliHist = spawnSync(process.execPath, [CLI_PATH, 'history'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    const cliDiff = spawnSync(process.execPath, [CLI_PATH, 'diff', c1.id, c2.id], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(cliHist.status, 0);
    assert.equal(cliDiff.status, 0);

    // Web API commits & commit diff
    const { url } = await startIsolatedServer(dir);
    const setupRes = await fetch(`${url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'parity', password: 'parity-password' }),
    });
    const cookie = extractCookiePair(setupRes.headers.get('set-cookie'));
    const headers = { Cookie: cookie };

    const { repos } = await (await fetch(`${url}/api/repos`, { headers })).json();
    const repoId = repos[0].id;
    const { commits } = await (await fetch(`${url}/api/repos/${repoId}/commits`, { headers })).json();
    const detail = await (
      await fetch(`${url}/api/repos/${repoId}/commits/${c2.id}`, { headers })
    ).json();

    // Verify commit order, IDs, and messages match CLI history
    assert.deepEqual(
      commits.map((c) => c.shortId),
      [c2.id.slice(0, 7), c1.id.slice(0, 7)]
    );
    assert.ok(cliHist.stdout.indexOf(c2.id.slice(0, 7)) < cliHist.stdout.indexOf(c1.id.slice(0, 7)));
    assert.match(cliHist.stdout, /Second commit/);
    assert.match(cliHist.stdout, /First commit/);

    // Verify changed files match CLI diff
    const webChanged = detail.files.map((f) => `${f.status}:${f.path}`).sort();
    assert.deepEqual(webChanged, ['added:b.txt', 'modified:a.txt', 'removed:old.txt']);
    assert.match(cliDiff.stdout, /\+\s+b\.txt\s+added/);
    assert.match(cliDiff.stdout, /~\s+a\.txt\s+modified/);
    assert.match(cliDiff.stdout, /-\s+old\.txt\s+removed/);
  });

  it('closes active connections and releases port immediately when stopped', async () => {
    const dir = makeTempDir();
    const started = await startWebServer({
      projectDir: dir,
      port: 0,
      authFilePath: path.join(makeTempDir(), 'web-auth.json'),
      includeRegistry: false,
    });

    const res = await fetch(`${started.url}/api/auth/status`);
    assert.equal(res.status, 200);

    started.server.closeAllConnections();
    await new Promise((resolve) => started.server.close(() => resolve()));

    // Immediately re-binding to the exact same port succeeds
    const restarted = await startWebServer({
      projectDir: dir,
      port: started.port,
      authFilePath: path.join(makeTempDir(), 'web-auth.json'),
      includeRegistry: false,
    });
    activeServers.push(restarted.server);
    assert.equal(restarted.port, started.port);
  });

  it('demo mode creates 2 sample repos (one with 3+ commits), generates fresh random passwords, and serves on 127.0.0.1', async () => {
    const demo1 = await startDemoWebServer({ port: 0 });
    const demo2 = await startDemoWebServer({ port: 0 });

    try {
      assert.equal(demo1.host, '127.0.0.1');
      assert.match(demo1.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(typeof demo1.username, 'string');
      assert.ok(demo1.username.length >= 2);
      assert.equal(typeof demo1.password, 'string');
      assert.ok(demo1.password.length >= 10);
      assert.notEqual(demo1.password, demo2.password);
      assert.equal(fs.existsSync(demo1.demoRoot), true);

      // Sign in with generated demo credentials
      const loginRes = await fetch(`${demo1.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: demo1.username, password: demo1.password }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie');
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      const cookie = extractCookiePair(setCookie);

      const { repos } = await (
        await fetch(`${demo1.url}/api/repos`, { headers: { Cookie: cookie } })
      ).json();
      assert.equal(repos.length, 2);
      assert.equal(
        repos.some((r) => r.commitCount >= 3),
        true,
        'Expected at least one demo repo with 3 or more commits'
      );
    } finally {
      demo1.server.closeAllConnections();
      await new Promise((resolve) => demo1.server.close(() => resolve()));
      demo2.server.closeAllConnections();
      await new Promise((resolve) => demo2.server.close(() => resolve()));
    }

    // Temp directories are cleaned up automatically on close
    assert.equal(fs.existsSync(demo1.demoRoot), false);
    assert.equal(fs.existsSync(demo2.demoRoot), false);
  });

  it('demo mode uses isolated temp data and never reads or modifies ~/.commitx/web-auth.json or real stores', async () => {
    const fakeHome = makeTempDir('commitx-real-home-');
    const realRepo = makeTempDir('commitx-real-repo-');
    const prevHome = process.env.COMMITX_HOME;
    process.env.COMMITX_HOME = fakeHome;

    try {
      // Seed a real repo and a real web-auth.json inside COMMITX_HOME
      initProject(realRepo, { storageType: 'local', maxSizeMb: 50, register: true });
      fs.writeFileSync(path.join(realRepo, 'real.txt'), 'real user secret data\n');
      const loaded = loadProject(realRepo);
      loaded.engine.commit(loaded.workspace.scan(), { message: 'real private commit' });

      const realAuthPath = path.join(fakeHome, 'web-auth.json');
      const realAuthContent = JSON.stringify({
        username: 'realuser',
        salt: '00'.repeat(16),
        hash: '11'.repeat(64),
      });
      fs.writeFileSync(realAuthPath, realAuthContent);
      const realReposBefore = fs.readFileSync(path.join(fakeHome, 'repos.json'), 'utf8');

      const demo = await startDemoWebServer({ port: 0 });
      try {
        // Real auth credentials must NOT work on the demo server
        const badLogin = await fetch(`${demo.url}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'realuser', password: demo.password }),
        });
        assert.equal(badLogin.status, 401);

        // Demo login sees ONLY demo repos — never the user's real repo
        const okLogin = await fetch(`${demo.url}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: demo.username, password: demo.password }),
        });
        const cookie = extractCookiePair(okLogin.headers.get('set-cookie'));
        const { repos } = await (
          await fetch(`${demo.url}/api/repos`, { headers: { Cookie: cookie } })
        ).json();
        assert.equal(repos.length, 2);
        assert.equal(
          repos.some((r) => path.resolve(r.projectDir) === path.resolve(realRepo)),
          false
        );
      } finally {
        demo.server.closeAllConnections();
        await new Promise((resolve) => demo.server.close(() => resolve()));
      }

      // Real auth file, real repos registry, and real repo store are completely untouched
      assert.equal(fs.readFileSync(realAuthPath, 'utf8'), realAuthContent);
      assert.equal(fs.readFileSync(path.join(fakeHome, 'repos.json'), 'utf8'), realReposBefore);
      assert.equal(fs.existsSync(demo.demoRoot), false);
    } finally {
      if (prevHome === undefined) {
        delete process.env.COMMITX_HOME;
      } else {
        process.env.COMMITX_HOME = prevHome;
      }
    }
  });

  it('demo mode picks another free 127.0.0.1 port automatically when the requested port is busy', async () => {
    // Occupy an ephemeral port on 127.0.0.1
    const blocker = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('busy');
    });
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busyPort = blocker.address().port;

    let demo = null;
    try {
      demo = await startDemoWebServer({ port: busyPort });
      assert.equal(demo.host, '127.0.0.1');
      assert.notEqual(demo.port, busyPort);

      const statusRes = await fetch(`${demo.url}/api/auth/status`);
      assert.equal(statusRes.status, 200);
    } finally {
      if (demo) {
        demo.server.closeAllConnections();
        await new Promise((resolve) => demo.server.close(() => resolve()));
      }
      await new Promise((resolve) => blocker.close(() => resolve()));
    }
    assert.equal(fs.existsSync(demo.demoRoot), false);
  });

  it('rejects requests with untrusted, missing, or IPv6 Host headers and allows 127.0.0.1 and localhost', async () => {
    const dir = makeTempDir();
    const { port, url } = await startIsolatedServer(dir);

    // Valid Host headers work (including odd-case localhost)
    const ok1 = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/auth/status', headers: { Host: `127.0.0.1:${port}` } },
        (res) => resolve(res.statusCode)
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(ok1, 200);

    const ok2 = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/auth/status', headers: { Host: `LOCALHOST:${port}` } },
        (res) => resolve(res.statusCode)
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(ok2, 200);

    // Untrusted, missing, wrong-port, or IPv6 Host headers are rejected with 403 or 421
    for (const badHost of ['evil.example', `evil.example:${port}`, `[::1]:${port}`, `127.0.0.1:9999`, null]) {
      const status = await new Promise((resolve, reject) => {
        const headers = badHost === null ? {} : { Host: badHost };
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/auth/status', headers },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        // Prevent Node's http.request from auto-adding Host when testing missing Host
        if (badHost === null) {
          req.removeHeader('Host');
        }
        req.on('error', reject);
        req.end();
      });
      const allowedStatuses = badHost === null ? [400, 403, 421] : [403, 421];
      assert.equal(
        allowedStatuses.includes(status),
        true,
        `Expected ${allowedStatuses.join('/')} for Host=${String(badHost)}, got ${status}`
      );
    }

    // Normal fetch still works
    assert.equal((await fetch(`${url}/api/auth/status`)).status, 200);
  });
});
