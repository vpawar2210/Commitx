/**
 * CommitX Terminal UI
 *
 * Restrained cyberpunk aesthetic using plain ANSI escape codes (zero dependencies):
 *  - Accent: cyan for banner, snapshot IDs, and section headers
 *  - Status: green (added), yellow (modified / warn), red (removed / error)
 *  - Safe output: colour disabled whenever NO_COLOR is present or stream is not a TTY
 *  - Cross-platform: plain ASCII markers so older Windows terminals render cleanly
 */

export const ANSI = Object.freeze({
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  boldCyan: '\x1b[1;36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  gray: '\x1b[90m',
});

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '');
}

/**
 * Colour is enabled only when stdout is a TTY AND NO_COLOR is not present.
 */
export function shouldUseColor(options = {}) {
  const env = options.env ?? process.env;
  const isTTY = options.isTTY !== undefined ? Boolean(options.isTTY) : Boolean(process.stdout.isTTY);

  if (!isTTY) {
    return false;
  }
  if (env && Object.prototype.hasOwnProperty.call(env, 'NO_COLOR')) {
    return false;
  }
  if (env && env.TERM === 'dumb') {
    return false;
  }
  return true;
}

function padRight(str, width) {
  return str.length >= width ? str : str + ' '.repeat(width - str.length);
}

export function createUI(options = {}) {
  const color = options.color !== undefined ? Boolean(options.color) : shouldUseColor(options);

  const paint = (code, text) => (color ? `${code}${text}${ANSI.reset}` : String(text));

  const cyan = (t) => paint(ANSI.cyan, t);
  const boldCyan = (t) => paint(ANSI.boldCyan, t);
  const green = (t) => paint(ANSI.green, t);
  const yellow = (t) => paint(ANSI.yellow, t);
  const red = (t) => paint(ANSI.red, t);
  const dim = (t) => paint(ANSI.gray, t);

  function banner(meta = {}) {
    const lines = [
      `  ${boldCyan('COMMITX')} ${dim('//')} ${cyan('version vault')}`,
    ];
    if (meta.projectDir) {
      lines.push(`  ${dim('dir')}    ${meta.projectDir}`);
    }
    if (meta.storageLabel) {
      lines.push(`  ${dim('store')}  ${meta.storageLabel}`);
    }
    return lines.join('\n');
  }

  function section(stepNumber, title) {
    const num = String(stepNumber).padStart(2, '0');
    return `  ${boldCyan(`${num} // ${String(title).toUpperCase()}`)}`;
  }

  function diffLines(diff) {
    const added = diff?.added ?? [];
    const modified = diff?.modified ?? [];
    const removed = diff?.removed ?? [];

    const allPaths = [...added, ...modified, ...removed];
    if (allPaths.length === 0) {
      return [`  ${dim('(no changes)')}`];
    }

    const colWidth = Math.min(48, Math.max(16, ...allPaths.map((p) => p.length + 2)));
    const lines = [];

    for (const filePath of added) {
      lines.push(`  ${green('+')} ${padRight(filePath, colWidth)} ${green('added')}`);
    }
    for (const filePath of modified) {
      lines.push(`  ${yellow('~')} ${padRight(filePath, colWidth)} ${yellow('modified')}`);
    }
    for (const filePath of removed) {
      lines.push(`  ${red('-')} ${padRight(filePath, colWidth)} ${red('removed')}`);
    }
    return lines;
  }

  function snapshotId(id, len = 7) {
    return cyan(String(id).slice(0, len));
  }

  function verifiedSummary(fileCount, id) {
    const noun = fileCount === 1 ? 'file' : 'files';
    return `  ${dim('verified')} ${fileCount} ${noun}  ${dim('snapshot')} ${snapshotId(id, 7)}`;
  }

  function historyTable(snapshots) {
    if (!snapshots || snapshots.length === 0) {
      return `  ${dim('History is empty. Run "commit" to save your first snapshot.')}`;
    }

    const lines = [];
    for (const snap of snapshots) {
      const shortId = snapshotId(snap.id, 7);
      const time = dim(String(snap.timestamp).replace('T', ' ').replace(/\.\d+Z$/, 'Z'));
      const count = Object.keys(snap.files || {}).length;
      const countLabel = dim(`[${count}]`);
      lines.push(`  ${shortId}  ${time}  ${countLabel}  ${snap.message}`);
    }
    return lines.join('\n');
  }

  function info(message) {
    return `  ${cyan('>>')} ${message}`;
  }

  function ok(message) {
    return `  ${green('OK')} ${message}`;
  }

  function warn(message) {
    return `  ${yellow('WARN')} ${message}`;
  }

  function error(message, code = null) {
    const tag = code ? `ERR[${code}]` : 'ERR';
    return `  ${red(tag)} ${message}`;
  }

  function promptText() {
    return `${cyan('commitx>')} `;
  }

  function helpText() {
    const rows = [
      ['init', 'Create local store, optional backup folder, and MB limit'],
      ['commit [msg]', 'Save a verified snapshot locally (bare: commit)'],
      ['push [msg]', 'Auto-commit changes and copy verified backup (bare: push)'],
      ['backup <dir>', 'Configure or update the backup folder path'],
      ['status', 'Show store/backup state and added, modified, removed files'],
      ['history', 'List local snapshots newest first'],
      ['diff <id> [id2]', 'Compare snapshot with folder (or two snapshots)'],
      ['restore <id>', 'Verify all hashes and restore exact snapshot files'],
      ['run', 'Auto-detect & run project (bare: run)'],
      ['web [--demo]', 'Offline read-only web UI on 127.0.0.1 (--demo for sample)'],
      ['help', 'Show this command list'],
      ['exit', 'Close CommitX prompt'],
    ];

    const lines = rows.map(
      ([cmd, desc]) => `  ${cyan(padRight(cmd, 17))} ${dim('--')} ${desc}`
    );
    return lines.join('\n');
  }

  return {
    color,
    cyan,
    boldCyan,
    green,
    yellow,
    red,
    dim,
    banner,
    section,
    diffLines,
    snapshotId,
    verifiedSummary,
    historyTable,
    info,
    ok,
    warn,
    error,
    promptText,
    helpText,
  };
}
