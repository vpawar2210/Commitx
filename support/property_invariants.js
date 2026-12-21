/**
 * Property-Based Invariants for CommitX (7 core invariants).
 *
 * Each exported function verifies one named invariant for a given deterministic seed
 * and throws an AssertionError with the failing seed if violated.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CommitXEngine,
  CommitXError,
  sha256,
  diffFileMaps,
  canonicalManifestJson,
} from '../src/engine.js';
import {
  MemoryStorage,
  MemoryWorkspace,
  FolderStorage,
  DiskWorkspace,
  initProject,
  loadProject,
} from '../src/storage.js';

import {
  createRng,
  randInt,
  pick,
  genFileTree,
  genOpSequence,
  applyOpSequence,
  genHostilePath,
  shuffle,
} from './property_generators.js';

function assertMapsByteEqual(mapA, mapB, context) {
  const keysA = [...mapA.keys()].sort();
  const keysB = [...mapB.keys()].sort();
  assert.deepEqual(keysA, keysB, `${context}: path sets differ`);
  for (const k of keysA) {
    assert.equal(Buffer.compare(mapA.get(k), mapB.get(k)), 0, `${context}: bytes differ for ${k}`);
  }
}

/**
 * Invariant 1: commit_idempotence
 * Committing twice with no changes refuses a duplicate snapshot and leaves
 * history unchanged; committing the same tree + timestamp from a fresh store
 * yields identical manifest hash and identical object hashes.
 */
export function commit_idempotence(seed) {
  const rng = createRng(seed ^ 0x11111111);
  const fixedNow = () => '2026-12-21T12:00:00.000Z';
  const tree = genFileTree(rng, { minFiles: 1, maxFiles: 8, maxBytes: 512 });

  const store1 = new MemoryStorage();
  const engine1 = new CommitXEngine(store1, { now: fixedNow });
  const c1 = engine1.commit(tree, { message: `seed-${seed}` });
  assert.equal(c1.created, true, `seed ${seed}: first commit must succeed`);

  // Second commit with identical content must not create a duplicate snapshot
  const c2 = engine1.commit(tree, { message: `seed-${seed}` });
  assert.equal(c2.created, false, `seed ${seed}: second identical commit must be a no-op`);
  assert.equal(c2.latestSnapshotId, c1.snapshot.id);
  assert.equal(engine1.history().length, 1);

  // Fresh store with same tree and timestamp produces content-identical manifest & objects
  const store2 = new MemoryStorage();
  const engine2 = new CommitXEngine(store2, { now: fixedNow });
  const cFresh = engine2.commit(tree, { message: `seed-${seed}` });
  assert.equal(cFresh.snapshot.id, c1.snapshot.id, `seed ${seed}: manifest hash mismatch`);
  assert.deepEqual(cFresh.snapshot.files, c1.snapshot.files, `seed ${seed}: object hashes mismatch`);
}

/**
 * Invariant 2: restore_roundtrip
 * snapshot -> restore to empty workspace -> commit into fresh store equals
 * original snapshot (identical files map, object hashes, and manifest ID).
 */
export function restore_roundtrip(seed, seedIndex = 0) {
  const rng = createRng(seed ^ 0x22222222);
  let tick = 0;
  const fixedNow = () => `2026-12-21T12:00:0${tick}.000Z`;
  const tree1 = genFileTree(rng, { minFiles: 1, maxFiles: 8, maxBytes: 512 });
  const ops = genOpSequence(rng, 4);
  const tree2 = applyOpSequence(tree1, ops, rng);

  const store = new MemoryStorage();
  const engine = new CommitXEngine(store, { now: fixedNow });
  const c1 = engine.commit(tree1, { message: 'snap-1' });
  tick = 1;
  engine.commit(tree2, { message: 'snap-2' });

  // Restore snap-1 into a fresh empty MemoryWorkspace and re-commit in a fresh engine
  const emptyWs = new MemoryWorkspace();
  engine.restore(c1.snapshot.id, emptyWs);
  assertMapsByteEqual(emptyWs.scan(), tree1, `seed ${seed} memory restore`);

  const roundtripEngine = new CommitXEngine(new MemoryStorage(), {
    now: () => c1.snapshot.timestamp,
  });
  const reCommit = roundtripEngine.commit(emptyWs.scan(), { message: c1.snapshot.message });
  assert.equal(reCommit.snapshot.id, c1.snapshot.id, `seed ${seed}: roundtrip manifest ID mismatch`);
  assert.deepEqual(reCommit.snapshot.files, c1.snapshot.files);

  // Also exercise real DiskWorkspace + FolderStorage every 25th seed
  if (seedIndex % 25 === 0) {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'commitx-prop-rt-'));
    try {
      const projDir = path.join(tempBase, 'proj');
      const restoreDir = path.join(tempBase, 'empty-restore');
      fs.mkdirSync(projDir, { recursive: true });
      fs.mkdirSync(restoreDir, { recursive: true });

      for (const [rel, buf] of tree1.entries()) {
        const full = path.join(projDir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, buf);
      }

      initProject(projDir, { storageType: 'local', register: false });
      const loaded = loadProject(projDir);
      const diskCommit = loaded.engine.commit(loaded.workspace.scan(), { message: 'disk-snap' });
      const targetWs = new DiskWorkspace(restoreDir);
      loaded.engine.restore(diskCommit.snapshot.id, targetWs);
      assertMapsByteEqual(targetWs.scan(), tree1, `seed ${seed} disk restore`);
    } finally {
      fs.rmSync(tempBase, { recursive: true, force: true });
    }
  }
}

