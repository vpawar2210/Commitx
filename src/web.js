#!/usr/bin/env node
/**
 * CommitX Offline Read-Only GitHub-Style Web Vault Server
 *
 * - Listens strictly on 127.0.0.1 (localhost only — nothing goes over the internet)
 * - Strict CSP (`default-src 'self'`) prevents any external requests or CDNs
 * - Read-only repository, file browser, commit history, and line-by-line commit diff APIs
 * - Protected by scryptSync login + HttpOnly SameSite=Strict session cookies
 * - Reuses the exact same CommitXEngine, FolderStorage, and SHA-256 verification
 */

import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { CommitXError, diffFileMaps, sha256 } from './engine.js';
import {
  getConfigPath,
  initProject,
  loadProject,
  listRegisteredRepositories,
} from './storage.js';
import {
  comparePaths,
  validateSafePath,
  detectProject,
  describeStorageState,
  buildOpenUrlInvocation,
} from './rules.js';
import { AuthStore } from './auth.js';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const MAX_BODY_BYTES = 32 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_LCS_CELLS = 400_000;

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
});

const STATIC_ROUTES = Object.freeze({
  '/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
});

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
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
    case 'UNAUTHORIZED':
    case 'AUTH_NOT_CONFIGURED':
      return 401;
    case 'SNAPSHOT_NOT_FOUND':
    case 'REPO_NOT_FOUND':
    case 'FILE_NOT_FOUND':
      return 404;
    case 'READ_ONLY':
      return 405;
    case 'NOT_INITIALIZED':
    case 'STORAGE_MISSING':
    case 'STORAGE_CHANGED_ELSEWHERE':
    case 'AUTH_ALREADY_CONFIGURED':
      return 409;
    case 'CORRUPTED_OBJECT':
    case 'CORRUPTED_SNAPSHOT':
    case 'MISSING_OBJECT':
    case 'INVALID_CONFIG':
      return 422;
    case 'AUTH_LOCKED':
      return 429;
    default:
      return 500;
  }
}

function sendError(res, err) {
  if (err instanceof CommitXError) {
    const extraHeaders = {};
    if (err.code === 'AUTH_LOCKED') {
      extraHeaders['Retry-After'] = String(err.details?.retryAfterSeconds || 60);
    }
    sendJson(
      res,
      mapErrorStatus(err.code),
      {
        ok: false,
        code: err.code,
        error: err.message,
      },
      extraHeaders
    );
    return;
  }
  sendJson(res, 500, {
    ok: false,
    code: 'INTERNAL_ERROR',
    error: err?.message || 'Unexpected server error.',
  });
}

