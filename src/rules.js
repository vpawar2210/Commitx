/**
 * CommitX deterministic rules (no AI anywhere):
 *  - Path safety validation & ignore rules
 *  - Rule 1: Automatic commit message generation from diff
 *  - Rule 2: Ordered project detection (Node, HTML, Python, Go, Rust, Makefile)
 *            with safe argument lists (`shell: false`)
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

export const SUPPORTED_PROJECT_CHECKS = Object.freeze([
  'package.json (with start script) -> npm start (runs npm install first if node_modules is missing)',
  'index.html -> open in default browser',
  'main.py / app.py -> python main.py',
  'go.mod / main.go -> go run .',
  'Cargo.toml -> cargo run',
  'Makefile -> make',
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
 * Computes a normalized POSIX-style project-relative prefix if `targetDir` is
 * strictly inside `projectDir`, or returns `null` if it is outside or equal to root.
 */
export function getProjectRelativePrefix(projectDir, targetDir) {
  if (typeof projectDir !== 'string' || typeof targetDir !== 'string' || !targetDir.trim()) {
    return null;
  }
  const root = path.resolve(projectDir);
  const target = path.resolve(root, targetDir);
  const rel = path.relative(root, target);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/**
 * Returns true if any segment of a normalized relative path matches an ignored
 * name, OR if the path equals or lies inside any ignored project-relative prefix
 * (case-insensitive, tolerant of leading `./` and trailing slashes).
 */
export function shouldIgnore(relPath, ignores = DEFAULT_IGNORES, ignoredPrefixes = []) {
  const ignoreSet = ignores instanceof Set ? ignores : new Set(ignores);
  const normPath = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const segments = normPath.split('/');
  for (const segment of segments) {
    if (ignoreSet.has(segment)) {
      return true;
    }
  }

  if (ignoredPrefixes && ignoredPrefixes.length > 0) {
    const lowerPath = normPath.toLowerCase();
    for (const rawPrefix of ignoredPrefixes) {
      if (typeof rawPrefix !== 'string') {
        continue;
      }
      const cleanPrefix = rawPrefix
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/^\/+|\/+$/g, '')
        .toLowerCase();
      if (!cleanPrefix) {
        continue;
      }
      if (lowerPath === cleanPrefix || lowerPath.startsWith(`${cleanPrefix}/`)) {
        return true;
      }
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

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function buildNpmInvocation(npmSubcommand, platform, execPath) {
  if (platform === 'win32') {
    const npmCli = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (isRegularFile(npmCli)) {
      return { command: execPath, args: [npmCli, npmSubcommand] };
    }
  }
  return { command: 'npm', args: [npmSubcommand] };
}

/**
 * Builds a safe (`shell: false`) OS invocation to open a file or localhost URL
 * in the system's default browser.
 */
export function buildOpenUrlInvocation(targetUrlOrPath, platform = process.platform) {
  if (platform === 'win32') {
    const target = /^https?:\/\//i.test(targetUrlOrPath)
      ? targetUrlOrPath
      : pathToFileURL(targetUrlOrPath).href;
    // rundll32.exe is a native PE binary (no cmd.exe shell parsing)
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', target],
      shell: false,
    };
  }
  if (platform === 'darwin') {
    return {
      command: 'open',
      args: [targetUrlOrPath],
      shell: false,
    };
  }
  return {
    command: 'xdg-open',
    args: [targetUrlOrPath],
    shell: false,
  };
}

function packageDeclaresDependencies(pkg) {
  const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : [];
  const devDeps =
    pkg?.devDependencies && typeof pkg.devDependencies === 'object'
      ? Object.keys(pkg.devDependencies)
      : [];
  return deps.length > 0 || devDeps.length > 0;
}

/**
 * Rule 2 — Ordered project detection. First match wins:
 *   1. package.json with a non-empty `scripts.start` -> npm start
 *      (installs packages first via `npm install` if dependencies exist & node_modules is missing)
 *   2. index.html -> open in default browser
 *   3. main.py / app.py -> python <script>
 *   4. go.mod / main.go -> go run . / go run main.go
 *   5. Cargo.toml -> cargo run
 *   6. Makefile / makefile -> make
 *   7. Nothing matches -> null
 *
 * Always returns separate `{ command, args, cwd, shell: false }` and `steps[]`
 * — NEVER a shell-joined command string, so spaces or quotes cannot inject commands.
 */
export function detectProject(projectDir, options = {}) {
  const resolvedDir = path.resolve(projectDir);
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;

  // Rule 1: Node (package.json with a start script)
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
        const startInv = buildNpmInvocation('start', platform, execPath);
        const needsInstall =
          packageDeclaresDependencies(pkg) && !isDirectory(path.join(resolvedDir, 'node_modules'));

        const steps = [];
        if (needsInstall) {
          const installInv = buildNpmInvocation('install', platform, execPath);
          steps.push({
            command: installInv.command,
            args: installInv.args,
            cwd: resolvedDir,
            shell: false,
            displayCommand: 'npm install',
          });
        }
        steps.push({
          command: startInv.command,
          args: startInv.args,
          cwd: resolvedDir,
          shell: false,
          displayCommand: 'npm start',
        });

        return {
          type: 'node',
          rule: needsInstall
            ? 'package.json (start script, missing node_modules)'
            : 'package.json (start script)',
          command: startInv.command,
          args: startInv.args,
          cwd: resolvedDir,
          shell: false,
          needsInstall,
          steps,
          displayCommand: needsInstall ? 'npm install && npm start' : 'npm start',
        };
      }
    } catch {
      // Invalid package.json falls through safely to subsequent rules
    }
  }

  // Rule 2: Static HTML (index.html)
  const indexPath = path.join(resolvedDir, 'index.html');
  if (isRegularFile(indexPath)) {
    const inv = buildOpenUrlInvocation(indexPath, platform);
    const displayCommand = `open ${indexPath} (default browser)`;
    return {
      type: 'html',
      rule: 'index.html',
      command: inv.command,
      args: inv.args,
      cwd: resolvedDir,
      shell: false,
      needsInstall: false,
      steps: [{ command: inv.command, args: inv.args, cwd: resolvedDir, shell: false, displayCommand }],
      displayCommand,
    };
  }

  // Rule 3: Python (main.py or app.py)
  for (const pyName of ['main.py', 'app.py']) {
    const pyPath = path.join(resolvedDir, pyName);
    if (isRegularFile(pyPath)) {
      const displayCommand = `python ${pyName}`;
      return {
        type: 'python',
        rule: pyName,
        command: 'python',
        args: [pyPath],
        cwd: resolvedDir,
        shell: false,
        needsInstall: false,
        steps: [{ command: 'python', args: [pyPath], cwd: resolvedDir, shell: false, displayCommand }],
        displayCommand,
      };
    }
  }

  // Rule 4: Go (go.mod or main.go)
  const goModPath = path.join(resolvedDir, 'go.mod');
  if (isRegularFile(goModPath)) {
    return {
      type: 'go',
      rule: 'go.mod',
      command: 'go',
      args: ['run', '.'],
      cwd: resolvedDir,
      shell: false,
      needsInstall: false,
      steps: [{ command: 'go', args: ['run', '.'], cwd: resolvedDir, shell: false, displayCommand: 'go run .' }],
      displayCommand: 'go run .',
    };
  }
  const mainGoPath = path.join(resolvedDir, 'main.go');
  if (isRegularFile(mainGoPath)) {
    return {
      type: 'go',
      rule: 'main.go',
      command: 'go',
      args: ['run', mainGoPath],
      cwd: resolvedDir,
      shell: false,
      needsInstall: false,
      steps: [{ command: 'go', args: ['run', mainGoPath], cwd: resolvedDir, shell: false, displayCommand: 'go run main.go' }],
      displayCommand: 'go run main.go',
    };
  }

  // Rule 5: Rust (Cargo.toml)
  const cargoPath = path.join(resolvedDir, 'Cargo.toml');
  if (isRegularFile(cargoPath)) {
    return {
      type: 'rust',
      rule: 'Cargo.toml',
      command: 'cargo',
      args: ['run'],
      cwd: resolvedDir,
      shell: false,
      needsInstall: false,
      steps: [{ command: 'cargo', args: ['run'], cwd: resolvedDir, shell: false, displayCommand: 'cargo run' }],
      displayCommand: 'cargo run',
    };
  }

  // Rule 6: Makefile
  for (const makeName of ['Makefile', 'makefile']) {
    if (isRegularFile(path.join(resolvedDir, makeName))) {
      return {
        type: 'makefile',
        rule: makeName,
        command: 'make',
        args: [],
        cwd: resolvedDir,
        shell: false,
        needsInstall: false,
        steps: [{ command: 'make', args: [], cwd: resolvedDir, shell: false, displayCommand: 'make' }],
        displayCommand: 'make',
      };
    }
  }

  // Rule 7: No known project type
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
