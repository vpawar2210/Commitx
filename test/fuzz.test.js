import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runCorpusSeedChecks, runInProcessFuzz } from '../support/fuzz_inprocess.js';
import { runCliFuzzSample } from '../support/fuzz_cli.js';

describe('Fuzz Harness (3,000 in-process + 50 CLI subprocess cases)', () => {
  it('test_fuzz_corpus_seeds: all static corpus seeds are handled safely with typed CommitXError', () => {
    const res = runCorpusSeedChecks();
    assert.ok(res.checked >= 20, `Expected >= 20 corpus checks, got ${res.checked}`);
    assert.deepEqual(res.failures, [], `Corpus seed failures: ${JSON.stringify(res.failures)}`);
  });

  it('test_fuzz_inprocess_3000_cases: 3,000 seeded in-process fuzz cases produce zero uncaught exceptions under 30s', async () => {
    const res = await runInProcessFuzz({ cases: 3000, seed: 20261221 });
    assert.equal(res.casesRun, 3000);
    assert.equal(res.crashes, 0);
    assert.equal(res.uncaughtExceptions, 0, `Uncaught exceptions: ${JSON.stringify(res.failures)}`);
    assert.ok(res.typedErrorsCaught > 0, 'Expected fuzz cases to trigger typed CommitXError validations');
    assert.ok(res.wallClockMs < 30_000, `Expected < 30,000 ms, took ${res.wallClockMs} ms`);
  });

  it('test_fuzz_cli_50_cases: 50 mutated CLI subprocesses exit 0 or 1 with documented error codes and no stack trace', async () => {
    const res = await runCliFuzzSample({ count: 50, seed: 20261222, concurrency: 4 });
    assert.equal(res.casesRun, 50);
    assert.deepEqual(res.failures, [], `CLI fuzz failures: ${JSON.stringify(res.failures)}`);
    assert.ok(res.wallClockMs < 120_000, `Expected < 120,000 ms, took ${res.wallClockMs} ms`);
  });
});
