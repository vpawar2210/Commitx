#!/usr/bin/env node
/**
 * CommitX CLI — Interactive prompt and direct command router.
 *
 * Uses only Node.js built-in modules (node:fs, node:path, node:readline,
 * node:child_process, node:url). Zero external packages.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { CommitXError, validateMaxSizeMb } from './src/engine.js';
import { initProject, loadProject, getConfigPath, setProjectBackup } from './src/storage.js';
import {
  detectProject,
  describeStorageState,
  SUPPORTED_PROJECT_CHECKS,
} from './src/rules.js';
import { createUI } from './src/ui.js';
import { startWebServer, startDemoWebServer, openInBrowser } from './src/web.js';

const VERSION = '1.0.0';

/**
 * Splits a command line into argument tokens, supporting single and double
 * quotes while preserving Windows backslashes in file paths.
 */
export function parseCommandLine(line) {
  if (typeof line !== 'string') {
    return [];
  }

  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];

    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < line.length && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote) {
    throw new CommitXError(
      'INVALID_COMMAND',
      `Unclosed ${quote === '"' ? 'double' : 'single'} quote in command.`
    );
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Buffered single-interface line reader that handles both interactive TTY input
 * and piped multi-line stdin cleanly without losing lines on EOF.
 */
function createLineReader(input, output) {
  const rl = readline.createInterface({
    input,
    output,
    terminal: Boolean(input.isTTY),
  });

  const queue = [];
  let waiter = null;
  let closed = false;

  rl.on('line', (line) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(line);
    } else {
      queue.push(line);
    }
  });

  rl.on('SIGINT', () => {
    closed = true;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(null);
    }
    rl.close();
  });

  rl.on('close', () => {
    closed = true;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(null);
    }
  });

  async function ask(promptStr = '') {
    if (promptStr && input.isTTY) {
      output.write(promptStr);
    } else if (promptStr && !input.isTTY && queue.length === 0 && !closed) {
      output.write(promptStr);
    }

    if (queue.length > 0) {
      return queue.shift();
    }
    if (closed) {
      return null;
    }
    return new Promise((resolve) => {
      waiter = resolve;
    });
  }

  function pause() {
    rl.pause();
  }

  function resume() {
    if (!closed) {
      rl.resume();
    }
  }

  function close() {
    rl.close();
  }

  return { ask, pause, resume, close };
}

/**
 * Lazy line reader for one-shot commands so commands that do not prompt
 * (such as `run`, `push`, `status`) never attach readline to process.stdin.
 */
function createLazyLineReader(input, output) {
  let inner = null;
  return {
    ask(promptStr = '') {
      if (!inner) {
        inner = createLineReader(input, output);
      }
      return inner.ask(promptStr);
    },
    pause() {
      if (inner) inner.pause();
    },
    resume() {
      if (inner) inner.resume();
    },
    close() {
      if (inner) inner.close();
    },
  };
}

function spawnProjectCommand(detected) {
  return new Promise((resolve) => {
    let child;
    let interrupted = false;

    const onSigInt = () => {
      interrupted = true;
      if (child && !child.killed) {
        try {
          child.kill('SIGINT');
        } catch {
          // ignore if already exiting
        }
      }
    };

    try {
      // Security: always pass separate argument array with shell: false
      child = spawn(detected.command, detected.args, {
        cwd: detected.cwd,
        stdio: 'inherit',
        shell: false,
      });
    } catch (err) {
      resolve({ ok: false, code: 1, interrupted: false, error: err.message });
      return;
    }

    process.on('SIGINT', onSigInt);

    const finish = (result) => {
      process.off('SIGINT', onSigInt);
      resolve(result);
    };

    child.on('error', (err) => {
      finish({ ok: false, code: 1, interrupted, error: err.message });
    });

    child.on('close', (exitCode, signal) => {
      if (interrupted || signal === 'SIGINT') {
        finish({ ok: true, code: 130, interrupted: true, error: null });
        return;
      }
      const code = typeof exitCode === 'number' ? exitCode : 0;
      finish({ ok: code === 0, code, interrupted: false, error: null });
    });
  });
}

