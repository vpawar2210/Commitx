import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseCommandLine } from '../cli.js';
import { CommitXError } from '../src/engine.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT_DIR, 'cli.js');
const BIN_COMMIT = path.join(ROOT_DIR, 'bin', 'commit.js');
const BIN_PUSH = path.join(ROOT_DIR, 'bin', 'push.js');
const BIN_RUN = path.join(ROOT_DIR, 'bin', 'run.js');
const tempDirs = [];

function makeTempDir(prefix = 'commitx-cli-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runScript(scriptPath, args, options = {}) {
  const commitxHome = options.commitxHome ?? makeTempDir('commitx-home-');
  const env = { ...process.env, COMMITX_HOME: commitxHome, ...(options.env || {}) };
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd,
    input: options.input ?? '',
    encoding: 'utf8',
    env,
    timeout: 15000,
  });
}

function runCli(args, options = {}) {
  return runScript(CLI_PATH, args, options);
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
    assert.deepEqual(parseCommandLine('commit "fix login bug"'), ['commit', 'fix login bug']);
    assert.deepEqual(parseCommandLine("init --backup 'G:\\My Drive\\CommitX'"), [
      'init',
      '--backup',
      'G:\\My Drive\\CommitX',
    ]);
    assert.deepEqual(parseCommandLine('backup G:\\MyDrive\\CommitX'), [
      'backup',
      'G:\\MyDrive\\CommitX',
    ]);
    assert.deepEqual(parseCommandLine('commit "say \\"hi\\""'), ['commit', 'say "hi"']);
  });

  it('rejects unclosed quotes cleanly', () => {
    assert.throws(
      () => parseCommandLine('commit "unclosed message'),
      (err) => err instanceof CommitXError && err.code === 'INVALID_COMMAND'
    );
  });
});

