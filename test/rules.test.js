import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildAutoMessage,
  detectProject,
  shouldIgnore,
  getProjectRelativePrefix,
  validateSafePath,
  describeStorageState,
} from '../src/rules.js';

const tempDirs = [];

function makeTempDir(prefix = 'commitx-rules-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Rule 1: Auto commit message generation', () => {
  it('formats modified, added, and removed files matching the documented example', () => {
    const msg = buildAutoMessage({
      modified: ['app.js'],
      added: ['style.css'],
      removed: ['old.txt'],
    });
    assert.equal(
      msg,
      '[auto] 3 files: app.js (modified), style.css (added), old.txt (removed)'
    );
  });

  it('uses singular "file" when exactly one file changed', () => {
    const msg = buildAutoMessage({ added: ['index.html'], modified: [], removed: [] });
    assert.equal(msg, '[auto] 1 file: index.html (added)');
  });

  it('truncates cleanly with "+N more" when many files changed', () => {
    const msg = buildAutoMessage({
      added: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js'],
      modified: [],
      removed: [],
    });
    assert.equal(
      msg,
      '[auto] 7 files: a.js (added), b.js (added), c.js (added), d.js (added), e.js (added), +2 more'
    );
  });

  it('produces identical output for identical input regardless of input array order', () => {
    const a = buildAutoMessage({ added: ['z.txt', 'a.txt'], modified: ['m.js'], removed: [] });
    const b = buildAutoMessage({ added: ['a.txt', 'z.txt'], modified: ['m.js'], removed: [] });
    assert.equal(a, b);
  });
});

describe('Rule 2: Project detection and safe run arguments', () => {
  it('detects package.json with a start script (highest priority)', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { start: 'node index.js' } })
    );
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hi</h1>');
    fs.writeFileSync(path.join(dir, 'main.py'), 'print("hi")');

    const detected = detectProject(dir, { platform: 'linux' });
    assert.equal(detected.type, 'node');
    assert.equal(detected.command, 'npm');
    assert.deepEqual(detected.args, ['start']);
    assert.equal(detected.shell, false);
    assert.equal(detected.displayCommand, 'npm start');
  });

  it('falls through safely if package.json has no start script or invalid JSON', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'package.json'), '{broken json');
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>fallback</h1>');

    const detected = detectProject(dir, { platform: 'darwin' });
    assert.equal(detected.type, 'html');
    assert.equal(detected.command, 'open');
    assert.deepEqual(detected.args, [path.join(dir, 'index.html')]);
    assert.equal(detected.shell, false);

    // Valid package.json without start script also falls through to main.py
    const dir2 = makeTempDir();
    fs.writeFileSync(
      path.join(dir2, 'package.json'),
      JSON.stringify({ name: 'no-start', scripts: { test: 'node --test' } })
    );
    fs.writeFileSync(path.join(dir2, 'main.py'), 'print("ok")');

    const detected2 = detectProject(dir2);
    assert.equal(detected2.type, 'python');
    assert.equal(detected2.command, 'python');
    assert.deepEqual(detected2.args, [path.join(dir2, 'main.py')]);
    assert.equal(detected2.shell, false);
  });

  it('ignores directories named package.json, index.html, or main.py', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'package.json'));
    fs.mkdirSync(path.join(dir, 'index.html'));
    fs.mkdirSync(path.join(dir, 'main.py'));

    assert.equal(detectProject(dir), null);
  });

  it('returns null when no known project type matches', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'just plain notes');
    assert.equal(detectProject(dir), null);
  });

  it('keeps command arguments strictly separate when paths have spaces or quotes', () => {
    const base = makeTempDir();
    // Single quotes and spaces are legal on Windows, macOS, and Linux
    const trickyDir = path.join(base, "my 'quoted' project & folder");
    fs.mkdirSync(trickyDir, { recursive: true });
    fs.writeFileSync(path.join(trickyDir, 'main.py'), 'print("safe")');

    const py = detectProject(trickyDir);
    assert.equal(py.shell, false);
    assert.equal(py.command, 'python');
    assert.equal(py.args.length, 1);
    assert.equal(py.args[0], path.join(trickyDir, 'main.py'));

    // Test HTML across all three platforms with spaces & quotes in folder name
    fs.writeFileSync(path.join(trickyDir, 'index.html'), '<h1>safe</h1>');
    const htmlLinux = detectProject(trickyDir, { platform: 'linux' });
    assert.equal(htmlLinux.shell, false);
    assert.equal(htmlLinux.command, 'xdg-open');
    assert.deepEqual(htmlLinux.args, [path.join(trickyDir, 'index.html')]);

    const htmlMac = detectProject(trickyDir, { platform: 'darwin' });
    assert.equal(htmlMac.shell, false);
    assert.equal(htmlMac.command, 'open');
    assert.deepEqual(htmlMac.args, [path.join(trickyDir, 'index.html')]);

    const htmlWin = detectProject(trickyDir, { platform: 'win32' });
    assert.equal(htmlWin.shell, false);
    assert.equal(htmlWin.command, 'rundll32.exe');
    assert.equal(htmlWin.args.length, 2);
    assert.equal(htmlWin.args[0], 'url.dll,FileProtocolHandler');
    assert.match(htmlWin.args[1], /^file:\/\/\//);
    assert.equal(htmlWin.args[1].includes(' '), false); // spaces percent-encoded in URL
  });

  it('adds npm install step before npm start when Node dependencies exist and node_modules is missing', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'with-deps',
        scripts: { start: 'node index.js' },
        dependencies: { example: '^1.0.0' },
      })
    );

    const missingModules = detectProject(dir, { platform: 'linux' });
    assert.equal(missingModules.type, 'node');
    assert.equal(missingModules.needsInstall, true);
    assert.equal(missingModules.steps.length, 2);
    assert.deepEqual(missingModules.steps[0].args, ['install']);
    assert.deepEqual(missingModules.steps[1].args, ['start']);
    assert.equal(missingModules.steps[0].shell, false);
    assert.equal(missingModules.steps[1].shell, false);

    // Once node_modules exists, skips npm install
    fs.mkdirSync(path.join(dir, 'node_modules'));
    const hasModules = detectProject(dir, { platform: 'linux' });
    assert.equal(hasModules.needsInstall, false);
    assert.equal(hasModules.steps.length, 1);
    assert.deepEqual(hasModules.steps[0].args, ['start']);
  });

  it('detects Go (go.mod / main.go), Rust (Cargo.toml), Makefile, and Python app.py', () => {
    const goModDir = makeTempDir();
    fs.writeFileSync(path.join(goModDir, 'go.mod'), 'module demo\n');
    const go1 = detectProject(goModDir);
    assert.equal(go1.type, 'go');
    assert.equal(go1.command, 'go');
    assert.deepEqual(go1.args, ['run', '.']);
    assert.equal(go1.shell, false);

    const goMainDir = makeTempDir();
    fs.writeFileSync(path.join(goMainDir, 'main.go'), 'package main\n');
    const go2 = detectProject(goMainDir);
    assert.equal(go2.type, 'go');
    assert.equal(go2.command, 'go');
    assert.deepEqual(go2.args, ['run', path.join(goMainDir, 'main.go')]);

    const rustDir = makeTempDir();
    fs.writeFileSync(path.join(rustDir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    const rust = detectProject(rustDir);
    assert.equal(rust.type, 'rust');
    assert.equal(rust.command, 'cargo');
    assert.deepEqual(rust.args, ['run']);
    assert.equal(rust.shell, false);

    const makeDir = makeTempDir();
    fs.writeFileSync(path.join(makeDir, 'Makefile'), 'all:\n\techo ok\n');
    const mk = detectProject(makeDir);
    assert.equal(mk.type, 'makefile');
    assert.equal(mk.command, 'make');
    assert.deepEqual(mk.args, []);
    assert.equal(mk.shell, false);

    const appPyDir = makeTempDir();
    fs.writeFileSync(path.join(appPyDir, 'app.py'), 'print("ok")\n');
    const py = detectProject(appPyDir);
    assert.equal(py.type, 'python');
    assert.equal(py.command, 'python');
    assert.deepEqual(py.args, [path.join(appPyDir, 'app.py')]);
  });
});