function sendHtml404(res, pathname) {
  const safePath = String(pathname || '/')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>404 // COMMITX Vault</title>
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <div class="auth-screen">
    <div class="auth-card">
      <h1 class="brand-title">404 <span class="slash">//</span> <span class="cyan">NOT FOUND</span></h1>
      <p class="muted auth-desc">No CommitX page exists at <code class="mono">${safePath}</code>.</p>
      <a class="btn btn-primary btn-full" href="/">RETURN TO COMMITX VAULT</a>
    </div>
  </div>
</body>
</html>
`;
  res.writeHead(404, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
  });
  res.end(html);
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
        reject(new CommitXError('INVALID_INPUT', 'Request body exceeds 32 KB limit.'));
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

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function splitLines(text) {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Deterministic line-by-line diff producing GitHub-style unified hunks.
 * Trims identical prefix/suffix in O(N) then runs exact LCS on the changed slice.
 */
export function computeUnifiedDiff(oldText, newText, contextLines = 3) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start += 1;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const midOld = oldLines.slice(start, oldEnd + 1);
  const midNew = newLines.slice(start, newEnd + 1);
  const ops = [];

  for (let i = 0; i < start; i += 1) {
    ops.push({ type: 'context', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
  }

  if (midOld.length === 0) {
    for (let j = 0; j < midNew.length; j += 1) {
      ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
    }
  } else if (midNew.length === 0) {
    for (let i = 0; i < midOld.length; i += 1) {
      ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
    }
  } else if (midOld.length * midNew.length <= MAX_LCS_CELLS) {
    // Exact LCS dynamic programming table on the changed middle region
    const m = midOld.length;
    const n = midNew.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: 'context',
          oldLine: start + i + 1,
          newLine: start + j + 1,
          text: midOld[i],
        });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
        i += 1;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
      j += 1;
    }
  } else {
    // Bounded fallback when changed middle is very large
    for (let i = 0; i < midOld.length; i += 1) {
      ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midOld[i] });
    }
    for (let j = 0; j < midNew.length; j += 1) {
      ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midNew[j] });
    }
  }

  for (let k = oldEnd + 1; k < oldLines.length; k += 1) {
    const newLineNum = newEnd + 1 + (k - (oldEnd + 1)) + 1;
    ops.push({ type: 'context', oldLine: k + 1, newLine: newLineNum, text: oldLines[k] });
  }

  let insertions = 0;
  let deletions = 0;
  const changedIndices = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx].type === 'add') {
      insertions += 1;
      changedIndices.push(idx);
    } else if (ops[idx].type === 'del') {
      deletions += 1;
      changedIndices.push(idx);
    }
  }

  if (changedIndices.length === 0) {
    return { insertions: 0, deletions: 0, hunks: [] };
  }

  // Group changed lines into GitHub-style unified hunks with surrounding context
  const hunks = [];
  let rangeStart = Math.max(0, changedIndices[0] - contextLines);
  let rangeEnd = Math.min(ops.length - 1, changedIndices[0] + contextLines);

  for (let c = 1; c < changedIndices.length; c += 1) {
    const nextStart = Math.max(0, changedIndices[c] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changedIndices[c] + contextLines);
    if (nextStart <= rangeEnd + 1) {
      rangeEnd = nextEnd;
    } else {
      hunks.push(buildHunk(ops.slice(rangeStart, rangeEnd + 1)));
      rangeStart = nextStart;
      rangeEnd = nextEnd;
    }
  }
  hunks.push(buildHunk(ops.slice(rangeStart, rangeEnd + 1)));

  return { insertions, deletions, hunks };
}

function buildHunk(lines) {
  const firstOld = lines.find((l) => l.oldLine !== null)?.oldLine ?? 0;
  const firstNew = lines.find((l) => l.newLine !== null)?.newLine ?? 0;
  const oldCount = lines.filter((l) => l.type !== 'add').length;
  const newCount = lines.filter((l) => l.type !== 'del').length;
  return {
    header: `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`,
    lines,
  };
}

function makeRepoId(resolvedDir) {
  const rawName = path.basename(resolvedDir) || 'repo';
  const slug = rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'repo';
  const digest = sha256(Buffer.from(resolvedDir.toLowerCase(), 'utf8')).slice(0, 8);
  return `${slug}-${digest}`;
}

function discoverRepositories({ projectDir, repoDirs = [], includeRegistry = true }) {
  const candidates = [];
  if (projectDir) {
    candidates.push(path.resolve(projectDir));
  }
  for (const dir of repoDirs) {
    if (typeof dir === 'string' && dir.trim().length > 0) {
      candidates.push(path.resolve(dir));
    }
  }
  if (includeRegistry) {
    for (const dir of listRegisteredRepositories()) {
      candidates.push(path.resolve(dir));
    }
  }

  const seen = new Set();
  const repos = [];
  for (const dir of candidates) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (!fs.existsSync(getConfigPath(dir))) {
      continue;
    }
    repos.push({
      id: makeRepoId(dir),
      name: path.basename(dir) || dir,
      projectDir: dir,
      isCurrent: projectDir ? path.resolve(projectDir).toLowerCase() === dir.toLowerCase() : false,
    });
  }

  return repos;
}

function summarizeRepository(repoMeta) {
  try {
    const { config, storePath, engine } = loadProject(repoMeta.projectDir);
    const storageState = engine.getStorageState();
    const projectRun = detectProject(repoMeta.projectDir);

    if (storageState.state === 'missing') {
      return {
        ...repoMeta,
        storageType: config.storageType,
        storePath,
        maxSizeMb: config.maxSizeMb ?? null,
        usedBytes: null,
        storageState: { ...storageState, label: describeStorageState(storageState) },
        commitCount: 0,
        latestCommit: null,
        projectType: projectRun ? projectRun.type : null,
      };
    }

    const history = engine.history();
    const usage = engine.calculateStoreUsage(history);
    const latest = history[0] ?? null;

    return {
      ...repoMeta,
      storageType: config.storageType,
      storePath,
      maxSizeMb: config.maxSizeMb ?? null,
      usedBytes: usage.totalBytes,
      storageState: { ...storageState, label: describeStorageState(storageState) },
      commitCount: history.length,
      latestCommit: latest
        ? {
            id: latest.id,
            shortId: latest.id.slice(0, 7),
            timestamp: latest.timestamp,
            message: latest.message,
            fileCount: Object.keys(latest.files).length,
          }
        : null,
      projectType: projectRun ? projectRun.type : null,
    };
  } catch (err) {
    return {
      ...repoMeta,
      storageType: 'unknown',
      storePath: null,
      maxSizeMb: null,
      usedBytes: null,
      storageState: { state: 'error', label: err.message },
      commitCount: 0,
      latestCommit: null,
      projectType: null,
    };
  }
}

function readVerifiedObject(storage, filePath, expectedHash) {
  const bytes = storage.get(expectedHash);
  if (bytes === null || bytes === undefined) {
    throw new CommitXError(
      'MISSING_OBJECT',
      `Stored object is missing for "${filePath}" (${expectedHash.slice(0, 12)}).`
    );
  }
  const actualHash = sha256(bytes);
  if (actualHash !== expectedHash) {
    throw new CommitXError(
      'CORRUPTED_OBJECT',
      `Hash mismatch for "${filePath}": expected ${expectedHash.slice(0, 12)}, got ${actualHash.slice(0, 12)}.`
    );
  }
  return bytes;
}

function buildDirectoryListing(snapshot, storage, rawDir) {
  let cleanDir = '';
  if (typeof rawDir === 'string' && rawDir.trim().length > 0) {
    cleanDir = validateSafePath(rawDir.trim());
  }

  const prefix = cleanDir ? `${cleanDir}/` : '';
  const folderCounts = new Map();
  const files = [];

  const filePaths = Object.keys(snapshot.files || {}).sort(comparePaths);
  for (const fullPath of filePaths) {
    if (prefix && !fullPath.startsWith(prefix)) {
      continue;
    }
    const rest = prefix ? fullPath.slice(prefix.length) : fullPath;
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1) {
      const hash = snapshot.files[fullPath];
      const bytes = readVerifiedObject(storage, fullPath, hash);
      files.push({
        type: 'file',
        name: rest,
        path: fullPath,
        hash,
        shortHash: hash.slice(0, 10),
        size: bytes.length,
      });
    } else {
      const folderName = rest.slice(0, slashIdx);
      folderCounts.set(folderName, (folderCounts.get(folderName) ?? 0) + 1);
    }
  }

  const dirs = [...folderCounts.entries()]
    .sort((a, b) => comparePaths(a[0], b[0]))
    .map(([name, fileCount]) => ({
      type: 'dir',
      name,
      path: cleanDir ? `${cleanDir}/${name}` : name,
      fileCount,
    }));

  return {
    dir: cleanDir,
    entries: [...dirs, ...files],
  };
}

/**
 * Opens the local URL in the system default browser using `shell: false`.
 */
export function openInBrowser(url, platform = process.platform) {
  try {
    const inv = buildOpenUrlInvocation(url, platform);
    const child = spawn(inv.command, inv.args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
    });
    child.on('error', () => {
      // Ignore browser-launch failures in headless environments
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a strictly 127.0.0.1 read-only GitHub-style CommitX web server.
 */
export function createWebServer(options = {}) {
  const projectDir = options.projectDir ? path.resolve(options.projectDir) : process.cwd();
  const repoDirs = options.repoDirs ?? [];
  const includeRegistry = options.includeRegistry !== false;
  const auth = options.authStore ?? new AuthStore({ authFilePath: options.authFilePath });

  function getRepos() {
    return discoverRepositories({ projectDir, repoDirs, includeRegistry });
  }

  function findRepoOrThrow(repoId) {
    const repo = getRepos().find((r) => r.id === repoId);
    if (!repo) {
      throw new CommitXError('REPO_NOT_FOUND', `Repository "${repoId}" was not found.`);
    }
    return repo;
  }

  function requireAuth(req) {
    const session = auth.getSessionFromRequest(req);
    if (!session) {
      throw new CommitXError('UNAUTHORIZED', 'Sign in to access the CommitX Web Vault.');
    }
    return session;
  }

  function isAllowedLocalHostHeader(hostHeader, boundPort) {
    if (typeof hostHeader !== 'string' || !boundPort) return false;
    const normalized = hostHeader.trim().toLowerCase();
    return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : null;
      if (!isAllowedLocalHostHeader(req.headers.host, boundPort)) {
        res.writeHead(421, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end('421 Misdirected Request: invalid Host header.\n');
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      // Whitelisted local static assets ONLY (zero external CDNs, zero path traversal)
      if (method === 'GET' && Object.hasOwn(STATIC_ROUTES, pathname)) {
        const asset = STATIC_ROUTES[pathname];
        const filePath = path.join(WEB_ROOT, asset.file);
        const content = fs.readFileSync(filePath);
        const cacheControl =
          asset.file === 'index.html'
            ? 'no-store, no-cache, must-revalidate, private'
            : 'no-cache';
        const extra = asset.file === 'index.html' ? { Pragma: 'no-cache' } : {};
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': asset.contentType,
          'Cache-Control': cacheControl,
          ...extra,
        });
        res.end(content);
        return;
      }

      // ---- Authentication endpoints (scryptSync + HttpOnly SameSite=Strict) ----

      if (method === 'GET' && pathname === '/api/auth/status') {
        const session = auth.getSessionFromRequest(req);
        sendJson(res, 200, {
          ok: true,
          configured: auth.isConfigured(),
          authenticated: session !== null,
          username: session?.username ?? null,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/setup') {
        const body = await readJsonBody(req);
        const session = auth.setup(body.username, body.password);
        sendJson(
          res,
          201,
          {
            ok: true,
            configured: true,
            authenticated: true,
            username: session.username,
          },
          { 'Set-Cookie': session.cookieHeader }
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const session = auth.login(body.username, body.password);
        sendJson(
          res,
          200,
          {
            ok: true,
            configured: true,
            authenticated: true,
            username: session.username,
          },
          { 'Set-Cookie': session.cookieHeader }
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const session = auth.getSessionFromRequest(req);
        const result = auth.logout(session?.token ?? null);
        sendJson(
          res,
          200,
          { ok: true, authenticated: false },
          { 'Set-Cookie': result.cookieHeader }
        );
        return;
      }

      // ---- Read-Only GitHub-Style Repository API (authenticated GET only) ----

      if (pathname.startsWith('/api/repos')) {
        requireAuth(req);
        if (method !== 'GET') {
          throw new CommitXError(
            'READ_ONLY',
            'CommitX Web Vault is strictly read-only. Use the terminal CLI for write operations.'
          );
        }

        // GET /api/repos — list repositories
        if (pathname === '/api/repos') {
          const repos = getRepos().map(summarizeRepository);
          sendJson(res, 200, { ok: true, repos });
          return;
        }

        const parts = pathname.slice('/api/repos/'.length).split('/').map(decodeURIComponent);
        const repoId = parts[0];
        const repoMeta = findRepoOrThrow(repoId);
        const { config, storePath, engine, storage } = loadProject(repoMeta.projectDir);

        // GET /api/repos/:repoId — repository overview & file browser
        if (parts.length === 1) {
          const storageState = engine.getStorageState();
          if (storageState.state === 'missing') {
            throw new CommitXError('STORAGE_MISSING', storageState.reason);
          }

          const history = engine.history();
          const usage = engine.calculateStoreUsage(history);
          const refParam = urlObj.searchParams.get('ref');
          const dirParam = urlObj.searchParams.get('dir') || '';

          let activeCommit = null;
          let tree = { dir: '', entries: [] };
          if (history.length > 0) {
            activeCommit = refParam ? engine.resolveSnapshot(refParam) : history[0];
            tree = buildDirectoryListing(activeCommit, storage, dirParam);
          }

          sendJson(res, 200, {
            ok: true,
            repo: {
              ...repoMeta,
              storageType: config.storageType,
              storePath,
              maxSizeMb: config.maxSizeMb ?? null,
              usedBytes: usage.totalBytes,
              storageState: { ...storageState, label: describeStorageState(storageState) },
              commitCount: history.length,
            },
            activeCommit: activeCommit
              ? {
                  id: activeCommit.id,
                  shortId: activeCommit.id.slice(0, 7),
                  parent: activeCommit.parent,
                  timestamp: activeCommit.timestamp,
                  message: activeCommit.message,
                  fileCount: Object.keys(activeCommit.files).length,
                }
              : null,
            refs: history.map((s) => ({
              id: s.id,
              shortId: s.id.slice(0, 7),
              timestamp: s.timestamp,
              message: s.message,
            })),
            tree,
          });
          return;
        }

        // GET /api/repos/:repoId/file?path=...&ref=...
        if (parts.length === 2 && parts[1] === 'file') {
          const rawFilePath = urlObj.searchParams.get('path');
          if (!rawFilePath) {
            throw new CommitXError('INVALID_INPUT', 'Query parameter "path" is required.');
          }
          let safePath;
          try {
            safePath = validateSafePath(rawFilePath);
          } catch (err) {
            throw new CommitXError('INVALID_PATH', err.message);
          }

          const history = engine.history();
          if (history.length === 0) {
            throw new CommitXError('FILE_NOT_FOUND', 'Repository has no snapshots yet.');
          }

          const refParam = urlObj.searchParams.get('ref');
          const snapshot = refParam ? engine.resolveSnapshot(refParam) : history[0];
          if (!Object.hasOwn(snapshot.files, safePath)) {
            throw new CommitXError(
              'FILE_NOT_FOUND',
              `File "${safePath}" does not exist in snapshot ${snapshot.id.slice(0, 7)}.`
            );
          }

          const expectedHash = snapshot.files[safePath];
          const bytes = readVerifiedObject(storage, safePath, expectedHash);
          const binary = isBinaryBuffer(bytes);
          let truncated = false;
          let content = null;
          let lineCount = 0;

          if (!binary) {
            if (bytes.length > MAX_TEXT_PREVIEW_BYTES) {
              truncated = true;
              content = bytes.subarray(0, MAX_TEXT_PREVIEW_BYTES).toString('utf8');
            } else {
              content = bytes.toString('utf8');
            }
            lineCount = splitLines(content).length;
          }

          sendJson(res, 200, {
            ok: true,
            commitId: snapshot.id,
            shortCommitId: snapshot.id.slice(0, 7),
            path: safePath,
            hash: expectedHash,
            size: bytes.length,
            verified: true,
            binary,
            truncated,
            lineCount,
            content,
          });
          return;
        }

        // GET /api/repos/:repoId/commits — full commit history with diff stats
        if (parts.length === 2 && parts[1] === 'commits') {
          const history = engine.history();
          const byId = new Map(history.map((s) => [s.id, s]));

          const commits = history.map((snap) => {
            const parent = snap.parent ? byId.get(snap.parent) ?? null : null;
            const diff = diffFileMaps(parent?.files ?? {}, snap.files);
            return {
              id: snap.id,
              shortId: snap.id.slice(0, 7),
              parent: snap.parent,
              shortParent: snap.parent ? snap.parent.slice(0, 7) : null,
              timestamp: snap.timestamp,
              message: snap.message,
              fileCount: Object.keys(snap.files).length,
              stats: {
                added: diff.added.length,
                modified: diff.modified.length,
                removed: diff.removed.length,
              },
            };
          });

          sendJson(res, 200, { ok: true, repo: repoMeta, commits });
          return;
        }

        // GET /api/repos/:repoId/commits/:commitId — commit detail + verified line diffs
        if (parts.length === 3 && parts[1] === 'commits') {
          const commitId = parts[2];
          const commit = engine.resolveSnapshot(commitId);
          const parent = commit.parent ? engine.resolveSnapshot(commit.parent) : null;
          const diff = diffFileMaps(parent?.files ?? {}, commit.files);

          let totalInsertions = 0;
          let totalDeletions = 0;
          const changedFiles = [];

          const allChanges = [
            ...diff.added.map((p) => ({ path: p, status: 'added' })),
            ...diff.modified.map((p) => ({ path: p, status: 'modified' })),
            ...diff.removed.map((p) => ({ path: p, status: 'removed' })),
          ];

          for (const item of allChanges) {
            const oldHash = parent && Object.hasOwn(parent.files, item.path) ? parent.files[item.path] : null;
            const newHash = Object.hasOwn(commit.files, item.path) ? commit.files[item.path] : null;

            const oldBuf = oldHash ? readVerifiedObject(storage, item.path, oldHash) : null;
            const newBuf = newHash ? readVerifiedObject(storage, item.path, newHash) : null;

            const binary =
              (oldBuf !== null && isBinaryBuffer(oldBuf)) ||
              (newBuf !== null && isBinaryBuffer(newBuf));
            const tooLarge =
              (oldBuf !== null && oldBuf.length > MAX_DIFF_BYTES) ||
              (newBuf !== null && newBuf.length > MAX_DIFF_BYTES);

            if (binary || tooLarge) {
              changedFiles.push({
                path: item.path,
                status: item.status,
                oldHash,
                newHash,
                oldSize: oldBuf ? oldBuf.length : 0,
                newSize: newBuf ? newBuf.length : 0,
                binary,
                tooLarge,
                insertions: 0,
                deletions: 0,
                hunks: [],
              });
              continue;
            }

            const oldText = oldBuf ? oldBuf.toString('utf8') : '';
            const newText = newBuf ? newBuf.toString('utf8') : '';
            const lineDiff = computeUnifiedDiff(oldText, newText);
            totalInsertions += lineDiff.insertions;
            totalDeletions += lineDiff.deletions;

            changedFiles.push({
              path: item.path,
              status: item.status,
              oldHash,
              newHash,
              oldSize: oldBuf ? oldBuf.length : 0,
              newSize: newBuf ? newBuf.length : 0,
              binary: false,
              tooLarge: false,
              insertions: lineDiff.insertions,
              deletions: lineDiff.deletions,
              hunks: lineDiff.hunks,
            });
          }

          sendJson(res, 200, {
            ok: true,
            repo: repoMeta,
            commit: {
              id: commit.id,
              shortId: commit.id.slice(0, 7),
              parent: commit.parent,
              shortParent: commit.parent ? commit.parent.slice(0, 7) : null,
              timestamp: commit.timestamp,
              message: commit.message,
              fileCount: Object.keys(commit.files).length,
            },
            stats: {
              filesChanged: changedFiles.length,
              added: diff.added.length,
              modified: diff.modified.length,
              removed: diff.removed.length,
              insertions: totalInsertions,
              deletions: totalDeletions,
            },
            files: changedFiles,
          });
          return;
        }
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Route not found: ${pathname}` });
        return;
      }
      sendHtml404(res, pathname);
    } catch (err) {
      sendError(res, err);
    }
  });

  return server;
}

