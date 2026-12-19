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

  it('returns a defined message without crashing when pushing an empty folder', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const result = engine.push({});
    assert.equal(result.created, false);
    assert.equal(result.emptyFolder, true);
    assert.match(result.reason, /empty|no files/i);
    assert.deepEqual(engine.history(), []);
  });

  it('pushes files, generates an auto message, and verifies every object', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage, {
      now: () => '2026-12-19T18:00:00.000Z',
    });

    const res1 = engine.push({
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

    const res2 = engine.push({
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

    const res = engine.push({ 'README.md': '# Hello' }, { message: 'Initial docs' });
    assert.equal(res.created, true);
    assert.equal(res.snapshot.message, 'Initial docs');
  });

  it('refuses to create a duplicate snapshot when nothing changed', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const first = engine.push({ 'a.txt': 'hello' });
    assert.equal(first.created, true);

    const second = engine.push({ 'a.txt': 'hello' });
    assert.equal(second.created, false);
    assert.match(second.reason, /nothing to push/i);
    assert.equal(engine.history().length, 1);
  });

  it('deduplicates identical content across files and pushes', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const res1 = engine.push({
      'a.txt': 'identical content',
      'b.txt': 'identical content',
    });
    assert.equal(res1.created, true);
    assert.equal(res1.objectsStored, 1);
    assert.equal(res1.objectsReused, 1);
    assert.equal(storage.objectCount, 1);

    // Same content saved again -> no new snapshot, still 1 object
    const res2 = engine.push({
      'a.txt': 'identical content',
      'b.txt': 'identical content',
    });
    assert.equal(res2.created, false);
    assert.equal(engine.history().length, 1);
    assert.equal(storage.objectCount, 1);

    // Adding a third file with the same content creates a snapshot but reuses the object
    const res3 = engine.push({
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

    const pushed = engine.push(workspace.scan());
    assert.equal(pushed.created, true);
    assert.equal(pushed.snapshot.files['empty.txt'], sha256(Buffer.alloc(0)));

    workspace.apply(new Map([['empty.txt', Buffer.from('mutated')]]));
    engine.restore(pushed.snapshot.id, workspace);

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

    const pushed = engine.push(workspace.scan());
    assert.equal(pushed.created, true);

    workspace.apply(new Map());
    engine.restore(pushed.snapshot.id, workspace);

    const restored = workspace.scan();
    assert.equal(restored.has(fileName), true);
    assert.deepEqual(restored.get(fileName), content);
  });

  it('round-trips arbitrary binary bytes (0x00..0xFF) identically', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const workspace = new MemoryWorkspace({ 'data.bin': allBytes });

    const pushed = engine.push(workspace.scan());
    workspace.apply(new Map());
    engine.restore(pushed.snapshot.id, workspace);

    assert.deepEqual(workspace.scan().get('data.bin'), allBytes);
  });

  it('round-trips a ~5 MB file identically', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const fiveMb = crypto.randomBytes(5 * 1024 * 1024);
    const workspace = new MemoryWorkspace({ 'large.bin': fiveMb });

    const pushed = engine.push(workspace.scan());
    assert.equal(pushed.created, true);

    workspace.apply(new Map());
    engine.restore(pushed.snapshot.id, workspace);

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
        () => engine.push({ [badPath]: 'nope' }),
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

    const res = engine.push({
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

    const s1 = engine.push({ 'a.txt': '1' }, { message: 'first' }).snapshot;
    const s2 = engine.push({ 'a.txt': '2' }, { message: 'second' }).snapshot;
    const s3 = engine.push({ 'a.txt': '3' }, { message: 'third' }).snapshot;

    const list = engine.history();
    assert.deepEqual(
      list.map((s) => s.id),
      [s3.id, s2.id, s1.id]
    );
  });

  it('returns an empty diff for two identical snapshots', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const s1 = engine.push({ 'a.txt': 'same', 'b.txt': 'data' }).snapshot;
    const res = engine.diffSnapshots(s1.id, s1.id);

    assert.equal(res.isEmpty, true);
    assert.deepEqual(res.diff, { added: [], modified: [], removed: [] });
  });

  it('reports added, removed, and modified files together accurately in diff', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);

    const s1 = engine.push({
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

    const s1 = engine.push(workspace.scan()).snapshot;

    workspace.apply(
      new Map([
        ['app.js', Buffer.from('v2')],
        ['notes.txt', Buffer.from('changed')],
        ['extra.txt', Buffer.from('should be removed on restore')],
      ])
    );
    engine.push(workspace.scan());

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

    engine.push(workspace.scan());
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

    const s1 = engine.push(workspace.scan()).snapshot;

    // Modify working copy to verify nothing gets overwritten when restore fails
    workspace.apply(
      new Map([
        ['good.txt', Buffer.from('working good')],
        ['victim.txt', Buffer.from('working victim')],
      ])
    );

    // Corrupt the second object in storage
    const victimHash = s1.files['victim.txt'];
    storage.corruptObject(victimHash, Buffer.from('TAMPERED BYTES'));

    assert.throws(
      () => engine.restore(s1.id, workspace),
      (err) => err instanceof CommitXError && err.code === 'CORRUPTED_OBJECT'
    );

    // Pass 1 caught corruption before Pass 2 ran: even good.txt was NOT overwritten!
    const after = workspace.scan();
    assert.equal(after.get('good.txt').toString('utf8'), 'working good');
    assert.equal(after.get('victim.txt').toString('utf8'), 'working victim');
  });

  it('refuses restore when a snapshot manifest itself has been tampered with', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'file.txt': 'original' });

    const s1 = engine.push(workspace.scan()).snapshot;
    workspace.apply(new Map([['file.txt', Buffer.from('working')]]));

    // Tamper with snapshot message in storage without changing id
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

    const s1 = engine.push(workspace.scan()).snapshot;
    storage.deleteObject(s1.files['a.txt']);
    workspace.apply(new Map([['a.txt', Buffer.from('untouched')]]));

    assert.throws(
      () => engine.restore(s1.id, workspace),
      (err) => err instanceof CommitXError && err.code === 'MISSING_OBJECT'
    );
    assert.equal(workspace.scan().get('a.txt').toString('utf8'), 'untouched');
  });

  it('stops push and restore when storage is missing (unmounted)', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage);
    const workspace = new MemoryWorkspace({ 'a.txt': 'one' });

    const s1 = engine.push(workspace.scan()).snapshot;
    storage.setAvailable(false);

    assert.equal(engine.getStorageState().state, 'missing');

    assert.throws(
      () => engine.push({ 'a.txt': 'two' }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
    assert.throws(
      () => engine.restore(s1.id, workspace),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_MISSING'
    );
  });

  it('stops push and restore when storage changed elsewhere (another machine pushed)', () => {
    const sharedStorage = new MemoryStorage();
    const machineA = new CommitXEngine(sharedStorage);
    const wsA = new MemoryWorkspace({ 'app.js': 'v1' });

    const s1 = machineA.push(wsA.scan()).snapshot;

    // Machine B syncs from the same store at s1 and pushes s2
    const machineB = new CommitXEngine(sharedStorage, {
      lastSeenSnapshotId: s1.id,
    });
    const s2 = machineB.push({ 'app.js': 'v2 from B' }).snapshot;
    assert.notEqual(s2.id, s1.id);

    // Machine A still thinks latest is s1 -> changed-elsewhere!
    const stateA = machineA.getStorageState();
    assert.equal(stateA.state, 'changed-elsewhere');
    assert.equal(stateA.expected, s1.id);
    assert.equal(stateA.actual, s2.id);

    assert.throws(
      () => machineA.push({ 'app.js': 'v2 from A' }),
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
    const s1 = base.push({ 'a.txt': 'base' }).snapshot;

    // Simulate two machines writing divergent children of s1 concurrently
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
      () => reader.push({ 'a.txt': 'C' }),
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

    const s1 = engine.push(workspace.scan()).snapshot;
    workspace.apply(new Map());
    engine.restore(s1.id, workspace);

    assert.equal(workspace.scan().get('toString').toString('utf8'), 'content-1');
    assert.equal(workspace.scan().get('constructor').toString('utf8'), 'content-2');
  });

  it('enforces maxSizeMb on push, refuses before writing when over limit, and respects deduplication', () => {
    const storage = new MemoryStorage();
    const engine = new CommitXEngine(storage, { maxSizeMb: 1 });

    // Single payload > 1 MB is refused with ZERO objects/snapshots written
    const overLimit = Buffer.alloc(1.2 * 1024 * 1024, 0x61);
    assert.throws(
      () => engine.push({ 'huge.bin': overLimit }),
      (err) => err instanceof CommitXError && err.code === 'STORAGE_SIZE_LIMIT'
    );
    assert.equal(storage.objectCount, 0);
    assert.equal(engine.history().length, 0);

    // Two files sharing identical 600 KB bytes count only once (~0.6 MB < 1 MB) -> succeeds!
    const chunkA = crypto.randomBytes(600 * 1024);
    const res1 = engine.push({ 'a.bin': chunkA, 'a-copy.bin': chunkA });
    assert.equal(res1.created, true);
    assert.equal(storage.objectCount, 1);

    // Adding another unique 600 KB brings total to ~1.2 MB > 1 MB -> refused cleanly!
    const chunkB = crypto.randomBytes(600 * 1024);
    assert.throws(
      () => engine.push({ 'a.bin': chunkA, 'a-copy.bin': chunkA, 'b.bin': chunkB }),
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
