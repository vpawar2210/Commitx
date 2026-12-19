#!/usr/bin/env node
/**
 * CommitX Optional Local Web Vault Server
 *
 * Reuses the exact same CommitXEngine, FolderStorage, DiskWorkspace, and
 * deterministic rules over Node.js built-in `node:http` (zero outside packages).
 * Binds strictly to 127.0.0.1 (localhost only) and serves only whitelisted UI files.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CommitXError } from './engine.js';
import { getConfigPath, initProject, loadProject } from './storage.js';
import { buildAutoMessage, detectProject, describeStorageState } from './rules.js';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const MAX_BODY_BYTES = 64 * 1024;

const STATIC_ROUTES = Object.freeze({
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
});

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function mapErrorStatus(code) {
  switch (code) {
    case 'INVALID_INPUT':
    case 'INVALID_PATH':
    case 'INVALID_SNAPSHOT_ID':
    case 'AMBIGUOUS_SNAPSHOT_ID':
    case 'INVALID_COMMAND':
      return 400;
    case 'SNAPSHOT_NOT_FOUND':
      return 404;
    case 'NOT_INITIALIZED':
    case 'STORAGE_MISSING':
    case 'STORAGE_CHANGED_ELSEWHERE':
      return 409;
    case 'CORRUPTED_OBJECT':
    case 'CORRUPTED_SNAPSHOT':
    case 'MISSING_OBJECT':
    case 'INVALID_CONFIG':
      return 422;
    default:
      return 500;
  }
}

function sendError(res, err) {
  if (err instanceof CommitXError) {
    sendJson(res, mapErrorStatus(err.code), {
      ok: false,
      code: err.code,
      error: err.message,
    });
    return;
  }
  sendJson(res, 500, {
    ok: false,
    code: 'INTERNAL_ERROR',
    error: err?.message || 'Unexpected server error.',
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) {
        return;
      }
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject(new CommitXError('INVALID_INPUT', 'Request body exceeds 64 KB limit.'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      if (total === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new CommitXError('INVALID_INPUT', 'Request body must be a JSON object.'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new CommitXError('INVALID_INPUT', 'Request body contains malformed JSON.'));
      }
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function buildVaultState(projectDir) {
  const resolvedProject = path.resolve(projectDir);
  const projectRun = detectProject(resolvedProject);
  const initialized = fs.existsSync(getConfigPath(resolvedProject));

  if (!initialized) {
    return {
      ok: true,
      initialized: false,
      projectDir: resolvedProject,
      storageType: null,
      storePath: null,
      storageState: { state: 'uninitialized', label: 'not initialized' },
      status: null,
      autoMessagePreview: null,
      history: [],
      projectRun,
    };
  }

  const { config, storePath, engine, workspace } = loadProject(resolvedProject);
  const storageState = engine.getStorageState();
  const stateLabel = describeStorageState(storageState);

  if (storageState.state === 'missing') {
    return {
      ok: true,
      initialized: true,
      projectDir: resolvedProject,
      storageType: config.storageType,
      storePath,
      storageState: { ...storageState, label: stateLabel },
      status: null,
      autoMessagePreview: null,
      history: [],
      projectRun,
    };
  }

  const status = engine.status(workspace.scan());
  const history = engine.history().map((snap) => ({
    id: snap.id,
    shortId: snap.id.slice(0, 7),
    parent: snap.parent,
    timestamp: snap.timestamp,
    message: snap.message,
    fileCount: Object.keys(snap.files).length,
  }));

  const autoMessagePreview = status.hasChanges ? buildAutoMessage(status.diff) : null;

  return {
    ok: true,
    initialized: true,
    projectDir: resolvedProject,
    storageType: config.storageType,
    storePath,
    storageState: { ...storageState, label: stateLabel },
    status: {
      latestSnapshotId: status.latestSnapshotId,
      diff: status.diff,
      hasChanges: status.hasChanges,
      emptyFolder: status.emptyFolder,
      fileCount: status.fileCount,
    },
    autoMessagePreview,
    history,
    projectRun,
  };
}

/**
 * Creates a localhost HTTP server wrapping CommitXEngine for `projectDir`.
 */
