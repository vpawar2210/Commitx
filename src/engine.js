/**
 * CommitX Core Engine
 *
 * Design Principle #4: This module NEVER touches the disk directly (no `node:fs`).
 * It interacts exclusively with a 6-method storage adapter:
 *   has, get, put, readSnapshot, writeSnapshot, listSnapshots
 */

import crypto from 'node:crypto';
import {
  DEFAULT_IGNORES,
  comparePaths,
  validateSafePath,
  shouldIgnore,
  buildAutoMessage,
} from './rules.js';

const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_PREFIX_RE = /^[0-9a-f]{4,64}$/i;

export class CommitXError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'CommitXError';
    this.code = code;
    this.details = details;
  }
}

export function isValidHash(value) {
  return typeof value === 'string' && HEX_64_RE.test(value);
}

export function isValidSnapshotIdPrefix(value) {
  return typeof value === 'string' && HEX_PREFIX_RE.test(value);
}

/**
 * Validates an optional maximum storage size in megabytes.
 * Returns `null` for unlimited, or a finite positive number.
 */
export function validateMaxSizeMb(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'boolean') {
    throw new CommitXError(
      'INVALID_INPUT',
      'Maximum storage size must be a positive number in MB (or blank for unlimited).'
    );
  }
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || num <= 0) {
    throw new CommitXError(
      'INVALID_INPUT',
      `Invalid maximum storage size "${String(value)}": expected a positive number in MB.`
    );
  }
  return num;
}

export function sha256(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Produces a deterministic canonical JSON string for the snapshot payload
 * (excluding `id` itself so `id = sha256(canonicalManifestJson(manifest))`).
 */
export function canonicalManifestJson(manifest) {
  const sortedFiles = Object.create(null);
  const rawFiles = manifest?.files ?? {};
  const keys = Object.keys(rawFiles).sort(comparePaths);
  for (const key of keys) {
    sortedFiles[key] = rawFiles[key];
  }

  const payload = {
    version: manifest.version,
    parent: manifest.parent ?? null,
    timestamp: manifest.timestamp,
    message: manifest.message,
    files: sortedFiles,
  };
  return JSON.stringify(payload);
}

export function computeSnapshotId(manifest) {
  return sha256(Buffer.from(canonicalManifestJson(manifest), 'utf8'));
}

/**
 * Compares two `path -> hash` maps and returns sorted lists of added,
 * modified, and removed paths.
 */
export function diffFileMaps(baseFiles = {}, targetFiles = {}) {
  const added = [];
  const modified = [];
  const removed = [];

  for (const filePath of Object.keys(targetFiles)) {
    if (!Object.hasOwn(baseFiles, filePath)) {
      added.push(filePath);
    } else if (baseFiles[filePath] !== targetFiles[filePath]) {
      modified.push(filePath);
    }
  }

  for (const filePath of Object.keys(baseFiles)) {
    if (!Object.hasOwn(targetFiles, filePath)) {
      removed.push(filePath);
    }
  }

  added.sort(comparePaths);
  modified.sort(comparePaths);
  removed.sort(comparePaths);

  return { added, modified, removed };
}

/**
 * Orders snapshots newest-first by following `parent` links from the tip(s).
 * Detects cycles and concurrent forks (multiple tips).
 */
export function resolveSnapshotOrder(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return { ordered: [], tips: [], missingParents: [], hasFork: false };
  }

  const byId = new Map();
  const referencedParents = new Set();

  for (const snap of snapshots) {
    if (!snap || !isValidHash(snap.id)) {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        'Snapshot store contains an entry with an invalid snapshot id.'
      );
    }
    byId.set(snap.id, snap);
    if (snap.parent !== null && snap.parent !== undefined) {
      referencedParents.add(snap.parent);
    }
  }

  const tips = snapshots.filter((s) => !referencedParents.has(s.id));
  if (tips.length === 0) {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      'Snapshot history contains a cycle and cannot be ordered safely.'
    );
  }

  const missingParents = [];
  for (const snap of snapshots) {
    if (snap.parent !== null && snap.parent !== undefined && !byId.has(snap.parent)) {
      missingParents.push({
        childId: snap.id,
        missingParentId: snap.parent,
      });
    }
  }

  const sortDesc = (a, b) => {
    if (a.timestamp !== b.timestamp) {
      return a.timestamp > b.timestamp ? -1 : 1;
    }
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  };

  tips.sort(sortDesc);

  const ordered = [];
  const visited = new Set();

  let cursor = tips[0];
  while (cursor) {
    if (visited.has(cursor.id)) {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        `Snapshot history contains a cycle at ${cursor.id.slice(0, 12)}.`
      );
    }
    visited.add(cursor.id);
    ordered.push(cursor);
    cursor = cursor.parent ? byId.get(cursor.parent) ?? null : null;
  }

  // Append any remaining snapshots (e.g. from forked tips or disconnected chains)
  const remaining = snapshots.filter((s) => !visited.has(s.id)).sort(sortDesc);
  ordered.push(...remaining);

  return {
    ordered,
    tips,
    missingParents,
    hasFork: missingParents.length === 0 && tips.length > 1,
  };
}

