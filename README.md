# CommitX

> **Code Olympics Winter Championship 2026 — Precision Lane**

CommitX is a zero-dependency version-control vault for the terminal written in plain Node.js. It saves verified project snapshots offline using SHA-256 content-addressed storage, re-checks every stored file's hash before restoring, backs up locally or into any folder synced by Google Drive for Desktop (with no accounts, OAuth, or tokens), and runs projects using explicit, testable rules.

No AI model is used anywhere inside CommitX: every automatic decision is a deterministic rule backed by automated tests.

---

## Install and Run

**Requirements:** Node.js **20 or newer** (tested on Node 24). Zero outside packages — nothing to `npm install`.

```bash
git clone https://github.com/vpawar2210/Commitx.git
cd Commitx
npm link
```

### Interactive Prompt Mode

Open a terminal inside any project folder and run:

```bash
commitx
```

At the `commitx>` prompt, type plain commands:

```text
commitx> init
commitx> push
commitx> status
commitx> history
commitx> diff 9f2c41a
commitx> restore 9f2c41a
commitx> run
commitx> exit
```

### Direct One-Shot Mode

Every command can also be invoked directly from the shell (useful for scripts or quick checks):

```bash
commitx init --local
commitx init --drive "G:\My Drive\CommitX\my-project"
commitx push
commitx push -m "Custom snapshot message"
commitx status
commitx history
commitx diff <id>
commitx diff <id1> <id2>
commitx restore <id>
commitx run
commitx web
```

### Optional Local Web Vault (Reuses the Same Engine)

Run `commitx web` (or `npm run ui`) in any project folder to open the localhost-only (`127.0.0.1:4173`) cyberpunk web vault UI backed by `node:http` and the exact same `CommitXEngine` — zero outside packages, works 100% offline.

---

## Running the Test Suite

One command runs all **68 tests** across 9 suites using Node's built-in test runner:

```bash
npm test
```

(Equivalent to `node --test`.)

---

## Commands

| Command | What it does | Refuses or warns when |
| --- | --- | --- |
| `init` | Asks for storage type (`local` or `drive`) and creates the store and `.commitx/config.json` | Store already exists — existing snapshots are never wiped |
| `push [msg]` | Finds changed files, writes a rule-based (or custom) message, saves and verifies a snapshot | Not initialized, store missing/changed elsewhere, nothing changed, or empty folder |
| `status` | Shows storage state and lists added, modified, and removed files since the latest snapshot | Not initialized or store missing |
| `history` | Lists snapshots newest first (ordered by parent chain) with short ID, timestamp, file count, and message | Not initialized, store missing, or history is empty |
| `diff <id> [id2]` | Shows added, modified, and removed files between a snapshot and the working folder (or two snapshots) | Snapshot ID is unknown, ambiguous, malformed, or manifest is corrupted |
| `restore <id>` | Two-pass restore: verifies manifest hash, paths, and every object's SHA-256 before writing anything | Any stored file fails SHA-256 verification, manifest is tampered, ID is unknown/malformed, or store is missing/changed elsewhere |
| `run` | Detects the project type by ordered rules, displays the exact command, and runs it after Enter | No known project type matches (or user cancels) |

---

## Architecture

```text
commitx/
  cli.js            Interactive prompt loop, one-shot router, safe command runner
  src/engine.js     Snapshots, diff, two-pass restore, SHA-256 verification (ZERO node:fs)
  src/storage.js    MemoryStorage, FolderStorage (local & Drive), DiskWorkspace, atomic writes
  src/rules.js      Path safety, ignore list, auto commit message, ordered project detection
  src/ui.js         Restrained cyberpunk ANSI formatting with NO_COLOR & non-TTY support
  src/web.js        Optional localhost HTTP API reusing the same CommitXEngine (node:http)
  web/              Offline cyberpunk HTML/CSS/JS frontend dashboard
  test/             Automated test suites for node --test
```

### Key Engineering Choices

1. **One engine, many storages:** `src/engine.js` never imports `node:fs`. It talks strictly to a 6-method storage adapter (`has`, `get`, `put`, `readSnapshot`, `writeSnapshot`, `listSnapshots`), so `MemoryStorage` (instant unit tests), local `.commitx/`, and Google Drive for Desktop synced folders execute the exact same engine logic.
2. **Content-addressed storage & canonical manifests:**
   ```text
   .commitx/
     config.json            storage choice, path, lastSeenSnapshotId, ignores
     objects/ab/cdef...     raw file bytes named by SHA-256 hash
     snapshots/<id>.json    canonical JSON manifest; <id> = SHA-256(manifest payload)
   ```