export function createWebServer(options = {}) {
  const projectDir = path.resolve(options.projectDir ?? process.cwd());

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      // Whitelisted static UI assets
      if (method === 'GET' && Object.hasOwn(STATIC_ROUTES, pathname)) {
        const asset = STATIC_ROUTES[pathname];
        const filePath = path.join(WEB_ROOT, asset.file);
        const content = fs.readFileSync(filePath);
        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
        return;
      }

      // ---- JSON API routes backed by CommitXEngine ----

      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, buildVaultState(projectDir));
        return;
      }

      if (method === 'POST' && pathname === '/api/init') {
        const body = await readJsonBody(req);
        const result = initProject(projectDir, {
          storageType: body.storageType ?? 'local',
          storePath: body.storePath ?? null,
        });
        sendJson(res, 200, {
          ok: true,
          ...result,
          state: buildVaultState(projectDir),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/push') {
        const body = await readJsonBody(req);
        const { engine, workspace } = loadProject(projectDir);
        const result = engine.push(workspace.scan(), {
          message: typeof body.message === 'string' ? body.message : null,
        });
        sendJson(res, 200, {
          ok: true,
          ...result,
          state: buildVaultState(projectDir),
        });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/snapshot/')) {
        const id = decodeURIComponent(pathname.slice('/api/snapshot/'.length));
        const { engine, workspace } = loadProject(projectDir);
        const snapshot = engine.resolveSnapshot(id);
        const diffRes = engine.diff(snapshot.id, workspace.scan());
        sendJson(res, 200, {
          ok: true,
          snapshot,
          diffVsWorking: diffRes.diff,
          diffIsEmpty: diffRes.isEmpty,
        });
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/verify/')) {
        const id = decodeURIComponent(pathname.slice('/api/verify/'.length));
        const { engine } = loadProject(projectDir);
        const { snapshot, files } = engine.verifySnapshot(id);
        sendJson(res, 200, {
          ok: true,
          snapshotId: snapshot.id,
          verifiedFiles: files.size,
          message: `Verified manifest and all ${files.size} stored objects by SHA-256.`,
        });
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/restore/')) {
        const id = decodeURIComponent(pathname.slice('/api/restore/'.length));
        const { engine, workspace } = loadProject(projectDir);
        const result = engine.restore(id, workspace);
        sendJson(res, 200, {
          ok: true,
          snapshotId: result.snapshot.id,
          restoredCount: result.restoredCount,
          state: buildVaultState(projectDir),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/diff') {
        const fromId = urlObj.searchParams.get('from');
        const toId = urlObj.searchParams.get('to');
        if (!fromId) {
          throw new CommitXError('INVALID_INPUT', 'Query parameter "from" snapshot id is required.');
        }
        const { engine, workspace } = loadProject(projectDir);
        const result = toId
          ? engine.diffSnapshots(fromId, toId)
          : engine.diff(fromId, workspace.scan());
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Route not found: ${pathname}` });
    } catch (err) {
      sendError(res, err);
    }
  });

  return server;
}

/**
 * Starts the CommitX web server on 127.0.0.1 and resolves with `{ server, url, port }`.
 */
export function startWebServer(options = {}) {
  const host = '127.0.0.1';
  const port = options.port !== undefined ? Number(options.port) : 4173;
  const server = createWebServer({ projectDir: options.projectDir });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
      });
    });
  });
}

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      path.resolve(fs.realpathSync(process.argv[1])) ===
      path.resolve(fs.realpathSync(fileURLToPath(import.meta.url)))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  let projectDir = process.cwd();
  let port = Number(process.env.PORT || 4173);

  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '--dir' || args[i] === '-d') && args[i + 1]) {
      projectDir = args[i + 1];
      i += 1;
    } else if ((args[i] === '--port' || args[i] === '-p') && args[i + 1]) {
      port = Number(args[i + 1]);
      i += 1;
    }
  }

  startWebServer({ projectDir, port }).then(
    ({ url }) => {
      process.stdout.write(`  COMMITX // version vault web UI\n`);
      process.stdout.write(`  dir   ${path.resolve(projectDir)}\n`);
      process.stdout.write(`  url   ${url}\n`);
      process.stdout.write(`  Press Ctrl+C to stop.\n`);
    },
    (err) => {
      process.stderr.write(`  ERR Failed to start CommitX web UI: ${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
