import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseCommandLine } from '../cli.js';
import { CommitXEngine, CommitXError } from '../src/engine.js';
import { FolderStorage } from '../src/storage.js';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
const tempDirs = [];

function makeTempDir(prefix = 'commitx-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCli(args, options = {}) {
  const commitxHome = options.commitxHome ?? makeTempDir('commitx-home-');
  const env = { ...process.env, COMMITX_HOME: commitxHome, ...(options.env || {}) };
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd,
    input: options.input ?? '',
    encoding: 'utf8',
    env,
    timeout: 15000,
  });
}

function assertNoStackTrace(output) {
  assert.equal(/^\s+at\s+\S+/m.test(output), false, `Unexpected raw stack trace:\n${output}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI command line parser', () => {
  it('parses plain words, quoted arguments, and preserves Windows backslashes', () => {
    assert.deepEqual(parseCommandLine('push "fix login bug"'), ['push', 'fix login bug']);
    assert.deepEqual(parseCommandLine("init drive 'G:\\My Drive\\CommitX'"), [
      'init',
      'drive',
      'G:\\My Drive\\CommitX',
    ]);
    assert.deepEqual(parseCommandLine('init drive G:\\MyDrive\\CommitX'), [
      'init',
      'drive',
      'G:\\MyDrive\\CommitX',
    ]);
    assert.deepEqual(parseCommandLine('push "say \\"hi\\""'), ['push', 'say "hi"']);
  });

  it('rejects unclosed quotes cleanly', () => {
    assert.throws(
      () => parseCommandLine('push "unclosed message'),
      (err) => err instanceof CommitXError && err.code === 'INVALID_COMMAND'
    );
  });
});

describe('CommitX CLI end-to-end & hostile input tests', () => {
  it('fails with non-zero exit code and no stack trace when running push before init', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);');

    for (const cmd of [['push'], ['status'], ['history'], ['diff', 'abcd'], ['restore', 'abcd']]) {
      const res = runCli(cmd, { cwd: dir });
      assert.notEqual(res.status, 0, `Expected non-zero exit for ${cmd.join(' ')}`);
      assert.match(res.stderr, /NOT_INITIALIZED/);
      assertNoStackTrace(res.stderr);
    }
  });

  it('handles empty folder push with a defined message and no crash', () => {
    const dir = makeTempDir();
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);

    const pushRes = runCli(['push'], { cwd: dir });
    assert.equal(pushRes.status, 0);
    assert.match(pushRes.stdout, /Nothing to push|empty/i);

    const histRes = runCli(['history'], { cwd: dir });
    assert.equal(histRes.status, 0);
    assert.match(histRes.stdout, /History is empty/i);
  });

  it('runs complete local lifecycle: init, push, status, diff, history, restore', () => {
    const dir = makeTempDir();
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);

    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("v1");\n');
    fs.writeFileSync(path.join(dir, 'old.txt'), 'remove later\n');

    const push1 = runCli(['push'], { cwd: dir });
    assert.equal(push1.status, 0);
    assert.match(push1.stdout, /01 \/\/ PUSH/);
    assert.match(push1.stdout, /verified 2 files/);
    assert.equal(push1.stdout.includes('\x1b['), false); // piped -> no ANSI codes

    // Extract 7-char snapshot prefix from output
    const match1 = push1.stdout.match(/snapshot\s+([0-9a-f]{7})/);
    assert.ok(match1, `Expected snapshot prefix in:\n${push1.stdout}`);
    const snap1Prefix = match1[1];

    // Second push with no changes -> "Nothing to push"
    const pushNoop = runCli(['push'], { cwd: dir });
    assert.equal(pushNoop.status, 0);
    assert.match(pushNoop.stdout, /Nothing to push/i);

    // Running init a second time warns and preserves snapshots
    const initAgain = runCli(['init', '--local'], { cwd: dir });
    assert.equal(initAgain.status, 0);
    assert.match(initAgain.stdout, /already exists/i);

    // Modify, add, and remove files
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("v2");\n');
    fs.writeFileSync(path.join(dir, 'style.css'), 'body { color: cyan; }\n');
    fs.rmSync(path.join(dir, 'old.txt'));

    const statusRes = runCli(['status'], { cwd: dir });
    assert.equal(statusRes.status, 0);
    assert.match(statusRes.stdout, /\+\s+style\.css\s+added/);
    assert.match(statusRes.stdout, /~\s+app\.js\s+modified/);
    assert.match(statusRes.stdout, /-\s+old\.txt\s+removed/);

    const diffRes = runCli(['diff', snap1Prefix], { cwd: dir });
    assert.equal(diffRes.status, 0);
    assert.match(diffRes.stdout, /style\.css/);
    assert.match(diffRes.stdout, /app\.js/);
    assert.match(diffRes.stdout, /old\.txt/);

    const push2 = runCli(['push', '-m', 'Add styles and update app'], { cwd: dir });
    assert.equal(push2.status, 0);
    assert.match(push2.stdout, /Add styles and update app/);

    const histRes = runCli(['history'], { cwd: dir });
    assert.equal(histRes.status, 0);
    const histLines = histRes.stdout.trim().split('\n');
    const idx2 = histLines.findIndex((l) => l.includes('Add styles and update app'));
    const idx1 = histLines.findIndex((l) => l.includes(snap1Prefix));
    assert.ok(idx2 >= 0 && idx1 > idx2, 'History should list newest snapshot first');

    // Restore first snapshot by short prefix
    const restoreRes = runCli(['restore', snap1Prefix], { cwd: dir });
    assert.equal(restoreRes.status, 0);
    assert.match(restoreRes.stdout, /Restored 2 files/);
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), 'console.log("v1");\n');
    assert.equal(fs.readFileSync(path.join(dir, 'old.txt'), 'utf8'), 'remove later\n');
    assert.equal(fs.existsSync(path.join(dir, 'style.css')), false);
  });

  it('refuses restore on corrupted object or malformed id with exit code 1 and no stack trace', () => {
    const dir = makeTempDir();
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'original');

    const pushRes = runCli(['push'], { cwd: dir });
    const snapPrefix = pushRes.stdout.match(/snapshot\s+([0-9a-f]{7})/)[1];

    // Mutate live working copy
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'live working copy');

    // Hostile/malformed snapshot IDs
    for (const badId of ['../secret', 'not-hex!', 'ab', '0'.repeat(64)]) {
      const badRestore = runCli(['restore', badId], { cwd: dir });
      assert.equal(badRestore.status, 1);
      assertNoStackTrace(badRestore.stderr);
      assert.equal(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8'), 'live working copy');
    }

    // Corrupt the stored object directly on disk
    const objectsRoot = path.join(dir, '.commitx', 'objects');
    const subDir = fs.readdirSync(objectsRoot)[0];
    const objFile = fs.readdirSync(path.join(objectsRoot, subDir))[0];
    fs.writeFileSync(path.join(objectsRoot, subDir, objFile), 'CORRUPTED BYTES');

    const corruptedRestore = runCli(['restore', snapPrefix], { cwd: dir });
    assert.equal(corruptedRestore.status, 1);
    assert.match(corruptedRestore.stderr, /CORRUPTED_OBJECT/);
    assertNoStackTrace(corruptedRestore.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8'), 'live working copy');
  });

  it('stops cleanly when Drive-backed store is missing or changed elsewhere', () => {
    const dir = makeTempDir('commitx-drive-cli-');
    const driveStore = path.join(makeTempDir('commitx-drive-sync-'), 'SyncedVault');

    assert.equal(runCli(['init', '--drive', driveStore], { cwd: dir }).status, 0);
    fs.writeFileSync(path.join(dir, 'main.txt'), 'v1');
    const push1 = runCli(['push'], { cwd: dir });
    assert.equal(push1.status, 0);
    const snap1 = push1.stdout.match(/snapshot\s+([0-9a-f]{7})/)[1];

    // Another machine pushes to the same Drive store
    const storeB = new FolderStorage(driveStore);
    const existingList = storeB.listSnapshots();
    const engineB = new CommitXEngine(storeB, {
      storageType: 'drive',
      lastSeenSnapshotId: existingList[0].id,
    });
    engineB.push({ 'main.txt': 'v2 from another machine' });

    fs.writeFileSync(path.join(dir, 'main.txt'), 'v2 local');
    const clashPush = runCli(['push'], { cwd: dir });
    assert.equal(clashPush.status, 1);
    assert.match(clashPush.stderr, /STORAGE_CHANGED_ELSEWHERE/);
    assertNoStackTrace(clashPush.stderr);

    const clashRestore = runCli(['restore', snap1], { cwd: dir });
    assert.equal(clashRestore.status, 1);
    assert.match(clashRestore.stderr, /STORAGE_CHANGED_ELSEWHERE/);

    // Remove the Drive folder to simulate Drive not mounted
    fs.rmSync(driveStore, { recursive: true, force: true });
    const missingPush = runCli(['push'], { cwd: dir });
    assert.equal(missingPush.status, 1);
    assert.match(missingPush.stderr, /STORAGE_MISSING/);
    assertNoStackTrace(missingPush.stderr);
  });

  it('handles run command: unknown folder lists checked stacks and auto-runs Node without Enter', () => {
    // 1. Unknown project type -> lists all 6 checked stacks & exits non-zero
    const emptyDir = makeTempDir();
    const noType = runCli(['run'], { cwd: emptyDir });
    assert.equal(noType.status, 1);
    assert.match(noType.stderr, /NO_PROJECT_TYPE/);
    assert.match(noType.stderr, /package\.json/);
    assert.match(noType.stderr, /index\.html/);
    assert.match(noType.stderr, /main\.py/);
    assert.match(noType.stderr, /go\.mod/);
    assert.match(noType.stderr, /Cargo\.toml/);
    assert.match(noType.stderr, /Makefile/);
    assertNoStackTrace(noType.stderr);

    // 2. Node project inside a folder with spaces and quotes runs automatically (no Enter needed!)
    const base = makeTempDir();
    const trickyProject = path.join(base, "my 'app' project");
    fs.mkdirSync(trickyProject, { recursive: true });
    fs.writeFileSync(
      path.join(trickyProject, 'package.json'),
      JSON.stringify({
        name: 'demo-run',
        scripts: { start: 'node index.js' },
      })
    );
    fs.writeFileSync(path.join(trickyProject, 'index.js'), 'console.log("COMMITX_RUN_OK");\n');

    const executed = runCli(['run'], { cwd: trickyProject, input: '' });
    assert.equal(executed.status, 0, `stderr:\n${executed.stderr}`);
    assert.match(executed.stdout, /npm start/);
    assert.match(executed.stdout, /COMMITX_RUN_OK/);
  });

  it('asks for storage folder and size limit in MB during init, and refuses push over limit', () => {
    const dir = makeTempDir();

    // Interactive init: local, default folder, 0.2 MB limit
    const initRes = runCli(['init'], {
      cwd: dir,
      input: 'local\n\n0.2\n',
    });
    assert.equal(initRes.status, 0, `stderr:\n${initRes.stderr}`);
    assert.match(initRes.stdout, /limit 0\.2 MB/);

    // Small file pushes cleanly
    fs.writeFileSync(path.join(dir, 'small.txt'), 'fits cleanly');
    const okPush = runCli(['push'], { cwd: dir });
    assert.equal(okPush.status, 0);

    // Large file (300 KB > 0.2 MB) is refused with STORAGE_SIZE_LIMIT and exit code 1
    fs.writeFileSync(path.join(dir, 'too-big.bin'), Buffer.alloc(300 * 1024, 0x42));
    const overPush = runCli(['push'], { cwd: dir });
    assert.equal(overPush.status, 1);
    assert.match(overPush.stderr, /STORAGE_SIZE_LIMIT/);
    assertNoStackTrace(overPush.stderr);

    // Direct CLI --max-size validation rejects invalid values (0, -5, abc, empty)
    for (const badVal of ['0', '-5', 'abc', '']) {
      const badDir = makeTempDir();
      const badLimit = runCli(['init', '--local', '--max-size', badVal], { cwd: badDir });
      assert.equal(badLimit.status, 1, `Expected exit 1 for --max-size "${badVal}"`);
      assert.match(badLimit.stderr, /INVALID_INPUT/);
      assertNoStackTrace(badLimit.stderr);
    }

    // Interactive init also rejects 0, -5, abc, and empty answer for size limit
    for (const badInput of ['0', '-5', 'abc', '']) {
      const iDir = makeTempDir();
      const res = runCli(['init'], { cwd: iDir, input: `local\n\n${badInput}\n` });
      assert.equal(res.status, 1, `Expected exit 1 for interactive limit "${badInput}"`);
      assert.match(res.stderr, /INVALID_INPUT/);
      assertNoStackTrace(res.stderr);
    }

    // Unwritable / non-directory storage path gives clear error
    const blockDir = makeTempDir();
    fs.writeFileSync(path.join(blockDir, 'not-a-dir.txt'), 'file');
    const unwritable = runCli(
      ['init', '--drive', path.join(blockDir, 'not-a-dir.txt', 'store'), '--max-size', '10'],
      { cwd: blockDir }
    );
    assert.equal(unwritable.status, 1);
    assert.match(unwritable.stderr, /STORAGE_MISSING|STORAGE_IO_ERROR/);
    assertNoStackTrace(unwritable.stderr);
  });

  it('runs a crashing project without hanging on open stdin and reports its exit code cleanly', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'crash-app', scripts: { start: 'node -e "process.exit(7)"' } })
    );

    const commitxHome = makeTempDir('commitx-home-');
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, 'run'], {
        cwd: dir,
        env: { ...process.env, COMMITX_HOME: commitxHome },
        // Keep stdin open as a pipe (mimicking a real terminal where stdin is NOT at EOF)
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('commitx run hung when stdin stayed open'));
      }, 10000);

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(result.code, 7);
    assert.match(result.stdout, /npm start/);
    assert.match(result.stderr, /exited with code 7/i);
    assertNoStackTrace(result.stderr);
  });

  it('installs missing local node_modules then starts a Node project automatically on run', () => {
    const dir = makeTempDir();
    const depDir = path.join(dir, 'local-dep');
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(
      path.join(depDir, 'package.json'),
      JSON.stringify({ name: 'local-dep', version: '1.0.0', main: 'index.js' })
    );
    fs.writeFileSync(path.join(depDir, 'index.js'), 'module.exports = "LOCAL_DEP_OK";\n');

    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'needs-install-demo',
        scripts: { start: 'node index.js' },
        dependencies: { 'local-dep': 'file:./local-dep' },
      })
    );
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      'console.log(require("local-dep"));\n'
    );

    assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);
    const res = runCli(['run'], { cwd: dir });
    assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
    assert.match(res.stdout, /npm install/);
    assert.match(res.stdout, /npm start/);
    assert.match(res.stdout, /LOCAL_DEP_OK/);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'local-dep')), true);
  });

  it('executes a Python main.py project automatically on run when python is installed', (t) => {
    const pyCheck = spawnSync('python', ['--version'], { encoding: 'utf8' });
    if (pyCheck.status !== 0) {
      t.skip('python executable is not installed on this machine');
      return;
    }

    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'main.py'), 'print("COMMITX_PYTHON_RUN_OK")\n');

    const res = runCli(['run'], { cwd: dir });
    assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
    assert.match(res.stdout, /python main\.py/);
    assert.match(res.stdout, /COMMITX_PYTHON_RUN_OK/);
  });

  it('starts commitx web bound to 127.0.0.1 only and shuts down cleanly', () => {
    const dir = makeTempDir();
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);

    const webRes = runCli(['web', '0', '--no-open'], {
      cwd: dir,
      input: '\n',
    });
    assert.equal(webRes.status, 0, `stderr:\n${webRes.stderr}`);
    assert.match(webRes.stdout, /http:\/\/127\.0\.0\.1:\d+/);
    assert.match(webRes.stdout, /127\.0\.0\.1 only, read-only/);
    assert.match(webRes.stdout, /Web server stopped/);
  });

  it('supports interactive prompt mode with multiple commands and recovers from bad input', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'hello.js'), 'console.log("hi");\n');

    const sessionInput = [
      'init',
      'local',
      '',
      '50',
      'push',
      'status',
      'history',
      'notacommand',
      'push "unclosed quote',
      'help',
      'exit',
      '',
    ].join('\n');

    const res = runCli([], { cwd: dir, input: sessionInput, env: { NO_COLOR: '1' } });
    assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
    assert.equal(res.stdout.includes('\x1b['), false);
    assert.match(res.stdout, /COMMITX \/\/ version vault/);
    assert.match(res.stdout, /01 \/\/ INIT/);
    assert.match(res.stdout, /02 \/\/ PUSH/);
    assert.match(res.stdout, /verified 1 file/);
    assert.match(res.stdout, /03 \/\/ STATUS/);
    assert.match(res.stdout, /04 \/\/ HISTORY/);
    assert.match(res.stderr, /INVALID_COMMAND/);
    assert.match(res.stdout, /Session closed/);
    assertNoStackTrace(res.stderr);
  });

  it('rejects unknown commands with help text and exit code 1, and rejects missing arguments', () => {
    const dir = makeTempDir();
    const banana = runCli(['banana'], { cwd: dir });
    assert.equal(banana.status, 1);
    assert.match(banana.stderr, /INVALID_COMMAND/);
    assert.match(banana.stdout, /COMMANDS/);
    assert.match(banana.stdout, /init/);
    assert.match(banana.stdout, /restore <id>/);
    assertNoStackTrace(banana.stderr);

    for (const args of [['diff'], ['restore'], ['push', '-m'], ['init', 'drive']]) {
      const res = runCli(args, { cwd: dir });
      assert.equal(res.status, 1, `Expected exit 1 for ${args.join(' ')}`);
      assert.match(res.stderr, /INVALID_COMMAND/);
      assertNoStackTrace(res.stderr);
    }
  });
});
