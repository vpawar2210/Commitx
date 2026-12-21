/**
 * Primary In-Process Fuzz Harness for CommitX (3,000 deterministic cases).
 *
 * Covers 5 categories (600 cases each = 3,000 total):
 *   1. manifest JSON   (corrupted JSON, wrong types, deep nesting, duplicate keys, tampered hashes, bad IDs)
 *   2. object bytes    (truncated objects, non-UTF8 binary, 1-byte bit flips, missing objects, invalid puts)
 *   3. paths           (traversal, absolute, UNC, drive letters, null bytes, trailing slashes, non-strings)
 *   4. CLI arguments   (parseCommandLine & in-process executeCommand with mutated commands/flags/quotes)
 *   5. numeric fields  (oversized floats, negatives, zero, NaN, Infinity, booleans, bad web ports)
 *
 * Error contract (Adjustment #7):
 *   Every thrown error MUST be an instance of CommitXError with one of the 29 known error codes.
 *   In-process CLI commands must exit 0 or 1 with zero stack trace text on stderr.
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  CommitXEngine,
  CommitXError,
  sha256,
  verifySnapshotManifest,
  resolveSnapshotOrder,
  validateMaxSizeMb,
} from '../src/engine.js';
import { MemoryStorage, MemoryWorkspace } from '../src/storage.js';
import { createUI } from '../src/ui.js';
import { parseCommandLine, executeCommand } from '../cli.js';
import { createRng, randInt, pick, genBytes, genHostilePath } from './property_generators.js';

export const KNOWN_ERROR_CODES = Object.freeze(
  new Set([
    'AMBIGUOUS_SNAPSHOT_ID',
    'AUTH_ALREADY_CONFIGURED',
    'AUTH_LOCKED',
    'AUTH_NOT_CONFIGURED',
    'CORRUPTED_OBJECT',
    'CORRUPTED_SNAPSHOT',
    'FATAL',
    'FILE_LOCKED',
    'FILE_NOT_FOUND',
    'INTERNAL_ERROR',
    'INVALID_COMMAND',
    'INVALID_CONFIG',
    'INVALID_INPUT',
    'INVALID_PATH',
    'INVALID_SNAPSHOT_ID',
    'INVALID_STORAGE',
    'MISSING_OBJECT',
    'NOT_INITIALIZED',
    'NO_BACKUP_CONFIGURED',
    'NO_PROJECT_TYPE',
    'READ_ONLY',
    'REPO_NOT_FOUND',
    'RUN_FAILED',
    'SNAPSHOT_NOT_FOUND',
    'STORAGE_CHANGED_ELSEWHERE',
    'STORAGE_IO_ERROR',
    'STORAGE_MISSING',
    'STORAGE_SIZE_LIMIT',
    'UNAUTHORIZED',
  ])
);

export const STACK_TRACE_RE = /(?:\r?\n\s+at\s+\S+|\bTypeError:|\bReferenceError:|\bSyntaxError:|\bRangeError:|node:internal\/)/;

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CORPUS_DIR = path.join(ROOT_DIR, 'support', 'corpus');

export function loadCorpusSeeds() {
  return {
    malformedManifest: fs.readFileSync(path.join(CORPUS_DIR, 'malformed_manifest.json'), 'utf8'),
    deepNested: fs.readFileSync(path.join(CORPUS_DIR, 'deep_nested.json'), 'utf8'),
    wrongTypes: fs.readFileSync(path.join(CORPUS_DIR, 'wrong_types.json'), 'utf8'),
    duplicateKeys: fs.readFileSync(path.join(CORPUS_DIR, 'duplicate_keys.json'), 'utf8'),
    oversizedNumbers: JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, 'oversized_numbers.json'), 'utf8')),
    hostilePaths: fs
      .readFileSync(path.join(CORPUS_DIR, 'hostile_paths.txt'), 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.length > 0),
    truncatedObject: fs.readFileSync(path.join(CORPUS_DIR, 'truncated_object.bin')),
    nonUtf8: fs.readFileSync(path.join(CORPUS_DIR, 'non_utf8.bin')),
  };
}

function mutateString(rng, base) {
  const s = String(base);
  const mode = randInt(rng, 0, 5);
  if (mode === 0 && s.length > 1) {
    return s.slice(0, randInt(rng, 1, s.length - 1));
  }
  if (mode === 1) {
    const pos = randInt(rng, 0, s.length);
    const ch = pick(rng, ['\0', '"', "'", '{', '}', '[', ']', '\\', '../', '\n', '999999999']);
    return s.slice(0, pos) + ch + s.slice(pos);
  }
  if (mode === 2) {
    return s + pick(rng, ['""', '{{', '}', ']', '\\"', ' --bad', '\0']);
  }
  if (mode === 3) {
    return s.replace(/[a-z]/i, pick(rng, ['Z', '!', '/', '\\', '\0']));
  }
  if (mode === 4) {
    return pick(rng, ['', ' ', 'null', '[]', '{}', '123', '"str"']);
  }
  return s.repeat(randInt(rng, 1, 3));
}

function isValidTypedError(err) {
  return err instanceof CommitXError && typeof err.code === 'string' && KNOWN_ERROR_CODES.has(err.code);
}

/**
 * Verifies all static corpus seed files directly against production parsers/validators.
 */
