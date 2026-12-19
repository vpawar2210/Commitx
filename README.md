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
- **Web login:** First visit prompts you to create a username and password, hashed with `crypto.scryptSync` + per-user random salt and verified in constant time (`crypto.timingSafeEqual`). Sessions use `HttpOnly; SameSite=Strict` cookies. After **5 consecutive failed logins**, login locks for **60 seconds** (`HTTP 429` + `Retry-After`). `Cache-Control: no-store` plus DOM clearing on logout prevents Back-button data leaks.
- **Responsive layout:** Adapts across desktop, tablet, and mobile viewports (`<= 900px`, `<= 640px`, `<= 420px`).

---

## Running the Test Suite

One command runs all **91 tests** across 10 suites using Node's built-in test runner:

```bash
npm test
```

(Equivalent to `node --test`.)

---

## Commands

| Command | What it does | Refuses or warns when |
| --- | --- | --- |
| `init` | Asks for storage type (`local` or `drive`), folder path, and maximum size in MB; creates store and `.commitx/config.json` | Store already exists (existing snapshots are never wiped), or size limit is empty/zero/negative/non-numeric |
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
  src/auth.js       Local web login (crypto.scryptSync, timingSafeEqual, 429 lockout, HttpOnly SameSite=Strict sessions)
  src/ui.js         Restrained cyberpunk ANSI formatting with NO_COLOR & non-TTY support
  src/web.js        127.0.0.1-only read-only GitHub-style HTTP server & unified line-diff engine
  web/              Offline responsive HTML/CSS/JS frontend (zero CDNs, zero external fonts)
  test/             Automated test suites for node --test (91 tests across 10 suites)
