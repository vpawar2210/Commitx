import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  CommitXEngine,
  CommitXError,
  sha256,
  diffFileMaps,
  computeSnapshotId,
} from '../src/engine.js';
import { MemoryStorage, MemoryWorkspace } from '../src/storage.js';

describe('CommitXEngine (memory adapter)', () => {
  it('starts with empty history and ready state on a fresh store', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    assert.deepEqual(engine.history(), []);
    assert.deepEqual(engine.getStorageState(), {
      state: 'ready',
      latestSnapshotId: null,
    });
  });

  it('returns a defined message without crashing when committing an empty folder', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const result = engine.commit({});
    assert.equal(result.created, false);
    assert.equal(result.emptyFolder, true);
    assert.match(result.reason, /empty|no files/i);
    assert.deepEqual(engine.history(), []);
  });

  it('commits files to local store, generates an auto message, and verifies every object', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage, {
      now: () => '2026-12-19T18:00:00.000Z',
    });

    const res1 = engine.commit({
      'app.js': 'console.log("v1");\n',
      'old.txt': 'remove me',
    });

    assert.equal(res1.created, true);
    assert.equal(res1.verifiedFiles, 2);
    assert.equal(res1.snapshot.parent, null);
    assert.equal(res1.snapshot.id, computeSnapshotId(res1.snapshot));
    assert.equal(
      res1.snapshot.message,
      '[auto] 2 files: app.js (added), old.txt (added)'
    );

    const res2 = engine.commit({
      'app.js': 'console.log("v2");\n',
      'style.css': 'body { color: cyan; }\n',
    });

    assert.equal(res2.created, true);
    assert.equal(res2.snapshot.parent, res1.snapshot.id);
    assert.equal(
      res2.snapshot.message,
      '[auto] 3 files: app.js (modified), style.css (added), old.txt (removed)'
    );
  });

  it('uses a custom commit message when provided', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const res = engine.commit({ 'README.md': '# Hello' }, { message: 'Initial docs' });
    assert.equal(res.created, true);
    assert.equal(res.snapshot.message, 'Initial docs');
  });

  it('refuses to create a duplicate snapshot when nothing changed', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const first = engine.commit({ 'a.txt': 'hello' });
    assert.equal(first.created, true);

    const second = engine.commit({ 'a.txt': 'hello' });
    assert.equal(second.created, false);
    assert.match(second.reason, /nothing to commit/i);
    assert.equal(engine.history().length, 1);
  });

  it('deduplicates identical content across files and commits', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const res1 = engine.commit({
      'a.txt': 'identical content',
      'b.txt': 'identical content',
    });
    assert.equal(res1.created, true);
    assert.equal(res1.objectsStored, 1);
    assert.equal(res1.objectsReused, 1);
    assert.equal(storage.objectCount, 1);

    // Same content saved again -> no new snapshot, still 1 object
    const res2 = engine.commit({
      'a.txt': 'identical content',
      'b.txt': 'identical content',
    });
    assert.equal(res2.created, false);
    assert.equal(engine.history().length, 1);
    assert.equal(storage.objectCount, 1);

    // Adding a third file with the same content creates a snapshot but reuses the object
    const res3 = engine.commit({
      'a.txt': 'identical content',
      'b.txt': 'identical content',
      'c.txt': 'identical content',
    });
    assert.equal(res3.created, true);
    assert.equal(res3.objectsStored, 0);
    assert.equal(res3.objectsReused, 1);
    assert.equal(storage.objectCount, 1);
  });

  it('saves and restores an empty (0-byte) file identically', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'empty.txt': Buffer.alloc(0) });

    const saved = engine.commit(workspace.scan());
    assert.equal(saved.created, true);
    assert.equal(saved.snapshot.files['empty.txt'], sha256(Buffer.alloc(0)));

    workspace.apply(new Map([['empty.txt', Buffer.from('mutated')]]));
    engine.restore(saved.snapshot.id, workspace);

    const restored = workspace.scan();
    assert.equal(restored.has('empty.txt'), true);
    assert.equal(restored.get('empty.txt').length, 0);
  });

  it('round-trips Unicode and emoji file names and content identically', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const fileName = '🚀_folder/café-日本語-🎉.txt';
    const content = Buffer.from('Hello 🌍 — こんにちは — résumé — 👨‍👩‍👧‍👦', 'utf8');
    const workspace = new MemoryWorkspace({ [fileName]: content });

    const saved = engine.commit(workspace.scan());
    assert.equal(saved.created, true);

    workspace.apply(new Map());
    engine.restore(saved.snapshot.id, workspace);

    const restored = workspace.scan();
    assert.equal(restored.has(fileName), true);
    assert.deepEqual(restored.get(fileName), content);
  });

  it('round-trips arbitrary binary bytes (0x00..0xFF) identically', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const workspace = new MemoryWorkspace({ 'data.bin': allBytes });

    const saved = engine.commit(workspace.scan());
    workspace.apply(new Map());
    engine.restore(saved.snapshot.id, workspace);

    assert.deepEqual(workspace.scan().get('data.bin'), allBytes);
  });

  it('round-trips a ~5 MB file identically', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const fiveMb = crypto.randomBytes(5 * 1024 * 1024);
    const workspace = new MemoryWorkspace({ 'large.bin': fiveMb });

    const saved = engine.commit(workspace.scan());
    assert.equal(saved.created, true);

    workspace.apply(new Map());
    engine.restore(saved.snapshot.id, workspace);

    const restored = workspace.scan().get('large.bin');
    assert.equal(restored.length, fiveMb.length);
    assert.equal(sha256(restored), sha256(fiveMb));
  });

  it('rejects hostile paths such as ../secret, absolute paths, and null bytes', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const hostilePaths = [
      '../secret',
      'a/../../secret.txt',
      '..\\secret.txt',
      '/etc/passwd',
      '\\windows\\system32\\cmd.exe',
      'C:\\secret.txt',
      'C:/secret.txt',
      'd:relative.txt',
      'file\0name.txt',
      '',
      '.',
      './file.txt',
      'dir/./file.txt',
      'dir/',
    ];

    for (const badPath of hostilePaths) {
      assert.throws(
        () => engine.commit({ [badPath]: 'nope' }),
        (err) => err instanceof CommitXError && err.code === 'INVALID_PATH',
        `Expected INVALID_PATH for "${badPath}"`
      );
    }

    assert.equal(engine.history().length, 0);
    assert.equal(storage.objectCount, 0);
  });

  it('skips ignored folders such as node_modules, .commitx, and dist', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const res = engine.commit({
      'src/index.js': 'export const ok = true;',
      'node_modules/pkg/index.js': 'ignored',
      '.commitx/config.json': 'ignored',
      'dist/bundle.js': 'ignored',
      'build/app.js': 'ignored',
    });

    assert.equal(res.created, true);
    assert.deepEqual(Object.keys(res.snapshot.files), ['src/index.js']);
  });

  it('lists history newest first even when snapshots share the exact same millisecond', () => {
    const storage = new MemoryStorage();
    const fixedTime = () => '2026-12-19T18:00:00.000Z';
    const engine = new CommitXEngine(storage, { now: fixedTime });

    const s1 = engine.commit({ 'a.txt': '1' }, { message: 'first' }).snapshot;
    const s2 = engine.commit({ 'a.txt': '2' }, { message: 'second' }).snapshot;
    const s3 = engine.commit({ 'a.txt': '3' }, { message: 'third' }).snapshot;

    const list = engine.history();
    assert.deepEqual(
      list.map((s) => s.id),
      [s3.id, s2.id, s1.id]
    );
  });

  it('returns an empty diff for two identical snapshots', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const s1 = engine.commit({ 'a.txt': 'same', 'b.txt': 'data' }).snapshot;
    const res = engine.diffSnapshots(s1.id, s1.id);

    assert.equal(res.isEmpty, true);
    assert.deepEqual(res.diff, { added: [], modified: [], removed: [] });
  });

  it('reports added, removed, and modified files together accurately in diff', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const s1 = engine.commit({
      'keep.txt': 'unchanged',
      'modify.txt': 'before',
      'remove.txt': 'gone soon',
    }).snapshot;

    const currentDiff = engine.diff(s1.id, {
      'keep.txt': 'unchanged',
      'modify.txt': 'after',
      'add.txt': 'brand new',
    });

    assert.equal(currentDiff.isEmpty, false);
    assert.deepEqual(currentDiff.diff, {
      added: ['add.txt'],
      modified: ['modify.txt'],
      removed: ['remove.txt'],
    });

    // Also works with a unique short ID prefix
    const prefixDiff = engine.diff(s1.id.slice(0, 7), {
      'keep.txt': 'unchanged',
      'modify.txt': 'after',
      'add.txt': 'brand new',
    });
    assert.deepEqual(prefixDiff.diff, currentDiff.diff);
  });

  it('restores exact files of an earlier snapshot and removes later additions', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({
      'app.js': 'v1',
      'notes.txt': 'keep me',
    });

    const s1 = engine.commit(workspace.scan()).snapshot;

    workspace.apply(
      new Map([
        ['app.js', Buffer.from('v2')],
        ['notes.txt', Buffer.from('changed')],
        ['extra.txt', Buffer.from('should be removed on restore')],
      ])
    );
    engine.commit(workspace.scan());

    engine.restore(s1.id, workspace);
    const restored = workspace.scan();

    assert.deepEqual([...restored.keys()].sort(), ['app.js', 'notes.txt']);
    assert.equal(restored.get('app.js').toString('utf8'), 'v1');
    assert.equal(restored.get('notes.txt').toString('utf8'), 'keep me');
  });

  it('refuses restore on unknown or malformed snapshot id and leaves workspace untouched', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'live.txt': 'do not touch' });

    engine.commit(workspace.scan());
    workspace.apply(new Map([['live.txt', Buffer.from('current work')]]));

    for (const badId of ['', 'abc', '../evil', 'zzzzzzzz', 'a'.repeat(65)]) {
      assert.throws(
        () => engine.restore(badId, workspace),
        (err) => err instanceof CommitXError && err.code === 'INVALID_SNAPSHOT_ID'
      );
    }

    assert.throws(
      () => engine.restore('0'.repeat(64), workspace),
      (err) => err instanceof CommitXError && err.code === 'SNAPSHOT_NOT_FOUND'
    );

    assert.equal(workspace.scan().get('live.txt').toString('utf8'), 'current work');
  });

  it('refuses restore when any stored object is corrupted and writes nothing to workspace', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({
      'good.txt': 'good content',
      'victim.txt': 'original content',
    });

    const s1 = engine.commit(workspace.scan()).snapshot;

    workspace.apply(
      new Map([
        ['good.txt', Buffer.from('working good')],
        ['victim.txt', Buffer.from('working victim')],
      ])
    );

    const victimHash = s1.files['victim.txt'];
    storage.corruptObject(victimHash, Buffer.from('TAMPERED BYTES'));

    assert.throws(
      () => engine.restore(s1.id, workspace),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_OBJECT'
    );

    const after = workspace.scan();
    assert.equal(after.get('good.txt').toString('utf8'), 'working good');
    assert.equal(after.get('victim.txt').toString('utf8'), 'working victim');
  });

  it('refuses restore when a snapshot manifest itself has been tampered with', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'file.txt': 'original' });

    const s1 = engine.commit(workspace.scan()).snapshot;
    workspace.apply(new Map([['file.txt', Buffer.from('working')]]));

    storage.corruptSnapshot(s1.id, { ...s1, message: 'tampered message' });

    assert.throws(
      () => engine.restore(s1.id, workspace),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_SNAPSHOT'
    );
    assert.equal(workspace.scan().get('file.txt').toString('utf8'), 'working');
  });

  it('refuses restore when a stored object is missing', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'a.txt': 'alpha' });

    const s1 = engine.commit(workspace.scan()).snapshot;
    storage.deleteObject(s1.files['a.txt']);
    workspace.apply(new Map([['a.txt', Buffer.from('untouched')]]));

    assert.throws(
      () => engine.restore(s1.id, workspace),
      (err) => err instanceof CommitXError && err.code === 'MISSING_OBJECT'
    );
    assert.equal(workspace.scan().get('a.txt').toString('utf8'), 'untouched');
  });

  it('reports CORRUPTED_SNAPSHOT naming the missing parent id when a middle snapshot is deleted', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'a.txt': 'v1' });

    const s1 = engine.commit(workspace.scan(), { message: 's1' }).snapshot;
    workspace.apply(new Map([['a.txt', Buffer.from('v2')]]));
    const s2 = engine.commit(workspace.scan(), { message: 's2' }).snapshot;
    workspace.apply(new Map([['a.txt', Buffer.from('v3')]]));
    const s3 = engine.commit(workspace.scan(), { message: 's3' }).snapshot;

    // Delete middle snapshot s2 directly from storage
    storage._snapshots.delete(s2.id);

    assert.throws(
      () => engine.restore(s3.id, workspace),
      (err) =>
        err instanceof CommitXError &&
        err.code === 'CORRUPTED_SNAPSHOT' &&
        err.message.includes(s2.id.slice(0, 7))
    );
    assert.equal(workspace.scan().get('a.txt').toString('utf8'), 'v3');
  });

  it('stops commit and restore when local storage is missing (unmounted)', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'a.txt': 'one' });

    const s1 = engine.commit(workspace.scan()).snapshot;
    storage.setAvailable(false);

    assert.equal(engine.getStorageState().state, 'missing');

    assert.throws(
      () => engine.commit({ 'a.txt': 'two' }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
    assert.throws(
      () => engine.restore(s1.id, workspace),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
  });

  it('stops commit and restore when local storage changed elsewhere', () => {
    const sharedStorage = new MemoryStorage();
    const machineA = new CommitXEngine(sharedStorage);
    const wsA = new MemoryWorkspace({ 'app.js': 'v1' });

    const s1 = machineA.commit(wsA.scan()).snapshot;

    const machineB = new CommitXEngine(sharedStorage, {
      lastSeenSnapshotId: s1.id,
    });
    const s2 = machineB.commit({ 'app.js': 'v2 from B' }).snapshot;
    assert.notEqual(s2.id, s1.id);

    const stateA = machineA.getStorageState();
    assert.equal(stateA.state, 'changed-elsewhere');
    assert.equal(stateA.expected, s1.id);
    assert.equal(stateA.actual, s2.id);

    assert.throws(
      () => machineA.commit({ 'app.js': 'v2 from A' }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_CHANGED_ELSEWHERE'
    );
    assert.throws(
      () => machineA.restore(s1.id, wsA),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_CHANGED_ELSEWHERE'
    );
  });

  it('detects concurrent forked tips in storage as changed-elsewhere', () => {
    const sharedStorage = new MemoryStorage();
    const base = new CommitXEngine(sharedStorage);
    const s1 = base.commit({ 'a.txt': 'base' }).snapshot;

    const childA = {
      version: 1,
      parent: s1.id,
      timestamp: '2026-12-19T19:00:00.000Z',
      message: 'branch A',
      files: { 'a.txt': sha256(Buffer.from('A')) },
    };
    const idA = computeSnapshotId(childA);
    sharedStorage.put(childA.files['a.txt'], Buffer.from('A'));
    sharedStorage.writeSnapshot(idA, { id: idA, ...childA });

    const childB = {
      version: 1,
      parent: s1.id,
      timestamp: '2026-12-19T19:00:01.000Z',
      message: 'branch B',
      files: { 'a.txt': sha256(Buffer.from('B')) },
    };
    const idB = computeSnapshotId(childB);
    sharedStorage.put(childB.files['a.txt'], Buffer.from('B'));
    sharedStorage.writeSnapshot(idB, { id: idB, ...childB });

    const reader = new CommitXEngine(sharedStorage, { lastSeenSnapshotId: idB });
    assert.equal(reader.getStorageState().state, 'changed-elsewhere');
    assert.throws(
      () => reader.commit({ 'a.txt': 'C' }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_CHANGED_ELSEWHERE'
    );
  });

  it('computes pure file-map diffs deterministically', () => {
    const diff = diffFileMaps(
      { 'b.txt': 'h1', 'a.txt': 'h2', 'c.txt': 'h3' },
      { 'd.txt': 'h4', 'a.txt': 'h2-new', 'c.txt': 'h3' }
    );
    assert.deepEqual(diff, {
      added: ['d.txt'],
      modified: ['a.txt'],
      removed: ['b.txt'],
    });
  });

  it('refuses restore if a crafted manifest with a valid hash contains a traversal path', () => {
    const storage = new MemoryStorage();
    const evilHash = sha256(Buffer.from('pwned'));
    storage.put(evilHash, Buffer.from('pwned'));

    const evilPayload = {
      version: 1,
      parent: null,
      timestamp: '2026-12-19T18:00:00.000Z',
      message: 'crafted hostile manifest',
      files: { '../escape.txt': evilHash },
    };
    const evilId = computeSnapshotId(evilPayload);
    storage.writeSnapshot(evilId, { id: evilId, ...evilPayload });

    const engine = new CommitXEngine(storage, { lastSeenSnapshotId: evilId });
    const workspace = new MemoryWorkspace({ 'safe.txt': 'untouched' });

    assert.throws(
      () => engine.restore(evilId, workspace),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_SNAPSHOT'
    );
    assert.equal(workspace.scan().get('safe.txt').toString('utf8'), 'untouched');
  });

  it('handles filenames matching Object.prototype keys safely (constructor, toString)', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({
      toString: 'content-1',
      constructor: 'content-2',
    });

    const s1 = engine.commit(workspace.scan()).snapshot;
    workspace.apply(new Map());
    engine.restore(s1.id, workspace);

    assert.equal(workspace.scan().get('toString').toString('utf8'), 'content-1');
    assert.equal(workspace.scan().get('constructor').toString('utf8'), 'content-2');
  });

  it('enforces maxSizeMb on commit, refuses before writing when over limit, and respects deduplication', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage, { maxSizeMb: 1 });

    const overLimit = Buffer.alloc(1.2 * 1024 * 1024, 0x61);
    assert.throws(
      () => engine.commit({ 'huge.bin': overLimit }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );
    assert.equal(storage.objectCount, 0);
    assert.equal(engine.history().length, 0);

    const chunkA = crypto.randomBytes(600 * 1024);
    const res1 = engine.commit({ 'a.bin': chunkA, 'a-copy.bin': chunkA });
    assert.equal(res1.created, true);
    assert.equal(storage.objectCount, 1);

    const chunkB = crypto.randomBytes(600 * 1024);
    assert.throws(
      () => engine.commit({ 'a.bin': chunkA, 'a-copy.bin': chunkA, 'b.bin': chunkB }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );
    assert.equal(storage.objectCount, 1);
    assert.equal(engine.history().length, 1);
  });

  it('rejects invalid maxSizeMb values cleanly', () => {
    const storage = new MemoryStorage();
    for (const bad of [0, -5, 'abc', NaN, Infinity, true]) {
      assert.throws(
        () => new CommitXEngine(storage, { maxSizeMb: bad }),
        (err) => err instanceof CommitXError && err.code === 'INVALID_INPUT'
      );
    }
  });
});

