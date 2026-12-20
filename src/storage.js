/**
 * CommitX Storage Adapters, Disk Workspace & Project Config
 *
 * Implements the exact 6-method storage adapter interface shared by
 * MemoryStorage and FolderStorage (used for both local & Drive-synced folders):
 *   has(hash), get(hash), put(hash, buffer),
 *   readSnapshot(id), writeSnapshot(id, manifest), listSnapshots()
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CommitXEngine, CommitXError, isValidHash, validateMaxSizeMb } from './engine.js';
import {
  DEFAULT_IGNORES,
  validateSafePath,
  shouldIgnore,
  getProjectRelativePrefix,
} from './rules.js';

export const CONFIG_DIR = '.commitx';
export const CONFIG_FILE = 'config.json';

export function getCommitxHome(env = process.env) {
  if (env && typeof env.COMMITX_HOME === 'string' && env.COMMITX_HOME.trim().length > 0) {
    return path.resolve(env.COMMITX_HOME.trim());
  }
  return path.join(os.homedir(), '.commitx');
}

export function getRepoRegistryPath(env = process.env) {
  return path.join(getCommitxHome(env), 'repos.json');
}

export function listRegisteredRepositories(env = process.env) {
  const regPath = getRepoRegistryPath(env);
  if (!fs.existsSync(regPath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry) => typeof entry === 'string' && entry.length > 0);
  } catch {
    return [];
  }
}

export function registerRepository(projectDir, env = process.env) {
  try {
    const resolved = path.resolve(projectDir);
    const regPath = getRepoRegistryPath(env);
    const existing = listRegisteredRepositories(env);
    const normalizedSet = new Set(existing.map((p) => path.resolve(p)));
    if (!normalizedSet.has(resolved)) {
      normalizedSet.add(resolved);
      atomicWriteFile(regPath, JSON.stringify([...normalizedSet], null, 2) + '\n');
    }
  } catch {
    // Non-fatal: local registry should never block core local snapshots
  }
}

const IGNORED_STORE_JUNK = new Set(['desktop.ini', '.DS_Store', 'Thumbs.db']);

function assertValidHex64(value, label) {
  if (!isValidHash(value)) {
    throw new CommitXError(
      'INVALID_SNAPSHOT_ID',
      `Invalid ${label} "${String(value)}": expected 64 lowercase hex characters.`
    );
  }
}

/**
 * Writes data to a temporary file in the same directory, flushes it to disk,
 * and atomically renames it into place so a crash cannot leave half-written data.
 */
