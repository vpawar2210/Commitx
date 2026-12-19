# CommitX

> **Code Olympics Winter Championship 2026 — Precision Lane**

CommitX is a zero-dependency version-control vault for the terminal written in plain Node.js. It saves verified project snapshots offline using SHA-256 content-addressed storage, enforces an optional storage size limit in MB, re-checks every stored file's hash before restoring, backs up locally or into any folder synced by Google Drive for Desktop (with no accounts, OAuth, or tokens), runs projects automatically by explicit rules, and includes a read-only offline GitHub-style web UI bound strictly to `127.0.0.1`.

No AI model is used anywhere inside CommitX: every automatic decision is a deterministic rule backed by automated tests.

---

## Install and Run

**Requirements:** Node.js **20 or newer** (tested on Node 24). Zero outside packages — nothing to `npm install`.

```bash
git clone https://github.com/vpawar2210/Commitx.git
cd Commitx
npm link
```

> **Setup note:** `npm link` cannot display interactive questions during installation, so CommitX asks your storage questions (local or Drive-synced folder + maximum store size in MB) on the first run of `init`, and asks you to create a local web username & password on the first visit to `commitx web`.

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
commitx> web
commitx> exit
```

### Direct One-Shot Mode

Every command can also be invoked directly from the shell:

```bash
commitx init
commitx init --local --max-size 100
commitx init --drive "G:\My Drive\CommitX\my-project" --max-size 250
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

### Offline Read-Only GitHub-Style Web UI (`commitx web`)

Run `commitx web` (or `npm run ui`) in any project folder to start a local server bound **only to `127.0.0.1`** and open your browser automatically:
- **100% offline:** Plain local HTML, CSS, and JS with zero CDNs, zero Google Fonts, zero external URLs, and a strict `Content-Security-Policy: default-src 'self'` header.
- **Read-only GitHub-style pages:**
  1. **Repositories list** (with storage state and size-limit meter)
  2. **File browser & verified file viewer** (browse any historical snapshot; every file is re-checked against its SHA-256 hash before display)
  3. **Commit history** (newest first with `+added / ~modified / -removed` stats)
  4. **Commit diff page** (full SHA-256 ID, parent link, and unified line-by-line diffs)
- **Web login:** First visit prompts you to create a username and password, hashed with `crypto.scryptSync` + per-user random salt and verified in constant time (`crypto.timingSafeEqual`). Sessions use `HttpOnly; SameSite=Strict` cookies, repeated wrong passwords trigger an HTTP `429` lockout with `Retry-After`, and `Cache-Control: no-store` plus DOM clearing prevents Back-button data leaks after logout.
- **Responsive layout:** Adapts cleanly across desktop, tablet, and mobile viewports (`<= 900px`, `<= 640px`, `<= 420px`).

---

## Running the Test Suite

One command runs all **86 tests** across 10 suites using Node's built-in test runner:

```bash
npm test
```

(Equivalent to `node --test`.)

---

## Commands

| Command | What it does | Refuses or warns when |
| --- | --- | --- |
| `init` | Asks for storage type (`local` or `drive`), folder path, and maximum size in MB; creates store and `.commitx/config.json` | Store already exists (existing snapshots are never wiped), or invalid size limit |
| `push [msg]` | Finds changed files, checks size limit, writes a rule-based (or custom) message, saves and verifies a snapshot | Not initialized, store missing/changed elsewhere, projected store exceeds max MB limit, nothing changed, or empty folder |
| `status` | Shows storage state and lists added, modified, and removed files since the latest snapshot | Not initialized or store missing |
| `history` | Lists snapshots newest first (ordered by parent chain) with short ID, timestamp, file count, and message | Not initialized, store missing, or history is empty |
| `diff <id> [id2]` | Shows added, modified, and removed files between a snapshot and the working folder (or two snapshots) | Snapshot ID is unknown, ambiguous, malformed, or manifest is corrupted |
| `restore <id>` | Two-pass restore: verifies manifest hash, paths, and every object's SHA-256 before writing anything | Any stored file fails SHA-256 verification, manifest is tampered, ID is unknown/malformed, or store is missing/changed elsewhere |
| `run` | Auto-detects Node, static HTML, Python, Go, Rust, or Makefile projects, prints the chosen command, and runs immediately | No known project type matches (lists every stack it checked) |
| `web [port]` | Starts the offline read-only GitHub-style web vault on `127.0.0.1` and opens the browser (`--no-open` skips auto-open) | Invalid port number |

---

## Architecture

