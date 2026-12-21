# Independent Reference Oracle

This is intentionally naive and slow. It is the ground truth for oracle comparison tests. It does not share code with the production implementation.

## Design Rules

- Zero imports from `src/`, `bin/`, `web/`, or `cli.js`.
- Uses only Node.js built-in modules (`node:fs`, `node:path`, `node:crypto`).
- Computes file hashes independently via streaming `fs.createReadStream` + `crypto.createHash('sha256')`.
- Records symbolic links explicitly during directory walks rather than skipping them silently.
- Because `README.md` does not document the exact top-level serialized JSON key schema of snapshot manifests, `manifest_oracle.js` verifies the canonical byte-sorted `files` map (`path -> sha256`) against the independent directory walk and does not assert top-level JSON key order.

## Modules

| File | Purpose |
| --- | --- |
| `hash_oracle.js` | Stream-based `sha256File(filePath)` and buffer-based `sha256Bytes(buf)` using `node:crypto` |
| `scan_oracle.js` | Naive recursive directory walk returning byte-sorted `{ path, type, size, sha256 }` entries (recording symlinks explicitly) |
| `manifest_oracle.js` | Builds lexicographically sorted canonical JSON for `files` maps and arbitrary nested objects |
| `diff_oracle.js` | Naive set-operation diff returning `{ added, removed, changed }` |
| `restore_oracle.js` | Naive verifier/restorer copying verified objects into a fresh empty directory only |

## Verification Command

```bash
npm run test:oracle
```