export function atomicWriteFile(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = `${targetPath}.tmp-${suffix}`;
  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data)
      : Buffer.from(String(data), 'utf8');

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    if (err instanceof CommitXError) {
      throw err;
    }
    throw new CommitXError(
      'STORAGE_IO_ERROR',
      `Failed to write "${path.basename(targetPath)}" safely: ${err.message}`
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
 * Folder-backed storage adapter serving BOTH local storage (.commitx or custom folder)
 * and Google Drive for Desktop synced folders using the exact same code.
 *
 * Directory layout:
 *   <rootDir>/
 *     objects/<ab>/<cdef...>
 *     snapshots/<id>.json
 */
export class FolderStorage {
  constructor(rootDir, options = {}) {
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
      throw new CommitXError('INVALID_INPUT', 'Storage folder path must be a non-empty string.');
    }
    this.rootDir = path.resolve(rootDir);
    this.objectsDir = path.join(this.rootDir, 'objects');
    this.snapshotsDir = path.join(this.rootDir, 'snapshots');
    this.requireSubdirs = options.requireSubdirs !== false;
  }

  static initialize(rootDir) {
    const store = new FolderStorage(rootDir);
    try {
      fs.mkdirSync(store.objectsDir, { recursive: true });
      fs.mkdirSync(store.snapshotsDir, { recursive: true });
    } catch (err) {
      throw new CommitXError(
        'STORAGE_MISSING',
        `Cannot create storage folder "${store.rootDir}": ${err.message}`
      );
    }
    return store;
  }

  /**
   * Ensures a backup root folder exists and is writable WITHOUT pre-creating
   * empty objects/ or snapshots/ directories until the first push writes to it.
   */
  static ensureDirectory(rootDir) {
    const resolved = path.resolve(rootDir);
    try {
      fs.mkdirSync(resolved, { recursive: true });
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        throw new Error('path is not a directory');
      }
      fs.accessSync(resolved, fs.constants.W_OK);
    } catch (err) {
      throw new CommitXError(
        'STORAGE_MISSING',
        `Cannot use backup folder "${resolved}": ${err.message}`
      );
    }
    return resolved;
  }

  _assertAvailable() {
    let rootStat;
    try {
      rootStat = fs.statSync(this.rootDir);
    } catch {
      throw new CommitXError(
        'STORAGE_MISSING',
        `Store folder is missing or not mounted: ${this.rootDir}`
      );
    }
    if (!rootStat.isDirectory()) {
      throw new CommitXError(
        'STORAGE_MISSING',
        `Store path is not a directory: ${this.rootDir}`
      );
    }
    if (
      this.requireSubdirs &&
      (!fs.existsSync(this.objectsDir) || !fs.existsSync(this.snapshotsDir))
    ) {
      throw new CommitXError(
        'STORAGE_MISSING',
        `Store folder is incomplete (missing objects or snapshots directory): ${this.rootDir}`
      );
    }
  }

  _objectPath(hash) {
    assertValidHex64(hash, 'object hash');
    return path.join(this.objectsDir, hash.slice(0, 2), hash.slice(2));
  }

  _snapshotPath(id) {
    assertValidHex64(id, 'snapshot id');
    return path.join(this.snapshotsDir, `${id}.json`);
  }

  has(hash) {
    this._assertAvailable();
    return fs.existsSync(this._objectPath(hash));
  }

  get(hash) {
    this._assertAvailable();
    const objPath = this._objectPath(hash);
    if (!fs.existsSync(objPath)) {
      return null;
    }
    try {
      return fs.readFileSync(objPath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        return null;
      }
      throw new CommitXError(
        'STORAGE_IO_ERROR',
        `Failed to read stored object ${hash.slice(0, 12)}: ${err.message}`
      );
    }
  }

  put(hash, buffer) {
    this._assertAvailable();
    if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
      throw new CommitXError('INVALID_INPUT', 'Object data must be a Buffer or Uint8Array.');
    }
    const objPath = this._objectPath(hash);
    if (fs.existsSync(objPath)) {
      return;
    }
    atomicWriteFile(objPath, buffer);
  }

  readSnapshot(id) {
    this._assertAvailable();
    const snapPath = this._snapshotPath(id);
    let raw;
    try {
      raw = fs.readFileSync(snapPath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        return null;
      }
      throw new CommitXError(
        'STORAGE_IO_ERROR',
        `Failed to read snapshot ${id.slice(0, 12)}: ${err.message}`
      );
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
    const snapPath = this._snapshotPath(id);
    const json = JSON.stringify(manifest, null, 2) + '\n';
    atomicWriteFile(snapPath, json);
  }

  /**
   * Removes orphaned `*.tmp-*` files inside `objects/` and `snapshots/`
   * strictly older than `maxAgeMs` (default: 10 minutes) so fresh temp files
   * from concurrent writers are never touched.
   */
  cleanupStaleTempFiles(maxAgeMs = 10 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    const sweepDir = (dirPath) => {
      if (!fs.existsSync(dirPath)) {
        return;
      }
      let entries;
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          sweepDir(fullPath);
        } else if (entry.isFile() && entry.name.includes('.tmp-')) {
          try {
            const stat = fs.statSync(fullPath);
            if (stat.mtimeMs < cutoff) {
              fs.rmSync(fullPath, { force: true });
            }
          } catch {
            // ignore race if another process already renamed or removed the temp file
          }
        }
      }
    };

    sweepDir(this.objectsDir);
    sweepDir(this.snapshotsDir);
  }

  listSnapshots() {
    this._assertAvailable();
    if (!this.requireSubdirs && !fs.existsSync(this.snapshotsDir)) {
      return [];
    }
    let entries;
    try {
      entries = fs.readdirSync(this.snapshotsDir, { withFileTypes: true });
    } catch (err) {
      throw new CommitXError(
        'STORAGE_IO_ERROR',
        `Failed to list snapshots: ${err.message}`
      );
    }

    const snapshots = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const name = entry.name;
      if (name.includes('.tmp-') || IGNORED_STORE_JUNK.has(name)) {
        continue;
      }
      if (!name.endsWith('.json')) {
        continue;
      }

      const stem = name.slice(0, -5);
      if (!isValidHash(stem)) {
        throw new CommitXError(
          'CORRUPTED_SNAPSHOT',
          `Unexpected snapshot filename in store: "${name}".`
        );
      }

      const snapPath = path.join(this.snapshotsDir, name);
      let raw;
      try {
        raw = fs.readFileSync(snapPath, 'utf8');
      } catch (err) {
        throw new CommitXError(
          'STORAGE_IO_ERROR',
          `Failed to read snapshot "${name}": ${err.message}`
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new CommitXError(
          'CORRUPTED_SNAPSHOT',
          `Snapshot ${stem.slice(0, 12)} contains corrupted JSON.`
        );
      }

      if (!parsed || typeof parsed !== 'object' || parsed.id !== stem) {
        throw new CommitXError(
          'CORRUPTED_SNAPSHOT',
          `Snapshot "${name}" id does not match filename.`
        );
      }

      snapshots.push(parsed);
    }

    return snapshots;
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

/**
 * Disk-backed project workspace:
 *  - `scan()` walks project files, skips ignored folders and symlinks, reads raw bytes
 *  - `apply(filesMap)` safely restores verified files inside project root and removes
 *    extra tracked files without touching ignored folders (such as .commitx or node_modules)
 */
export class DiskWorkspace {
  constructor(projectDir, ignores = DEFAULT_IGNORES, ignoredPrefixes = []) {
    this.projectDir = path.resolve(projectDir);
    this.ignores = new Set(ignores);
    this.ignoredPrefixes = Array.isArray(ignoredPrefixes) ? ignoredPrefixes : [];
  }

  _walkFiles(currentDir, prefix, collector) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const relPosix = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (shouldIgnore(relPosix, this.ignores, this.ignoredPrefixes)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        // Never follow symlinks to prevent reading outside the project folder
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        this._walkFiles(fullPath, relPosix, collector);
      } else if (entry.isFile()) {
        const safe = validateSafePath(relPosix);
        collector.push({ relPath: safe, fullPath });
      }
    }
  }

  scan() {
    const collected = [];
    this._walkFiles(this.projectDir, '', collected);
    const files = new Map();
    for (const { relPath, fullPath } of collected) {
      try {
        files.set(relPath, fs.readFileSync(fullPath));
      } catch (err) {
        if (
          err &&
          (err.code === 'EBUSY' ||
            err.code === 'EACCES' ||
            err.code === 'EPERM' ||
            err.code === 'EAGAIN')
        ) {
          throw new CommitXError(
            'FILE_LOCKED',
            `Cannot read "${relPath}" because it is locked or in use by another process (${err.code}).`,
            { filePath: relPath, causeCode: err.code }
          );
        }
        throw new CommitXError(
          'STORAGE_IO_ERROR',
          `Failed to read "${relPath}": ${err.message}`
        );
      }
    }
    return files;
  }

  _resolveSafeTarget(relPath) {
    const safe = validateSafePath(relPath);
    const segments = safe.split('/');
    const target = path.resolve(this.projectDir, ...segments);
    const rootWithSep = this.projectDir.endsWith(path.sep)
      ? this.projectDir
      : this.projectDir + path.sep;

    if (!target.startsWith(rootWithSep)) {
      throw new CommitXError(
        'INVALID_PATH',
        `Refusing to write outside project folder: "${relPath}"`
      );
    }

    // Verify no existing path segment is a symbolic link
    let cursor = this.projectDir;
    for (const segment of segments) {
      cursor = path.join(cursor, segment);
      if (fs.existsSync(cursor)) {
        const stat = fs.lstatSync(cursor);
        if (stat.isSymbolicLink()) {
          throw new CommitXError(
            'INVALID_PATH',
            `Refusing to write through symbolic link: "${relPath}"`
          );
        }
      }
    }

    return target;
  }

  apply(filesMap) {
    // Pre-validate every destination path before modifying any file on disk
    const writes = [];
    for (const [relPath, buf] of filesMap.entries()) {
      const target = this._resolveSafeTarget(relPath);
      writes.push({ relPath, target, buf });
    }

    // Discover existing tracked files so files not in the target snapshot can be removed
    const existing = [];
    this._walkFiles(this.projectDir, '', existing);

    // Write verified snapshot files atomically
    for (const { target, buf } of writes) {
      atomicWriteFile(target, buf);
    }

    // Remove tracked files that do not exist in the restored snapshot
    const removedParents = new Set();
    for (const { relPath, fullPath } of existing) {
      if (!filesMap.has(relPath)) {
        fs.rmSync(fullPath, { force: true });
        removedParents.add(path.dirname(fullPath));
      }
    }

    // Clean up empty directories left behind by removed files (strictly inside projectDir)
    for (const dir of removedParents) {
      let cursor = dir;
      while (cursor !== this.projectDir && cursor.startsWith(this.projectDir + path.sep)) {
        try {
          const remaining = fs.readdirSync(cursor);
          if (remaining.length === 0) {
            fs.rmdirSync(cursor);
            cursor = path.dirname(cursor);
          } else {
            break;
          }
        } catch {
          break;
        }
      }
    }
  }
}