function getStorageLabel(projectDir) {
  if (!fs.existsSync(getConfigPath(projectDir))) {
    return 'not initialized (run "init")';
  }
  try {
    const { config, engine } = loadProject(projectDir);
    const localState = engine.getStorageState();
    const backupPart = config.backupPath
      ? ` | backup: ${describeStorageState(engine.getBackupState())}`
      : ' | backup: none';
    return `${config.storageType} (${describeStorageState(localState)})${backupPart}`;
  } catch (err) {
    return `error (${err.message})`;
  }
}

function parseInitArgs(args) {
  if (args.length === 0) {
    return { interactive: true };
  }

  let storageType = 'local';
  let sawExplicitFlag = false;
  let storePath = null;
  let backupPath = null;
  let maxSizeMb = null;
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const lower = arg.toLowerCase();

    if (lower === '--max-size' || lower === '--limit') {
      if (i + 1 >= args.length) {
        throw new CommitXError('INVALID_COMMAND', 'Usage: init ... --max-size <MB>');
      }
      const rawLimit = args[i + 1];
      if (typeof rawLimit !== 'string' || rawLimit.trim().length === 0) {
        throw new CommitXError(
          'INVALID_INPUT',
          'Maximum storage size must be a positive number in MB (cannot be empty).'
        );
      }
      maxSizeMb = validateMaxSizeMb(rawLimit);
      sawExplicitFlag = true;
      i += 1;
      continue;
    }

    if (lower.startsWith('--max-size=')) {
      const rawLimit = arg.slice('--max-size='.length);
      if (rawLimit.trim().length === 0) {
        throw new CommitXError(
          'INVALID_INPUT',
          'Maximum storage size must be a positive number in MB (cannot be empty).'
        );
      }
      maxSizeMb = validateMaxSizeMb(rawLimit);
      sawExplicitFlag = true;
      continue;
    }

    if (lower === '--backup' || lower === 'backup') {
      if (i + 1 >= args.length || !args[i + 1].trim()) {
        throw new CommitXError('INVALID_COMMAND', 'Usage: init ... --backup <backup-folder>');
      }
      backupPath = args[i + 1];
      sawExplicitFlag = true;
      i += 1;
      continue;
    }

    if (lower.startsWith('--backup=')) {
      const val = arg.slice('--backup='.length);
      if (!val.trim()) {
        throw new CommitXError('INVALID_COMMAND', 'Usage: init ... --backup <backup-folder>');
      }
      backupPath = val;
      sawExplicitFlag = true;
      continue;
    }

    if (lower === 'local' || lower === '--local') {
      storageType = 'local';
      sawExplicitFlag = true;
      continue;
    }

    if (lower === 'drive' || lower === '--drive') {
      storageType = 'drive';
      sawExplicitFlag = true;
      continue;
    }

    if (arg.startsWith('--')) {
      throw new CommitXError(
        'INVALID_COMMAND',
        `Unknown init option "${arg}". Use "init", "init --local [path] [--backup <folder>] [--max-size <MB>]", or "init --backup <folder> [--max-size <MB>]".`
      );
    }

    positional.push(arg);
  }

  if (!sawExplicitFlag) {
    throw new CommitXError(
      'INVALID_COMMAND',
      `Unknown init option "${args[0]}". Use "init", "init --local [path] [--backup <folder>] [--max-size <MB>]", or "init --backup <folder> [--max-size <MB>]".`
    );
  }

  if (storageType === 'drive') {
    const target = backupPath ?? positional[0];
    if (!target) {
      throw new CommitXError(
        'INVALID_COMMAND',
        'Usage: init --drive <path-to-google-drive-synced-folder> [--max-size <MB>]'
      );
    }
    backupPath = target;
  } else if (positional.length > 0) {
    storePath = positional[0];
  }

  return {
    interactive: false,
    storageType,
    storePath,
    backupPath,
    maxSizeMb,
  };
}

function parseMessageArgs(args, cmdName) {
  if (args.length === 0) {
    return null;
  }
  if (args[0] === '-m' || args[0] === '--message') {
    if (args.length < 2) {
      throw new CommitXError('INVALID_COMMAND', `Usage: ${cmdName} -m "<message>"`);
    }
    return args.slice(1).join(' ');
  }
  return args.join(' ');
}

