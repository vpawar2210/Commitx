import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CommitXEngine,
  sha256,
  diffFileMaps,
  canonicalManifestJson,
} from '../src/engine.js';
import {
  MemoryStorage,
  FolderStorage,
  DiskWorkspace,
  initProject,
  loadProject,
} from '../src/storage.js';
import { DEFAULT_IGNORES } from '../src/rules.js';

import { sha256File, sha256Bytes } from '../oracle/hash_oracle.js';
import { scanOracle } from '../oracle/scan_oracle.js';
import {
  buildFilesMapOracle,
  canonicalFilesJsonOracle,
} from '../oracle/manifest_oracle.js';
import { diffOracle } from '../oracle/diff_oracle.js';
import { restoreOracle } from '../oracle/restore_oracle.js';

function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, maxInclusive) {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function genRandomBytes(rng, maxLen) {
  const len = randInt(rng, 0, maxLen);
  const buf = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    buf[i] = Math.floor(rng() * 256);
  }
  return buf;
}

const SEGMENTS = ['alpha', 'beta', 'gamma', 'src', 'lib', 'docs', 'assets', 'nested', 'v1', 'util'];
const EXTS = ['.txt', '.js', '.json', '.bin', '.md'];

function genSafeTree(rng, minFiles = 1, maxFiles = 10) {
  const count = randInt(rng, minFiles, maxFiles);
  const files = new Map();
  const usedLower = new Set();
  const usedDirs = new Set();

  let attempts = 0;
  while (files.size < count && attempts < count * 8) {
    attempts += 1;
    const depth = randInt(rng, 0, 3);
    const parts = [];
    for (let d = 0; d < depth; d += 1) {
      parts.push(SEGMENTS[randInt(rng, 0, SEGMENTS.length - 1)]);
    }
    const fileName = `f${randInt(rng, 0, 99)}${EXTS[randInt(rng, 0, EXTS.length - 1)]}`;
    parts.push(fileName);
    const rel = parts.join('/');
    const lower = rel.toLowerCase();

    // Avoid file/directory path prefix collisions and case-colliding names
    if (usedLower.has(lower) || usedDirs.has(lower)) {
      continue;
    }
    let prefixConflict = false;
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      if (usedLower.has(prefix.toLowerCase())) {
        prefixConflict = true;
        break;
      }
    }
    if (prefixConflict) {
      continue;
    }

    prefix = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      usedDirs.add(prefix.toLowerCase());
    }
    usedLower.add(lower);
    files.set(rel, genRandomBytes(rng, 1024));
  }
  return files;
}