// ---- Project configuration & initialization helpers ----

export function getConfigPath(projectDir) {
  return path.join(path.resolve(projectDir), CONFIG_DIR, CONFIG_FILE);
}

export function resolveStorePath(projectDir, configStorePath) {
  if (path.isAbsolute(configStorePath)) {
    return path.resolve(configStorePath);
  }
  return path.resolve(projectDir, configStorePath);
}

export function readProjectConfig(projectDir) {
  const configPath = getConfigPath(projectDir);
  if (!fs.existsSync(configPath)) {
    throw new CommitXError(
      'NOT_INITIALIZED',
      'CommitX is not initialized in this folder. Run "init" first.'
    );
  }

  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new CommitXError(
      'INVALID_CONFIG',
      `Unable to read ${CONFIG_DIR}/${CONFIG_FILE}: ${err.message}`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CommitXError(
      'INVALID_CONFIG',
      `Configuration file ${CONFIG_DIR}/${CONFIG_FILE} contains invalid JSON.`
    );
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (parsed.storageType !== 'local' && parsed.storageType !== 'drive') ||
    typeof parsed.storePath !== 'string' ||
    parsed.storePath.trim().length === 0
  ) {
    throw new CommitXError(
      'INVALID_CONFIG',
      `Configuration file ${CONFIG_DIR}/${CONFIG_FILE} is missing valid storageType or storePath.`
    );
  }

  if (Object.hasOwn(parsed, 'maxSizeMb')) {
    if (
      typeof parsed.maxSizeMb !== 'number' ||
      !Number.isFinite(parsed.maxSizeMb) ||
      parsed.maxSizeMb <= 0
    ) {
      throw new CommitXError(
        'INVALID_CONFIG',
        `Configuration file ${CONFIG_DIR}/${CONFIG_FILE} has an invalid maxSizeMb value (must be a finite number > 0).`
      );
    }
  }

  return parsed;
}