function wrapPathError(err) {
  if (err instanceof CommitXError) {
    return err;
  }
  if (err && err.code === 'INVALID_PATH') {
    return new CommitXError('INVALID_PATH', err.message);
  }
  return err;
}

/**
 * Validates structure, paths, hashes, and manifest SHA-256 of a snapshot object.
 */
export function verifySnapshotManifest(manifest, expectedId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      `Snapshot ${expectedId.slice(0, 12)} is not a valid manifest object.`
    );
  }

  if (manifest.version !== 1) {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      `Snapshot ${expectedId.slice(0, 12)} has unsupported version: ${String(manifest.version)}.`
    );
  }

  if (manifest.id !== expectedId) {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      `Snapshot id mismatch: expected ${expectedId.slice(0, 12)}, manifest claims ${String(manifest.id).slice(0, 12)}.`
    );
  }

  if (manifest.parent !== null && !isValidHash(manifest.parent)) {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      `Snapshot ${expectedId.slice(0, 12)} has an invalid parent hash.`
    );
  }

  if (typeof manifest.timestamp !== 'string' || typeof manifest.message !== 'string') {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      `Snapshot ${expectedId.slice(0, 12)} is missing valid timestamp or message.`
    );
  }

  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      `Snapshot ${expectedId.slice(0, 12)} has an invalid files map.`
    );
  }

  for (const [filePath, hash] of Object.entries(manifest.files)) {
    let normalized;
    try {
      normalized = validateSafePath(filePath);
    } catch (err) {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        `Snapshot ${expectedId.slice(0, 12)} contains unsafe path "${filePath}": ${err.message}`
      );
    }
    if (normalized !== filePath) {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        `Snapshot ${expectedId.slice(0, 12)} contains non-canonical path "${filePath}".`
      );
    }
    if (!isValidHash(hash)) {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        `Snapshot ${expectedId.slice(0, 12)} contains invalid hash for "${filePath}".`
      );
    }
  }

  const computedId = computeSnapshotId(manifest);
  if (computedId !== expectedId) {
    throw new CommitXError(
      'CORRUPTED_SNAPSHOT',
      `Snapshot ${expectedId.slice(0, 12)} failed manifest hash verification (computed ${computedId.slice(0, 12)}).`,
      { expectedId, computedId }
    );
  }

  return manifest;
}

function assertStorageAdapter(storage) {
  const required = ['has', 'get', 'put', 'readSnapshot', 'writeSnapshot', 'listSnapshots'];
  for (const method of required) {
    if (!storage || typeof storage[method] !== 'function') {
      throw new CommitXError(
        'INVALID_STORAGE',
        `Storage adapter is missing required method "${method}".`
      );
    }
  }
}

export class CommitXEngine {
  /**
   * @param {object} storage 6-method local storage adapter
   * @param {object} [options]
   * @param {'local'|'drive'} [options.storageType='local']
   * @param {string|null} [options.lastSeenSnapshotId=null]
   * @param {object|null} [options.backupStorage=null] Optional 6-method backup storage adapter
   * @param {string|null} [options.lastSyncedSnapshotId=null]
   * @param {number|null} [options.maxSizeMb=null]
   * @param {() => string} [options.now]
   * @param {string[]} [options.ignores]
   * @param {(snapshotId: string) => void} [options.onStateChange]
   * @param {(snapshotId: string) => void} [options.onSyncStateChange]
   */
  constructor(storage, options = {}) {
    assertStorageAdapter(storage);
    if (options.backupStorage !== undefined && options.backupStorage !== null) {
      assertStorageAdapter(options.backupStorage);
    }
    this.storage = storage;
    this.backupStorage = options.backupStorage ?? null;
    this.storageType = options.storageType ?? 'local';
    this.lastSeenSnapshotId =
      options.lastSeenSnapshotId === undefined ? null : options.lastSeenSnapshotId;
    this.lastSyncedSnapshotId =
      options.lastSyncedSnapshotId === undefined ? null : options.lastSyncedSnapshotId;
    this.now = options.now ?? (() => new Date().toISOString());
    this.ignores = options.ignores ?? DEFAULT_IGNORES;
    this.ignoredPrefixes = Array.isArray(options.ignoredPrefixes) ? options.ignoredPrefixes : [];
    this.onStateChange = options.onStateChange ?? null;
    this.onSyncStateChange = options.onSyncStateChange ?? null;
    this.maxSizeMb = validateMaxSizeMb(options.maxSizeMb);
    this.maxSizeBytes =
      this.maxSizeMb === null ? null : Math.floor(this.maxSizeMb * 1024 * 1024);
  }