function writeTreeToDisk(rootDir, filesMap) {
  for (const [relPath, buf] of filesMap.entries()) {
    const full = path.join(rootDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Independent Reference Oracle Comparisons', () => {
  it('test_scan_matches_oracle: production scan matches independent scan_oracle on random trees', async () => {
    const rng = createRng(0x10a1c1e1);
    const baseTemp = makeTempDir('commitx-oracle-scan-');
    try {
      for (let trial = 0; trial < 15; trial += 1) {
        const dir = path.join(baseTemp, `tree-${trial}`);
        fs.mkdirSync(dir, { recursive: true });
        const tree = genSafeTree(rng, 1, 10);
        writeTreeToDisk(dir, tree);

        // Add ignored directories that both production and oracle should ignore
        fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'ignored');
        fs.mkdirSync(path.join(dir, '.commitx'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.commitx', 'config.json'), '{}');

        const workspace = new DiskWorkspace(dir);
        const prodScanned = workspace.scan();
        const prodNormalized = [...prodScanned.entries()]
          .map(([relPath, buf]) => ({
            path: relPath,
            size: buf.length,
            sha256: sha256(buf),
          }))
          .sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));

        const oracleEntries = await scanOracle(dir, { ignoreNames: DEFAULT_IGNORES });
        const oracleFiles = oracleEntries
          .filter((e) => e.type === 'file')
          .map(({ path: p, size, sha256: h }) => ({ path: p, size, sha256: h }));

        assert.deepEqual(prodNormalized, oracleFiles, `Scan mismatch on trial ${trial}`);
      }
    } finally {
      fs.rmSync(baseTemp, { recursive: true, force: true });
    }
  });

  it('test_manifest_canonical_matches_oracle: production manifest files map matches independent manifest_oracle and directory walk', async () => {
    const rng = createRng(0x20a1c1e2);
    const baseTemp = makeTempDir('commitx-oracle-manifest-');
    try {
      for (let trial = 0; trial < 15; trial += 1) {
        const dir = path.join(baseTemp, `proj-${trial}`);
        fs.mkdirSync(dir, { recursive: true });
        const tree = genSafeTree(rng, 2, 10);
        writeTreeToDisk(dir, tree);

        initProject(dir, { storageType: 'local', register: false });
        const { engine, workspace } = loadProject(dir);
        const res = engine.commit(workspace.scan(), { message: `trial-${trial}` });
        assert.equal(res.created, true);

        const oracleEntries = await scanOracle(dir, { ignoreNames: DEFAULT_IGNORES });
        const oracleFilesMap = buildFilesMapOracle(oracleEntries);

        // Compare canonical files map (README does not specify top-level JSON key order)
        assert.equal(
          canonicalFilesJsonOracle(res.snapshot.files),
          canonicalFilesJsonOracle(oracleFilesMap),
          `Manifest files map mismatch on trial ${trial}`
        );

        // Verify production manifest.files keys are already sorted in byte order
        const prodKeys = Object.keys(res.snapshot.files);
        const sortedKeys = [...prodKeys].sort((a, b) =>
          Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
        );
        assert.deepEqual(prodKeys, sortedKeys, `Manifest files keys not sorted on trial ${trial}`);

        // Verify canonicalManifestJson produces identical output regardless of input files key order
        const reversedFiles = Object.create(null);
        for (const k of [...prodKeys].reverse()) {
          reversedFiles[k] = res.snapshot.files[k];
        }
        assert.equal(
          canonicalManifestJson({ ...res.snapshot, files: reversedFiles }),
          canonicalManifestJson(res.snapshot)
        );
      }
    } finally {
      fs.rmSync(baseTemp, { recursive: true, force: true });
    }
  });

  it('test_hash_matches_node_crypto: production sha256 matches independent node:crypto stream and buffer hash', async () => {
    const rng = createRng(0x30a1c1e3);

    // 100 random byte buffers (including empty and arbitrary binary bytes)
    assert.equal(sha256(Buffer.alloc(0)), crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
    for (let i = 0; i < 100; i += 1) {
      const maxLen = i < 20 ? 32 : i < 80 ? 4096 : 65536;
      const buf = genRandomBytes(rng, maxLen);
      const prodHash = sha256(buf);
      const oracleHash = sha256Bytes(buf);
      const directNodeHash = crypto.createHash('sha256').update(buf).digest('hex');
      assert.equal(prodHash, oracleHash, `Buffer hash mismatch at index ${i}`);
      assert.equal(prodHash, directNodeHash, `Direct crypto mismatch at index ${i}`);
    }

    // 15 random files verified against independent streaming sha256File
    const tempDir = makeTempDir('commitx-oracle-hash-');
    try {
      for (let i = 0; i < 15; i += 1) {
        const buf = genRandomBytes(rng, 32768);
        const filePath = path.join(tempDir, `sample-${i}.bin`);
        fs.writeFileSync(filePath, buf);
        const streamDigest = await sha256File(filePath);
        assert.equal(sha256(fs.readFileSync(filePath)), streamDigest, `File hash mismatch at ${i}`);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('test_diff_matches_oracle: production diff matches independent diff_oracle on random manifest pairs', () => {
    const rng = createRng(0x40a1c1e4);
    const fixedClock = () => '2026-12-21T00:00:00.000Z';

    for (let trial = 0; trial < 60; trial += 1) {
      const treeA = genSafeTree(rng, 0, 8);
      const treeB = new Map();

      // Carry over a random subset of treeA (unchanged or modified) and add fresh files
      for (const [p, buf] of treeA.entries()) {
        const roll = rng();
        if (roll < 0.35) {
          treeB.set(p, buf);
        } else if (roll < 0.7) {
          treeB.set(p, Buffer.concat([buf, Buffer.from(`-mod-${trial}`)]));
        }
      }
      const extras = genSafeTree(rng, 0, 5);
      for (const [p, buf] of extras.entries()) {
        if (!treeB.has(p)) {
          treeB.set(p, buf);
        }
      }

      const mapA = Object.create(null);
      for (const [p, b] of treeA.entries()) mapA[p] = sha256Bytes(b);
      const mapB = Object.create(null);
      for (const [p, b] of treeB.entries()) mapB[p] = sha256Bytes(b);

      const prodDiff = diffFileMaps(mapA, mapB);
      const oracleDiff = diffOracle(mapA, mapB);

      assert.deepEqual(prodDiff.added, oracleDiff.added, `added mismatch at trial ${trial}`);
      assert.deepEqual(prodDiff.removed, oracleDiff.removed, `removed mismatch at trial ${trial}`);
      assert.deepEqual(prodDiff.modified, oracleDiff.changed, `modified/changed mismatch at trial ${trial}`);

      // Also cross-check through CommitXEngine.diffSnapshots when both trees are non-empty and distinct
      if (treeA.size > 0 && treeB.size > 0 && canonicalFilesJsonOracle(mapA) !== canonicalFilesJsonOracle(mapB)) {
        const engine = new CommitXEngine(new MemoryStorage(), { now: fixedClock });
        const c1 = engine.commit(treeA, { message: 'A' });
        const c2 = engine.commit(treeB, { message: 'B' });
        const snapDiff = engine.diffSnapshots(c1.snapshot.id, c2.snapshot.id);
        assert.deepEqual(snapDiff.diff.added, oracleDiff.added);
        assert.deepEqual(snapDiff.diff.removed, oracleDiff.removed);
        assert.deepEqual(snapDiff.diff.modified, oracleDiff.changed);
      }
    }
  });

  it('test_restore_result_matches_oracle: production restore matches independent restore_oracle byte-for-byte', async () => {
    const rng = createRng(0x50a1c1e5);
    const baseTemp = makeTempDir('commitx-oracle-restore-');
    try {
      for (let trial = 0; trial < 10; trial += 1) {
        const projDir = path.join(baseTemp, `proj-${trial}`);
        fs.mkdirSync(projDir, { recursive: true });
        const tree1 = genSafeTree(rng, 2, 8);
        writeTreeToDisk(projDir, tree1);

        initProject(projDir, { storageType: 'local', register: false });
        const { engine, workspace, storePath } = loadProject(projDir);
        const snap1 = engine.commit(workspace.scan(), { message: `snap1-${trial}` }).snapshot;

        // Mutate working tree for a second commit
        const tree2 = genSafeTree(rng, 2, 8);
        for (const relPath of tree1.keys()) {
          fs.rmSync(path.join(projDir, ...relPath.split('/')), { force: true });
        }
        writeTreeToDisk(projDir, tree2);
        engine.commit(workspace.scan(), { message: `snap2-${trial}` });

        // Restore snap1 via production into a fresh target dir AND via restoreOracle into another fresh dir
        const prodRestoreDir = path.join(baseTemp, `prod-out-${trial}`);
        const oracleRestoreDir = path.join(baseTemp, `oracle-out-${trial}`);
        fs.mkdirSync(prodRestoreDir, { recursive: true });
        fs.mkdirSync(oracleRestoreDir, { recursive: true });

        const prodTargetWorkspace = new DiskWorkspace(prodRestoreDir);
        engine.restore(snap1.id, prodTargetWorkspace);
        await restoreOracle(snap1.files, path.join(storePath, 'objects'), oracleRestoreDir);

        const prodWalk = await scanOracle(prodRestoreDir);
        const oracleWalk = await scanOracle(oracleRestoreDir);
        assert.deepEqual(prodWalk, oracleWalk, `Restored directory walk mismatch on trial ${trial}`);

        // Raw byte-for-byte comparison on every restored file
        for (const entry of oracleWalk) {
          const prodBytes = fs.readFileSync(path.join(prodRestoreDir, ...entry.path.split('/')));
          const oracleBytes = fs.readFileSync(path.join(oracleRestoreDir, ...entry.path.split('/')));
          assert.equal(Buffer.compare(prodBytes, oracleBytes), 0, `Byte mismatch on ${entry.path}`);
        }
      }
    } finally {
      fs.rmSync(baseTemp, { recursive: true, force: true });
    }
  });

  it('test_push_store_hashes_match_oracle: pushed backup objects match independent oracle hashes and manifest entries', async () => {
    const rng = createRng(0x60a1c1e6);
    const baseTemp = makeTempDir('commitx-oracle-push-');
    try {
      for (let trial = 0; trial < 8; trial += 1) {
        const projDir = path.join(baseTemp, `proj-${trial}`);
        const backupDir = path.join(baseTemp, `backup-${trial}`);
        fs.mkdirSync(projDir, { recursive: true });

        const tree1 = genSafeTree(rng, 2, 7);
        writeTreeToDisk(projDir, tree1);

        initProject(projDir, {
          storageType: 'local',
          backupPath: backupDir,
          register: false,
        });
        const { engine, workspace, storePath } = loadProject(projDir);
        const push1 = engine.push(workspace.scan(), { message: `push1-${trial}` });
        assert.equal(push1.pushed, true);

        // Second commit + push
        const extraFile = path.join(projDir, `added-${trial}.bin`);
        fs.writeFileSync(extraFile, genRandomBytes(rng, 2048));
        const push2 = engine.push(workspace.scan(), { message: `push2-${trial}` });
        assert.equal(push2.pushed, true);

        const backupObjectsDir = path.join(backupDir, 'objects');
        const backupStore = new FolderStorage(backupDir);
        const localStore = new FolderStorage(storePath);
        const backupSnapshots = backupStore.listSnapshots();
        assert.equal(backupSnapshots.length, 2);

        // Independently verify every object referenced in every backed-up manifest
        const checkedHashes = new Set();
        for (const snap of backupSnapshots) {
          for (const [relPath, expectedHash] of Object.entries(snap.files)) {
            const backupObjPath = path.join(backupObjectsDir, expectedHash.slice(0, 2), expectedHash.slice(2));
            assert.equal(fs.existsSync(backupObjPath), true, `Missing backup object for ${relPath}`);

            const oracleDigest = await sha256File(backupObjPath);
            assert.equal(oracleDigest, expectedHash, `Backup object hash mismatch for ${relPath}`);

            const localBytes = localStore.get(expectedHash);
            const backupBytes = fs.readFileSync(backupObjPath);
            assert.equal(Buffer.compare(localBytes, backupBytes), 0, `Backup bytes differ from local for ${relPath}`);
            checkedHashes.add(expectedHash);
          }
        }

        // Also independently walk every object file under backup/objects to confirm zero unverified/corrupt objects
        const allBackupObjs = await scanOracle(backupObjectsDir);
        assert.equal(allBackupObjs.length, checkedHashes.size);
        for (const objEntry of allBackupObjs) {
          const hashFromPath = objEntry.path.replace('/', '');
          assert.equal(objEntry.sha256, hashFromPath, `Backup object file path does not match oracle SHA-256`);
        }
      }
    } finally {
      fs.rmSync(baseTemp, { recursive: true, force: true });
    }
  });
});