export function saveProjectConfig(projectDir, config) {
  const configPath = getConfigPath(projectDir);
  const json = JSON.stringify(config, null, 2) + '\n';
  atomicWriteFile(configPath, json);
}

function storeHasExistingSnapshots(storeDir) {
  const snapshotsDir = path.join(storeDir, 'snapshots');
  if (!fs.existsSync(snapshotsDir)) {
    return false;
  }
  try {
    return fs
      .readdirSync(snapshotsDir)
      .some((name) => name.endsWith('.json') && !name.includes('.tmp-'));
  } catch {
    return false;
  }
}

/**
 * Initializes CommitX in `projectDir` with a local store and an optional
 * backup folder (for example, a folder synced by Google Drive for Desktop).
 * Never wipes an existing store or existing snapshots in a backup folder.
 */
export function initProject(projectDir, options = {}) {
  const resolvedProject = path.resolve(projectDir);
  const storageType = options.storageType ?? 'local';
  const maxSizeMb = validateMaxSizeMb(options.maxSizeMb);

  if (storageType !== 'local' && storageType !== 'drive') {
    throw new CommitXError(
      'INVALID_INPUT',
      `Unknown storage type "${String(storageType)}". Choose "local" or "drive".`
    );
  }

  const configPath = getConfigPath(resolvedProject);
  if (fs.existsSync(configPath)) {
    let existingConfig = null;
    try {
      existingConfig = readProjectConfig(resolvedProject);
    } catch {
      existingConfig = null;
    }
    return {
      created: false,
      alreadyExists: true,
      warning: 'CommitX store already exists in this folder. Existing snapshots were preserved.',
      config: existingConfig,
      storePath: existingConfig
        ? resolveStorePath(resolvedProject, existingConfig.storePath)
        : path.join(resolvedProject, CONFIG_DIR),
      backupPath: existingConfig?.backupPath ?? null,
    };
  }

  let configStorePath;
  let resolvedStore;
  let resolvedBackup = null;

  if (storageType === 'drive') {
    // Drive shortcut: local .commitx store + Drive folder as backup target
    const rawBackup = options.backupPath ?? options.storePath;
    if (!rawBackup || String(rawBackup).trim().length === 0) {
      throw new CommitXError(
        'INVALID_INPUT',
        'Drive storage requires the path to a folder synced by Google Drive for Desktop.'
      );
    }
    configStorePath = CONFIG_DIR;
    resolvedStore = path.join(resolvedProject, CONFIG_DIR);
    resolvedBackup = path.resolve(resolvedProject, String(rawBackup).trim());
  } else {
    if (options.storePath && String(options.storePath).trim().length > 0) {
      resolvedStore = path.resolve(resolvedProject, String(options.storePath).trim());
      configStorePath = resolvedStore;
    } else {
      configStorePath = CONFIG_DIR;
      resolvedStore = path.join(resolvedProject, CONFIG_DIR);
    }
    if (options.backupPath && String(options.backupPath).trim().length > 0) {
      resolvedBackup = path.resolve(resolvedProject, String(options.backupPath).trim());
    }
  }

  if (resolvedStore.toLowerCase() === resolvedProject.toLowerCase()) {
    throw new CommitXError(
      'INVALID_INPUT',
      'Local store folder cannot be the project root folder itself.'
    );
  }
  if (resolvedBackup && resolvedBackup.toLowerCase() === resolvedProject.toLowerCase()) {
    throw new CommitXError(
      'INVALID_INPUT',
      'Backup folder cannot be the project root folder itself.'
    );
  }
  if (resolvedBackup && resolvedBackup.toLowerCase() === resolvedStore.toLowerCase()) {
    throw new CommitXError(
      'INVALID_INPUT',
      'Backup folder must be different from the local store folder.'
    );
  }

  // Never overwrite or wipe a local store directory that already holds snapshots
  if (storeHasExistingSnapshots(resolvedStore)) {
    return {
      created: false,
      alreadyExists: true,
      warning: `Store at "${resolvedStore}" already contains snapshots. Existing snapshots were preserved.`,
      config: null,
      storePath: resolvedStore,
      backupPath: resolvedBackup,
    };
  }

  // Ensure backup folder is writable first (stays empty until first push)
  if (resolvedBackup) {
    FolderStorage.ensureDirectory(resolvedBackup);
  }
  FolderStorage.initialize(resolvedStore);

  const config = {
    version: 1,
    storageType: 'local',
    storePath: configStorePath,
    backupPath: resolvedBackup,
    ...(maxSizeMb !== null ? { maxSizeMb } : {}),
    lastSeenSnapshotId: null,
    lastSyncedSnapshotId: null,
    ignores: [...DEFAULT_IGNORES],
    createdAt: new Date().toISOString(),
  };

  saveProjectConfig(resolvedProject, config);
  if (options.register !== false) {
    registerRepository(resolvedProject);
  }

  return {
    created: true,
    alreadyExists: false,
    warning: null,
    config,
    storePath: resolvedStore,
    backupPath: resolvedBackup,
  };
}