/**
 * Executes a single CommitX command and returns an exit code (0 = ok, 1 = error).
 */
export async function executeCommand(cmd, args, ctx) {
  const {
    projectDir,
    ui,
    stdout,
    stderr,
    ask,
    stepNumber = 1,
    spawnRunner = spawnProjectCommand,
  } = ctx;

  const out = (line = '') => stdout.write(`${line}\n`);
  const errOut = (line = '') => stderr.write(`${line}\n`);
  const command = String(cmd || '').toLowerCase();

  try {
    switch (command) {
      case 'help':
      case '--help':
      case '-h': {
        out(ui.banner());
        out(ui.section(stepNumber, 'COMMANDS'));
        out(ui.helpText());
        return 0;
      }

      case '--version':
      case '-v':
      case 'version': {
        out(`commitx ${VERSION}`);
        return 0;
      }

      case 'init': {
        out(ui.section(stepNumber, 'INIT'));

        // Check existing store before prompting so old snapshots are never wiped
        if (fs.existsSync(getConfigPath(projectDir))) {
          const existing = initProject(projectDir);
          out(ui.warn(existing.warning));
          return 0;
        }

        const parsed = parseInitArgs(args);
        let storageType = parsed.storageType ?? 'local';
        let storePath = parsed.storePath ?? null;
        let backupPath = parsed.backupPath ?? null;
        let maxSizeMb = parsed.maxSizeMb ?? null;

        if (parsed.interactive) {
          const localAnswer = await ask('  Local store folder (Enter for default .commitx): ');
          if (localAnswer === null) {
            out(ui.warn('Init cancelled.'));
            return 1;
          }
          storePath = localAnswer.trim().length > 0 ? localAnswer.trim() : null;

          const backupAnswer = await ask(
            '  Backup folder path (e.g. Google Drive folder, Enter to skip): '
          );
          if (backupAnswer === null) {
            out(ui.warn('Init cancelled.'));
            return 1;
          }
          backupPath = backupAnswer.trim().length > 0 ? backupAnswer.trim() : null;

          const sizeAnswer = await ask('  Maximum storage size in MB (e.g. 50): ');
          if (sizeAnswer === null || sizeAnswer.trim().length === 0) {
            throw new CommitXError(
              'INVALID_INPUT',
              'Maximum storage size in MB is required (enter a positive number, e.g. 50).'
            );
          }
          maxSizeMb = validateMaxSizeMb(sizeAnswer.trim());
        }

        const result = initProject(projectDir, {
          storageType,
          storePath,
          backupPath,
          maxSizeMb,
        });
        if (result.alreadyExists) {
          out(ui.warn(result.warning));
          return 0;
        }

        const limitDesc =
          typeof result.config.maxSizeMb === 'number'
            ? `limit ${result.config.maxSizeMb} MB`
            : 'no size limit';
        const backupDesc = result.backupPath ? `, backup at ${result.backupPath}` : ', no backup set';
        out(ui.ok(`Initialized local store at ${result.storePath} (${limitDesc}${backupDesc})`));
        return 0;
      }

      case 'backup': {
        out(ui.section(stepNumber, 'BACKUP'));
        if (args.length !== 1 || !args[0].trim()) {
          throw new CommitXError('INVALID_COMMAND', 'Usage: backup <folder-path>');
        }
        const res = setProjectBackup(projectDir, args[0]);
        out(ui.ok(`Backup folder configured at ${res.backupPath}`));
        return 0;
      }

      case 'commit': {
        out(ui.section(stepNumber, 'COMMIT'));
        const message = parseMessageArgs(args, 'commit');
        const { engine, workspace } = loadProject(projectDir);
        const result = engine.commit(workspace.scan(), { message });

        if (!result.created) {
          out(ui.warn(result.reason));
          return 0;
        }

        for (const line of ui.diffLines(result.diff)) {
          out(line);
        }
        out(ui.info(result.snapshot.message));
        out(ui.verifiedSummary(result.verifiedFiles, result.snapshot.id));
        return 0;
      }

      case 'push': {
        out(ui.section(stepNumber, 'PUSH'));
        const message = parseMessageArgs(args, 'push');
        const { backupPath, engine, workspace } = loadProject(projectDir);
        const result = engine.push(workspace.scan(), { message });

        if (!result.pushed) {
          out(ui.warn(result.reason));
          return 0;
        }

        if (result.autoCommitted && result.commitResult) {
          for (const line of ui.diffLines(result.commitResult.diff)) {
            out(line);
          }
          out(ui.info(`committed: ${result.snapshot.message}`));
        }

        const snapNoun = result.copiedSnapshots === 1 ? 'snapshot' : 'snapshots';
        const objNoun = result.copiedObjects === 1 ? 'object' : 'objects';
        out(
          ui.ok(
            `Backed up ${result.copiedSnapshots} ${snapNoun} (${result.copiedObjects} new ${objNoun}, ${result.verifiedObjects} verified) -> ${backupPath}`
          )
        );
        out(ui.verifiedSummary(result.verifiedFiles, result.snapshot.id));
        return 0;
      }

      case 'status': {
        out(ui.section(stepNumber, 'STATUS'));
        const { config, backupPath, engine, workspace } = loadProject(projectDir);
        const result = engine.status(workspace.scan());

        out(
          ui.info(
            `store: ${config.storageType} (${describeStorageState(result.storageState)})`
          )
        );

        if (backupPath) {
          out(
            ui.info(
              `backup: ${backupPath} (${describeStorageState(result.backupState)})`
            )
          );
          if (result.backupState.state === 'changed-elsewhere' || result.backupState.state === 'missing') {
            out(ui.warn(result.backupState.reason));
          } else if (result.unpushedCount > 0) {
            out(
              ui.info(
                `${result.unpushedCount} local ${result.unpushedCount === 1 ? 'snapshot' : 'snapshots'} not yet pushed to backup`
              )
            );
          } else {
            out(ui.info('0 unpushed snapshots (backup up to date)'));
          }
        } else {
          out(ui.info('backup: not configured (run "commitx backup <folder>" to set one)'));
        }

        if (result.storageState.state === 'changed-elsewhere') {
          out(ui.warn(result.storageState.reason));
        }

        if (result.emptyFolder) {
          out(ui.info('Project folder is empty (no trackable files).'));
          return 0;
        }

        if (!result.hasChanges) {
          out(ui.ok('Working folder is clean — no changes since last snapshot.'));
          return 0;
        }

        for (const line of ui.diffLines(result.diff)) {
          out(line);
        }
        return 0;
      }

      case 'history': {
        out(ui.section(stepNumber, 'HISTORY'));
        const { engine } = loadProject(projectDir);
        for (const warning of engine.getBrokenChainWarnings()) {
          out(ui.warn(warning));
        }
        const snapshots = engine.history();
        out(ui.historyTable(snapshots));
        return 0;
      }

      case 'diff': {
        out(ui.section(stepNumber, 'DIFF'));
        if (args.length < 1 || args.length > 2) {
          throw new CommitXError(
            'INVALID_COMMAND',
            'Usage: diff <snapshot-id> [second-snapshot-id]'
          );
        }

        const { engine, workspace } = loadProject(projectDir);
        const result =
          args.length === 2
            ? engine.diffSnapshots(args[0], args[1])
            : engine.diff(args[0], workspace.scan());

        if (result.isEmpty) {
          out(ui.info('No differences found.'));
          return 0;
        }

        for (const line of ui.diffLines(result.diff)) {
          out(line);
        }
        return 0;
      }

      case 'restore': {
        out(ui.section(stepNumber, 'RESTORE'));
        if (args.length !== 1) {
          throw new CommitXError('INVALID_COMMAND', 'Usage: restore <snapshot-id>');
        }

        const { engine, workspace } = loadProject(projectDir);
        const result = engine.restore(args[0], workspace);

        out(ui.verifiedSummary(result.restoredCount, result.snapshot.id));
        out(ui.ok(`Restored ${result.restoredCount} ${result.restoredCount === 1 ? 'file' : 'files'} from ${result.snapshot.id.slice(0, 7)}`));
        return 0;
      }

      case 'run': {
        out(ui.section(stepNumber, 'RUN'));
        const detected = detectProject(projectDir);
        if (!detected) {
          const checkedList = SUPPORTED_PROJECT_CHECKS.map((item) => `  - ${item}`).join('\n');
          throw new CommitXError(
            'NO_PROJECT_TYPE',
            `CommitX does not know how to run this folder. Checked:\n${checkedList}`
          );
        }

        out(ui.info(`Detected: ${detected.rule}`));
        out(ui.info(`Command:  ${detected.displayCommand}`));

        const steps = Array.isArray(detected.steps) && detected.steps.length > 0
          ? detected.steps
          : [detected];

        for (const step of steps) {
          if (steps.length > 1) {
            out(ui.info(`Running:  ${step.displayCommand}`));
          }
          if (typeof ctx.beforeChild === 'function') {
            ctx.beforeChild();
          }
          let runResult;
          try {
            runResult = await spawnRunner(step);
          } finally {
            if (typeof ctx.afterChild === 'function') {
              ctx.afterChild();
            }
          }
          if (runResult.interrupted) {
            out(ui.warn('Process stopped (Ctrl+C).'));
            return 0;
          }
          if (!runResult.ok) {
            const detail = runResult.error
              ? `Failed to start "${step.displayCommand}": ${runResult.error}`
              : `Process "${step.displayCommand}" exited with code ${runResult.code}.`;
            errOut(ui.error(detail, 'RUN_FAILED'));
            return runResult.code || 1;
          }
        }
        return 0;
      }

      case 'web':
      case 'ui': {
        let port = 4173;
        let shouldOpen = process.env.COMMITX_NO_OPEN !== '1';
        let isDemo = false;

        for (const arg of args) {
          if (arg === '--no-open') {
            shouldOpen = false;
          } else if (arg === '--demo') {
            isDemo = true;
          } else {
            const parsedPort = Number(arg);
            if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
              throw new CommitXError(
                'INVALID_COMMAND',
                `Invalid port "${arg}". Expected a port number between 0 and 65535 (or --demo / --no-open).`
              );
            }
            port = parsedPort;
          }
        }

        out(ui.section(stepNumber, isDemo ? 'WEB VAULT (DEMO)' : 'WEB VAULT'));

        const started = isDemo
          ? await startDemoWebServer({ port })
          : await startWebServer({ projectDir, port, fallbackOnBusy: true });

        const { server, url } = started;
        try {
          if (started.fellBackFromPort !== null && started.fellBackFromPort !== undefined) {
            out(
              ui.warn(
                `Port ${started.fellBackFromPort} was busy; using free local port ${started.port} instead.`
              )
            );
          }

          if (isDemo) {
            out(ui.ok(`CommitX Demo Web Vault running at ${url} (127.0.0.1 only, read-only)`));
            out(
              ui.info(
                'Isolated temp demo repositories (your real stores and ~/.commitx/web-auth.json are untouched)'
              )
            );
            out(ui.info(`temp:     ${started.demoRoot}`));
            out(ui.info(`Username: ${started.username}`));
            out(ui.info(`Password: ${started.password}`));
          } else {
            out(ui.ok(`CommitX Offline Web Vault running at ${url} (127.0.0.1 only, read-only)`));
            out(ui.info(`Project folder: ${projectDir}`));
          }

          if (shouldOpen) {
            openInBrowser(url);
          }
          out(
            ui.info(
              isDemo
                ? 'Press Enter (or Ctrl+C) to stop and clean up temp demo files.'
                : 'Press Enter (or Ctrl+C) to stop the local web server.'
            )
          );

          await new Promise((resolve) => {
            let finished = false;
            const stopServer = () => {
              if (finished) {
                return;
              }
              finished = true;
              process.off('SIGINT', stopServer);
              process.off('SIGTERM', stopServer);
              if (typeof server.closeAllConnections === 'function') {
                server.closeAllConnections();
              }
              server.close(() => resolve());
            };
            process.once('SIGINT', stopServer);
            process.once('SIGTERM', stopServer);
            ask('').then(stopServer);
          });
        } finally {
          if (typeof started.cleanup === 'function') {
            started.cleanup();
          }
        }

        out(
          ui.info(
            isDemo ? 'Web server stopped and demo temp files cleaned up.' : 'Web server stopped.'
          )
        );
        return 0;
      }

      default: {
        errOut(
          ui.error(
            `Unknown command "${cmd}". See available commands below:`,
            'INVALID_COMMAND'
          )
        );
        out(ui.section(stepNumber, 'COMMANDS'));
        out(ui.helpText());
        return 1;
      }
    }
  } catch (err) {
    if (err instanceof CommitXError) {
      errOut(ui.error(err.message, err.code));
      return 1;
    }
    errOut(ui.error(err?.message || 'An unexpected error occurred.', 'INTERNAL_ERROR'));
    return 1;
  }
}