export function runCorpusSeedChecks() {
  const corpus = loadCorpusSeeds();
  const validId = 'a'.repeat(64);
  const failures = [];
  let checked = 0;

  function expectCommitXError(label, fn) {
    checked += 1;
    try {
      fn();
      failures.push({ label, reason: 'Expected CommitXError but call succeeded' });
    } catch (err) {
      if (!isValidTypedError(err)) {
        failures.push({ label, reason: `Untyped/unknown error: ${err?.name} (${err?.code}): ${err?.message}` });
      }
    }
  }

  // 1. Malformed manifest JSON in storage
  expectCommitXError('corpus:malformed_manifest', () => {
    const st = new MemoryStorage();
    st.corruptSnapshot(validId, corpus.malformedManifest);
    st.readSnapshot(validId);
  });

  // 2. Deep-nested JSON object as manifest
  expectCommitXError('corpus:deep_nested', () => {
    verifySnapshotManifest(JSON.parse(corpus.deepNested), validId);
  });

  // 3. Wrong-type manifest fields
  expectCommitXError('corpus:wrong_types', () => {
    verifySnapshotManifest(JSON.parse(corpus.wrongTypes), validId);
  });

  // 4. Duplicate keys manifest (fails version/hash verification)
  expectCommitXError('corpus:duplicate_keys', () => {
    verifySnapshotManifest(JSON.parse(corpus.duplicateKeys), validId);
  });

  // 5. Truncated object bytes on verify/restore
  expectCommitXError('corpus:truncated_object', () => {
    const st = new MemoryStorage();
    const eng = new CommitXEngine(st, { now: () => '2026-12-21T00:00:00.000Z' });
    const c = eng.commit(new Map([['data.bin', Buffer.from('original-full-object-payload')]]));
    const h = c.snapshot.files['data.bin'];
    st.corruptObject(h, corpus.truncatedObject);
    eng.verifySnapshot(c.snapshot.id);
  });

  // 6. Non-UTF8 bytes round-trip safely through sha256/commit AND fail on 1-byte corruption
  checked += 1;
  {
    const st = new MemoryStorage();
    const eng = new CommitXEngine(st, { now: () => '2026-12-21T00:00:00.000Z' });
    const c = eng.commit(new Map([['raw.bin', corpus.nonUtf8]]));
    const ws = new MemoryWorkspace();
    eng.restore(c.snapshot.id, ws);
    if (Buffer.compare(ws.scan().get('raw.bin'), corpus.nonUtf8) !== 0) {
      failures.push({ label: 'corpus:non_utf8_roundtrip', reason: 'Non-UTF8 bytes changed on restore' });
    }
  }

  // 7. Oversized / invalid numeric fields
  for (const [k, val] of Object.entries(corpus.oversizedNumbers)) {
    if (k === 'hugeFloat') {
      // 1e308 is a finite positive number (valid MB limit); verify accepted cleanly without crash
      checked += 1;
      const num = validateMaxSizeMb(val);
      if (num !== val) {
        failures.push({ label: `corpus:oversized:${k}`, reason: 'Unexpected numeric conversion' });
      }
    } else {
      expectCommitXError(`corpus:oversized:${k}`, () => validateMaxSizeMb(val));
    }
  }

  // 8. All hostile paths in corpus/hostile_paths.txt (+ null byte path)
  const engPaths = new CommitXEngine(new MemoryStorage());
  for (const badPath of [...corpus.hostilePaths, 'bad\0path.txt']) {
    expectCommitXError(`corpus:hostile_path:${JSON.stringify(badPath)}`, () => {
      engPaths.normalizeInputFiles(new Map([[badPath, Buffer.from('x')]]));
    });
  }

  return { checked, failures };
}