/**
 * Sets or updates the backup folder for an already-initialized CommitX project
 * without wiping existing local or backup snapshots.
 */
export function setProjectBackup(projectDir, rawBackupPath) {
  const resolvedProject = path.resolve(projectDir);
  if (typeof rawBackupPath !== 'string' || rawBackupPath.trim().length === 0) {
    throw new CommitXError('INVALID_INPUT', 'Backup folder path must be a non-empty path.');
  }

  const config = readProjectConfig(resolvedProject);
  const resolvedStore = resolveStorePath(resolvedProject, config.storePath);
  const resolvedBackup = path.resolve(resolvedProject, rawBackupPath.trim());

  if (resolvedBackup.toLowerCase() === resolvedProject.toLowerCase()) {
    throw new CommitXError(
      'INVALID_INPUT',
      'Backup folder cannot be the project root folder itself.'
    );
  }
  if (resolvedBackup.toLowerCase() === resolvedStore.toLowerCase()) {
    throw new CommitXError(
      'INVALID_INPUT',
      'Backup folder must be different from the local store folder.'
    );
  }

  FolderStorage.ensureDirectory(resolvedBackup);

  const previousBackup = config.backupPath ? path.resolve(config.backupPath) : null;
  config.backupPath = resolvedBackup;
  if (!previousBackup || previousBackup.toLowerCase() !== resolvedBackup.toLowerCase()) {
    config.lastSyncedSnapshotId = null;
  }

  saveProjectConfig(resolvedProject, config);
  return {
    backupPath: resolvedBackup,
    config,
  };
}