3. **Atomic writes:** Every object, snapshot, and config write goes to a unique `.tmp-*` file in the same directory, flushes with `fsyncSync`, and atomically renames into place.
4. **Two-pass restore:** Pass 1 verifies storage state, manifest SHA-256, safe relative paths, and every object's SHA-256 in memory. Pass 2 touches the project folder **only** if every single check in Pass 1 succeeds.
5. **Storage states (`ready`, `missing`, `changed-elsewhere`):** CommitX tracks the last snapshot ID observed by this machine in local `.commitx/config.json`. Before `push` or `restore`, it checks that the store folder exists (`missing` if unmounted) and that the store's latest snapshot matches what this machine last saw with no forked tips (`changed-elsewhere` if another machine updated the synced Drive folder).

---

## Rule-Based Automation (No AI)

| Rule | Trigger | Deterministic Action |
| --- | --- | --- |
| **Auto message** | `push` finds changed files without a custom message | Builds `[auto] <N> files: <path> (modified\|added\|removed), ...` deterministically from the sorted diff |
| **Project detection** | `run` is executed in a folder | Evaluates in strict order (first match wins): `1. package.json` with non-empty `scripts.start` -> `npm start`; `2. index.html` -> open in default browser; `3. main.py` -> `python main.py`; `4.` none -> stop with message. Always prints the command, waits for Enter, and spawns with `shell: false` and a separate argument array |
| **Safe backup check** | `push` or `restore` runs | Verifies store folder exists (`ready` vs `missing`) and latest snapshot matches `lastSeenSnapshotId` with no conflicting tips (`changed-elsewhere`) |

---

## Terminal Aesthetic & Safe Output

CommitX uses plain ANSI escape codes (no third-party colour library) in a dark, restrained technical style:
- **Cyan** accent for the compact banner (`COMMITX // version vault`), section headers (`01 // PUSH`), and snapshot IDs.
- **Green** (`+ added`), **yellow** (`~ modified`, warnings), and **red** (`- removed`, errors).
- **Safe plain output:** Colour is automatically disabled whenever `NO_COLOR` is present in the environment, `TERM=dumb`, or stdout is piped/not a TTY. All markers use plain ASCII so older Windows terminals render cleanly.

---

## Precision Matrix: Tested Edge Cases

Every claim below is backed by an automated test in `test/` executed by `npm test`.