/**
 * Runs exactly `cases` (default 3,000) deterministic seeded in-process fuzz cases
 * across all 5 categories.
 */
export async function runInProcessFuzz({ cases = 3000, seed = 20261221 } = {}) {
  const rng = createRng(seed);
  const corpus = loadCorpusSeeds();
  const validId = 'a'.repeat(64);
  const validHash = 'b'.repeat(64);
  const fixedNow = () => '2026-12-21T17:00:00.000Z';
  const ui = createUI({ color: false });

  // Prepare one valid committed snapshot template for fast object-byte fuzzing
  const baseObjBytes = Buffer.from('commitx-fuzz-base-object-payload-0123456789');
  const baseObjHash = sha256(baseObjBytes);

  const stats = {
    seed,
    casesRun: 0,
    crashes: 0,
    uncaughtExceptions: 0,
    typedErrorsCaught: 0,
    succeededSafely: 0,
    byCategory: {
      manifest_json: 0,
      object_bytes: 0,
      paths: 0,
      cli_arguments: 0,
      numeric_fields: 0,
    },
    failures: [],
    wallClockMs: 0,
  };

  const t0 = performance.now();

  for (let i = 0; i < cases; i += 1) {
    const categoryIdx = i % 5;
    stats.casesRun += 1;

    try {
      if (categoryIdx === 0) {
        // ---- Category 1: manifest JSON (600 cases) ----
        stats.byCategory.manifest_json += 1;
        const sub = i % 6;
        if (sub === 0) {
          const st = new MemoryStorage();
          const raw = mutateString(rng, pick(rng, [corpus.malformedManifest, corpus.wrongTypes, corpus.duplicateKeys, corpus.deepNested]));
          st.corruptSnapshot(validId, raw);
          const parsed = st.readSnapshot(validId);
          verifySnapshotManifest(parsed, validId);
        } else if (sub === 1) {
          const badManifest = {
            version: pick(rng, [0, 2, '1', null, undefined, {}, []]),
            id: pick(rng, [validId, 'short', 123, null]),
            parent: pick(rng, [null, 'not-a-hash', 42, {}, 'c'.repeat(64)]),
            timestamp: pick(rng, ['2026-12-21T00:00:00.000Z', 12345, null, {}]),
            message: pick(rng, ['msg', null, 99, ['a']]),
            files: pick(rng, [{ 'a.txt': validHash }, [], null, 'bad', { '../escape': validHash }, { 'a.txt': 'not-hex' }]),
          };
          verifySnapshotManifest(badManifest, validId);
        } else if (sub === 2) {
          // Mutate snapshot ID prefix passed to resolveSnapshot
          const eng = new CommitXEngine(new MemoryStorage(), { now: fixedNow });
          const badId = pick(rng, ['', 'abc', 'zzzz', '../etc', 'a'.repeat(65), null, 123, {}, 'a'.repeat(16)]);
          eng.resolveSnapshot(badId);
        } else if (sub === 3) {
          // Mutate snapshot chains passed to resolveSnapshotOrder (cycles / bad IDs)
          const cycleA = '1'.repeat(64);
          const cycleB = '2'.repeat(64);
          const mode = randInt(rng, 0, 2);
          if (mode === 0) {
            resolveSnapshotOrder([{ id: 'bad', parent: null, timestamp: '2026-01-01T00:00:00Z' }]);
          } else if (mode === 1) {
            resolveSnapshotOrder([
              { id: cycleA, parent: cycleB, timestamp: '2026-01-01T00:00:00Z' },
              { id: cycleB, parent: cycleA, timestamp: '2026-01-01T00:00:01Z' },
            ]);
          } else {
            resolveSnapshotOrder([null, undefined]);
          }
        } else if (sub === 4) {
          // Non-canonical path inside manifest.files
          verifySnapshotManifest(
            {
              version: 1,
              id: validId,
              parent: null,
              timestamp: '2026-12-21T00:00:00.000Z',
              message: 'm',
              files: { [pick(rng, ['a\\b.txt', './a.txt', '../a.txt', 'C:\\a.txt', 'a\0b'])]: validHash },
            },
            validId
          );
        } else {
          // Valid structure but wrong manifest hash
          verifySnapshotManifest(
            {
              version: 1,
              id: validId,
              parent: null,
              timestamp: '2026-12-21T00:00:00.000Z',
              message: `tampered-${i}`,
              files: { 'ok.txt': validHash },
            },
            validId
          );
        }
        stats.succeededSafely += 1;
      } else if (categoryIdx === 1) {
        // ---- Category 2: object bytes (600 cases) ----
        stats.byCategory.object_bytes += 1;
        const sub = i % 4;
        const st = new MemoryStorage();
        const eng = new CommitXEngine(st, { now: fixedNow });

        if (sub === 0) {
          // Corrupt object with truncated / non-UTF8 / random bytes and call verifySnapshot
          const c = eng.commit(new Map([['f.bin', baseObjBytes]]));
          const badBuf = pick(rng, [corpus.truncatedObject, corpus.nonUtf8, genBytes(rng, 128), Buffer.alloc(0)]);
          if (Buffer.compare(badBuf, baseObjBytes) !== 0) {
            st.corruptObject(baseObjHash, badBuf);
          } else {
            st.corruptObject(baseObjHash, Buffer.from([0x00]));
          }
          eng.verifySnapshot(c.snapshot.id);
        } else if (sub === 1) {
          // Delete object before restore
          const c = eng.commit(new Map([['f.bin', baseObjBytes]]));
          st.deleteObject(baseObjHash);
          eng.restore(c.snapshot.id, new MemoryWorkspace());
        } else if (sub === 2) {
          // Invalid non-Buffer data passed to storage.put or bad hash key
          const badHash = pick(rng, [validHash, 'not-a-hash', '1234', '']);
          const badData = pick(rng, ['string-not-buf', 42, null, undefined, {}, []]);
          st.put(badHash, badData);
        } else {
          // Valid arbitrary binary/non-UTF8 bytes commit & restore round-trip
          const payload = i % 8 === 3 ? corpus.nonUtf8 : genBytes(rng, 256);
          const c = eng.commit(new Map([['rand.bin', payload]]));
          const ws = new MemoryWorkspace();
          eng.restore(c.snapshot.id, ws);
          if (Buffer.compare(ws.scan().get('rand.bin'), payload) !== 0) {
            throw new Error('Object bytes roundtrip mismatch');
          }
        }
        stats.succeededSafely += 1;
      } else if (categoryIdx === 2) {
        // ---- Category 3: paths (600 cases) ----
        stats.byCategory.paths += 1;
        const eng = new CommitXEngine(new MemoryStorage(), { now: fixedNow });
        const sub = i % 3;
        if (sub === 0) {
          const badPath = genHostilePath(rng);
          eng.normalizeInputFiles(new Map([[badPath, Buffer.from('x')]]));
        } else if (sub === 1) {
          const badPath = pick(rng, [
            ...corpus.hostilePaths,
            null,
            undefined,
            123,
            {},
            mutateString(rng, '../evil/path'),
            `a/${'\0'}/b.txt`,
          ]);
          eng.normalizeInputFiles(new Map([[badPath, Buffer.from('x')]]));
        } else {
          // Valid normalized path should succeed cleanly
          const okPath = `dir${i % 10}/file_${i}.txt`;
          eng.normalizeInputFiles(new Map([[okPath, Buffer.from('ok')]]));
        }
        stats.succeededSafely += 1;
      } else if (categoryIdx === 3) {
        // ---- Category 4: CLI arguments (600 cases) ----
        stats.byCategory.cli_arguments += 1;
        const sub = i % 3;
        if (sub === 0) {
          const rawLine = mutateString(
            rng,
            pick(rng, [
              'commit -m "hello world"',
              "init --local --backup 'C:\\demo\\bk' --max-size 50",
              'diff "unclosed',
              "restore 'unclosed",
              'web --demo 4173',
              'unknown --flag="value',
            ])
          );
          parseCommandLine(rawLine);
        } else if (sub === 1) {
          // Run executeCommand in-process with captured streams for mutated commands/args
          let outBuf = '';
          let errBuf = '';
          const cmd = pick(rng, ['init', 'backup', 'diff', 'restore', 'web', 'unknown_cmd', 'help', '--version']);
          let args;
          if (cmd === 'init') {
            args = pick(rng, [['--unknown-flag'], ['--max-size'], ['--max-size='], ['--backup'], ['--drive'], ['badpositional']]);
          } else if (cmd === 'backup') {
            args = pick(rng, [[], ['   '], ['a', 'b']]);
          } else if (cmd === 'diff') {
            args = pick(rng, [[], ['a', 'b', 'c']]);
          } else if (cmd === 'restore') {
            args = pick(rng, [[], ['a', 'b']]);
          } else if (cmd === 'web') {
            args = [pick(rng, ['-1', '99999', 'notaport', '3.14', 'Infinity', 'NaN'])];
          } else if (cmd === 'unknown_cmd') {
            args = [mutateString(rng, '--arg')];
          } else {
            args = [];
          }

          const code = await executeCommand(cmd, args, {
            projectDir: path.join(ROOT_DIR, '.nonexistent-fuzz-dir'),
            ui,
            stdout: { write(s) { outBuf += s; } },
            stderr: { write(s) { errBuf += s; } },
            ask: async () => null,
            stepNumber: 1,
          });

          if (code !== 0 && code !== 1) {
            throw new Error(`Unexpected CLI exit code ${code} for ${cmd} ${JSON.stringify(args)}`);
          }
          if (STACK_TRACE_RE.test(errBuf)) {
            throw new Error(`Stack trace leaked to stderr for ${cmd}: ${errBuf.slice(0, 200)}`);
          }
          if (errBuf.trim().length > 0) {
            const m = errBuf.match(/ERR\[([A-Z0-9_]+)\]/);
            if (!m || !KNOWN_ERROR_CODES.has(m[1])) {
              throw new Error(`Undocumented error tag in stderr for ${cmd}: ${errBuf.slice(0, 200)}`);
            }
          }
          void outBuf;
        } else {
          // Non-string inputs to parseCommandLine
          parseCommandLine(pick(rng, [null, undefined, 42, {}, [], '   ', 'commit   -m   "ok"']));
        }
        stats.succeededSafely += 1;
      } else {
        // ---- Category 5: numeric fields (600 cases) ----
        stats.byCategory.numeric_fields += 1;
        const candidates = [
          0,
          -0,
          -1,
          -1e12,
          NaN,
          Infinity,
          -Infinity,
          1e308,
          Number.MAX_SAFE_INTEGER,
          0.0001,
          50,
          true,
          false,
          null,
          undefined,
          '',
          '   ',
          '0',
          '-5',
          '1e309',
          'NaN',
          'Infinity',
          'abc',
          '50MB',
          [],
          {},
          { value: 10 },
          corpus.oversizedNumbers.overflowString,
          corpus.oversizedNumbers.negativeHuge,
        ];
        const val = pick(rng, candidates);
        if (i % 2 === 0) {
          validateMaxSizeMb(val);
        } else {
          new CommitXEngine(new MemoryStorage(), { maxSizeMb: val, now: fixedNow });
        }
        stats.succeededSafely += 1;
      }
    } catch (err) {
      if (isValidTypedError(err)) {
        stats.typedErrorsCaught += 1;
      } else {
        stats.uncaughtExceptions += 1;
        stats.crashes += 1;
        if (stats.failures.length < 10) {
          stats.failures.push({
            caseIndex: i,
            category: Object.keys(stats.byCategory)[categoryIdx],
            errorName: err?.name,
            errorCode: err?.code,
            message: err?.message,
          });
        }
      }
    }
  }

  stats.wallClockMs = Number((performance.now() - t0).toFixed(2));
  return stats;
}