function listenOnce(options, host, port) {
  const server = createWebServer(options);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const actualHost = typeof addr === 'object' && addr ? addr.address : host;
      resolve({
        server,
        host: actualHost,
        port: actualPort,
        url: `http://${actualHost}:${actualPort}`,
      });
    });
  });
}

/**
 * Starts the CommitX web vault server strictly bound to 127.0.0.1.
 * When `fallbackOnBusy` is true and the requested port is in use, automatically
 * tries subsequent ports and finally an OS-assigned free port on 127.0.0.1.
 */
export async function startWebServer(options = {}) {
  const host = '127.0.0.1';
  const requestedPort = options.port !== undefined ? Number(options.port) : 4173;
  const fallbackOnBusy = Boolean(options.fallbackOnBusy);

  if (!fallbackOnBusy || requestedPort === 0) {
    return listenOnce(options, host, requestedPort);
  }

  const candidates = [];
  for (let offset = 0; offset <= 20; offset += 1) {
    const p = requestedPort + offset;
    if (p <= 65535) {
      candidates.push(p);
    }
  }
  candidates.push(0); // final fallback: OS-assigned free port

  let lastErr = null;
  for (const candidatePort of candidates) {
    try {
      const started = await listenOnce(options, host, candidatePort);
      return {
        ...started,
        fellBackFromPort: candidatePort !== requestedPort ? requestedPort : null,
      };
    } catch (err) {
      if (err && err.code === 'EADDRINUSE') {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error('Could not bind to any local port on 127.0.0.1.');
}

/**
 * Builds an isolated temporary demo workspace containing two sample repositories
 * (one with 3+ commits showing added, modified, and removed diffs, plus a second
 * sample repository) and an isolated scrypt auth file with a freshly generated
 * random password. Never reads or modifies ~/.commitx/web-auth.json or real stores.
 */
export function createDemoEnvironment() {
  const demoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'commitx-demo-'));
  const authFilePath = path.join(demoRoot, 'demo-auth.json');
  const repo1Dir = path.join(demoRoot, 'vault-app');
  const repo2Dir = path.join(demoRoot, 'py-helper');

  fs.mkdirSync(path.join(repo1Dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo1Dir, 'styles'), { recursive: true });
  fs.mkdirSync(repo2Dir, { recursive: true });

  // Sample Repo 1: vault-app (3 commits showcasing added, modified, removed, and nested dirs)
  initProject(repo1Dir, {
    storageType: 'local',
    maxSizeMb: 50,
    register: false,
  });

  // Commit 1
  fs.writeFileSync(
    path.join(repo1Dir, 'package.json'),
    JSON.stringify(
      {
        name: 'vault-app',
        version: '1.0.0',
        scripts: { start: 'node src/app.js' },
      },
      null,
      2
    ) + '\n'
  );
  fs.writeFileSync(
    path.join(repo1Dir, 'README.md'),
    '# Vault App\n\nSample Node.js repository for CommitX demo.\n'
  );
  fs.writeFileSync(
    path.join(repo1Dir, 'src', 'app.js'),
    'const version = 1;\nconsole.log("Vault App v" + version);\n'
  );
  fs.writeFileSync(path.join(repo1Dir, 'scratch.txt'), 'temporary draft notes\n');
  let loaded1 = loadProject(repo1Dir);
  loaded1.engine.commit(loaded1.workspace.scan(), {
    message: 'Initial project scaffold',
  });

  // Commit 2
  fs.writeFileSync(
    path.join(repo1Dir, 'src', 'utils.js'),
    'export function formatTag(name, ver) {\n  return `${name} // v${ver}`;\n}\n'
  );
  fs.writeFileSync(
    path.join(repo1Dir, 'src', 'app.js'),
    'import { formatTag } from "./utils.js";\nconst version = 2;\nconsole.log(formatTag("Vault App", version));\n'
  );
  loaded1 = loadProject(repo1Dir);
  loaded1.engine.commit(loaded1.workspace.scan(), {
    message: 'Add formatTag utility and update app.js',
  });

  // Commit 3
  fs.writeFileSync(
    path.join(repo1Dir, 'styles', 'theme.css'),
    ':root {\n  --bg: #070b11;\n  --accent: #22d3ee;\n}\n'
  );
  fs.writeFileSync(
    path.join(repo1Dir, 'README.md'),
    '# Vault App\n\nSample Node.js repository for CommitX demo.\n\n## Run\n\nType `run` inside the project folder.\n'
  );
  fs.rmSync(path.join(repo1Dir, 'scratch.txt'));
  loaded1 = loadProject(repo1Dir);
  loaded1.engine.commit(loaded1.workspace.scan(), {
    message: 'Add cyberpunk theme, update README, and remove scratch.txt',
  });

  // Sample Repo 2: py-helper (2 commits)
  initProject(repo2Dir, {
    storageType: 'local',
    maxSizeMb: 10,
    register: false,
  });
  fs.writeFileSync(
    path.join(repo2Dir, 'main.py'),
    'def greet(name):\n    return f"Hello, {name}!"\n\nif __name__ == "__main__":\n    print(greet("CommitX"))\n'
  );
  let loaded2 = loadProject(repo2Dir);
  loaded2.engine.commit(loaded2.workspace.scan(), {
    message: 'Add initial Python entry script',
  });

  fs.writeFileSync(
    path.join(repo2Dir, 'README.md'),
    '# Python Helper\n\nSecond sample repository demonstrating multi-repo browsing.\n'
  );
  fs.writeFileSync(
    path.join(repo2Dir, 'main.py'),
    'def greet(name):\n    return f"COMMITX // Hello, {name}!"\n\nif __name__ == "__main__":\n    print(greet("Judge"))\n'
  );
  loaded2 = loadProject(repo2Dir);
  loaded2.engine.commit(loaded2.workspace.scan());

  // Isolated demo login with freshly generated random password (never touches ~/.commitx/web-auth.json)
  const username = 'demo';
  const password = crypto.randomBytes(9).toString('base64url');
  const authStore = new AuthStore({ authFilePath });
  authStore.setup(username, password);

  let cleaned = false;
  function cleanup() {
    if (cleaned) {
      return;
    }
    cleaned = true;
    try {
      fs.rmSync(demoRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup error if already removed
    }
  }

  return {
    demoRoot,
    authFilePath,
    authStore,
    username,
    password,
    repoDirs: [repo1Dir, repo2Dir],
    cleanup,
  };
}

/**
 * Starts the offline read-only web vault in isolated demo mode on 127.0.0.1.
 * Automatically chooses another free port if the requested port is busy and
 * deletes all temporary demo files when the server closes.
 */
export async function startDemoWebServer(options = {}) {
  const demo = createDemoEnvironment();
  const requestedPort = options.port !== undefined ? Number(options.port) : 4173;

  try {
    const started = await startWebServer({
      projectDir: demo.repoDirs[0],
      repoDirs: demo.repoDirs,
      includeRegistry: false,
      authStore: demo.authStore,
      port: requestedPort,
      fallbackOnBusy: true,
    });

    started.server.once('close', () => {
      demo.cleanup();
    });

    return {
      ...started,
      demoRoot: demo.demoRoot,
      username: demo.username,
      password: demo.password,
      repoDirs: demo.repoDirs,
      cleanup: demo.cleanup,
    };
  } catch (err) {
    demo.cleanup();
    throw err;
  }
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
  let shouldOpen = process.env.COMMITX_NO_OPEN !== '1';
  let isDemo = false;

  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '--dir' || args[i] === '-d') && args[i + 1]) {
      projectDir = args[i + 1];
      i += 1;
    } else if ((args[i] === '--port' || args[i] === '-p') && args[i + 1]) {
      port = Number(args[i + 1]);
      i += 1;
    } else if (args[i] === '--no-open') {
      shouldOpen = false;
    } else if (args[i] === '--demo') {
      isDemo = true;
    }
  }

  const starter = isDemo
    ? startDemoWebServer({ port })
    : startWebServer({ projectDir, port, fallbackOnBusy: true });

  starter.then(
    (started) => {
      const { server, url } = started;
      process.stdout.write(
        isDemo
          ? `  COMMITX // offline demo web vault\n`
          : `  COMMITX // offline read-only web vault\n`
      );
      if (isDemo) {
        process.stdout.write(`  temp      ${started.demoRoot}\n`);
        process.stdout.write(`  Username: ${started.username}\n`);
        process.stdout.write(`  Password: ${started.password}\n`);
      } else {
        process.stdout.write(`  dir   ${path.resolve(projectDir)}\n`);
      }
      process.stdout.write(`  url   ${url} (127.0.0.1 only)\n`);
      process.stdout.write(`  Press Ctrl+C to stop.\n`);
      if (shouldOpen) {
        openInBrowser(url);
      }
      const shutdown = () => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => {
          if (typeof started.cleanup === 'function') {
            started.cleanup();
          }
          process.stdout.write(
            isDemo
              ? '  Web server stopped and demo temp files cleaned up.\n'
              : '  Web server stopped.\n'
          );
          process.exit(0);
        });
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    },
    (err) => {
      process.stderr.write(`  ERR Failed to start CommitX web UI: ${err.message}\n`);
      process.exitCode = 1;
    }
  );
}