/**
 * Invariant 3: push_hash_consistency
 * After push, every object hash in the backup store equals the local object hash,
 * equals sha256(backupBytes), and equals the manifest entry hash.
 */
export function push_hash_consistency(seed, seedIndex = 0) {
  const rng = createRng(seed ^ 0x33333333);
  let tick = 0;
  const fixedNow = () => `2026-12-21T13:00:${String(tick).padStart(2, '0')}.000Z`;

  const localStore = new MemoryStorage();
  const backupStore = new MemoryStorage();
  const engine = new CommitXEngine(localStore, {
    backupStorage: backupStore,
    now: fixedNow,
  });

  let curTree = genFileTree(rng, { minFiles: 1, maxFiles: 7, maxBytes: 512 });
  const steps = randInt(rng, 1, 3);
  for (let s = 0; s < steps; s += 1) {
    tick = s;
    const res = engine.push(curTree, { message: `step-${s}` });
    if (s === 0) {
      assert.equal(res.pushed, true, `seed ${seed}: initial push must succeed`);
    }
    curTree = applyOpSequence(curTree, genOpSequence(rng, 3), rng);
  }

  const backupSnaps = backupStore.listSnapshots();
  const localSnaps = localStore.listSnapshots();
  assert.equal(backupSnaps.length, localSnaps.length, `seed ${seed}: snapshot count mismatch`);

  for (const snap of backupSnaps) {
    for (const [relPath, expectedHash] of Object.entries(snap.files)) {
      assert.equal(backupStore.has(expectedHash), true, `seed ${seed}: backup missing ${relPath}`);
      const backupBytes = backupStore.get(expectedHash);
      const localBytes = localStore.get(expectedHash);
      assert.ok(backupBytes && localBytes, `seed ${seed}: null bytes for ${relPath}`);
      assert.equal(sha256(backupBytes), expectedHash, `seed ${seed}: backup hash mismatch for ${relPath}`);
      assert.equal(sha256(localBytes), expectedHash, `seed ${seed}: local hash mismatch for ${relPath}`);
      assert.equal(Buffer.compare(backupBytes, localBytes), 0, `seed ${seed}: backup/local bytes differ`);
    }
  }

  // Exercise FolderStorage disk push every 35th seed
  if (seedIndex % 35 === 0) {
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'commitx-prop-push-'));
    try {
      const projDir = path.join(tempBase, 'proj');
      const backupDir = path.join(tempBase, 'backup');
      fs.mkdirSync(projDir, { recursive: true });
      const diskTree = genFileTree(rng, { minFiles: 1, maxFiles: 5, maxBytes: 256 });
      for (const [rel, buf] of diskTree.entries()) {
        const full = path.join(projDir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, buf);
      }
      initProject(projDir, { storageType: 'local', backupPath: backupDir, register: false });
      const loaded = loadProject(projDir);
      const pushed = loaded.engine.push(loaded.workspace.scan(), { message: 'disk-push' });
      assert.equal(pushed.pushed, true);
      const bStore = new FolderStorage(backupDir);
      for (const [rel, h] of Object.entries(pushed.snapshot.files)) {
        const bBytes = bStore.get(h);
        const lBytes = loaded.storage.get(h);
        assert.equal(sha256(bBytes), h, `seed ${seed}: disk backup hash mismatch for ${rel}`);
        assert.equal(Buffer.compare(bBytes, lBytes), 0);
      }
    } finally {
      fs.rmSync(tempBase, { recursive: true, force: true });
    }
  }
}