| Area | Edge Case | Expected & Verified Result | Test Suite |
| --- | --- | --- | --- |
| `init` | Run on a fresh folder | Store & config created, history empty | `test/storage.test.js`, `test/cli.test.js` |
| `init` | Run twice on initialized folder | Existing snapshots kept untouched, warning shown | `test/storage.test.js`, `test/cli.test.js` |
| `push` | Run before `init` | Clear `NOT_INITIALIZED` error, non-zero exit code, no stack trace | `test/storage.test.js`, `test/cli.test.js` |
| `push` | No changes since last snapshot | `"Nothing to push"`, no duplicate snapshot | `test/engine.test.js`, `test/cli.test.js` |
| `push` | Same content saved twice (across files or pushes) | No duplicate snapshot; content object stored once | `test/engine.test.js` |
| `push` | Empty file (0 bytes) | Saved and restored byte-for-byte identically | `test/engine.test.js`, `test/storage.test.js` |
| `push` | Empty folder | Defined message (`Nothing to push`), no crash | `test/engine.test.js`, `test/cli.test.js` |
| `push` | Unicode & emoji in file names and content | Round-trip is byte-for-byte identical | `test/engine.test.js`, `test/storage.test.js` |
| `push` | Arbitrary binary data (`0x00..0xFF`) | Round-trip is byte-for-byte identical | `test/engine.test.js` |
| `push` | Large file (~5 MB) | Round-trip is byte-for-byte identical | `test/engine.test.js`, `test/storage.test.js` |
| `push` | Hostile paths (`../secret`, `..\\secret`, `/etc/passwd`, `C:\\secret`, `d:rel`, `a\0b`, `.`, `./a`, empty) | Rejected with `INVALID_PATH`; nothing written | `test/engine.test.js`, `test/rules.test.js`, `test/storage.test.js` |
| `push` | Prototype-key filenames (`toString`, `constructor`) | Handled safely without prototype collision | `test/engine.test.js` |
| `push` | Ignored folders (`node_modules`, `.commitx`, `dist`, `build`) | Skipped during snapshots; untouched on restore | `test/engine.test.js`, `test/rules.test.js`, `test/storage.test.js` |
| `history` | Multiple snapshots created in the same millisecond | Ordered strictly newest-first via `parent` links | `test/engine.test.js` |
| `diff` | Two identical snapshots | Empty added/modified/removed lists | `test/engine.test.js` |
| `diff` | Added, removed, and modified files together | All three lists accurate and sorted; supports short prefixes | `test/engine.test.js`, `test/cli.test.js` |
| `restore` | Unknown or malformed snapshot ID (`../secret`, non-hex, too short) | Clear error, exit code 1, folder untouched | `test/engine.test.js`, `test/cli.test.js` |
| `restore` | Stored object corrupted on disk or in memory | Refused by SHA-256 hash check in Pass 1; nothing written | `test/engine.test.js`, `test/storage.test.js`, `test/cli.test.js` |
| `restore` | Stored object missing | Refused in Pass 1; nothing written | `test/engine.test.js` |
| `restore` | Snapshot manifest JSON tampered or crafted with `../escape.txt` | Refused by manifest hash & path check; nothing written | `test/engine.test.js`, `test/storage.test.js` |
| `storage` | Store folder missing (Drive not mounted) | Stops `push` & `restore` with `STORAGE_MISSING` | `test/engine.test.js`, `test/storage.test.js`, `test/cli.test.js` |
| `storage` | Store changed by another machine (linear advance or forked tips) | Stops `push` & `restore` with `STORAGE_CHANGED_ELSEWHERE` | `test/engine.test.js`, `test/storage.test.js`, `test/cli.test.js` |
| `storage` | Malformed `.commitx/config.json` | Clean `INVALID_CONFIG` error, no stack trace | `test/storage.test.js` |
| `storage` | OS/Drive metadata (`desktop.ini`, orphaned `.tmp-*`) in `snapshots/` | Ignored safely without breaking history | `test/storage.test.js` |
| `run` | No known project type (or directories named `package.json`/`index.html`/`main.py`) | Stops cleanly with `NO_PROJECT_TYPE`, exit code 1 | `test/rules.test.js`, `test/cli.test.js` |
| `run` | Broken JSON or missing `scripts.start` in `package.json` | Falls through safely to `index.html` / `main.py` | `test/rules.test.js` |
| `run` | Folder names with spaces or quotes | Command arguments kept strictly separate with `shell: false` | `test/rules.test.js`, `test/cli.test.js` |
| `ui` / `cli` | `NO_COLOR`, piped output, unknown commands, unclosed quotes | Zero ANSI codes when disabled; clean errors, exit code 1, zero raw stack traces | `test/ui.test.js`, `test/cli.test.js` |
| `web` | Static path traversal (`/../package.json`), malformed JSON, corrupted objects via HTTP API | Whitelisted static files only (404 on traversal); 400 on bad JSON/IDs; 422 on corruption without touching files | `test/web.test.js` |

---

## Honest Limits (Not Handled in This Version)

CommitX is intentionally small and honest about what it does not do:

- **No merging:** If two machines write to the same Drive-synced store, CommitX detects the divergence (`changed-elsewhere`) and stops instead of attempting an automatic merge.
- **No branches or tags:** History is a single linear chain of snapshots.
- **No direct GitHub or Google Drive API:** Cloud backup works by pointing storage at a folder synced by Google Drive for Desktop. Without a local sync folder app, only local storage is available.
- **Not compatible with Git:** CommitX cannot read or write `.git` repositories.
- **Limited project detection:** `run` recognizes only the three explicit rules (`package.json` with `start`, `index.html`, `main.py`).
- **No encryption:** Stored objects and manifests are plain files; anyone with access to the store folder can read them.
- **Whole-file storage (no delta compression):** Modifying 1 byte of a large file stores the full new version under its new SHA-256 hash.
- **Large repositories:** Very large folders will be slower because every tracked file is read and hashed on each `push`/`status`.
- **Empty directories and symbolic links:** CommitX tracks regular files (`path -> hash`); empty directories are not recorded, and symbolic links are intentionally skipped during scan and rejected during restore to prevent path escape.
- **No file permission / executable bit preservation:** File contents are restored byte-for-byte, but POSIX mode bits (`chmod +x`) are not stored in manifests.

---

## AI Usage Disclosure

AI coding assistance (Google Antigravity) was used during development to help structure modules, draft boilerplate, expand hostile-input test cases, and refine documentation according to the CommitX design specification written by the author (`@The VJ`). All design decisions, storage layout, deterministic rules, and test expectations were directed from the project specification, verified locally by running `npm test`, and are fully understood and explainable by the team. **CommitX itself contains no AI models, API keys, or external services.**
