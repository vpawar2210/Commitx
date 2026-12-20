import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { CommitXError, sha256 } from '../src/engine.js';
import {
  DiskWorkspace,
  atomicWriteFile,
  initProject,
  loadProject,
  setProjectBackup,
} from '../src/storage.js';

const tempDirs = [];
let prevCommitxHome;

function makeTempDir(prefix = 'commitx-storage-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  prevCommitxHome = process.env.COMMITX_HOME;
  process.env.COMMITX_HOME = makeTempDir('commitx-home-');
});

afterEach(() => {
  if (prevCommitxHome === undefined) {
    delete process.env.COMMITX_HOME;
  } else {
    process.env.COMMITX_HOME = prevCommitxHome;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('FolderStorage, DiskWorkspace & Project Lifecycle', () => {
  it('init on a fresh folder creates local store with empty history', () => {
    const projectDir = makeTempDir();
    const res = initProject(projectDir, { storageType: 'local' });

    assert.equal(res.created, true);
    assert.equal(res.alreadyExists, false);
    assert.equal(fs.existsSync(path.join(projectDir, '.commitx', 'config.json')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.commitx', 'objects')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.commitx', 'snapshots')), true);

    const { engine } = loadProject(projectDir);
    assert.deepEqual(engine.history(), []);
  });

  it('init run twice keeps existing snapshots and returns a warning', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });

    fs.writeFileSync(path.join(projectDir, 'hello.txt'), 'keep this snapshot');
    const loaded = loadProject(projectDir);
    const saved = loaded.engine.commit(loaded.workspace.scan());
    assert.equal(saved.created, true);

    const secondInit = initProject(projectDir, { storageType: 'local' });
    assert.equal(secondInit.created, false);
    assert.equal(secondInit.alreadyExists, true);
    assert.match(secondInit.warning, /already exists/i);

    const reloaded = loadProject(projectDir);
    const history = reloaded.engine.history();
    assert.equal(history.length, 1);
    assert.equal(history[0].id, saved.snapshot.id);
  });

  it('throws NOT_INITIALIZED when loading a folder before init', () => {
    const projectDir = makeTempDir();
    assert.throws(
      () => loadProject(projectDir),
      (err) => err instanceof CommitXError && err.code === 'NOT_INITIALIZED'
    );
  });

  it('throws INVALID_CONFIG on malformed .commitx/config.json', () => {
    const projectDir = makeTempDir();
    fs.mkdirSync(path.join(projectDir, '.commitx'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.commitx', 'config.json'), '{not-valid-json');

    assert.throws(
      () => loadProject(projectDir),
      (err) => err instanceof CommitXError && err.code === 'INVALID_CONFIG'
    );
  });

  it('stores objects under objects/<ab>/<cdef...> and snapshots under snapshots/<id>.json', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });

    const content = Buffer.from('content-addressed payload');
    fs.writeFileSync(path.join(projectDir, 'note.txt'), content);

    const { engine, workspace, storePath } = loadProject(projectDir);
    const saved = engine.commit(workspace.scan());
    const hash = sha256(content);

    const expectedObjPath = path.join(storePath, 'objects', hash.slice(0, 2), hash.slice(2));
    const expectedSnapPath = path.join(storePath, 'snapshots', `${saved.snapshot.id}.json`);

    assert.equal(fs.existsSync(expectedObjPath), true);
    assert.equal(fs.existsSync(expectedSnapPath), true);
    assert.deepEqual(fs.readFileSync(expectedObjPath), content);

    const snapEntries = fs.readdirSync(path.join(storePath, 'snapshots'));
    assert.equal(snapEntries.some((n) => n.includes('.tmp-')), false);
  });

  it('round-trips empty file, Unicode/emoji names & content, and a 5 MB file on real disk', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });

    const unicodeDir = path.join(projectDir, 'docs_🚀');
    fs.mkdirSync(unicodeDir, { recursive: true });
    const unicodeFile = path.join(unicodeDir, 'café-🎉.txt');
    const unicodeText = 'Café 🚀 日本語 — line 2\n';
    const fiveMb = crypto.randomBytes(5 * 1024 * 1024);

    fs.writeFileSync(path.join(projectDir, 'empty.txt'), Buffer.alloc(0));
    fs.writeFileSync(unicodeFile, unicodeText, 'utf8');
    fs.writeFileSync(path.join(projectDir, 'large.bin'), fiveMb);

    fs.mkdirSync(path.join(projectDir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'dep', 'keep.js'), 'keep');

    const { engine, workspace } = loadProject(projectDir);
    const s1 = engine.commit(workspace.scan()).snapshot;
    assert.equal(s1.files['node_modules/dep/keep.js'], undefined);

    fs.rmSync(path.join(projectDir, 'empty.txt'));
    fs.rmSync(unicodeFile);
    fs.writeFileSync(path.join(projectDir, 'large.bin'), 'clobbered');
    fs.writeFileSync(path.join(projectDir, 'extra-after.txt'), 'remove on restore');

    const reloaded = loadProject(projectDir);
    reloaded.engine.restore(s1.id, reloaded.workspace);

    assert.equal(fs.readFileSync(path.join(projectDir, 'empty.txt')).length, 0);
    assert.equal(fs.readFileSync(unicodeFile, 'utf8'), unicodeText);
    assert.equal(sha256(fs.readFileSync(path.join(projectDir, 'large.bin'))), sha256(fiveMb));
    assert.equal(fs.existsSync(path.join(projectDir, 'extra-after.txt')), false);
    assert.equal(
      fs.readFileSync(path.join(projectDir, 'node_modules', 'dep', 'keep.js'), 'utf8'),
      'keep'
    );
  });

  it('refuses restore on disk when a stored object is corrupted and touches nothing', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });

    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'alpha-v1');
    fs.writeFileSync(path.join(projectDir, 'b.txt'), 'beta-v1');

    const { engine, workspace, storePath } = loadProject(projectDir);
    const s1 = engine.commit(workspace.scan()).snapshot;

    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'alpha-working');
    fs.writeFileSync(path.join(projectDir, 'b.txt'), 'beta-working');

    const hashB = s1.files['b.txt'];
    const objPathB = path.join(storePath, 'objects', hashB.slice(0, 2), hashB.slice(2));
    fs.writeFileSync(objPathB, 'CORRUPTED ON DISK');

    const reloaded = loadProject(projectDir);
    assert.throws(
      () => reloaded.engine.restore(s1.id, reloaded.workspace),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_OBJECT'
    );

    assert.equal(fs.readFileSync(path.join(projectDir, 'a.txt'), 'utf8'), 'alpha-working');
    assert.equal(fs.readFileSync(path.join(projectDir, 'b.txt'), 'utf8'), 'beta-working');
  });

  it('refuses restore on disk when a snapshot JSON file is corrupted', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });
    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'v1');

    const { engine, workspace, storePath } = loadProject(projectDir);
    const s1 = engine.commit(workspace.scan()).snapshot;

    const snapPath = path.join(storePath, 'snapshots', `${s1.id}.json`);
    const tampered = { ...s1, message: 'tampered on disk' };
    fs.writeFileSync(snapPath, JSON.stringify(tampered, null, 2));

    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'v2');

    const reloaded = loadProject(projectDir);
    assert.throws(
      () => reloaded.engine.restore(s1.id, reloaded.workspace),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_SNAPSHOT'
    );
    assert.equal(fs.readFileSync(path.join(projectDir, 'a.txt'), 'utf8'), 'v2');
  });

  it('supports optional backup folder sync on push and stops cleanly when backup folder is missing', () => {
    const projectDir = makeTempDir('commitx-proj-');
    const backupDir = path.join(makeTempDir('commitx-backup-'), 'MyDrive', 'CommitX-App');

    const initRes = initProject(projectDir, {
      storageType: 'local',
      backupPath: backupDir,
    });
    assert.equal(initRes.created, true);
    assert.equal(initRes.config.backupPath, path.resolve(backupDir));

    fs.writeFileSync(path.join(projectDir, 'index.js'), 'console.log(1);');
    const loaded1 = loadProject(projectDir);
    const p1 = loaded1.engine.push(loaded1.workspace.scan());
    assert.equal(p1.pushed, true);
    assert.equal(p1.autoCommitted, true);
    assert.equal(fs.existsSync(path.join(backupDir, 'snapshots', `${p1.snapshot.id}.json`)), true);

    // Local commit still works even when backup folder disappears
    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.writeFileSync(path.join(projectDir, 'index.js'), 'console.log(2);');

    const loaded2 = loadProject(projectDir);
    assert.equal(loaded2.engine.getBackupState().state, 'missing');
    assert.throws(
      () => loaded2.engine.push(loaded2.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
    // Local commit still succeeds offline!
    const localCommit = loaded2.engine.commit(loaded2.workspace.scan());
    assert.equal(localCommit.created, true);
  });

  it('detects backup already ahead when a second project folder pushes to the same backup folder', () => {
    const projectA = makeTempDir('commitx-machineA-');
    const projectB = makeTempDir('commitx-machineB-');
    const sharedBackup = path.join(makeTempDir('commitx-shared-backup-'), 'shared-backup');

    initProject(projectA, { storageType: 'local', backupPath: sharedBackup });
    initProject(projectB, { storageType: 'local', backupPath: sharedBackup });

    fs.writeFileSync(path.join(projectA, 'app.js'), 'v1 from A');
    const loadedA = loadProject(projectA);
    const pA = loadedA.engine.push(loadedA.workspace.scan());
    assert.equal(pA.pushed, true);

    // Project B tries to push to the same backup without syncing -> backup already ahead!
    fs.writeFileSync(path.join(projectB, 'app.js'), 'v1 from B');
    const loadedB = loadProject(projectB);
    assert.equal(loadedB.engine.getBackupState().state, 'changed-elsewhere');
    assert.throws(
      () => loadedB.engine.push(loadedB.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_CHANGED_ELSEWHERE'
    );
    // Backup still has only Project A's snapshot
    const backupSnaps = fs.readdirSync(path.join(sharedBackup, 'snapshots'));
    assert.deepEqual(backupSnaps, [`${pA.snapshot.id}.json`]);
  });

  it('refuses disk push when an object inside the backup folder is corrupted', () => {
    const projectDir = makeTempDir('commitx-corrupt-bk-');
    const backupDir = path.join(makeTempDir('commitx-bk-store-'), 'vault-backup');

    initProject(projectDir, { storageType: 'local', backupPath: backupDir });
    fs.writeFileSync(path.join(projectDir, 'keep.txt'), 'unchanged');
    fs.writeFileSync(path.join(projectDir, 'edit.txt'), 'v1');

    const loaded1 = loadProject(projectDir);
    const p1 = loaded1.engine.push(loaded1.workspace.scan());
    const keepHash = p1.snapshot.files['keep.txt'];

    // Corrupt keep.txt inside the backup folder
    const backupObjPath = path.join(backupDir, 'objects', keepHash.slice(0, 2), keepHash.slice(2));
    fs.writeFileSync(backupObjPath, 'CORRUPTED BACKUP OBJECT');

    fs.writeFileSync(path.join(projectDir, 'edit.txt'), 'v2');
    const loaded2 = loadProject(projectDir);
    assert.throws(
      () => loaded2.engine.push(loaded2.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_OBJECT'
    );

    // New snapshot was NOT written to backup
    assert.equal(fs.readdirSync(path.join(backupDir, 'snapshots')).length, 1);
  });

  it('allows setting a backup folder later with setProjectBackup without wiping local snapshots', () => {
    const projectDir = makeTempDir();
    const backupDir = path.join(makeTempDir(), 'late-backup');

    initProject(projectDir, { storageType: 'local' });
    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'local first');
    const loaded1 = loadProject(projectDir);
    const c1 = loaded1.engine.commit(loaded1.workspace.scan());

    // Push before backup is set fails with NO_BACKUP_CONFIGURED
    assert.throws(
      () => loaded1.engine.push(loaded1.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'NO_BACKUP_CONFIGURED'
    );

    setProjectBackup(projectDir, backupDir);
    const loaded2 = loadProject(projectDir);
    const pushed = loaded2.engine.push(loaded2.workspace.scan());
    assert.equal(pushed.pushed, true);
    assert.equal(pushed.autoCommitted, false);
    assert.equal(pushed.copiedSnapshots, 1);
    assert.equal(fs.existsSync(path.join(backupDir, 'snapshots', `${c1.snapshot.id}.json`)), true);
  });

  it('ignores OS/Drive metadata files like desktop.ini inside snapshots directory', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });
    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'hello');

    const { engine, workspace, storePath } = loadProject(projectDir);
    const s1 = engine.commit(workspace.scan()).snapshot;

    fs.writeFileSync(path.join(storePath, 'snapshots', 'desktop.ini'), '[.ShellClassInfo]');
    fs.writeFileSync(path.join(storePath, 'snapshots', 'orphaned.tmp-12345'), 'partial');

    const reloaded = loadProject(projectDir);
    const history = reloaded.engine.history();
    assert.equal(history.length, 1);
    assert.equal(history[0].id, s1.id);
  });

  it('atomicWriteFile overwrites target cleanly and leaves no temp files', () => {
    const dir = makeTempDir();
    const target = path.join(dir, 'nested', 'state.json');

    atomicWriteFile(target, '{"v":1}');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}');

    atomicWriteFile(target, '{"v":2}');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2}');

    const files = fs.readdirSync(path.join(dir, 'nested'));
    assert.deepEqual(files, ['state.json']);
  });

  it('DiskWorkspace refuses any path escaping the project folder on apply', () => {
    const projectDir = makeTempDir();
    const workspace = new DiskWorkspace(projectDir);

    assert.throws(
      () => workspace.apply(new Map([['../outside.txt', Buffer.from('evil')]])),
      (err) => err.code === 'INVALID_PATH'
    );
  });

  it('persists maxSizeMb in config.json and refuses disk commit exceeding limit', () => {
    const projectDir = makeTempDir();
    const initRes = initProject(projectDir, {
      storageType: 'local',
      maxSizeMb: 0.5,
      register: false,
    });
    assert.equal(initRes.created, true);
    assert.equal(initRes.config.maxSizeMb, 0.5);

    fs.writeFileSync(path.join(projectDir, 'small.txt'), 'hello');
    const loaded1 = loadProject(projectDir);
    assert.equal(loaded1.engine.commit(loaded1.workspace.scan()).created, true);

    fs.writeFileSync(path.join(projectDir, 'big.bin'), crypto.randomBytes(700 * 1024));
    const loaded2 = loadProject(projectDir);
    assert.throws(
      () => loaded2.engine.commit(loaded2.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );
    assert.equal(loaded2.engine.history().length, 1);
  });

  it('rejects non-numeric, null, zero, or negative maxSizeMb in config.json with INVALID_CONFIG', () => {
    for (const badVal of [-3, 0, '50', null, true]) {
      const projectDir = makeTempDir();
      initProject(projectDir, { storageType: 'local', maxSizeMb: 10, register: false });
      const cfgPath = path.join(projectDir, '.commitx', 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.maxSizeMb = badVal;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

      assert.throws(
        () => loadProject(projectDir),
        (err) => err instanceof CommitXError && err.code === 'INVALID_CONFIG',
        `Expected INVALID_CONFIG for maxSizeMb=${JSON.stringify(badVal)}`
      );
    }
  });

  it('cleans up stale .tmp-* files older than 10 minutes on commit/push while preserving fresh concurrent .tmp-* files', () => {
    const projectDir = makeTempDir('commitx-tmp-clean-');
    const backupDir = path.join(makeTempDir('commitx-tmp-bk-'), 'backup');
    initProject(projectDir, {
      storageType: 'local',
      backupPath: backupDir,
      maxSizeMb: 20,
      register: false,
    });

    const storeObjSub = path.join(projectDir, '.commitx', 'objects', 'ab');
    fs.mkdirSync(storeObjSub, { recursive: true });
    const oldTmp = path.join(storeObjSub, 'cdef.tmp-1111-old');
    const freshTmp = path.join(storeObjSub, 'cdef.tmp-2222-fresh');
    fs.writeFileSync(oldTmp, 'stale partial');
    fs.writeFileSync(freshTmp, 'concurrent writer');

    // Backdate oldTmp by 15 minutes
    const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000);
    fs.utimesSync(oldTmp, fifteenMinAgo, fifteenMinAgo);

    fs.writeFileSync(path.join(projectDir, 'hello.txt'), 'world');
    const loaded = loadProject(projectDir);
    const pushed = loaded.engine.push(loaded.workspace.scan());
    assert.equal(pushed.pushed, true);

    assert.equal(fs.existsSync(oldTmp), false, 'Old .tmp-* file (>10m) should be removed');
    assert.equal(fs.existsSync(freshTmp), true, 'Fresh .tmp-* file must be preserved');
  });

  it('leaves zero objects, snapshots, or temp files when first commit exceeds maxSizeMb, and allows deduplicated re-commit within limit', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local', maxSizeMb: 0.5, register: false });

    fs.writeFileSync(path.join(projectDir, 'too-big.bin'), crypto.randomBytes(600 * 1024));
    const loaded1 = loadProject(projectDir);
    assert.throws(
      () => loaded1.engine.commit(loaded1.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );

    const storeRoot = path.join(projectDir, '.commitx');
    assert.deepEqual(fs.readdirSync(path.join(storeRoot, 'objects')), []);
    assert.deepEqual(fs.readdirSync(path.join(storeRoot, 'snapshots')), []);
    const allStoreNames = fs.readdirSync(storeRoot, { recursive: true }).map(String);
    assert.equal(allStoreNames.some((n) => n.includes('.tmp-')), false);

    fs.rmSync(path.join(projectDir, 'too-big.bin'));
    const payload = crypto.randomBytes(350 * 1024);
    fs.writeFileSync(path.join(projectDir, 'copy1.bin'), payload);
    const loaded2 = loadProject(projectDir);
    assert.equal(loaded2.engine.commit(loaded2.workspace.scan()).created, true);

    fs.writeFileSync(path.join(projectDir, 'copy2.bin'), payload);
    const loaded3 = loadProject(projectDir);
    assert.equal(loaded3.engine.commit(loaded3.workspace.scan()).created, true);
    assert.equal(loaded3.engine.history().length, 2);
  });

  it('ignores custom local store and backup folders inside the project across scan, commit, status, and diff (case, trailing slash, relative paths)', () => {
    const projectDir = makeTempDir('commitx-inproj-');
    // Initialize with relative, mixed-case, trailing-slash local store AND backup inside project
    const initRes = initProject(projectDir, {
      storageType: 'local',
      storePath: './LocalStore/',
      backupPath: './MyBackup/',
      maxSizeMb: 20,
      register: false,
    });
    assert.equal(initRes.created, true);

    fs.writeFileSync(path.join(projectDir, 'app.js'), 'console.log("v1");\n');

    // Status before commit must NOT include LocalStore/ or MyBackup/
    const l1 = loadProject(projectDir);
    const scanned1 = l1.workspace.scan();
    assert.deepEqual([...scanned1.keys()], ['app.js']);

    const st1 = l1.engine.status(scanned1);
    assert.deepEqual(st1.diff.added, ['app.js']);

    // Commit + Push (which creates objects & snapshots inside BOTH ./LocalStore and ./MyBackup)
    const p1 = l1.engine.push(scanned1, { message: 'v1' });
    assert.equal(p1.pushed, true);
    assert.deepEqual(Object.keys(p1.snapshot.files), ['app.js']);

    // Re-scan after both LocalStore/ and MyBackup/ contain objects & snapshots:
    // neither folder may appear in scan, status, commit, or diff!
    const l2 = loadProject(projectDir);
    const scanned2 = l2.workspace.scan();
    assert.deepEqual([...scanned2.keys()], ['app.js']);

    const st2 = l2.engine.status(scanned2);
    assert.equal(st2.hasChanges, false);
    assert.deepEqual(st2.diff, { added: [], modified: [], removed: [] });

    const cNoop = l2.engine.commit(scanned2);
    assert.equal(cNoop.created, false);

    // Even if passed directly into engine.status/diff/commit with different letter case,
    // both custom folders must still be ignored cleanly.
    const diffWithUpper = l2.engine.diff(p1.snapshot.id, {
      'app.js': 'console.log("v1");\n',
      'LOCALSTORE/objects/ab/cdef': 'internal',
      'localstore/snapshots/123.json': 'internal',
      'MYBACKUP/objects/ab/cdef': 'internal',
      'mybackup/snapshots/123.json': 'internal',
    });
    assert.equal(diffWithUpper.isEmpty, true);

    // Restoring snapshot must NOT delete either LocalStore/ or MyBackup/!
    fs.writeFileSync(path.join(projectDir, 'app.js'), 'mutated\n');
    l2.engine.restore(p1.snapshot.id, l2.workspace);
    assert.equal(fs.readFileSync(path.join(projectDir, 'app.js'), 'utf8'), 'console.log("v1");\n');
    assert.equal(fs.existsSync(path.join(projectDir, 'LocalStore', 'objects')), true);
    assert.equal(fs.existsSync(path.join(projectDir, 'MyBackup', 'snapshots')), true);
  });

  it('keeps a newly configured backup folder empty until first push and reports a friendly message when backup holds another project history', () => {
    const projectA = makeTempDir('commitx-pa-');
    const projectB = makeTempDir('commitx-pb-');
    const backupDir = path.join(makeTempDir('commitx-bk-empty-'), 'n2backup');

    initProject(projectA, { storageType: 'local', backupPath: backupDir, maxSizeMb: 50, register: false });
    fs.writeFileSync(path.join(projectA, 'a.txt'), 'hello');
    const lA1 = loadProject(projectA);
    lA1.engine.commit(lA1.workspace.scan(), { message: 'first' });

    // Before push: backup folder exists (or has no objects/snapshots yet -> empty!)
    const beforeEntries = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
    assert.deepEqual(beforeEntries, []);

    // After push: objects and snapshot appear in backup, and status shows 0 unpushed
    const lA2 = loadProject(projectA);
    const pA = lA2.engine.push(lA2.workspace.scan());
    assert.equal(pA.pushed, true);
    assert.equal(fs.existsSync(path.join(backupDir, 'objects')), true);
    assert.equal(fs.existsSync(path.join(backupDir, 'snapshots', `${pA.snapshot.id}.json`)), true);

    const stAfter = loadProject(projectA).engine.status(loadProject(projectA).workspace.scan());
    assert.equal(stAfter.unpushedCount, 0);

    // Different project B points at the same backup -> friendly message on push
    initProject(projectB, { storageType: 'local', backupPath: backupDir, maxSizeMb: 50, register: false });
    fs.writeFileSync(path.join(projectB, 'b.txt'), 'other project');
    const lB = loadProject(projectB);
    assert.throws(
      () => lB.engine.push(lB.workspace.scan()),
      (err) =>
        err instanceof CommitXError &&
        err.code === 'STORAGE_CHANGED_ELSEWHERE' &&
        /another project's history\. Choose an empty folder\./i.test(err.message)
    );
  });
});