/**
 * Invariant 4: corruption_detected (and no_silent_partial_restore per Override C)
 * Flipping one byte in any stored object OR tampering with a snapshot manifest
 * causes restore to fail with CORRUPTED_OBJECT / CORRUPTED_SNAPSHOT and leaves
 * the target workspace completely untouched.
 */
export function corruption_detected(seed) {
  const rng = createRng(seed ^ 0x44444444);
  const fixedNow = () => '2026-12-21T14:00:00.000Z';

  // Ensure at least one non-empty file so a 1-byte flip is always possible
  const tree1 = genFileTree(rng, { minFiles: 1, maxFiles: 7, maxBytes: 512 });
  const nonEmptyEntries = [...tree1.entries()].filter(([, buf]) => buf.length > 0);
  if (nonEmptyEntries.length === 0) {
    tree1.set('anchor.bin', Buffer.from([0x41, 0x42, 0x43, seed & 0xff]));
  }

  const store = new MemoryStorage();
  const engine = new CommitXEngine(store, { now: fixedNow });
  const c1 = engine.commit(tree1, { message: 'clean-snap' });
  const snap1 = c1.snapshot;

  // Target workspace holds distinct sentinel contents that must remain untouched
  const sentinelTree = new Map([
    ['sentinel_a.txt', Buffer.from(`untouched-a-${seed}`)],
    ['nested/sentinel_b.bin', Buffer.from([1, 2, 3, seed & 0xff])],
  ]);
  const ws = new MemoryWorkspace(sentinelTree);

  // Case A: flip 1 byte in a stored object
  const filePaths = Object.keys(snap1.files);
  const targetFile = pick(rng, filePaths);
  const targetHash = snap1.files[targetFile];
  const origBytes = store.get(targetHash);
  const corruptedBytes = origBytes.length > 0 ? Buffer.from(origBytes) : Buffer.from([0xff]);
  if (origBytes.length > 0) {
    const flipIdx = randInt(rng, 0, corruptedBytes.length - 1);
    corruptedBytes[flipIdx] ^= 0x01;
  }
  store.corruptObject(targetHash, corruptedBytes);

  assert.throws(
    () => engine.restore(snap1.id, ws),
    (err) => err instanceof CommitXError && err.code === 'CORRUPTED_OBJECT',
    `seed ${seed}: expected CORRUPTED_OBJECT on 1-byte object flip`
  );
  assertMapsByteEqual(ws.scan(), sentinelTree, `seed ${seed}: workspace touched after corrupted object`);

  // Restore clean object, then Case B: tamper with snapshot manifest
  store.corruptObject(targetHash, origBytes);
  const tamperedManifest = {
    ...snap1,
    message: `${snap1.message}-tampered`,
  };
  store.corruptSnapshot(snap1.id, tamperedManifest);

  assert.throws(
    () => engine.restore(snap1.id, ws),
    (err) => err instanceof CommitXError && err.code === 'CORRUPTED_SNAPSHOT',
    `seed ${seed}: expected CORRUPTED_SNAPSHOT on tampered manifest`
  );
  assertMapsByteEqual(ws.scan(), sentinelTree, `seed ${seed}: workspace touched after tampered manifest`);
}

/**
 * Invariant 5: determinism (Adjustment #6)
 * Same input + same seed + injected options.now with MemoryStorage produces
 * byte-identical canonical manifest JSON and snapshot ID, independent of input
 * key insertion order, TZ, LC_ALL, and cwd. (Does not test config.json createdAt.)
 */