describe('CommitX CLI end-to-end & hostile input tests', () => {
  it('exposes commitx, commit, push, and run bin entries in package.json and runs bare commands', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    assert.equal(pkg.bin.commitx, './cli.js');
    assert.equal(pkg.bin.commit, './bin/commit.js');
    assert.equal(pkg.bin.push, './bin/push.js');
    assert.equal(pkg.bin.run, './bin/run.js');

    const dir = makeTempDir('commitx-bare-');
    const backupDir = path.join(makeTempDir('commitx-bare-bk-'), 'backup');
    assert.equal(runCli(['init', '--local', '--backup', backupDir], { cwd: dir }).status, 0);

    // Bare `commit` saves verified snapshot to local store
    fs.writeFileSync(path.join(dir, 'index.js'), 'console.log("BARE_RUN_OK");\n');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'bare-demo', scripts: { start: 'node index.js' } })
    );
    const cRes = runScript(BIN_COMMIT, ['-m', 'bare commit snapshot'], { cwd: dir });
    assert.equal(cRes.status, 0, `stderr:\n${cRes.stderr}`);
    assert.match(cRes.stdout, /01 \/\/ COMMIT/);
    assert.match(cRes.stdout, /bare commit snapshot/);
    assert.match(cRes.stdout, /verified 2 files/);

    // Bare `push` syncs local commit (and auto-commits new edit) to backup
    fs.writeFileSync(path.join(dir, 'extra.txt'), 'synced via bare push\n');
    const pRes = runScript(BIN_PUSH, ['bare push msg'], { cwd: dir });
    assert.equal(pRes.status, 0, `stderr:\n${pRes.stderr}`);
    assert.match(pRes.stdout, /01 \/\/ PUSH/);
    assert.match(pRes.stdout, /bare push msg/);
    assert.equal(fs.readdirSync(path.join(backupDir, 'snapshots')).length, 2);

    // Bare `run` auto-detects and runs Node project without asking
    const rRes = runScript(BIN_RUN, [], { cwd: dir });
    assert.equal(rRes.status, 0, `stderr:\n${rRes.stderr}`);
    assert.match(rRes.stdout, /npm start/);
    assert.match(rRes.stdout, /BARE_RUN_OK/);
  });

  it('fails with non-zero exit code and no stack trace when running commands before init', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);');

    for (const cmd of [
      ['commit'],
      ['push'],
      ['status'],
      ['history'],
      ['diff', 'abcd'],
      ['restore', 'abcd'],
    ]) {
      const res = runCli(cmd, { cwd: dir });
      assert.notEqual(res.status, 0, `Expected non-zero exit for ${cmd.join(' ')}`);
      assert.match(res.stderr, /NOT_INITIALIZED/);
      assertNoStackTrace(res.stderr);
    }
  });

  it('handles empty folder commit with a defined message and no crash', () => {
    const dir = makeTempDir();
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);

    const commitRes = runCli(['commit'], { cwd: dir });
    assert.equal(commitRes.status, 0);
    assert.match(commitRes.stdout, /Nothing to commit|empty/i);

    const histRes = runCli(['history'], { cwd: dir });
    assert.equal(histRes.status, 0);
    assert.match(histRes.stdout, /History is empty/i);
  });

  it('runs complete local lifecycle: init, commit, status, diff, history, restore', () => {
    const dir = makeTempDir();
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);

    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("v1");\n');
    fs.writeFileSync(path.join(dir, 'old.txt'), 'remove later\n');

    const c1 = runCli(['commit'], { cwd: dir });
    assert.equal(c1.status, 0);
    assert.match(c1.stdout, /01 \/\/ COMMIT/);
    assert.match(c1.stdout, /verified 2 files/);
    assert.equal(c1.stdout.includes('\x1b['), false);

    const match1 = c1.stdout.match(/snapshot\s+([0-9a-f]{7})/);
    assert.ok(match1, `Expected snapshot prefix in:\n${c1.stdout}`);
    const snap1Prefix = match1[1];

    // Second commit with no changes -> "Nothing to commit"
    const cNoop = runCli(['commit'], { cwd: dir });
    assert.equal(cNoop.status, 0);
    assert.match(cNoop.stdout, /Nothing to commit/i);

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

    const c2 = runCli(['commit', '-m', 'Add styles and update app'], { cwd: dir });
    assert.equal(c2.status, 0);
    assert.match(c2.stdout, /Add styles and update app/);

    const histRes = runCli(['history'], { cwd: dir });
    assert.equal(histRes.status, 0);
    const histLines = histRes.stdout.trim().split('\n');
    const idx2 = histLines.findIndex((l) => l.includes('Add styles and update app'));
    const idx1 = histLines.findIndex((l) => l.includes(snap1Prefix));
    assert.ok(idx2 >= 0 && idx1 > idx2, 'History should list newest snapshot first');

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

    const cRes = runCli(['commit'], { cwd: dir });
    const snapPrefix = cRes.stdout.match(/snapshot\s+([0-9a-f]{7})/)[1];

    fs.writeFileSync(path.join(dir, 'secret.txt'), 'live working copy');

    for (const badId of ['../secret', 'not-hex!', 'ab', '0'.repeat(64)]) {
      const badRestore = runCli(['restore', badId], { cwd: dir });
      assert.equal(badRestore.status, 1);
      assertNoStackTrace(badRestore.stderr);
      assert.equal(fs.readFileSync(path.join(dir, 'secret.txt'), 'utf8'), 'live working copy');
    }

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

  it('tells user how to configure a backup when push runs with no backup set, and syncs once backup is set', () => {
    const dir = makeTempDir('commitx-nobk-');
    const backupDir = path.join(makeTempDir('commitx-setbk-'), 'backup-vault');

    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');

    // Push without backup explains how to set one and exits 1
    const noBk = runCli(['push'], { cwd: dir });
    assert.equal(noBk.status, 1);
    assert.match(noBk.stderr, /NO_BACKUP_CONFIGURED/);
    assert.match(noBk.stderr, /backup/i);
    assertNoStackTrace(noBk.stderr);

    // Attach backup via `commitx backup <folder>`, then push auto-commits & syncs!
    const setBk = runCli(['backup', backupDir], { cwd: dir });
    assert.equal(setBk.status, 0, `stderr:\n${setBk.stderr}`);

    const pushOk = runCli(['push'], { cwd: dir });
    assert.equal(pushOk.status, 0, `stderr:\n${pushOk.stderr}`);
    assert.equal(fs.readdirSync(path.join(backupDir, 'snapshots')).length, 1);
  });

  it('stops cleanly on hostile backup cases: missing backup, corrupted backup object, and backup already ahead', () => {
    const dirA = makeTempDir('commitx-bk-a-');
    const dirB = makeTempDir('commitx-bk-b-');
    const sharedBackup = path.join(makeTempDir('commitx-bk-shared-'), 'SyncedVault');

    assert.equal(runCli(['init', '--local', '--backup', sharedBackup], { cwd: dirA }).status, 0);
    assert.equal(runCli(['init', '--local', '--backup', sharedBackup], { cwd: dirB }).status, 0);

    // Machine A pushes v1
    fs.writeFileSync(path.join(dirA, 'keep.txt'), 'unchanged');
    fs.writeFileSync(path.join(dirA, 'main.txt'), 'v1');
    const pushA1 = runCli(['push'], { cwd: dirA });
    assert.equal(pushA1.status, 0, `stderr:\n${pushA1.stderr}`);

    // Machine B pushes without syncing -> backup already ahead (changed elsewhere)
    fs.writeFileSync(path.join(dirB, 'main.txt'), 'v1 from B');
    const aheadPush = runCli(['push'], { cwd: dirB });
    assert.equal(aheadPush.status, 1);
    assert.match(aheadPush.stderr, /STORAGE_CHANGED_ELSEWHERE/);
    assertNoStackTrace(aheadPush.stderr);

    // Corrupt an object in the backup folder -> Machine A push detects corruption & refuses
    const bkObjects = path.join(sharedBackup, 'objects');
    const firstSub = fs.readdirSync(bkObjects)[0];
    const firstObj = fs.readdirSync(path.join(bkObjects, firstSub))[0];
    fs.writeFileSync(path.join(bkObjects, firstSub, firstObj), 'CORRUPTED IN BACKUP');

    fs.writeFileSync(path.join(dirA, 'main.txt'), 'v2');
    const corruptPush = runCli(['push'], { cwd: dirA });
    assert.equal(corruptPush.status, 1);
    assert.match(corruptPush.stderr, /CORRUPTED_OBJECT/);
    assertNoStackTrace(corruptPush.stderr);

    // Remove backup folder -> Machine A push stops with STORAGE_MISSING
    fs.rmSync(sharedBackup, { recursive: true, force: true });
    const missingPush = runCli(['push'], { cwd: dirA });
    assert.equal(missingPush.status, 1);
    assert.match(missingPush.stderr, /STORAGE_MISSING/);
    assertNoStackTrace(missingPush.stderr);
  });

  it('handles run command: unknown folder lists checked stacks and auto-runs Node without Enter', () => {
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

  it('asks for local folder, optional backup folder, and size limit in MB during init, and refuses oversize commit/push', () => {
    const dir = makeTempDir();
    const backupDir = path.join(makeTempDir('commitx-init-bk-'), 'backup');

    // Interactive init: default local folder, backup folder provided, 0.2 MB limit
    const initRes = runCli(['init'], {
      cwd: dir,
      input: `\n${backupDir}\n0.2\n`,
    });
    assert.equal(initRes.status, 0, `stderr:\n${initRes.stderr}`);
    assert.match(initRes.stdout, /limit 0\.2 MB/);

    // Small file pushes cleanly to local + backup
    fs.writeFileSync(path.join(dir, 'small.txt'), 'fits cleanly');
    const okPush = runCli(['push'], { cwd: dir });
    assert.equal(okPush.status, 0, `stderr:\n${okPush.stderr}`);

    // Large file (300 KB > 0.2 MB) is refused on both commit and push with STORAGE_SIZE_LIMIT
    fs.writeFileSync(path.join(dir, 'too-big.bin'), Buffer.alloc(300 * 1024, 0x42));
    const overCommit = runCli(['commit'], { cwd: dir });
    assert.equal(overCommit.status, 1);
    assert.match(overCommit.stderr, /STORAGE_SIZE_LIMIT/);
    assertNoStackTrace(overCommit.stderr);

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
      const res = runCli(['init'], { cwd: iDir, input: `\n\n${badInput}\n` });
      assert.equal(res.status, 1, `Expected exit 1 for interactive limit "${badInput}"`);
      assert.match(res.stderr, /INVALID_INPUT/);
      assertNoStackTrace(res.stderr);
    }

    // Unwritable / non-directory backup path gives clear error
    const blockDir = makeTempDir();
    fs.writeFileSync(path.join(blockDir, 'not-a-dir.txt'), 'file');
    const unwritable = runCli(
      ['init', '--backup', path.join(blockDir, 'not-a-dir.txt', 'store'), '--max-size', '10'],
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

    // Interactive init answers: local folder (default), backup folder (skip), size limit (50 MB)
    const sessionInput = [
      'init',
      '',
      '',
      '50',
      'commit',
      'status',
      'history',
      'notacommand',
      'commit "unclosed quote',
      'help',
      'exit',
      '',
    ].join('\n');

    const res = runCli([], { cwd: dir, input: sessionInput, env: { NO_COLOR: '1' } });
    assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
    assert.equal(res.stdout.includes('\x1b['), false);
    assert.match(res.stdout, /COMMITX \/\/ version vault/);
    assert.match(res.stdout, /01 \/\/ INIT/);
    assert.match(res.stdout, /02 \/\/ COMMIT/);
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
    assert.match(banana.stdout, /commit/);
    assert.match(banana.stdout, /restore <id>/);
    assertNoStackTrace(banana.stderr);

    for (const args of [['diff'], ['restore'], ['commit', '-m'], ['push', '-m'], ['backup']]) {
      const res = runCli(args, { cwd: dir });
      assert.equal(res.status, 1, `Expected exit 1 for ${args.join(' ')}`);
      assert.match(res.stderr, /INVALID_COMMAND/);
      assertNoStackTrace(res.stderr);
    }
  });

  it('ignores in-project custom local store and backup folders in CLI status, commit, diff, and push', () => {
    const dir = makeTempDir('commitx-cli-inproj-');
    const initRes = runCli(['init'], { cwd: dir, input: './local/\n./bk/\n50\n' });
    assert.equal(initRes.status, 0, `stderr:\n${initRes.stderr}`);

    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
    const cRes = runCli(['commit', '-m', 'first'], { cwd: dir });
    assert.equal(cRes.status, 0, `stderr:\n${cRes.stderr}`);
    assert.equal(cRes.stdout.includes('local/'), false);
    assert.equal(cRes.stdout.includes('bk/'), false);

    const st1 = runCli(['status'], { cwd: dir });
    assert.equal(st1.status, 0);
    assert.equal(st1.stdout.includes('local/'), false);
    assert.equal(st1.stdout.includes('bk/'), false);
    assert.match(st1.stdout, /1 local snapshot not yet pushed/i);

    const pRes = runCli(['push'], { cwd: dir });
    assert.equal(pRes.status, 0, `stderr:\n${pRes.stderr}`);

    const st2 = runCli(['status'], { cwd: dir });
    assert.equal(st2.status, 0);
    assert.equal(st2.stdout.includes('local/'), false);
    assert.equal(st2.stdout.includes('bk/'), false);
    assert.match(st2.stdout, /0 unpushed/i);
  });

  it('runs commitx web --demo from an uninitialized folder, prints demo login, handles busy port, and cleans up temp files', async () => {
    const emptyDir = makeTempDir('commitx-cli-demo-cwd-');
    const fakeHome = makeTempDir('commitx-cli-demo-home-');

    // Occupy a port on 127.0.0.1 to prove CLI demo mode picks another port cleanly
    const blocker = http.createServer((_req, res) => res.end('busy'));
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busyPort = blocker.address().port;

    let res;
    try {
      res = runCli(['web', '--demo', String(busyPort), '--no-open'], {
        cwd: emptyDir,
        commitxHome: fakeHome,
        input: '\n',
      });
    } finally {
      await new Promise((resolve) => blocker.close(() => resolve()));
    }

    assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
    assert.match(res.stdout, /http:\/\/127\.0\.0\.1:(\d+)/);
    const chosenPort = Number(res.stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/)[1]);
    assert.notEqual(chosenPort, busyPort);
    assert.match(res.stdout, /Username:\s+\S+/);
    assert.match(res.stdout, /Password:\s+\S+/);
    assert.match(res.stdout, /cleaned up/i);

    // Must never touch COMMITX_HOME/web-auth.json or repos.json
    assert.equal(fs.existsSync(path.join(fakeHome, 'web-auth.json')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, 'repos.json')), false);

    // If demo temp path is printed, verify it no longer exists after exit
    const tempMatch = res.stdout.match(/temp:\s+(.+)/i);
    if (tempMatch) {
      assert.equal(fs.existsSync(tempMatch[1].trim()), false);
    }
  });

  it('prints a broken-chain warning in history and CORRUPTED_SNAPSHOT on restore when a middle snapshot is deleted', () => {
    const dir = makeTempDir('commitx-broken-chain-');
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);

    fs.writeFileSync(path.join(dir, 'a.txt'), 'v1');
    runCli(['commit', '-m', 'c1'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v2');
    const c2Out = runCli(['commit', '-m', 'c2'], { cwd: dir }).stdout;
    const id2 = c2Out.match(/snapshot\s+([0-9a-f]{7})/)[1];
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v3');
    const c3Out = runCli(['commit', '-m', 'c3'], { cwd: dir }).stdout;
    const id3 = c3Out.match(/snapshot\s+([0-9a-f]{7})/)[1];

    // Delete middle snapshot s2
    const snapsDir = path.join(dir, '.commitx', 'snapshots');
    const s2File = fs.readdirSync(snapsDir).find((f) => f.startsWith(id2));
    fs.rmSync(path.join(snapsDir, s2File));

    const histRes = runCli(['history'], { cwd: dir });
    assert.equal(histRes.status, 0);
    assert.match(histRes.stdout, /broken|missing parent/i);
    assert.match(histRes.stdout, new RegExp(id2));

    const restoreRes = runCli(['restore', id3], { cwd: dir });
    assert.equal(restoreRes.status, 1);
    assert.match(restoreRes.stderr, /CORRUPTED_SNAPSHOT/);
    assert.match(restoreRes.stderr, new RegExp(id2));
    assertNoStackTrace(restoreRes.stderr);
  });

  it('reports FILE_LOCKED with the filename and leaves no partial snapshot when a file is locked during commit', (t) => {
    const dir = makeTempDir('commitx-locked-');
    assert.equal(runCli(['init', '--local'], { cwd: dir }).status, 0);
    const lockedPath = path.join(dir, 'locked.txt');
    fs.writeFileSync(lockedPath, 'secret');

    if (process.platform === 'win32') {
      // Hold an exclusive Windows file lock in a child PowerShell process while running commit
      const psScript = `
        $f = [IO.File]::Open('${lockedPath.replace(/'/g, "''")}', 'Open', 'ReadWrite', 'None');
        try {
          $out = & '${process.execPath.replace(/'/g, "''")}' '${CLI_PATH.replace(/'/g, "''")}' commit 2>&1;
          $code = $LASTEXITCODE;
          Write-Output ("EXIT=" + $code);
          $out | ForEach-Object { Write-Output $_ };
        } finally {
          $f.Close();
        }
      `;
      const res = spawnSync('powershell.exe', ['-NoProfile', '-Command', psScript], {
        cwd: dir,
        env: { ...process.env, COMMITX_HOME: makeTempDir('commitx-home-') },
        encoding: 'utf8',
        timeout: 15000,
      });

      const combined = `${res.stdout}\n${res.stderr}`;
      assert.match(combined, /EXIT=1/);
      assert.match(combined, /FILE_LOCKED/);
      assert.match(combined, /locked\.txt/);
      assertNoStackTrace(combined);
    } else {
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        t.skip('Cannot trigger EACCES file lock with chmod 000 as root (uid 0)');
        return;
      }

      fs.chmodSync(lockedPath, 0o000);
      try {
        const res = runCli(['commit'], { cwd: dir });
        assert.equal(res.status, 1);
        assert.match(res.stderr, /FILE_LOCKED/);
        assert.match(res.stderr, /locked\.txt/);
        assertNoStackTrace(res.stderr);
      } finally {
        fs.chmodSync(lockedPath, 0o644);
      }
    }

    assert.equal(fs.readdirSync(path.join(dir, '.commitx', 'snapshots')).length, 0);
  });
});