```text
commitx/
  cli.js            Interactive prompt loop, one-shot router, safe command runner
  src/engine.js     Snapshots, diff, size-limit checks, two-pass restore, SHA-256 (ZERO node:fs)
  src/storage.js    MemoryStorage, FolderStorage (local & Drive), DiskWorkspace, atomic writes, repo registry
  src/rules.js      Path safety, ignore list, auto commit message, 6-stack project detection
  src/auth.js       Local web login (crypto.scryptSync, timingSafeEqual, HttpOnly SameSite=Strict sessions)
  src/ui.js         Restrained cyberpunk ANSI formatting with NO_COLOR & non-TTY support
  src/web.js        127.0.0.1-only read-only GitHub-style HTTP server & unified line-diff engine
  web/              Offline responsive HTML/CSS/JS frontend (zero CDNs, zero external fonts)
  test/             Automated test suites for node --test
```

### Key Engineering Choices

1. **One engine, many storages:** `src/engine.js` never imports `node:fs`. It talks strictly to a 6-method storage adapter (`has`, `get`, `put`, `readSnapshot`, `writeSnapshot`, `listSnapshots`), so `MemoryStorage` (instant unit tests), local `.commitx/`, and Google Drive for Desktop synced folders execute the exact same engine logic.
2. **Content-addressed storage & canonical manifests:**
   ```text
   .commitx/
     config.json            storage choice, path, maxSizeMb, lastSeenSnapshotId, ignores
     objects/ab/cdef...     raw file bytes named by SHA-256 hash
     snapshots/<id>.json    canonical JSON manifest; <id> = SHA-256(manifest payload)
   ```
3. **Atomic writes:** Every object, snapshot, auth file, and config write goes to a unique `.tmp-*` file in the same directory, flushes with `fsyncSync`, and atomically renames into place.
4. **Two-pass restore:** Pass 1 verifies storage state, manifest SHA-256, safe relative paths, and every object's SHA-256 in memory. Pass 2 touches the project folder **only** if every single check in Pass 1 succeeds.
5. **Storage states (`ready`, `missing`, `changed-elsewhere`):** CommitX tracks the last snapshot ID observed by this machine in local `.commitx/config.json`. Before `push` or `restore`, it checks that the store folder exists (`missing` if unmounted) and that the store's latest snapshot matches what this machine last saw with no forked tips (`changed-elsewhere` if another machine updated the synced Drive folder).

---

## Rule-Based Automation (No AI)

| Rule | Trigger | Deterministic Action |
| --- | --- | --- |
| **Auto message** | `push` finds changed files without a custom message | Builds `[auto] <N> files: <path> (modified\|added\|removed), ...` deterministically from the sorted diff |
| **Project detection** | `run` is typed in a folder | Evaluates in strict order (first match wins), prints the command, and executes with `shell: false` and separate argument arrays:<br>1. `package.json` with `scripts.start` -> runs `npm install` first if dependencies exist & `node_modules` is missing, then `npm start`<br>2. `index.html` -> opens in default browser<br>3. `main.py` / `app.py` -> `python <file>`<br>4. `go.mod` / `main.go` -> `go run .` / `go run main.go`<br>5. `Cargo.toml` -> `cargo run`<br>6. `Makefile` / `makefile` -> `make`<br>7. None -> prints everything it looked for and stops |
| **Safe backup & quota check** | `push` or `restore` runs | Verifies store folder exists (`ready` vs `missing`), latest snapshot matches `lastSeenSnapshotId` with no forks (`changed-elsewhere`), and on `push` verifies projected store size is within `maxSizeMb` before writing |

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
| `init` | Run on a fresh folder (with storage folder & max size MB) | Store & config created with `maxSizeMb`, history empty | `test/storage.test.js`, `test/cli.test.js` |
| `init` | Run twice on initialized folder | Existing snapshots kept untouched, warning shown | `test/storage.test.js`, `test/cli.test.js` |
| `init` | Invalid size limit (`0`, `-5`, `"abc"`, empty answer, `NaN`, `Infinity`) | Rejected with `INVALID_INPUT`, exit code 1 | `test/engine.test.js`, `test/cli.test.js` |
| `push` | Run before `init` | Clear `NOT_INITIALIZED` error, non-zero exit code, no stack trace | `test/storage.test.js`, `test/cli.test.js` |
| `push` | Projected store exceeds `maxSizeMb` (single or cumulative) | Refused with `STORAGE_SIZE_LIMIT` before writing any object/manifest; deduplicated bytes counted once | `test/engine.test.js`, `test/storage.test.js`, `test/cli.test.js` |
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
| `storage` | Malformed `.commitx/config.json` or negative `maxSizeMb` | Clean `INVALID_CONFIG` error, no stack trace | `test/storage.test.js` |
| `storage` | OS/Drive metadata (`desktop.ini`, orphaned `.tmp-*`) in `snapshots/` | Ignored safely without breaking history | `test/storage.test.js` |
| `run` | Node (`package.json` + auto `npm install` if `node_modules` missing), HTML, Python, Go, Rust, Makefile | Correct stack & ordered steps detected; prints command and executes immediately without Enter confirmation | `test/rules.test.js`, `test/cli.test.js` |
| `run` | No known project type (or directories named `package.json`/`index.html`/`main.py`) | Stops with `NO_PROJECT_TYPE` listing every checked file, exit code 1 | `test/rules.test.js`, `test/cli.test.js` |
| `run` | Broken JSON or missing `scripts.start` in `package.json` | Falls through safely to next stack rule | `test/rules.test.js` |
| `run` | Folder names with spaces or quotes | Command arguments kept strictly separate with `shell: false` | `test/rules.test.js`, `test/cli.test.js` |
| `run` | Crashing project on start (`process.exit(7)`) with open stdin | Prints exit code cleanly without hanging or raw stack trace | `test/cli.test.js` |
| `auth` | Password hashing, weak password/bad username, wrong login, 10 rapid wrong passwords, duplicate setup, session TTL & logout | Uses `crypto.scryptSync` + unique salt + `timingSafeEqual`; `HttpOnly; SameSite=Strict` cookies; locks with `429 AUTH_LOCKED` + `Retry-After`; rejects duplicate setup (`409`) | `test/auth.test.js`, `test/web.test.js` |
| `web` | Localhost binding (`127.0.0.1`), zero external URLs, strict CSP, static traversal, made-up URLs, logout Back-button safety, read-only enforcement | Bound strictly to `127.0.0.1`; zero `http(s)://` links; HTML 404 page on unknown routes; `Cache-Control: no-store`; `405 READ_ONLY` on writes; `401` when logged out | `test/web.test.js`, `test/cli.test.js` |
| `web` | Empty repo, 105-snapshot performance, file browser, historical ref viewer, commits, unified line diffs, corrupted object on disk | Empty repo friendly state; 105-commit reload fast; binary & `../` rejected; corrupted objects refused with `422 CORRUPTED_OBJECT`; responsive CSS media queries verified | `test/web.test.js` |
| `ui` / `cli` | `NO_COLOR`, piped output, unknown command (`commitx banana`), unclosed quotes | Zero ANSI codes when disabled; unknown command prints help text + exit code 1; zero raw stack traces | `test/ui.test.js`, `test/cli.test.js` |