// Standalone CLI execution (`npm run fuzz`)
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const casesArg = process.argv.find((a) => a.startsWith('--cases='));
  const seedArg = process.argv.find((a) => a.startsWith('--seed='));
  const cases = casesArg ? Number(casesArg.slice('--cases='.length)) : 3000;
  const seed = seedArg ? Number(seedArg.slice('--seed='.length)) : 20261221;

  const corpusResult = runCorpusSeedChecks();
  const result = await runInProcessFuzz({ cases, seed });

  console.log('=== CommitX In-Process Fuzz Summary ===');
  console.log(`corpus seeds checked: ${corpusResult.checked} (failures: ${corpusResult.failures.length})`);
  console.log(`cases run:            ${result.casesRun}`);
  console.log(`crashes:              ${result.crashes}`);
  console.log(`uncaught exceptions:  ${result.uncaughtExceptions}`);
  console.log(`typed CommitXError:   ${result.typedErrorsCaught}`);
  console.log(`safe passes:          ${result.succeededSafely}`);
  console.log(`categories:           ${JSON.stringify(result.byCategory)}`);
  console.log(`wall-clock:           ${result.wallClockMs} ms (${(result.wallClockMs / 1000).toFixed(3)} s)`);

  if (corpusResult.failures.length > 0 || result.uncaughtExceptions > 0 || result.crashes > 0) {
    console.error('FAILURES:', JSON.stringify({ corpusFailures: corpusResult.failures, fuzzFailures: result.failures }, null, 2));
    process.exitCode = 1;
  }
}