/**
 * Interactive REPL loop opened when `commitx` is invoked with no subcommand.
 */
export async function startRepl(options = {}) {
  const projectDir = path.resolve(options.projectDir ?? process.cwd());
  const input = options.input ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const ui = options.ui ?? createUI({ isTTY: Boolean(stdout.isTTY), env: process.env });
  const reader = createLineReader(input, stdout);

  stdout.write(
    `${ui.banner({ projectDir, storageLabel: getStorageLabel(projectDir) })}\n`
  );
  stdout.write(
    `${ui.info('Commands: init, commit, push, backup, status, history, diff, restore, run, web, help, exit')}\n`
  );

  let step = 1;
  try {
    while (true) {
      const rawLine = await reader.ask(ui.promptText());
      if (rawLine === null) {
        break;
      }

      const trimmed = rawLine.trim();
      if (trimmed.length === 0) {
        continue;
      }

      let tokens;
      try {
        tokens = parseCommandLine(trimmed);
      } catch (err) {
        stderr.write(`${ui.error(err.message, err.code || 'INVALID_COMMAND')}\n`);
        continue;
      }

      const [cmd, ...args] = tokens;
      const lower = cmd.toLowerCase();
      if (lower === 'exit' || lower === 'quit') {
        stdout.write(`${ui.info('Session closed.')}\n`);
        break;
      }

      await executeCommand(cmd, args, {
        projectDir,
        ui,
        stdout,
        stderr,
        ask: reader.ask,
        beforeChild: reader.pause,
        afterChild: reader.resume,
        stepNumber: step,
        spawnRunner: options.spawnRunner,
      });
      step += 1;
    }
  } finally {
    reader.close();
  }

  return 0;
}