---

## Honest Limits (Not Handled in This Version)

CommitX is intentionally small and honest about what it does not do:

- **Web login protects the web page only — files on disk are NOT encrypted:** The `scryptSync` username/password and `HttpOnly; SameSite=Strict` cookie protect access to the local `127.0.0.1` web viewer only. Stored snapshots, objects, and project files inside the local or Drive-synced folder remain plain unencrypted files, so anyone with disk or Drive-folder access can read them.
- **No merging:** If two machines write to the same Drive-synced store, CommitX detects the divergence (`changed-elsewhere`) and stops instead of attempting an automatic merge.
- **No branches or tags:** History is a single linear chain of snapshots.
- **No direct GitHub or Google Drive API:** Cloud backup works by pointing storage at a folder synced by Google Drive for Desktop. Without a local sync folder app, only local storage is available.
- **Not compatible with Git:** CommitX cannot read or write `.git` repositories.
- **Limited project detection:** `run` recognizes only the six explicit project rules (Node `package.json`, static `index.html`, Python `main.py`/`app.py`, Go `go.mod`/`main.go`, Rust `Cargo.toml`, and `Makefile`). Running projects still requires the corresponding runtime (`node`/`npm`, `python`, `go`, `cargo`, `make`) to be installed on the machine; Node projects needing `npm install` require internet access for npm itself if `node_modules` is missing.
- **Read-only web UI & local-only access:** `commitx web` listens strictly on `127.0.0.1` and does not accept commits/restores from the browser (use the CLI for write operations). Sessions are kept in memory, so restarting `commitx web` requires signing in again.
- **Whole-file storage (no delta compression):** Modifying 1 byte of a large file stores the full new version under its new SHA-256 hash.
- **Large repositories:** Very large folders will be slower because every tracked file is read and hashed on each `push`/`status`.
- **Empty directories, symbolic links, and POSIX mode bits:** CommitX tracks regular file contents (`path -> hash`); empty directories are not recorded, symbolic links are skipped during scan and rejected during restore to prevent path escape, and executable permission bits are not stored in manifests.

---

## AI Usage Disclosure

AI coding assistance (Google Antigravity) was used during development to help structure modules, implement the offline web viewer and scrypt session handling, expand hostile-input test cases, and refine documentation according to the CommitX design specification written by the author (`@vpawar2210`). All design decisions, storage layout, deterministic rules, and test expectations were directed from the project specification, verified locally by running `npm test`, and are fully understood and explainable by the team. **CommitX itself contains no AI models, API keys, or external services.**
