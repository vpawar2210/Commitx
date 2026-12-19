/**
 * CommitX deterministic rules:
 *  - Path safety validation & ignore rules
 *  - Rule 1: Automatic commit message generation from diff
 *  - Rule 2: Project type detection & safe run command construction (expanded in rules step)
 *  - Rule 3: Safe backup state evaluation
 *
 * Every decision is an explicit, deterministic rule with no AI models.
 */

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
