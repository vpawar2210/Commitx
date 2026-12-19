/**
 * CommitX deterministic rules (no AI anywhere):
 *  - Path safety validation & ignore rules
 *  - Rule 1: Automatic commit message generation from diff
 *  - Rule 2: Ordered project detection & safe argument-list run spec
 *  - Rule 3: Safe backup state evaluation
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_IGNORES = Object.freeze([
  '.commitx',
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'out',
  'coverage',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.DS_Store',
  'Thumbs.db',
]);

/**
 * Deterministic code-unit string comparator (locale-independent).
 */
export function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Validates that a project-relative path cannot escape the project root.
 * Returns the normalized POSIX-style relative path (using `/`), or throws
 * an Error with `code = 'INVALID_PATH'`.
 */
export function validateSafePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    const err = new Error('File path must be a non-empty string.');
    err.code = 'INVALID_PATH';
    throw err;
  }

  if (rawPath.includes('\0')) {
    const err = new Error(`Unsafe file path contains null byte: ${JSON.stringify(rawPath)}`);
    err.code = 'INVALID_PATH';
    throw err;
  }

  // Reject POSIX absolute paths (/...) and Windows UNC/rooted paths (\...)
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    const err = new Error(`Absolute paths are not allowed: ${rawPath}`);
    err.code = 'INVALID_PATH';
    throw err;
  }

  // Reject Windows drive-letter absolute or drive-relative paths (C:\..., C:/..., d:foo)
  if (/^[a-zA-Z]:/.test(rawPath)) {
    const err = new Error(`Drive-qualified paths are not allowed: ${rawPath}`);
    err.code = 'INVALID_PATH';
    throw err;
  }

  if (rawPath.endsWith('/') || rawPath.endsWith('\\')) {
    const err = new Error(`File path must not end with a separator: ${rawPath}`);
    err.code = 'INVALID_PATH';
    throw err;
  }

  const normalized = rawPath.replace(/\\/g, '/');
  const segments = normalized.split('/');

  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      const err = new Error(`Unsafe relative path segment in "${rawPath}"`);
      err.code = 'INVALID_PATH';
      throw err;
    }
  }

  return normalized;
}

/**
 * Returns true if any segment of a normalized relative path matches an ignored name.
 */
export function shouldIgnore(relPath, ignores = DEFAULT_IGNORES) {
  const ignoreSet = ignores instanceof Set ? ignores : new Set(ignores);
  const segments = relPath.replace(/\\/g, '/').split('/');
  for (const segment of segments) {
    if (ignoreSet.has(segment)) {
      return true;
    }
  }
  return false;
}

/**
 * Rule 1 — Automatic commit message builder.
 * Builds a deterministic message from a diff object:
 *   e.g. "[auto] 3 files: app.js (modified), style.css (added), old.txt (removed)"
 */
export function buildAutoMessage(diff, maxListed = 5) {
  const modified = [...(diff.modified || [])].sort(comparePaths);
  const added = [...(diff.added || [])].sort(comparePaths);
  const removed = [...(diff.removed || [])].sort(comparePaths);

  const entries = [
    ...modified.map((p) => `${p} (modified)`),
    ...added.map((p) => `${p} (added)`),
    ...removed.map((p) => `${p} (removed)`),
  ];

  const total = entries.length;
  if (total === 0) {
    return '[auto] no changes';
  }

  const noun = total === 1 ? 'file' : 'files';
  if (total <= maxListed) {
    return `[auto] ${total} ${noun}: ${entries.join(', ')}`;
  }

  const shown = entries.slice(0, maxListed).join(', ');
  const remaining = total - maxListed;
  return `[auto] ${total} ${noun}: ${shown}, +${remaining} more`;
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function buildNpmStartInvocation(platform, execPath) {
  if (platform === 'win32') {
    const npmCli = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (isRegularFile(npmCli)) {
      return { command: execPath, args: [npmCli, 'start'] };
    }
  }
  return { command: 'npm', args: ['start'] };
}

function buildBrowserOpenInvocation(indexHtmlPath, platform) {
  if (platform === 'win32') {
    // rundll32.exe is a native PE binary (no shell, no cmd.exe parsing)
    // and pathToFileURL encodes spaces/quotes safely into a file:// URL.
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', pathToFileURL(indexHtmlPath).href],
    };
  }
  if (platform === 'darwin') {
    return {
      command: 'open',
      args: [indexHtmlPath],
    };
  }
  return {
    command: 'xdg-open',
    args: [indexHtmlPath],
  };
}

/**
 * Rule 2 — Ordered project detection. First match wins:
 *   1. package.json with a non-empty `scripts.start` -> npm start
 *   2. index.html -> open in default browser
 *   3. main.py -> python main.py
 *   4. Nothing matches -> null
 *
 * Always returns separate `{ command, args, cwd, shell: false }` — NEVER a
 * shell-joined command string, so spaces or quotes in folder/file names cannot
 * inject extra commands.
 */
export function detectProject(projectDir, options = {}) {
  const resolvedDir = path.resolve(projectDir);
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;

  // Rule 1: package.json with a start script
  const pkgPath = path.join(resolvedDir, 'package.json');
  if (isRegularFile(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (
        pkg &&
        typeof pkg === 'object' &&
        pkg.scripts &&
        typeof pkg.scripts === 'object' &&
        typeof pkg.scripts.start === 'string' &&
        pkg.scripts.start.trim().length > 0
      ) {
        const inv = buildNpmStartInvocation(platform, execPath);
        return {
          type: 'node',
          rule: 'package.json (start script)',
          command: inv.command,
          args: inv.args,
          cwd: resolvedDir,
          shell: false,
          displayCommand: 'npm start',
        };
      }
    } catch {
      // Invalid package.json falls through safely to subsequent rules
    }
  }

  // Rule 2: index.html
  const indexPath = path.join(resolvedDir, 'index.html');
  if (isRegularFile(indexPath)) {
    const inv = buildBrowserOpenInvocation(indexPath, platform);
    return {
      type: 'html',
      rule: 'index.html',
      command: inv.command,
      args: inv.args,
      cwd: resolvedDir,
      shell: false,
      displayCommand: `open ${indexPath} (default browser)`,
    };
  }

  // Rule 3: main.py
  const mainPyPath = path.join(resolvedDir, 'main.py');
  if (isRegularFile(mainPyPath)) {
    return {
      type: 'python',
      rule: 'main.py',
      command: 'python',
      args: [mainPyPath],
      cwd: resolvedDir,
      shell: false,
      displayCommand: 'python main.py',
    };
  }

  // Rule 4: No known project type
  return null;
}

/**
 * Rule 3 — Safe backup state helper for readable reporting.
 */
export function describeStorageState(stateInfo) {
  if (!stateInfo || stateInfo.state === 'ready') {
    return 'ready';
  }
  if (stateInfo.state === 'missing') {
    return `missing (${stateInfo.reason || 'store folder not mounted'})`;
  }
  if (stateInfo.state === 'changed-elsewhere') {
    return `changed-elsewhere (${stateInfo.reason || 'updated by another machine'})`;
  }
  return String(stateInfo.state);
}
