# Property-Based Tests

Seeded deterministic property tests exercising CommitX's core invariants across 200 pinned seeds (`support/property_seeds.json`, 1,400 invariant-seed trials total).

## Invariant Table

| Invariant Name | Test File | Seeds | Last Failing Seed | Status |
| --- | --- | --- | --- | --- |
| `commit_idempotence` | `test/property.test.js` | 200 | none | pass |
| `restore_roundtrip` | `test/property.test.js` | 200 | none | pass |
| `push_hash_consistency` | `test/property.test.js` | 200 | none | pass |
| `corruption_detected` (incl. untouched workspace) | `test/property.test.js` | 200 | none | pass |
| `determinism` (injected `options.now`, `MemoryStorage`) | `test/property.test.js` | 200 | none | pass |
| `path_safety` (`..`, absolute, drive letters, null bytes) | `test/property.test.js` | 200 | none | pass |
| `diff_path_set_symmetry` | `test/property.test.js` | 200 | none | pass |

## Scope Alignment with README Honest Limits

- `diff_applicability` is omitted because production code has no apply-a-diff function (`diffFileMaps` returns path sets only).
- `error_contract` is verified directly by the 3,000-case fuzz suite (`test/fuzz.test.js`).
- Mid-restore I/O write failures, case-colliding paths (`a.txt` / `A.txt`), NFD/NFC pairs, and symlink handling are documented under **Honest Limits** in `README.md` and intentionally excluded from these invariants.
- `determinism` injects `options.now` with `MemoryStorage` and does not assert `config.json` `createdAt`.

## Running

```bash
npm run test:property
```

Override seed count locally:

```bash
COMMITX_PROPERTY_SEEDS=500 npm run test:property
```