/**
 * Loads an initialized project and wires together local FolderStorage,
 * optional backup FolderStorage, DiskWorkspace, and CommitXEngine.
 */
export function loadProject(projectDir) {
  const resolvedProject = path.resolve(projectDir);
  const config = readProjectConfig(resolvedProject);
  const resolvedStore = resolveStorePath(resolvedProject, config.storePath);
  const resolvedBackup =
    typeof config.backupPath === 'string' && config.backupPath.trim().length > 0
      ? resolveStorePath(resolvedProject, config.backupPath)
      : null;
  const ignores = Array.isArray(config.ignores) ? config.ignores : DEFAULT_IGNORES;

  const ignoredPrefixes = [];
  const storePrefix = getProjectRelativePrefix(resolvedProject, resolvedStore);
  if (storePrefix) {
    ignoredPrefixes.push(storePrefix);
  }
  if (resolvedBackup) {
    const backupPrefix = getProjectRelativePrefix(resolvedProject, resolvedBackup);
    if (backupPrefix) {
      ignoredPrefixes.push(backupPrefix);
    }
  }

  const storage = new FolderStorage(resolvedStore);
  const backupStorage = resolvedBackup
    ? new FolderStorage(resolvedBackup, { requireSubdirs: false })
    : null;
  const workspace = new DiskWorkspace(resolvedProject, ignores, ignoredPrefixes);
  const engine = new CommitXEngine(storage, {
    storageType: config.storageType,
    lastSeenSnapshotId: config.lastSeenSnapshotId ?? null,
    backupStorage,
    lastSyncedSnapshotId: config.lastSyncedSnapshotId ?? null,
    maxSizeMb: config.maxSizeMb ?? null,
    ignores,
    ignoredPrefixes,
    onStateChange(snapshotId) {
      config.lastSeenSnapshotId = snapshotId;
      saveProjectConfig(resolvedProject, config);
    },
    onSyncStateChange(snapshotId) {
      config.lastSyncedSnapshotId = snapshotId;
      saveProjectConfig(resolvedProject, config);
    },
  });

  return {
    projectDir: resolvedProject,
    config,
    storePath: resolvedStore,
    backupPath: resolvedBackup,
    storage,
    backupStorage,
    workspace,
    engine,
  };
}