/**
 * Top-level CLI entry point.
 */
export async function main(argv = process.argv.slice(2), options = {}) {
  const projectDir = path.resolve(options.projectDir ?? process.cwd());
  const input = options.input ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const ui = options.ui ?? createUI({ isTTY: Boolean(stdout.isTTY), env: process.env });

  if (argv.length === 0) {
    return startRepl({ projectDir, input, stdout, stderr, ui, spawnRunner: options.spawnRunner });
  }

  const [cmd, ...args] = argv;
  const reader = createLazyLineReader(input, stdout);
  try {
    const quietCommands = new Set(['--version', '-v', 'version', 'help', '--help', '-h']);
    if (!quietCommands.has(cmd.toLowerCase())) {
      stdout.write(`${ui.banner()}\n`);
    }

    return await executeCommand(cmd, args, {
      projectDir,
      ui,
      stdout,
      stderr,
      ask: reader.ask,
      beforeChild: reader.pause,
      afterChild: reader.resume,
      stepNumber: 1,
      spawnRunner: options.spawnRunner,
    });
  } finally {
    reader.close();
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

/**
 * Safe process runner shared by cli.js and bare bin wrappers (commit, push, run).
 */
export function runEntrypoint(argv = process.argv.slice(2)) {
  return main(argv).then(
    (code) => {
      process.exitCode = code;
      return code;
    },
    (err) => {
      const ui = createUI();
      process.stderr.write(`${ui.error(err?.message || 'Fatal CLI error.', 'FATAL')}\n`);
      process.exitCode = 1;
      return 1;
    }
  );
}

// Run only when invoked directly as the executable entry point
if (isDirectExecution()) {
  runEntrypoint();
}