describe('CommitXEngine backup sync (push)', () => {
  it('refuses push with NO_BACKUP_CONFIGURED when no backup storage is set', () => {
    const local = new MemoryStorage();
    const engine = new CommitXEngine(local);

    assert.throws(
      () => engine.push({ 'a.txt': 'hello' }),
      (err) => err instanceof CommitXError && err.code === 'NO_BACKUP_CONFIGURED'
    );
    assert.equal(engine.history().length, 0);
  });

  it('auto-commits working changes and copies only missing verified objects and snapshots to backup', () => {
    const local = new MemoryStorage();
    const backup = new MemoryStorage();
    let syncedId = null;

    const engine = new CommitXEngine(local, {
      backupStorage: backup,
      lastSyncedSnapshotId: null,
      onSyncStateChange: (id) => {
        syncedId = id;
      },
    });

    // Push #1: auto-commits and copies objects + snapshot to backup
    const p1 = engine.push({ 'a.txt': 'alpha', 'b.txt': 'beta' });
    assert.equal(p1.pushed, true);
    assert.equal(p1.autoCommitted, true);
    assert.equal(p1.copiedObjects, 2);
    assert.equal(p1.verifiedObjects, 2);
    assert.equal(p1.copiedSnapshots, 1);
    assert.equal(syncedId, p1.snapshot.id);
    assert.equal(backup.objectCount, 2);
    assert.equal(backup.listSnapshots().length, 1);

    // Push #2 with no changes -> nothing to push, no duplicates
    const pNoop = engine.push({ 'a.txt': 'alpha', 'b.txt': 'beta' });
    assert.equal(pNoop.pushed, false);
    assert.match(pNoop.reason, /nothing to push/i);
    assert.equal(backup.listSnapshots().length, 1);

    // Commit locally first, then modify & push -> copies BOTH missing snapshots and only new objects
    const c2 = engine.commit({ 'a.txt': 'alpha-2', 'b.txt': 'beta' }, { message: 'local c2' });
    assert.equal(c2.created, true);
    assert.equal(backup.listSnapshots().length, 1);

    const p3 = engine.push(
      { 'a.txt': 'alpha-2', 'b.txt': 'beta', 'c.txt': 'gamma' },
      { message: 'auto c3' }
    );
    assert.equal(p3.pushed, true);
    assert.equal(p3.autoCommitted, true);
    assert.equal(p3.copiedSnapshots, 2); // c2 + c3
    assert.equal(p3.copiedObjects, 2); // only alpha-2 and gamma; beta already in backup
    assert.equal(backup.objectCount, 4);
    assert.equal(backup.listSnapshots().length, 3);
    assert.equal(syncedId, p3.snapshot.id);
  });

  it('refuses push when the backup folder is missing (unmounted)', () => {
    const local = new MemoryStorage();
    const backup = new MemoryStorage();
    const engine = new CommitXEngine(local, { backupStorage: backup });

    engine.push({ 'a.txt': 'v1' });
    backup.setAvailable(false);

    assert.equal(engine.getBackupState().state, 'missing');
    assert.throws(
      () => engine.push({ 'a.txt': 'v2' }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
  });

  it('refuses push when an existing object in the backup is corrupted and writes no new snapshot to backup', () => {
    const local = new MemoryStorage();
    const backup = new MemoryStorage();
    const engine = new CommitXEngine(local, { backupStorage: backup });

    const p1 = engine.push({ 'keep.txt': 'intact-v1', 'edit.txt': 'v1' });
    const keepHash = p1.snapshot.files['keep.txt'];

    // Corrupt keep.txt's object inside the backup store
    backup.corruptObject(keepHash, Buffer.from('CORRUPTED IN BACKUP'));

    assert.throws(
      () => engine.push({ 'keep.txt': 'intact-v1', 'edit.txt': 'v2' }),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_OBJECT'
    );

    // Backup still only has snapshot 1 (refused before writing snapshot 2)
    assert.equal(backup.listSnapshots().length, 1);
  });

  it('refuses push when projected size exceeds maxSizeMb without writing to local or backup', () => {
    const local = new MemoryStorage();
    const backup = new MemoryStorage();
    const engine = new CommitXEngine(local, {
      backupStorage: backup,
      maxSizeMb: 0.5,
    });

    const tooBig = crypto.randomBytes(600 * 1024);
    assert.throws(
      () => engine.push({ 'huge.bin': tooBig }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );
    assert.equal(local.objectCount, 0);
    assert.equal(backup.objectCount, 0);
    assert.equal(backup.listSnapshots().length, 0);
  });

  it('refuses push when the backup is already ahead (changed elsewhere)', () => {
    const localA = new MemoryStorage();
    const localB = new MemoryStorage();
    const sharedBackup = new MemoryStorage();

    const engineA = new CommitXEngine(localA, { backupStorage: sharedBackup });
    const p1 = engineA.push({ 'app.js': 'v1' });

    // Machine B starts synced at p1 and pushes v2 ahead of Machine A
    const engineB = new CommitXEngine(localB, {
      backupStorage: sharedBackup,
      lastSyncedSnapshotId: p1.snapshot.id,
    });
    engineB.commit({ 'app.js': 'v1' }); // local baseline on B
    // Directly write B's newer commit into sharedBackup simulating B ahead
    const bPayload = {
      version: 1,
      parent: p1.snapshot.id,
      timestamp: '2026-12-20T12:00:00.000Z',
      message: 'B ahead',
      files: { 'app.js': sha256(Buffer.from('v2 from B')) },
    };
    const bId = computeSnapshotId(bPayload);
    sharedBackup.put(bPayload.files['app.js'], Buffer.from('v2 from B'));
    sharedBackup.writeSnapshot(bId, { id: bId, ...bPayload });

    // Machine A tries to push -> backup is already ahead -> refused!
    assert.equal(engineA.getBackupState().state, 'changed-elsewhere');
    assert.throws(
      () => engineA.push({ 'app.js': 'v2 from A' }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_CHANGED_ELSEWHERE'
    );
    // Backup still has only p1 + bId (A did not overwrite or append)
    assert.equal(sharedBackup.listSnapshots().length, 2);
  });
});