  /**
   * Computes current store byte usage using only the 6-method storage adapter.
   */
  calculateStoreUsage(preloadedSnapshots = null, targetStorage = this.storage) {
    const snapshots = preloadedSnapshots ?? targetStorage.listSnapshots();
    const seenHashes = new Set();
    let objectBytes = 0;
    let snapshotBytes = 0;

    for (const snap of snapshots) {
      snapshotBytes += Buffer.byteLength(JSON.stringify(snap, null, 2) + '\n', 'utf8');
      for (const hash of Object.values(snap.files || {})) {
        if (!seenHashes.has(hash)) {
          seenHashes.add(hash);
          const buf = targetStorage.get(hash);
          if (buf) {
            objectBytes += buf.length;
          }
        }
      }
    }

    return {
      totalBytes: objectBytes + snapshotBytes,
      objectBytes,
      snapshotBytes,
      uniqueObjects: seenHashes.size,
      seenHashes,
    };
  }

  /**
   * Normalizes and validates input files (Map or plain Object) into
   * `{ files: Map<string, Buffer>, hashes: Record<string, string> }`.
   * Rejects any hostile path BEFORE applying ignore rules.
   */
  normalizeInputFiles(inputFiles) {
    const entries =
      inputFiles instanceof Map
        ? [...inputFiles.entries()]
        : inputFiles && typeof inputFiles === 'object'
          ? Object.entries(inputFiles)
          : null;

    if (!entries) {
      throw new CommitXError('INVALID_INPUT', 'Expected a Map or Object of project files.');
    }

    const files = new Map();
    const rawHashes = [];

    for (const [rawPath, rawContent] of entries) {
      let safePath;
      try {
        safePath = validateSafePath(rawPath);
      } catch (err) {
        throw wrapPathError(err);
      }

      if (shouldIgnore(safePath, this.ignores, this.ignoredPrefixes)) {
        continue;
      }

      let buffer;
      if (Buffer.isBuffer(rawContent)) {
        buffer = rawContent;
      } else if (rawContent instanceof Uint8Array) {
        buffer = Buffer.from(rawContent);
      } else if (typeof rawContent === 'string') {
        buffer = Buffer.from(rawContent, 'utf8');
      } else {
        throw new CommitXError(
          'INVALID_INPUT',
          `File content for "${safePath}" must be a Buffer, Uint8Array, or string.`
        );
      }

      files.set(safePath, buffer);
      rawHashes.push([safePath, sha256(buffer)]);
    }

    rawHashes.sort((a, b) => comparePaths(a[0], b[0]));
    const hashes = Object.create(null);
    for (const [filePath, hash] of rawHashes) {
      hashes[filePath] = hash;
    }

    return { files, hashes };
  }

  /**
   * Rule 3 — Safe backup state check.
   * Returns one of:
   *   { state: 'ready', latestSnapshotId }
   *   { state: 'missing', reason }
   *   { state: 'changed-elsewhere', reason, expected, actual }
   */
  getStorageState() {
    let snapshots;
    try {
      snapshots = this.storage.listSnapshots();
    } catch (err) {
      if (err instanceof CommitXError && err.code === 'STORAGE_MISSING') {
        return { state: 'missing', reason: err.message };
      }
      throw err;
    }

    const { ordered, tips, missingParents, hasFork } = resolveSnapshotOrder(snapshots);
    const latestId = ordered[0]?.id ?? null;

    if (missingParents.length > 0) {
      const first = missingParents[0];
      return {
        state: 'corrupted',
        reason: `Missing parent snapshot ${first.missingParentId.slice(0, 7)} referenced by ${first.childId.slice(0, 7)}.`,
        missingParents,
        latestSnapshotId: latestId,
      };
    }

    if (hasFork) {
      return {
        state: 'changed-elsewhere',
        reason: `Store has ${tips.length} conflicting snapshot tips written from another machine.`,
        expected: this.lastSeenSnapshotId,
        actual: latestId,
        tips: tips.map((t) => t.id),
      };
    }

    if (latestId !== this.lastSeenSnapshotId) {
      const exp = this.lastSeenSnapshotId ? this.lastSeenSnapshotId.slice(0, 7) : 'none';
      const act = latestId ? latestId.slice(0, 7) : 'none';
      return {
        state: 'changed-elsewhere',
        reason: `Store changed elsewhere: expected latest snapshot ${exp}, but found ${act}.`,
        expected: this.lastSeenSnapshotId,
        actual: latestId,
      };
    }

    return { state: 'ready', latestSnapshotId: latestId };
  }