```

---

## Rule-Based Automation (No AI)

| Rule | Trigger | Deterministic Action |
| --- | --- | --- |
| **Auto message** | `push` finds changed files without a custom message | Builds `[auto] <N> files: <path> (modified\|added\|removed), ...` deterministically from the sorted diff |
| **Project detection** | `run` is typed in a folder | Evaluates in strict order (first match wins), prints the command, and executes with `shell: false` and separate argument arrays:<br>1. `package.json` with `scripts.start` -> runs `npm install` first if dependencies exist & `node_modules` is missing, then `npm start`<br>2. `index.html` -> opens in default browser<br>3. `main.py` / `app.py` -> `python <file>`<br>4. `go.mod` / `main.go` -> `go run .` / `go run main.go`<br>5. `Cargo.toml` -> `cargo run`<br>6. `Makefile` / `makefile` -> `make`<br>7. None -> prints everything it looked for and stops |
| **Safe backup & quota check** | `push` or `restore` runs | Verifies store folder exists (`ready` vs `missing`), latest snapshot matches `lastSeenSnapshotId` with no forks (`changed-elsewhere`), and on `push` verifies projected store size is within `maxSizeMb` before writing |

---

## Precision Test Index (All 91 Tests Mapped 1-to-1)

Every entry below matches an exact `it(...)` test name executed by `npm test`. No untested claims are listed.

### `test/engine.test.js` (28 tests)
- `starts with empty history and ready state on a fresh store`
- `returns a defined message without crashing when pushing an empty folder`
- `pushes files, generates an auto message, and verifies every object`
- `uses a custom commit message when provided`
- `refuses to create a duplicate snapshot when nothing changed`
- `deduplicates identical content across files and pushes`
- `saves and restores an empty (0-byte) file identically`
- `round-trips Unicode and emoji file names and content identically`
- `round-trips arbitrary binary bytes (0x00..0xFF) identically`
- `round-trips a ~5 MB file identically`
- `rejects hostile paths such as ../secret, absolute paths, and null bytes`
- `skips ignored folders such as node_modules, .commitx, and dist`
- `lists history newest first even when snapshots share the exact same millisecond`
- `returns an empty diff for two identical snapshots`
- `reports added, removed, and modified files together accurately in diff`
- `restores exact files of an earlier snapshot and removes later additions`
- `refuses restore on unknown or malformed snapshot id and leaves workspace untouched`
- `refuses restore when any stored object is corrupted and writes nothing to workspace`
- `refuses restore when a snapshot manifest itself has been tampered with`
- `refuses restore when a stored object is missing`
- `stops push and restore when storage is missing (unmounted)`
- `stops push and restore when storage changed elsewhere (another machine pushed)`
- `detects concurrent forked tips in storage as changed-elsewhere`
- `computes pure file-map diffs deterministically`
- `refuses restore if a crafted manifest with a valid hash contains a traversal path`
- `handles filenames matching Object.prototype keys safely (constructor, toString)`
- `enforces maxSizeMb on push, refuses before writing when over limit, and respects deduplication`
- `rejects invalid maxSizeMb values cleanly`

### `test/storage.test.js` (16 tests)
- `init on a fresh folder creates local store with empty history`
- `init run twice keeps existing snapshots and returns a warning`
- `throws NOT_INITIALIZED when loading a folder before init`
- `throws INVALID_CONFIG on malformed .commitx/config.json`
- `stores objects under objects/<ab>/<cdef...> and snapshots under snapshots/<id>.json`
- `round-trips empty file, Unicode/emoji names & content, and a 5 MB file on real disk`
- `refuses restore on disk when a stored object is corrupted and touches nothing`
- `refuses restore on disk when a snapshot JSON file is corrupted`
- `supports Drive-synced folder storage and stops cleanly when folder is missing (unmounted)`
- `detects changed-elsewhere when a second machine pushes to the same Drive folder`
- `ignores OS/Drive metadata files like desktop.ini inside snapshots directory`
- `atomicWriteFile overwrites target cleanly and leaves no temp files`
- `DiskWorkspace refuses any path escaping the project folder on apply`
- `persists maxSizeMb in config.json and refuses disk push exceeding limit`
- `rejects corrupted negative maxSizeMb in config.json with INVALID_CONFIG`
- `leaves zero objects, snapshots, or temp files when first push exceeds maxSizeMb, and allows deduplicated re-push within limit`

### `test/rules.test.js` (14 tests)
- `formats modified, added, and removed files matching the documented example`
- `uses singular "file" when exactly one file changed`
- `truncates cleanly with "+N more" when many files changed`
- `produces identical output for identical input regardless of input array order`
- `detects package.json with a start script (highest priority)`
- `falls through safely if package.json has no start script or invalid JSON`
- `ignores directories named package.json, index.html, or main.py`
- `returns null when no known project type matches`
- `keeps command arguments strictly separate when paths have spaces or quotes`
- `adds npm install step before npm start when Node dependencies exist and node_modules is missing`
- `detects Go (go.mod / main.go), Rust (Cargo.toml), Makefile, and Python app.py`
- `validates normal paths and rejects traversal/absolute paths`
- `ignores default build/dependency/internal folders at any depth`
- `describes storage states clearly`

### `test/ui.test.js` (4 tests)
- `enables colour only when TTY is true and NO_COLOR is absent`
- `strips all ANSI codes when colour is disabled (NO_COLOR or piped)`
- `emits cyan accent and green/yellow/red status colours when TTY colour is active`
- `formats empty and non-empty history cleanly`

### `test/auth.test.js` (4 tests)
- `hashes passwords with scryptSync and unique random salts and verifies accurately`
- `sets up an account once, blocks duplicate setup, and issues HttpOnly SameSite=Strict cookie`
- `logs in, rejects wrong credentials, expires sessions, and clears cookie on logout`
- `locks login after repeated wrong passwords and unlocks after lockout window`

### `test/cli.test.js` (15 tests)
- `parses plain words, quoted arguments, and preserves Windows backslashes`
- `rejects unclosed quotes cleanly`
- `fails with non-zero exit code and no stack trace when running push before init`
- `handles empty folder push with a defined message and no crash`
- `runs complete local lifecycle: init, push, status, diff, history, restore`
- `refuses restore on corrupted object or malformed id with exit code 1 and no stack trace`
- `stops cleanly when Drive-backed store is missing or changed elsewhere`
- `handles run command: unknown folder lists checked stacks and auto-runs Node without Enter`
- `asks for storage folder and size limit in MB during init, and refuses push over limit`
- `runs a crashing project without hanging on open stdin and reports its exit code cleanly`
- `installs missing local node_modules then starts a Node project automatically on run`
- `executes a Python main.py project automatically on run when python is installed`
- `starts commitx web bound to 127.0.0.1 only and shuts down cleanly`
- `supports interactive prompt mode with multiple commands and recovers from bad input`
- `rejects unknown commands with help text and exit code 1, and rejects missing arguments`

### `test/web.test.js` (10 tests)
- `binds strictly to 127.0.0.1, serves local assets with strict CSP, and blocks path traversal`
- `bundles all web assets locally with zero external URLs, CDNs, or Google Fonts`
- `enforces scrypt login, HttpOnly SameSite=Strict session cookies, logout, and read-only API`
- `serves GitHub-style repo list, file tree, verified file viewer, commit history, and line diffs`
- `computes accurate unified line diffs with insertions, deletions, and context`
- `serves a styled offline HTML 404 page on made-up URLs and rejects ../../ API paths`
- `locks login with HTTP 429 and Retry-After after 10 rapid wrong passwords`
- `handles an empty repository cleanly and loads 100+ snapshots fast`
- `matches CLI history and diff output identically against web API commits and commit diffs`
- `closes active connections and releases port immediately when stopped`

---

## Honest Limits (Not Handled in This Version)

CommitX is intentionally small and honest about what it does not do:

- **Web login protects the web page only — files on disk are NOT encrypted:** The `scryptSync` username/password and `HttpOnly; SameSite=Strict` cookie protect access to the local `127.0.0.1` web viewer only. Stored snapshots, objects, and project files inside the local or Drive-synced folder remain plain unencrypted files, so anyone with disk or Drive-folder access can read them.
- **Single global login lockout counter on `127.0.0.1`:** Because `commitx web` listens only on `127.0.0.1`, all local requests come from the same machine and share **one in-memory failure counter**. **5 consecutive failed logins** lock out login for **60 seconds** (`HTTP 429 Too Many Requests` with `Retry-After`). Any local process or browser tab guessing wrong 5 times will lock you out of the web page for 60 seconds (or until `commitx web` is restarted, since the counter and sessions live in memory).
- **No merging:** If two machines write to the same Drive-synced store, CommitX detects the divergence (`changed-elsewhere`) and stops instead of attempting an automatic merge.
- **No branches or tags:** History is a single linear chain of snapshots.
- **No direct GitHub or Google Drive API:** Cloud backup works by pointing storage at a folder synced by Google Drive for Desktop. Without a local sync folder app, only local storage is available.
- **Not compatible with Git:** CommitX cannot read or write `.git` repositories.
- **Limited project detection:** `run` recognizes only the six explicit project rules (Node `package.json`, static `index.html`, Python `main.py`/`app.py`, Go `go.mod`/`main.go`, Rust `Cargo.toml`, and `Makefile`). Running projects still requires the corresponding runtime (`node`/`npm`, `python`, `go`, `cargo`, `make`) on the machine; Node projects with missing `node_modules` and external registry dependencies require internet for `npm install` itself.
- **Read-only web UI & local-only access:** `commitx web` listens strictly on `127.0.0.1` and does not accept commits or restores from the browser (use the CLI for write operations). Sessions are kept in memory, so restarting `commitx web` requires signing in again.
- **Whole-file storage (no delta compression):** Modifying 1 byte of a large file stores the full new version under its new SHA-256 hash.
- **Large repositories:** Very large folders will be slower because every tracked file is read and hashed on each `push`/`status`.
- **Empty directories, symbolic links, and POSIX mode bits:** CommitX tracks regular file contents (`path -> hash`); empty directories are not recorded, symbolic links are skipped during scan and rejected during restore to prevent path escape, and executable permission bits are not stored in manifests.
- **Manual browser & TTY checks not simulated in `node --test`:** Visual rendering at 375px/768px in DevTools, reloading with Wi-Fi physically disabled, live interactive TTY `Ctrl+C` signals, and clicking the real browser Back button after logout are supported by the implementation (`@media` breakpoints, zero external URLs + `default-src 'self'` CSP, `SIGINT` handlers, `Cache-Control: no-store` + DOM clearing) and should be verified directly in your own browser and terminal.

---

## AI Usage Disclosure

AI coding assistance (Google Antigravity) was used during development to help structure modules, implement the offline web viewer and scrypt session handling, expand hostile-input test cases, and refine documentation according to the CommitX design specification written by the author (`@vpawar2210`). All design decisions, storage layout, deterministic rules, and test expectations were directed from the project specification, verified locally by running `npm test`, and are fully understood and explainable by the team. **CommitX itself contains no AI models, API keys, or external services.**
