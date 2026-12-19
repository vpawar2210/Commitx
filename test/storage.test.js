import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { CommitXEngine, CommitXError, sha256 } from '../src/engine.js';
import {
  FolderStorage,
  DiskWorkspace,
  atomicWriteFile,
  initProject,
  loadProject,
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
    const pushed = loaded.engine.push(loaded.workspace.scan());
    assert.equal(pushed.created, true);

    const secondInit = initProject(projectDir, { storageType: 'local' });
    assert.equal(secondInit.created, false);
    assert.equal(secondInit.alreadyExists, true);
    assert.match(secondInit.warning, /already exists/i);

    const reloaded = loadProject(projectDir);
    const history = reloaded.engine.history();
    assert.equal(history.length, 1);
    assert.equal(history[0].id, pushed.snapshot.id);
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
    const pushed = engine.push(workspace.scan());
    const hash = sha256(content);

    const expectedObjPath = path.join(storePath, 'objects', hash.slice(0, 2), hash.slice(2));
    const expectedSnapPath = path.join(storePath, 'snapshots', `${pushed.snapshot.id}.json`);

    assert.equal(fs.existsSync(expectedObjPath), true);
    assert.equal(fs.existsSync(expectedSnapPath), true);
    assert.deepEqual(fs.readFileSync(expectedObjPath), content);

    // No leftover atomic temp files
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

    // Ignored folder should survive restore untouched
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'dep', 'keep.js'), 'keep');

    const { engine, workspace } = loadProject(projectDir);
    const s1 = engine.push(workspace.scan()).snapshot;
    assert.equal(s1.files['node_modules/dep/keep.js'], undefined);

    // Wipe tracked files and add an extra file
    fs.rmSync(path.join(projectDir, 'empty.txt'));
    fs.rmSync(unicodeFile);
    fs.writeFileSync(path.join(projectDir, 'large.bin'), 'clobbered');
    fs.writeFileSync(path.join(projectDir, 'extra-after.txt'), 'remove on restore');

    // Restore s1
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
    const s1 = engine.push(workspace.scan()).snapshot;

    // Modify working directory
    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'alpha-working');
    fs.writeFileSync(path.join(projectDir, 'b.txt'), 'beta-working');

    // Corrupt object for b.txt directly on disk
    const hashB = s1.files['b.txt'];
    const objPathB = path.join(storePath, 'objects', hashB.slice(0, 2), hashB.slice(2));
    fs.writeFileSync(objPathB, 'CORRUPTED ON DISK');

    const reloaded = loadProject(projectDir);
    assert.throws(
      () => reloaded.engine.restore(s1.id, reloaded.workspace),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_OBJECT'
    );

    // Working directory files were NOT touched!
    assert.equal(fs.readFileSync(path.join(projectDir, 'a.txt'), 'utf8'), 'alpha-working');
    assert.equal(fs.readFileSync(path.join(projectDir, 'b.txt'), 'utf8'), 'beta-working');
  });

  it('refuses restore on disk when a snapshot JSON file is corrupted', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });
    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'v1');

    const { engine, workspace, storePath } = loadProject(projectDir);
    const s1 = engine.push(workspace.scan()).snapshot;

    // Tamper with snapshot manifest on disk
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

  it('supports Drive-synced folder storage and stops cleanly when folder is missing (unmounted)', () => {
    const projectDir = makeTempDir('commitx-proj-');
    const driveStore = path.join(makeTempDir('commitx-drive-'), 'MyDrive', 'CommitX-App');

    const initRes = initProject(projectDir, {
      storageType: 'drive',
      storePath: driveStore,
    });
    assert.equal(initRes.created, true);
    assert.equal(initRes.config.storageType, 'drive');

    fs.writeFileSync(path.join(projectDir, 'index.js'), 'console.log(1);');
    const loaded1 = loadProject(projectDir);
    const s1 = loaded1.engine.push(loaded1.workspace.scan()).snapshot;
    assert.equal(fs.existsSync(path.join(driveStore, 'snapshots', `${s1.id}.json`)), true);

    // Simulate Drive unmounted / missing
    fs.rmSync(driveStore, { recursive: true, force: true });

    const loaded2 = loadProject(projectDir);
    assert.equal(loaded2.engine.getStorageState().state, 'missing');

    assert.throws(
      () => loaded2.engine.push(loaded2.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
    assert.throws(
      () => loaded2.engine.restore(s1.id, loaded2.workspace),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
  });

  it('detects changed-elsewhere when a second machine pushes to the same Drive folder', () => {
    const projectA = makeTempDir('commitx-machineA-');
    const driveStore = path.join(makeTempDir('commitx-shared-drive-'), 'shared-store');

    initProject(projectA, { storageType: 'drive', storePath: driveStore });
    fs.writeFileSync(path.join(projectA, 'app.js'), 'v1 from A');

    const loadedA1 = loadProject(projectA);
    const s1 = loadedA1.engine.push(loadedA1.workspace.scan()).snapshot;

    // Simulate Machine B pointing at the same Drive-synced folder and pushing s2
    const storageB = new FolderStorage(driveStore);
    const engineB = new CommitXEngine(storageB, {
      storageType: 'drive',
      lastSeenSnapshotId: s1.id,
    });
    const s2 = engineB.push({ 'app.js': 'v2 from B' }).snapshot;
    assert.notEqual(s2.id, s1.id);

    // Machine A tries to push or restore -> detects changed-elsewhere and stops!
    const loadedA2 = loadProject(projectA);
    const state = loadedA2.engine.getStorageState();
    assert.equal(state.state, 'changed-elsewhere');
    assert.equal(state.expected, s1.id);
    assert.equal(state.actual, s2.id);

    fs.writeFileSync(path.join(projectA, 'app.js'), 'v2 from A');
    assert.throws(
      () => loadedA2.engine.push(loadedA2.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_CHANGED_ELSEWHERE'
    );
    assert.throws(
      () => loadedA2.engine.restore(s1.id, loadedA2.workspace),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_CHANGED_ELSEWHERE'
    );
  });

  it('ignores OS/Drive metadata files like desktop.ini inside snapshots directory', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local' });
    fs.writeFileSync(path.join(projectDir, 'a.txt'), 'hello');

    const { engine, workspace, storePath } = loadProject(projectDir);
    const s1 = engine.push(workspace.scan()).snapshot;

    // Simulate Google Drive / Windows dropping desktop.ini inside snapshots/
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

  it('persists maxSizeMb in config.json and refuses disk push exceeding limit', () => {
    const projectDir = makeTempDir();
    const initRes = initProject(projectDir, {
      storageType: 'local',
      maxSizeMb: 0.5,
      register: false,
    });
    assert.equal(initRes.created, true);
    assert.equal(initRes.config.maxSizeMb, 0.5);

    // Small file fits easily
    fs.writeFileSync(path.join(projectDir, 'small.txt'), 'hello');
    const loaded1 = loadProject(projectDir);
    assert.equal(loaded1.engine.push(loaded1.workspace.scan()).created, true);

    // Adding a 700 KB file exceeds 0.5 MB limit -> refused with no new snapshot
    fs.writeFileSync(path.join(projectDir, 'big.bin'), crypto.randomBytes(700 * 1024));
    const loaded2 = loadProject(projectDir);
    assert.throws(
      () => loaded2.engine.push(loaded2.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );
    assert.equal(loaded2.engine.history().length, 1);
  });

  it('rejects corrupted negative maxSizeMb in config.json with INVALID_CONFIG', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local', maxSizeMb: 10, register: false });
    const cfgPath = path.join(projectDir, '.commitx', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.maxSizeMb = -3;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    assert.throws(
      () => loadProject(projectDir),
      (err) => err instanceof CommitXError && err.code === 'INVALID_CONFIG'
    );
  });

  it('leaves zero objects, snapshots, or temp files when first push exceeds maxSizeMb, and allows deduplicated re-push within limit', () => {
    const projectDir = makeTempDir();
    initProject(projectDir, { storageType: 'local', maxSizeMb: 0.5, register: false });

    // First push larger than limit -> refused with zero artifacts left on disk
    fs.writeFileSync(path.join(projectDir, 'too-big.bin'), crypto.randomBytes(600 * 1024));
    const loaded1 = loadProject(projectDir);
    assert.throws(
      () => loaded1.engine.push(loaded1.workspace.scan()),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );

    const storeRoot = path.join(projectDir, '.commitx');
    assert.deepEqual(fs.readdirSync(path.join(storeRoot, 'objects')), []);
    assert.deepEqual(fs.readdirSync(path.join(storeRoot, 'snapshots')), []);
    const allStoreNames = fs.readdirSync(storeRoot, { recursive: true }).map(String);
    assert.equal(allStoreNames.some((n) => n.includes('.tmp-')), false);

    // Push 350 KB within 0.5 MB limit, then add a duplicate 350 KB copy -> succeeds via deduplication
    fs.rmSync(path.join(projectDir, 'too-big.bin'));
    const payload = crypto.randomBytes(350 * 1024);
    fs.writeFileSync(path.join(projectDir, 'copy1.bin'), payload);
    const loaded2 = loadProject(projectDir);
    assert.equal(loaded2.engine.push(loaded2.workspace.scan()).created, true);

    fs.writeFileSync(path.join(projectDir, 'copy2.bin'), payload);
    const loaded3 = loadProject(projectDir);
    assert.equal(loaded3.engine.push(loaded3.workspace.scan()).created, true);
    assert.equal(loaded3.engine.history().length, 2);
  });
});
