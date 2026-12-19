/**
 * CommitX Storage Adapters & Workspaces
 *
 * Implements the 6-method storage adapter interface:
 *   has(hash), get(hash), put(hash, buffer),
 *   readSnapshot(id), writeSnapshot(id, manifest), listSnapshots()
 */

import { CommitXError, isValidHash } from './engine.js';
import { validateSafePath } from './rules.js';

function assertValidHex64(value, label) {
  if (!isValidHash(value)) {
    throw new CommitXError(
      'INVALID_SNAPSHOT_ID',
      `Invalid ${label} "${String(value)}": expected 64 lowercase hex characters.`
    );
  }
}

/**
 * Fast, in-memory storage adapter used by unit tests.
 * Shares the exact 6-method interface used by FolderStorage.
 */
export class MemoryStorage {
  constructor() {
    this._objects = new Map();
    this._snapshots = new Map();
    this._available = true;
  }

  _assertAvailable() {
    if (!this._available) {
      throw new CommitXError(
        'STORAGE_MISSING',
        'Storage folder is missing or not mounted.'
      );
    }
  }

  has(hash) {
    this._assertAvailable();
    assertValidHex64(hash, 'object hash');
    return this._objects.has(hash);
  }

  get(hash) {
    this._assertAvailable();
    assertValidHex64(hash, 'object hash');
    const stored = this._objects.get(hash);
    return stored ? Buffer.from(stored) : null;
  }

  put(hash, buffer) {
    this._assertAvailable();
    assertValidHex64(hash, 'object hash');
    if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
      throw new CommitXError('INVALID_INPUT', 'Object data must be a Buffer or Uint8Array.');
    }
    if (!this._objects.has(hash)) {
      this._objects.set(hash, Buffer.from(buffer));
    }
  }

  readSnapshot(id) {
    this._assertAvailable();
    assertValidHex64(id, 'snapshot id');
    const raw = this._snapshots.get(id);
    if (raw === undefined) {
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch {
      throw new CommitXError(
        'CORRUPTED_SNAPSHOT',
        `Snapshot ${id.slice(0, 12)} contains corrupted JSON.`
      );
    }
  }

  writeSnapshot(id, manifest) {
    this._assertAvailable();
    assertValidHex64(id, 'snapshot id');
    this._snapshots.set(id, JSON.stringify(manifest, null, 2));
  }

  listSnapshots() {
    this._assertAvailable();
    const list = [];
    for (const [id, raw] of this._snapshots.entries()) {
      try {
        list.push(JSON.parse(raw));
      } catch {
        throw new CommitXError(
          'CORRUPTED_SNAPSHOT',
          `Snapshot ${id.slice(0, 12)} contains corrupted JSON.`
        );
      }
    }
    return list;
  }

  // ---- Test inspection & fault-injection helpers (never called by engine) ----

  get objectCount() {
    return this._objects.size;
  }

  setAvailable(available) {
    this._available = Boolean(available);
  }

  corruptObject(hash, badBuffer) {
    this._objects.set(hash, Buffer.from(badBuffer));
  }

  deleteObject(hash) {
    this._objects.delete(hash);
  }

  corruptSnapshot(id, badManifestOrRaw) {
    const raw =
      typeof badManifestOrRaw === 'string'
        ? badManifestOrRaw
        : JSON.stringify(badManifestOrRaw, null, 2);
    this._snapshots.set(id, raw);
  }
}

/**
 * In-memory workspace used for instant engine round-trip & restore tests.
 */
export class MemoryWorkspace {
  constructor(initialFiles = {}) {
    this._files = new Map();
    const entries =
      initialFiles instanceof Map ? initialFiles.entries() : Object.entries(initialFiles);
    for (const [relPath, content] of entries) {
      const safe = validateSafePath(relPath);
      const buf = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8');
      this._files.set(safe, buf);
    }
  }

  scan() {
    const out = new Map();
    for (const [k, v] of this._files.entries()) {
      out.set(k, Buffer.from(v));
    }
    return out;
  }

  apply(filesMap) {
    const next = new Map();
    for (const [relPath, buf] of filesMap.entries()) {
      const safe = validateSafePath(relPath);
      next.set(safe, Buffer.from(buf));
    }
    this._files = next;
  }
}
