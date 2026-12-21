# CommitX Fuzz Harness

Deterministic seeded fuzzing covering malformed manifests, object bytes, hostile paths, CLI arguments, and numeric fields, paired with a 50-case real-subprocess CLI smoke sample.

## Summary (Measured)

| Metric | Measured Value |
| --- | --- |
| Static corpus checks (`support/corpus/`) | 28 checks (`0` failures) |
| In-process fuzz cases (`npm run fuzz`) | **3,000** (`600` per category × 5 categories) |
| In-process seed | `20261221` |
| In-process crashes / uncaught exceptions | **0 crashes / 0 uncaught** (`1,971` typed `CommitXError`, `1,029` safe passes) |
| In-process wall-clock (`support/fuzz_inprocess.js`) | `245.98 ms` (`0.246 s`) |
| CLI subprocess sample (`support/fuzz_cli.js`) | **50** cases (`exit 0`: 11, `exit 1`: 39, `0` failures, `0` stack traces) |
| CLI subprocess seed | `20261222` |
| CLI subprocess wall-clock | `2788.44 ms` (`2.788 s`) |
| Combined `npm run test:fuzz` duration | `3515.49 ms` (`4.214 s` wall-clock) |

## Categories Covered (600 cases each)

1. **Manifest JSON** — corrupted/truncated JSON, deep nesting, wrong types, duplicate keys, cyclic parent chains, non-canonical paths, tampered manifest hashes, invalid snapshot IDs.
2. **Object bytes** — truncated objects, invalid UTF-8 binary bytes, random 1-byte flips, deleted objects, non-Buffer storage puts.
3. **Paths** — traversal (`..`), POSIX absolute, Windows rooted/UNC, Windows drive letters, null bytes, trailing slashes, empty/dot segments, non-string paths.
4. **CLI arguments** — mutated quoting in `parseCommandLine`, malformed flags/subcommands in `executeCommand` (exit `0` or `1` only, documented `ERR[CODE]` tags, zero stack trace on `stderr`), plus 50 real `node cli.js` OS subprocesses.
5. **Numeric fields** — `0`, `-0`, negative numbers, `NaN`, `Infinity`, `-Infinity`, `1e308`, `"1e309"`, booleans, non-numeric strings, and invalid `web` port numbers.

## Error Contract Enforced

- Every thrown in-process error must be `err instanceof CommitXError` with `err.code` inside the 29 documented error codes.
- Every CLI subprocess must exit with `0` or `1`, have `signal === null`, print only documented `ERR[CODE]` tags when stderr is non-empty, and emit zero stack trace lines on `stderr`.

## Surviving Failures

**None.** (0 crashes, 0 uncaught exceptions, 0 error-contract violations across all 28 corpus checks, 3,000 in-process cases, and 50 CLI subprocesses.)

## Running

```bash
npm run fuzz
npm run test:fuzz
```