  assertReady() {
    const status = this.getStorageState();
    if (status.state === 'missing') {
      throw new CommitXError(
        'STORAGE_MISSING',
        status.reason || 'Storage folder is missing or not mounted.'
      );
    }
    if (status.state === 'corrupted') {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        status.reason || 'Snapshot history chain is broken.'
      );
    }
    if (status.state === 'changed-elsewhere') {
      throw new CommitXError(
        'STORAGE_CHANGED_ELSEWHERE',
        status.reason || 'Storage was changed by another machine.',
        { expected: status.expected, actual: status.actual }
      );
    }
    return status.latestSnapshotId;
  }

  /**
   * Inspects the configured backup store state without modifying it.
   * Returns one of:
   *   { state: 'unconfigured', reason }
   *   { state: 'missing', reason }
   *   { state: 'changed-elsewhere', reason, expected, actual }
   *   { state: 'ready', latestSnapshotId, snapshots }
   */
  getBackupState() {
    if (!this.backupStorage) {
      return {
        state: 'unconfigured',
        reason: 'No backup folder is configured.',
      };
    }

    let snapshots;
    try {
      snapshots = this.backupStorage.listSnapshots();
    } catch (err) {
      if (err instanceof CommitXError && err.code === 'STORAGE_MISSING') {
        return { state: 'missing', reason: err.message };
      }
      throw err;
    }

    const { ordered, tips, missingParents, hasFork } = resolveSnapshotOrder(snapshots);
    const latestId = ordered[0]?.id ?? null;

    if (missingParents.length > 0) {
      const first = missingParents[0];
      return {
        state: 'corrupted',
        reason: `Backup folder is missing parent snapshot ${first.missingParentId.slice(0, 7)} referenced by ${first.childId.slice(0, 7)}.`,
        missingParents,
        actual: latestId,
      };
    }

    if (hasFork) {
      return {
        state: 'changed-elsewhere',
        reason: `Backup folder has ${tips.length} conflicting snapshot tips written from another machine.`,
        expected: this.lastSyncedSnapshotId,
        actual: latestId,
        tips: tips.map((t) => t.id),
      };
    }

    if (latestId !== this.lastSyncedSnapshotId) {
      if (this.lastSyncedSnapshotId === null && latestId !== null) {
        return {
          state: 'changed-elsewhere',
          reason:
            "This backup folder already contains another project's history. Choose an empty folder.",
          expected: this.lastSyncedSnapshotId,
          actual: latestId,
        };
      }
      const exp = this.lastSyncedSnapshotId ? this.lastSyncedSnapshotId.slice(0, 7) : 'none';
      const act = latestId ? latestId.slice(0, 7) : 'none';
      return {
        state: 'changed-elsewhere',
        reason: `Backup folder changed elsewhere (already ahead or modified): expected ${exp}, found ${act}.`,
        expected: this.lastSyncedSnapshotId,
        actual: latestId,
      };
    }

    return {
      state: 'ready',
      latestSnapshotId: latestId,
      snapshots: ordered,
    };
  }

  /**
   * Lists all snapshots, newest first, verifying every manifest's integrity.
   */
  history() {
    const snapshots = this.storage.listSnapshots();
    const { ordered } = resolveSnapshotOrder(snapshots);
    return ordered.map((snap) => verifySnapshotManifest(snap, snap.id));
  }

  /**
   * Returns any broken-chain (missing parent) warnings in local history.
   */
  getBrokenChainWarnings() {
    const snapshots = this.storage.listSnapshots();
    const { missingParents } = resolveSnapshotOrder(snapshots);
    return missingParents.map(
      (mp) =>
        `History chain is broken: snapshot ${mp.childId.slice(0, 7)} references missing parent ${mp.missingParentId.slice(0, 7)}.`
    );
  }

  /**
   * Resolves a full 64-char snapshot ID or a unique hex prefix (4..63 chars)
   * and verifies the manifest's SHA-256 hash.
   */
  resolveSnapshot(idOrPrefix) {
    if (!isValidSnapshotIdPrefix(idOrPrefix)) {
      throw new CommitXError(
        'INVALID_SNAPSHOT_ID',
        `Malformed snapshot id "${String(idOrPrefix)}": expected 4 to 64 hexadecimal characters.`
      );
    }

    const normalized = idOrPrefix.toLowerCase();

    if (normalized.length === 64) {
      const manifest = this.storage.readSnapshot(normalized);
      if (!manifest) {
        throw new CommitXError(
          'SNAPSHOT_NOT_FOUND',
          `Snapshot "${normalized.slice(0, 12)}" was not found.`
        );
      }
      return verifySnapshotManifest(manifest, normalized);
    }

    const snapshots = this.storage.listSnapshots();
    const matches = snapshots.filter(
      (s) => s && typeof s.id === 'string' && s.id.startsWith(normalized)
    );

    if (matches.length === 0) {
      throw new CommitXError(
        'SNAPSHOT_NOT_FOUND',
        `No snapshot found matching prefix "${normalized}".`
      );
    }
    if (matches.length > 1) {
      throw new CommitXError(
        'AMBIGUOUS_SNAPSHOT_ID',
        `Snapshot prefix "${normalized}" matches ${matches.length} snapshots; provide more characters.`
      );
    }

    const fullId = matches[0].id;
    const manifest = this.storage.readSnapshot(fullId);
    if (!manifest) {
      throw new CommitXError(
        'SNAPSHOT_NOT_FOUND',
        `Snapshot "${fullId.slice(0, 12)}" could not be read.`
      );
    }
    return verifySnapshotManifest(manifest, fullId);
  }

  /**
   * Computes status between the latest snapshot and current project files.
   */
  status(inputFiles) {
    const storageState = this.getStorageState();
    if (storageState.state === 'missing') {
      throw new CommitXError(
        'STORAGE_MISSING',
        storageState.reason || 'Storage folder is missing or not mounted.'
      );
    }

    const { hashes: currentHashes } = this.normalizeInputFiles(inputFiles);
    const latestId =
      storageState.state === 'ready'
        ? storageState.latestSnapshotId
        : storageState.actual ?? null;

    const latestSnapshot = latestId ? this.resolveSnapshot(latestId) : null;
    const diff = diffFileMaps(latestSnapshot?.files ?? {}, currentHashes);
    const hasChanges =
      diff.added.length > 0 || diff.modified.length > 0 || diff.removed.length > 0;
    const fileCount = Object.keys(currentHashes).length;
    const backupState = this.getBackupState();

    let unpushedCount = 0;
    if (this.backupStorage && latestId !== null && latestId !== this.lastSyncedSnapshotId) {
      const localHistory = this.history();
      for (const snap of localHistory) {
        if (snap.id === this.lastSyncedSnapshotId) {
          break;
        }
        unpushedCount += 1;
      }
    }

    return {
      storageState,
      backupState,
      unpushedCount,
      latestSnapshotId: latestId,
      diff,
      hasChanges,
      emptyFolder: fileCount === 0 && latestSnapshot === null,
      fileCount,
    };
  }

  /**
   * Saves a new verified snapshot to the local store if files changed since
   * the latest snapshot. Enforces `maxSizeMb` before writing anything.
   */
  commit(inputFiles, options = {}) {
    if (typeof this.storage.cleanupStaleTempFiles === 'function') {
      this.storage.cleanupStaleTempFiles();
    }
    const latestId = this.assertReady();
    const { files, hashes: currentHashes } = this.normalizeInputFiles(inputFiles);
    const latestSnapshot = latestId ? this.resolveSnapshot(latestId) : null;

    const diff = diffFileMaps(latestSnapshot?.files ?? {}, currentHashes);
    const fileCount = Object.keys(currentHashes).length;

    if (latestSnapshot === null && fileCount === 0) {
      return {
        created: false,
        emptyFolder: true,
        reason: 'Nothing to commit: project folder is empty (no trackable files).',
        diff,
        latestSnapshotId: null,
      };
    }

    const hasChanges =
      diff.added.length > 0 || diff.modified.length > 0 || diff.removed.length > 0;
    if (!hasChanges) {
      return {
        created: false,
        emptyFolder: false,
        reason: 'Nothing to commit: no changes since last snapshot.',
        diff,
        latestSnapshotId: latestId,
      };
    }

    const customMessage =
      typeof options.message === 'string' && options.message.trim().length > 0
        ? options.message.trim()
        : null;
    const finalMessage = customMessage ?? buildAutoMessage(diff);

    const payload = {
      version: 1,
      parent: latestId,
      timestamp: this.now(),
      message: finalMessage,
      files: currentHashes,
    };
    const id = computeSnapshotId(payload);
    const fullManifest = { id, ...payload };

    // Enforce configured storage size limit BEFORE writing any objects or manifests
    if (this.maxSizeBytes !== null) {
      const usage = this.calculateStoreUsage();
      let newObjectBytes = 0;
      const pendingHashes = new Set(usage.seenHashes);

      for (const [filePath, hash] of Object.entries(currentHashes)) {
        if (!pendingHashes.has(hash)) {
          pendingHashes.add(hash);
          newObjectBytes += files.get(filePath).length;
        }
      }

      const newManifestBytes = Buffer.byteLength(
        JSON.stringify(fullManifest, null, 2) + '\n',
        'utf8'
      );
      const projectedBytes = usage.totalBytes + newObjectBytes + newManifestBytes;

      if (projectedBytes > this.maxSizeBytes) {
        const projectedMb = (projectedBytes / (1024 * 1024)).toFixed(2);
        throw new CommitXError(
          'STORAGE_SIZE_LIMIT',
          `Commit refused: projected store size (${projectedMb} MB) exceeds the configured limit of ${this.maxSizeMb} MB.`,
          {
            projectedBytes,
            limitBytes: this.maxSizeBytes,
            maxSizeMb: this.maxSizeMb,
          }
        );
      }
    }

    // Store unique content-addressed objects for new/modified files
    let objectsStored = 0;
    let objectsReused = 0;
    const changedPaths = [...diff.added, ...diff.modified];

    for (const filePath of changedPaths) {
      const hash = currentHashes[filePath];
      const buffer = files.get(filePath);
      if (this.storage.has(hash)) {
        objectsReused += 1;
      } else {
        this.storage.put(hash, buffer);
        objectsStored += 1;
      }
    }

    // Verify every object referenced by the new snapshot BEFORE writing the manifest
    // so a corrupted or missing object can never produce a broken snapshot.
    for (const [filePath, expectedHash] of Object.entries(currentHashes)) {
      const bytes = this.storage.get(expectedHash);
      if (bytes === null || bytes === undefined) {
        throw new CommitXError(
          'MISSING_OBJECT',
          `Stored object is missing for "${filePath}" (${expectedHash.slice(0, 12)}).`,
          { filePath, expectedHash }
        );
      }
      const actualHash = sha256(bytes);
      if (actualHash !== expectedHash) {
        throw new CommitXError(
          'CORRUPTED_OBJECT',
          `Stored object failed verification for "${filePath}" (${expectedHash.slice(0, 12)}).`,
          { filePath, expectedHash, actualHash }
        );
      }
    }

    this.storage.writeSnapshot(id, fullManifest);

    // Re-read and verify the written snapshot manifest
    const written = this.storage.readSnapshot(id);
    verifySnapshotManifest(written, id);

    this.lastSeenSnapshotId = id;
    if (typeof this.onStateChange === 'function') {
      this.onStateChange(id);
    }

    return {
      created: true,
      emptyFolder: false,
      snapshot: fullManifest,
      diff,
      objectsStored,
      objectsReused,
      verifiedFiles: fileCount,
    };
  }

  /**
   * Auto-commits working changes if any, then copies missing objects and
   * snapshots to the configured backup store, verifying every object and
   * manifest SHA-256 hash. Refuses cleanly when no backup is configured,
   * when the backup is missing or changed elsewhere, when a backup object
   * is corrupted, or when the size limit would be exceeded.
   */
  push(inputFiles = null, options = {}) {
    if (!this.backupStorage) {
      throw new CommitXError(
        'NO_BACKUP_CONFIGURED',
        'No backup folder is configured. Run "commitx backup <folder>" or pass "--backup <folder>" to "commitx init" to set one (use "commit" for local-only snapshots).'
      );
    }

    if (typeof this.storage.cleanupStaleTempFiles === 'function') {
      this.storage.cleanupStaleTempFiles();
    }
    if (typeof this.backupStorage.cleanupStaleTempFiles === 'function') {
      this.backupStorage.cleanupStaleTempFiles();
    }

    const backupState = this.getBackupState();
    if (backupState.state === 'missing') {
      throw new CommitXError(
        'STORAGE_MISSING',
        backupState.reason || 'Backup folder is missing or not mounted.'
      );
    }
    if (backupState.state === 'corrupted') {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        backupState.reason || 'Backup snapshot history chain is broken.'
      );
    }
    if (backupState.state === 'changed-elsewhere') {
      throw new CommitXError(
        'STORAGE_CHANGED_ELSEWHERE',
        backupState.reason || 'Backup folder was changed elsewhere.',
        { expected: backupState.expected, actual: backupState.actual }
      );
    }

    // Verify existing backup objects BEFORE auto-committing or copying anything
    // so a corrupted object anywhere in the backup store aborts immediately.
    const existingBackupObjects = new Map();
    for (const snap of backupState.snapshots || []) {
      for (const [filePath, hash] of Object.entries(snap.files || {})) {
        if (!existingBackupObjects.has(hash)) {
          existingBackupObjects.set(hash, filePath);
        }
      }
    }
    for (const [hash, filePath] of existingBackupObjects.entries()) {
      const backupBuf = this.backupStorage.get(hash);
      if (backupBuf === null || backupBuf === undefined) {
        throw new CommitXError(
          'MISSING_OBJECT',
          `Backup object is missing for "${filePath}" (${hash.slice(0, 12)}).`,
          { filePath, expectedHash: hash }
        );
      }
      const actualHash = sha256(backupBuf);
      if (actualHash !== hash) {
        throw new CommitXError(
          'CORRUPTED_OBJECT',
          `Corrupted object detected in backup for "${filePath}": expected ${hash.slice(0, 12)}, got ${actualHash.slice(0, 12)}. Push aborted.`,
          { filePath, expectedHash: hash, actualHash }
        );
      }
    }

    // Auto-commit working changes to local store first (enforces local size limit & safe paths)
    let commitResult = null;
    if (inputFiles !== null && inputFiles !== undefined) {
      commitResult = this.commit(inputFiles, { message: options.message });
    }

    const localHistory = this.history();
    if (localHistory.length === 0) {
      return {
        pushed: false,
        autoCommitted: false,
        emptyFolder: true,
        reason: 'Nothing to push: project folder is empty (no snapshots to push).',
        diff: commitResult?.diff ?? { added: [], modified: [], removed: [] },
        copiedObjects: 0,
        verifiedObjects: 0,
        copiedSnapshots: 0,
      };
    }

    const backupExistingIds = new Set((backupState.snapshots || []).map((s) => s.id));
    // Oldest -> newest so parent manifests are always written before child manifests
    const snapshotsToCopy = [...localHistory]
      .reverse()
      .filter((snap) => !backupExistingIds.has(snap.id));

    const headSnapshot = localHistory[0];

    // Collect every unique (hash -> representative filePath) across snapshots being copied
    // AND the head snapshot so any corrupted object already in backup is caught loudly.
    const requiredObjects = new Map();
    for (const snap of snapshotsToCopy) {
      for (const [filePath, hash] of Object.entries(snap.files || {})) {
        if (!requiredObjects.has(hash)) {
          requiredObjects.set(hash, filePath);
        }
      }
    }
    for (const [filePath, hash] of Object.entries(headSnapshot.files || {})) {
      if (!requiredObjects.has(hash)) {
        requiredObjects.set(hash, filePath);
      }
    }

    if (snapshotsToCopy.length === 0 && !commitResult?.created) {
      // Still verify that backup objects for headSnapshot are uncorrupted
      let verifiedObjects = 0;
      for (const [hash, filePath] of requiredObjects.entries()) {
        const backupBuf = this.backupStorage.get(hash);
        if (backupBuf === null || backupBuf === undefined) {
          throw new CommitXError(
            'MISSING_OBJECT',
            `Backup object is missing for "${filePath}" (${hash.slice(0, 12)}).`,
            { filePath, expectedHash: hash }
          );
        }
        const actualHash = sha256(backupBuf);
        if (actualHash !== hash) {
          throw new CommitXError(
            'CORRUPTED_OBJECT',
            `Corrupted object detected in backup for "${filePath}": expected ${hash.slice(0, 12)}, got ${actualHash.slice(0, 12)}.`,
            { filePath, expectedHash: hash, actualHash }
          );
        }
        verifiedObjects += 1;
      }

      return {
        pushed: false,
        autoCommitted: false,
        emptyFolder: false,
        reason: 'Nothing to push: no changes and backup is already up to date.',
        latestSnapshotId: headSnapshot.id,
        diff: commitResult?.diff ?? { added: [], modified: [], removed: [] },
        copiedObjects: 0,
        verifiedObjects,
        copiedSnapshots: 0,
      };
    }

    // Enforce configured size limit against projected backup store BEFORE copying
    if (this.maxSizeBytes !== null) {
      const backupUsage = this.calculateStoreUsage(backupState.snapshots, this.backupStorage);
      const pendingBackupHashes = new Set(backupUsage.seenHashes);
      let newBackupObjectBytes = 0;

      for (const [hash, filePath] of requiredObjects.entries()) {
        if (!pendingBackupHashes.has(hash)) {
          const localBuf = this.storage.get(hash);
          if (localBuf === null || localBuf === undefined) {
            throw new CommitXError(
              'MISSING_OBJECT',
              `Local object is missing for "${filePath}" (${hash.slice(0, 12)}).`,
              { filePath, expectedHash: hash }
            );
          }
          pendingBackupHashes.add(hash);
          newBackupObjectBytes += localBuf.length;
        }
      }

      let newBackupManifestBytes = 0;
      for (const snap of snapshotsToCopy) {
        newBackupManifestBytes += Buffer.byteLength(JSON.stringify(snap, null, 2) + '\n', 'utf8');
      }

      const projectedBytes = backupUsage.totalBytes + newBackupObjectBytes + newBackupManifestBytes;
      if (projectedBytes > this.maxSizeBytes) {
        const projectedMb = (projectedBytes / (1024 * 1024)).toFixed(2);
        throw new CommitXError(
          'STORAGE_SIZE_LIMIT',
          `Push refused: projected backup size (${projectedMb} MB) exceeds the configured limit of ${this.maxSizeMb} MB.`,
          {
            projectedBytes,
            limitBytes: this.maxSizeBytes,
            maxSizeMb: this.maxSizeMb,
          }
        );
      }
    }

    // Copy missing objects to backup and verify EVERY object hash in backup
    // BEFORE writing any snapshot manifest to backup.
    let copiedObjects = 0;
    let verifiedObjects = 0;

    for (const [hash, filePath] of requiredObjects.entries()) {
      const localBuf = this.storage.get(hash);
      if (localBuf === null || localBuf === undefined) {
        throw new CommitXError(
          'MISSING_OBJECT',
          `Local object is missing for "${filePath}" (${hash.slice(0, 12)}).`,
          { filePath, expectedHash: hash }
        );
      }
      const localHash = sha256(localBuf);
      if (localHash !== hash) {
        throw new CommitXError(
          'CORRUPTED_OBJECT',
          `Local object failed hash check for "${filePath}": expected ${hash.slice(0, 12)}, got ${localHash.slice(0, 12)}.`,
          { filePath, expectedHash: hash, actualHash: localHash }
        );
      }

      if (!this.backupStorage.has(hash)) {
        this.backupStorage.put(hash, localBuf);
        copiedObjects += 1;
      }

      // Always read back from backup and verify SHA-256 (catches corrupted backup objects too)
      const backupBuf = this.backupStorage.get(hash);
      if (backupBuf === null || backupBuf === undefined) {
        throw new CommitXError(
          'MISSING_OBJECT',
          `Backup object missing after copy for "${filePath}" (${hash.slice(0, 12)}).`,
          { filePath, expectedHash: hash }
        );
      }
      const backupHash = sha256(backupBuf);
      if (backupHash !== hash) {
        throw new CommitXError(
          'CORRUPTED_OBJECT',
          `Corrupted object detected in backup for "${filePath}": expected ${hash.slice(0, 12)}, got ${backupHash.slice(0, 12)}. Push aborted.`,
          { filePath, expectedHash: hash, actualHash: backupHash }
        );
      }
      verifiedObjects += 1;
    }

    // Copy missing snapshots oldest -> newest and verify each manifest in backup
    let copiedSnapshots = 0;
    for (const snap of snapshotsToCopy) {
      this.backupStorage.writeSnapshot(snap.id, snap);
      const written = this.backupStorage.readSnapshot(snap.id);
      verifySnapshotManifest(written, snap.id);
      copiedSnapshots += 1;
    }

    this.lastSyncedSnapshotId = headSnapshot.id;
    if (typeof this.onSyncStateChange === 'function') {
      this.onSyncStateChange(headSnapshot.id);
    }

    return {
      pushed: true,
      autoCommitted: Boolean(commitResult?.created),
      commitResult,
      snapshot: headSnapshot,
      diff: commitResult?.diff ?? { added: [], modified: [], removed: [] },
      copiedObjects,
      verifiedObjects,
      copiedSnapshots,
      verifiedFiles: Object.keys(headSnapshot.files).length,
    };
  }

  /**
   * Shows added, modified, and removed files between a snapshot and current files.
   */
  diff(idOrPrefix, currentInputFiles) {
    const snapshot = this.resolveSnapshot(idOrPrefix);
    const { hashes: currentHashes } = this.normalizeInputFiles(currentInputFiles);
    const diff = diffFileMaps(snapshot.files, currentHashes);
    const isEmpty =
      diff.added.length === 0 && diff.modified.length === 0 && diff.removed.length === 0;
    return {
      snapshotId: snapshot.id,
      diff,
      isEmpty,
    };
  }

  /**
   * Shows added, modified, and removed files between two snapshots.
   */
  diffSnapshots(fromIdOrPrefix, toIdOrPrefix) {
    const fromSnapshot = this.resolveSnapshot(fromIdOrPrefix);
    const toSnapshot = this.resolveSnapshot(toIdOrPrefix);
    const diff = diffFileMaps(fromSnapshot.files, toSnapshot.files);
    const isEmpty =
      diff.added.length === 0 && diff.modified.length === 0 && diff.removed.length === 0;
    return {
      fromId: fromSnapshot.id,
      toId: toSnapshot.id,
      diff,
      isEmpty,
    };
  }

  /**
   * Pass 1 verification: validates manifest hash, validates every path, reads
   * every object, and verifies every object's SHA-256 hash.
   */
  verifySnapshot(idOrPrefix) {
    const snapshot = this.resolveSnapshot(idOrPrefix);
    const files = new Map();

    const filePaths = Object.keys(snapshot.files).sort(comparePaths);
    for (const filePath of filePaths) {
      const expectedHash = snapshot.files[filePath];
      const bytes = this.storage.get(expectedHash);

      if (bytes === null || bytes === undefined) {
        throw new CommitXError(
          'MISSING_OBJECT',
          `Stored object is missing for "${filePath}" (${expectedHash.slice(0, 12)}).`,
          { filePath, expectedHash }
        );
      }

      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      const actualHash = sha256(buf);
      if (actualHash !== expectedHash) {
        throw new CommitXError(
          'CORRUPTED_OBJECT',
          `Hash mismatch for "${filePath}": expected ${expectedHash.slice(0, 12)}, got ${actualHash.slice(0, 12)}. Restore aborted.`,
          { filePath, expectedHash, actualHash }
        );
      }

      files.set(filePath, buf);
    }

    return { snapshot, files };
  }

  /**
   * Two-pass restore:
   *   Pass 1 — Verifies storage state, manifest hash, safe paths, and every object's SHA-256.
   *   Pass 2 — Applies verified files to the workspace ONLY if Pass 1 succeeded completely.
   */
  restore(idOrPrefix, workspace = null) {
    this.assertReady();

    // Pass 1: verify everything in memory before touching workspace
    const { snapshot, files } = this.verifySnapshot(idOrPrefix);

    // Pass 2: apply verified files atomically to workspace
    if (workspace) {
      if (typeof workspace.apply !== 'function') {
        throw new CommitXError('INVALID_INPUT', 'Workspace must provide an apply(filesMap) method.');
      }
      workspace.apply(files);
    }

    return {
      snapshot,
      files,
      restoredCount: files.size,
    };
  }
}