describe('Path validation, ignore rules, and storage state description', () => {
  it('validates normal paths and rejects traversal/absolute paths', () => {
    assert.equal(validateSafePath('src/app.js'), 'src/app.js');
    assert.equal(validateSafePath('src\\nested\\app.js'), 'src/nested/app.js');
    assert.throws(() => validateSafePath('../secret'), /INVALID_PATH|Unsafe/i);
    assert.throws(() => validateSafePath('/etc/passwd'), /Absolute/i);
    assert.throws(() => validateSafePath('C:\\secret.txt'), /Drive/i);
  });

  it('ignores default build/dependency/internal folders at any depth', () => {
    assert.equal(shouldIgnore('.commitx/config.json'), true);
    assert.equal(shouldIgnore('node_modules/a/b.js'), true);
    assert.equal(shouldIgnore('packages/web/node_modules/x.js'), true);
    assert.equal(shouldIgnore('dist/index.js'), true);
    assert.equal(shouldIgnore('src/app.js'), false);
  });

  it('ignores custom store/backup relative prefixes regardless of case or trailing slash without matching sibling names', () => {
    const projectRoot = path.resolve('demo-proj');
    assert.equal(getProjectRelativePrefix(projectRoot, './LocalStore/'), 'LocalStore');
    assert.equal(getProjectRelativePrefix(projectRoot, 'sub/MyBackup/'), 'sub/MyBackup');
    assert.equal(getProjectRelativePrefix(projectRoot, '../outside-backup'), null);
    assert.equal(getProjectRelativePrefix(projectRoot, '.'), null);

    const prefixes = ['./LocalStore/', 'sub/MyBackup/'];
    assert.equal(shouldIgnore('localstore/objects/ab/cd', undefined, prefixes), true);
    assert.equal(shouldIgnore('LOCALSTORE/snapshots/1.json', undefined, prefixes), true);
    assert.equal(shouldIgnore('LocalStore', undefined, prefixes), true);
    assert.equal(shouldIgnore('SUB/mybackup/objects/11/22', undefined, prefixes), true);
    assert.equal(shouldIgnore('localstore-notes.txt', undefined, prefixes), false);
    assert.equal(shouldIgnore('sub/app.js', undefined, prefixes), false);
  });

  it('describes storage states clearly', () => {
    assert.equal(describeStorageState({ state: 'ready' }), 'ready');
    assert.match(describeStorageState({ state: 'missing', reason: 'not mounted' }), /missing/);
    assert.match(
      describeStorageState({ state: 'changed-elsewhere', reason: 'mismatch' }),
      /changed-elsewhere/
    );
  });
});