export function determinism(seed) {
  const rng = createRng(seed ^ 0x55555555);
  const fixedTs = `2026-12-21T15:${String(seed % 60).padStart(2, '0')}:00.000Z`;
  const tree = genFileTree(rng, { minFiles: 2, maxFiles: 9, maxBytes: 256 });
  const entries = [...tree.entries()];

  const prevTz = process.env.TZ;
  const prevLc = process.env.LC_ALL;
  try {
    process.env.TZ = 'UTC';
    process.env.LC_ALL = 'C';
    const eng1 = new CommitXEngine(new MemoryStorage(), { now: () => fixedTs });
    const res1 = eng1.commit(new Map(entries));

    // Reorder input keys randomly and flip TZ / LC_ALL
    const shuffled = shuffle(rng, entries);
    process.env.TZ = 'Asia/Kolkata';
    process.env.LC_ALL = 'en_US.UTF-8';
    const eng2 = new CommitXEngine(new MemoryStorage(), { now: () => fixedTs });
    const res2 = eng2.commit(new Map(shuffled));

    assert.equal(res2.snapshot.id, res1.snapshot.id, `seed ${seed}: snapshot ID not deterministic`);
    assert.equal(
      canonicalManifestJson(res2.snapshot),
      canonicalManifestJson(res1.snapshot),
      `seed ${seed}: canonical manifest JSON not deterministic`
    );
    assert.equal(
      JSON.stringify(res2.snapshot),
      JSON.stringify(res1.snapshot),
      `seed ${seed}: serialized snapshot JSON not deterministic`
    );
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
    if (prevLc === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prevLc;
  }
}

/**
 * Invariant 6: path_safety (Overrides B & C)
 * Hostile paths CommitX claims to reject (.., absolute paths, null bytes,
 * drive letters, trailing separators, empty/dot segments) are always rejected
 * with INVALID_PATH and never write outside the target directory.
 */
export function path_safety(seed, seedIndex = 0) {
  const rng = createRng(seed ^ 0x66666666);
  const store = new MemoryStorage();
  const engine = new CommitXEngine(store, { now: () => '2026-12-21T16:00:00.000Z' });

  for (let i = 0; i < 6; i += 1) {
    const hostile = genHostilePath(rng);
    assert.throws(
      () => engine.commit(new Map([[hostile, Buffer.from('evil')]])),
      (err) => err instanceof CommitXError && err.code === 'INVALID_PATH',
      `seed ${seed} iter ${i}: hostile path ${JSON.stringify(hostile)} was not rejected`
    );
  }
  assert.equal(engine.history().length, 0, `seed ${seed}: hostile paths must not create snapshots`);

  // Also test DiskWorkspace.apply escape rejection on disk every 25th seed
  if (seedIndex % 25 === 0) {
    const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commitx-prop-path-'));
    const targetDir = path.join(outerDir, 'workspace');
    fs.mkdirSync(targetDir, { recursive: true });
    try {
      const ws = new DiskWorkspace(targetDir);
      for (let i = 0; i < 4; i += 1) {
        const hostile = genHostilePath(rng);
        assert.throws(
          () => ws.apply(new Map([[hostile, Buffer.from('escape')]])),
          (err) => err && err.code === 'INVALID_PATH',
          `seed ${seed}: DiskWorkspace.apply failed to reject ${JSON.stringify(hostile)}`
        );
      }
      assert.deepEqual(fs.readdirSync(targetDir), [], `seed ${seed}: targetDir must stay empty`);
      assert.deepEqual(fs.readdirSync(outerDir), ['workspace'], `seed ${seed}: write escaped targetDir`);
    } finally {
      fs.rmSync(outerDir, { recursive: true, force: true });
    }
  }
}

/**
 * Invariant 7: diff_path_set_symmetry
 * diff(A, B) and diff(B, A) reference the exact same changed path set:
 *   added(A, B) === removed(B, A)
 *   removed(A, B) === added(B, A)
 *   modified(A, B) === modified(B, A)
 */
export function diff_path_set_symmetry(seed) {
  const rng = createRng(seed ^ 0x77777777);
  const treeA = genFileTree(rng, { minFiles: 1, maxFiles: 8, maxBytes: 256 });
  const treeB = applyOpSequence(treeA, genOpSequence(rng, 5), rng);

  const mapA = Object.create(null);
  for (const [p, buf] of treeA.entries()) mapA[p] = sha256(buf);
  const mapB = Object.create(null);
  for (const [p, buf] of treeB.entries()) mapB[p] = sha256(buf);

  const ab = diffFileMaps(mapA, mapB);
  const ba = diffFileMaps(mapB, mapA);

  assert.deepEqual(ab.added, ba.removed, `seed ${seed}: added(A,B) !== removed(B,A)`);
  assert.deepEqual(ab.removed, ba.added, `seed ${seed}: removed(A,B) !== added(B,A)`);
  assert.deepEqual(ab.modified, ba.modified, `seed ${seed}: modified(A,B) !== modified(B,A)`);

  const setAB = [...new Set([...ab.added, ...ab.modified, ...ab.removed])].sort();
  const setBA = [...new Set([...ba.added, ...ba.modified, ...ba.removed])].sort();
  assert.deepEqual(setAB, setBA, `seed ${seed}: symmetric changed path set mismatch`);
}

export const ALL_INVARIANTS = Object.freeze([
  ['commit_idempotence', commit_idempotence],
  ['restore_roundtrip', restore_roundtrip],
  ['push_hash_consistency', push_hash_consistency],
  ['corruption_detected', corruption_detected],
  ['determinism', determinism],
  ['path_safety', path_safety],
  ['diff_path_set_symmetry', diff_path_set_symmetry],
]);
