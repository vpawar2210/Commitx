/**
 * Subprocess CLI Fuzz Sample (50 mutated real `node cli.js` invocations).
 *
 * Uses bounded 4-way concurrency so 50 real OS subprocesses finish quickly on
 * Windows, macOS, and Linux CI runners while verifying:
 *   - Exit code is strictly 0 or 1 (never signal crash or undocumented code)
 *   - Stderr contains ONLY documented ERR[<KNOWN_CODE>] tags on error
 *   - Zero stack trace text is printed to stderr for user errors
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { KNOWN_ERROR_CODES, STACK_TRACE_RE } from './fuzz_inprocess.js';
import { createRng, pick, genHostilePath } from './property_generators.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT_DIR, 'cli.js');

function runOneCli(args, cwd, commitxHome) {
  return new Promise((resolve) => {
    const env = { ...process.env, NO_COLOR: '1', COMMITX_NO_OPEN: '1', COMMITX_HOME: commitxHome };
    delete env.FORCE_COLOR;
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.stdin.end();

    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr, args });
    });
  });
}

function buildMutatedCliCases(count, seed) {
  const rng = createRng(seed);
  const cases = [];

  for (let i = 0; i < count; i += 1) {
    const kind = i % 10;
    switch (kind) {
      case 0:
        cases.push(['--unknown-flag-' + i]);
        break;
      case 1:
        cases.push(['init', '--max-size', pick(rng, ['-1', '0', 'abc', 'Infinity', 'NaN', ''])]);
        break;
      case 2:
        cases.push(['init', '--unknown-opt', String(i)]);
        break;
      case 3:
        cases.push(['diff', pick(rng, ['zz', '../etc', '0'.repeat(65), 'a'.repeat(10), ''])]);
        break;
      case 4:
        cases.push(['restore', pick(rng, ['bad', 'f'.repeat(64), '../secret', '123', ''])]);
        break;
      case 5:
        cases.push(['web', pick(rng, ['-1', '70000', 'notaport', '3.5', 'NaN'])]);
        break;
      case 6:
        cases.push(['backup', pick(rng, ['', '   '])]);
        break;
      case 7:
        cases.push(['commit', '-m']);
        break;
      case 8:
        cases.push(['push', '--message']);
        break;
      default:
        // Pass hostile path-like tokens (avoiding NUL which Node spawnSync/spawn rejects before exec)
        cases.push([
          pick(rng, ['status', 'history', 'diff', 'restore', 'nonexistent_' + i]),
          genHostilePath(rng).replace(/\0/g, '_'),
        ]);
        break;
    }
  }

  return cases;
}

/**
 * Executes `count` (default 50) mutated CLI subprocesses against an isolated
 * initialized temp project folder and verifies exit codes and stderr hygiene.
 */
export async function runCliFuzzSample({ count = 50, seed = 20261222, concurrency = 2 } = {}) {
  const t0 = performance.now();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'commitx-fuzz-cli-'));
  const tempDir = path.join(tempRoot, 'proj');
  const commitxHome = path.join(tempRoot, 'home');
  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(commitxHome, { recursive: true });

  try {
    // Initialize the isolated temp workspace once so initialized commands exercise real validation
    fs.writeFileSync(path.join(tempDir, 'sample.txt'), 'cli-fuzz-seed\n', 'utf8');
    const initRes = await runOneCli(['init', '--local', '--max-size', '10'], tempDir, commitxHome);
    if (initRes.code !== 0) {
      throw new Error(`Failed to initialize CLI fuzz temp workspace: ${initRes.stderr}`);
    }

    const argCases = buildMutatedCliCases(count, seed);
    const results = new Array(argCases.length);
    let cursor = 0;

    async function worker() {
      while (cursor < argCases.length) {
        const idx = cursor;
        cursor += 1;
        results[idx] = await runOneCli(argCases[idx], tempDir, commitxHome);
      }
    }

    const workers = [];
    for (let w = 0; w < Math.min(concurrency, argCases.length); w += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);

    const failures = [];
    let exit0 = 0;
    let exit1 = 0;

    for (let i = 0; i < results.length; i += 1) {
      const r = results[i];
      if (r.signal !== null) {
        failures.push({ index: i, args: r.args, reason: `Process killed by signal ${r.signal}` });
        continue;
      }
      if (r.code === 0) {
        exit0 += 1;
      } else if (r.code === 1) {
        exit1 += 1;
      } else {
        failures.push({ index: i, args: r.args, reason: `Disallowed exit code ${r.code}` });
      }

      if (STACK_TRACE_RE.test(r.stderr)) {
        failures.push({
          index: i,
          args: r.args,
          reason: `Stack trace printed to stderr: ${r.stderr.slice(0, 200)}`,
        });
      }

      if (r.stderr.trim().length > 0) {
        const match = r.stderr.match(/ERR\[([A-Z0-9_]+)\]/);
        if (!match || !KNOWN_ERROR_CODES.has(match[1])) {
          failures.push({
            index: i,
            args: r.args,
            reason: `Undocumented error format on stderr: ${r.stderr.slice(0, 200)}`,
          });
        }
      }
    }

    return {
      casesRun: results.length,
      seed,
      exit0,
      exit1,
      failures,
      wallClockMs: Number((performance.now() - t0).toFixed(2)),
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const res = await runCliFuzzSample({ count: 50, seed: 20261222 });
  console.log('=== CommitX CLI Fuzz Sample Summary ===');
  console.log(`cases run:   ${res.casesRun} (exit0=${res.exit0}, exit1=${res.exit1})`);
  console.log(`failures:    ${res.failures.length}`);
  console.log(`wall-clock:  ${res.wallClockMs} ms (${(res.wallClockMs / 1000).toFixed(3)} s)`);
  if (res.failures.length > 0) {
    console.error('FAILURES:', JSON.stringify(res.failures, null, 2));
    process.exitCode = 1;
  }
}
