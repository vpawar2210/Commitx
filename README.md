# CommitX

> **Code Olympics Winter Championship 2026 — Precision Lane**

**Verification & Evidence:** [Claims Ledger](docs/CLAIMS.md) · [Reference Oracle](oracle/README.md) · [Property Tests](support/PROPERTY_README.md) · [Fuzz Harness](support/FUZZ_README.md)

Simple, offline, SHA-256 verified version history for the terminal — written in plain Node.js with zero external packages.

---

## Git, simplified

CommitX is not a Git wrapper and is **not compatible with `.git` repositories**. `push` backs up snapshots to **your own backup folder** (local disk or a folder synced by Google Drive for Desktop), not to GitHub.

| Task | In Git | In CommitX |
| --- | --- | --- |
| Initialize a project | `git init` | `commitx init` |
| Save a snapshot locally | `git add .` then `git commit -m "..."` | `commit` (or `commitx commit`) |
| Back up to another folder | `git remote add ...` then `git push` | `push` (auto-commits changes, copies & verifies backup) |
| Check what changed | `git status` | `commitx status` |
| Compare changes | `git diff` | `commitx diff <id>` |
| View snapshot history | `git log` | `commitx history` |
| Restore an old version | `git checkout` / `git restore` | `commitx restore <id>` (two-pass SHA-256 verified) |
| Run the project | *(not built in)* | `run` (or `commitx run`, rule-based detection) |
| Browse repos & diffs offline | *(requires GitHub / host)* | `commitx web` (read-only `127.0.0.1` UI) |

---

## Why use it

- **Fewer steps:** One word (`commit` or `push`) scans, builds a rule-based message if you omit one, writes atomically, and verifies every file.
- **Fully offline:** Works with no internet, no account, and no cloud API tokens.
- **SHA-256 verified:** Every file is stored by its SHA-256 content hash and re-checked on write, `push`, `web` view, and `restore`.
- **Your storage, with a size cap:** Choose your local store folder, an optional backup folder (local or Drive-synced), and a maximum size in MB enforced before writing.
- **Automatic messages & project runner:** Deterministic, testable rules — no AI models anywhere.
- **Zero dependencies & tested:** Plain Node.js 20+ built-in modules only, backed by **130 automated tests** via `npm test`.

---

## Security

**What is protected:**
- **Local-only data & network:** Data stays on your machine; `commitx web` binds strictly to `127.0.0.1` and sets `Content-Security-Policy: default-src 'self'` with zero external requests, CDNs, or remote fonts.
- **Web authentication:** Passwords are hashed with `crypto.scryptSync` and a per-user 16-byte random salt, verified with `crypto.timingSafeEqual`, and stored outside the project (`~/.commitx/web-auth.json`).
- **Session & brute-force protection:** Sessions use `HttpOnly; SameSite=Strict` cookies; `Cache-Control: no-store` plus DOM clearing on logout prevents Back-button data leaks; **5 consecutive wrong logins** trigger a **60-second `HTTP 429` lockout** with `Retry-After`.
- **Read-only web UI:** Write methods on `/api/repos*` are rejected with `405 READ_ONLY`.
- **Tamper & corruption safety:** Every write uses a temporary file + `fsyncSync` + atomic rename; `restore` verifies the manifest hash, paths, and all object SHA-256 hashes in Pass 1 before touching the project folder in Pass 2.

**What is NOT protected:**
- **Files on disk are not encrypted:** Stored objects, snapshot manifests, and project files inside local or backup folders are plain unencrypted files.
- **Login protects the web page only:** Anyone with filesystem or Drive-folder access can read the files directly.
- **Single global lockout counter:** Because all requests arrive from `127.0.0.1`, the 5-attempt lockout counter is shared across the whole machine in memory (restarting `commitx web` resets it).

---

## Scope for the future: cloud storage

`src/engine.js` never touches the disk directly — it talks strictly to a **6-method storage adapter** (`has`, `get`, `put`, `readSnapshot`, `writeSnapshot`, `listSnapshots`). Today, only two adapters exist:
- `MemoryStorage` (in-memory adapter for tests)
- `FolderStorage` (local folders and Google Drive for Desktop synced folders)

Because the engine is decoupled from disk I/O, new storage backends can be added without changing the core engine. The following future items are **NOT BUILT** in this version:
- **NOT BUILT:** Direct cloud API adapters (Google Drive REST API, S3, Dropbox)
- **NOT BUILT:** Passphrase encryption for stored objects and manifests
- **NOT BUILT:** `clone` and `pull` commands
- **NOT BUILT:** Public/private repository visibility settings and multi-user permissions

---

## Install and Run

**Requirements:** Node.js **20 or newer** (tested on Node 24). Zero outside packages — nothing to `npm install`.

```bash
git clone https://github.com/vpawar2210/Commitx.git
cd Commitx
npm link
```

`npm link` installs four global commands:
- `commitx` — main command and interactive `commitx>` prompt
- `commit` — bare shortcut for `commitx commit`
- `push` — bare shortcut for `commitx push`
- `run` — bare shortcut for `commitx run`

> **Setup note:** `npm link` cannot display interactive questions during installation, so CommitX asks your storage questions (local store folder, optional backup folder, and maximum size in MB) on the first run of `commitx init`, and asks you to create a local web username & password on the first visit to `commitx web`.

---

## For Judges: Quick Verification & Demo

No installation of third-party packages, accounts, or internet access is required:

```bash
git clone https://github.com/vpawar2210/Commitx.git
cd Commitx
npm test                 # runs all 130 automated tests across 14 suites
node cli.js web --demo   # or `commitx web --demo` after `npm link`
```

What `commitx web --demo` does:
1. Creates an isolated temporary folder containing two sample repositories: `vault-app` (3 commits with added, modified, and removed diffs) and `py-helper` (2 commits).
2. Starts the offline read-only web UI strictly on `127.0.0.1` (automatically choosing another free local port if `4173` is busy) and opens your browser.
3. Prints the demo username (`demo`) and a freshly generated random password in the terminal.
4. Never reads or changes `~/.commitx/web-auth.json` or any of your real repositories.
5. Sign in with the printed credentials to inspect **Repositories**, **Files** (including older snapshots), **Commits**, and **Commit Diffs**.
6. Press **Enter** or **Ctrl+C** in the terminal to stop the server and automatically delete all temporary demo files.

---

### Everyday Workflow (Bare Global Commands)

```bash
commitx init                    # asks local store folder, optional backup folder, and max MB
commit                          # saves a verified snapshot locally (auto message by rules)
commit -m "Custom message"      # saves a verified snapshot locally with your message
push                            # auto-commits changes if any, then copies & verifies backup
run                             # auto-detects project type and starts it immediately
```

### Interactive Prompt Mode

Open a terminal inside any project folder and run `commitx` with no arguments:

```bash
commitx
```

At the `commitx>` prompt, type plain commands:

```text
commitx> init
commitx> commit
commitx> push
commitx> backup "G:\My Drive\CommitX\my-project"
commitx> status
commitx> history
commitx> diff 9f2c41a
commitx> restore 9f2c41a
commitx> run
commitx> web
commitx> exit
```

### Direct One-Shot Mode

```bash
commitx init
commitx init --local --backup "G:\My Drive\CommitX\my-project" --max-size 100
commitx backup "G:\My Drive\CommitX\my-project"
commitx commit
commitx commit -m "Custom snapshot message"
commitx push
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

One command runs all **130 tests** across 14 suites using Node's built-in test runner:

```bash
npm test
```

(Equivalent to `node --test`.)

---

## Commands

| Command | Bare alias | What it does | Refuses or warns when |
| --- | --- | --- | --- |
| `commitx init` | — | Asks for local store folder, optional backup folder (e.g. Drive-synced folder), and maximum size in MB; creates store and `.commitx/config.json` | Store already exists (existing snapshots are never wiped), backup path cannot be created, or size limit is empty/zero/negative/non-numeric |
| `commitx commit [msg]` | `commit [msg]` | Finds changed files, checks size limit, writes a rule-based (or custom) message, saves and verifies a snapshot in the local store | Not initialized, local store missing/changed elsewhere, projected store exceeds max MB limit, nothing changed, or empty folder |
| `commitx push [msg]` | `push [msg]` | Verifies backup integrity, auto-commits working changes if any, copies missing objects and snapshots to the configured backup folder verifying each SHA-256 hash | Not initialized, no backup folder set (tells how to set one), backup folder missing, backup holds another project's history / changed elsewhere, corrupted object in backup, or projected size exceeds max MB limit |
| `commitx backup <folder>` | — | Sets or updates the backup folder path on an initialized project without wiping existing snapshots | Not initialized, missing path, backup path matches local store, or path cannot be created |
| `commitx status` | — | Shows local store state, backup state, unpushed commit count, and added/modified/removed files since the latest snapshot | Not initialized or local store missing |
| `commitx history` | — | Lists local snapshots newest first (ordered by parent chain) with short ID, timestamp, file count, and message | Not initialized, local store missing, or history is empty |
| `commitx diff <id> [id2]` | — | Shows added, modified, and removed files between a snapshot and the working folder (or two snapshots) | Snapshot ID is unknown, ambiguous, malformed, or manifest is corrupted |
| `commitx restore <id>` | — | Two-pass restore from the local store: verifies manifest hash, paths, and every object's SHA-256 before writing anything | Any stored file fails SHA-256 verification, manifest is tampered, ID is unknown/malformed, or local store is missing/changed elsewhere |
| `commitx run` | `run` | Auto-detects Node, static HTML, Python, Go, Rust, or Makefile projects, prints the chosen command, and runs immediately | No known project type matches (lists every stack it checked) |
| `commitx web [--demo] [port]` | — | Starts the offline read-only GitHub-style web vault on `127.0.0.1` (auto-picks another port if busy) and opens the browser; `--demo` launches isolated temp sample repos with a fresh random password and cleans up on exit (`--no-open` skips auto-open) | Invalid port number |

---

## Architecture

```text
commitx/
  cli.js            Main CLI entry point, interactive prompt loop, command routing
  bin/commit.js     Bare `commit` global command entry point -> cli.js
  bin/push.js       Bare `push` global command entry point -> cli.js
  bin/run.js        Bare `run` global command entry point -> cli.js
  src/engine.js     Snapshots (commit), backup sync (push), diff, size-limit checks, two-pass restore, SHA-256 (ZERO node:fs)
  src/storage.js    MemoryStorage, FolderStorage (local & backup), DiskWorkspace, atomic writes, repo registry
  src/rules.js      Path safety, ignore list, auto commit message, 6-stack project detection
  src/auth.js       Local web login (crypto.scryptSync, timingSafeEqual, 429 lockout, HttpOnly SameSite=Strict sessions)
  src/ui.js         Restrained cyberpunk ANSI formatting with NO_COLOR & non-TTY support
  src/web.js        127.0.0.1-only read-only GitHub-style HTTP server & unified line-diff engine
  web/              Offline responsive HTML/CSS/JS frontend (zero CDNs, zero external fonts)
  test/             Automated test suites for node --test (130 tests across 14 suites)
```

---

## Rule-Based Automation (No AI)

| Rule | Trigger | Deterministic Action |
| --- | --- | --- |
| **Auto message** | `commit` (or `push` auto-commit) finds changed files without a custom message | Builds `[auto] <N> files: <path> (modified\|added\|removed), ...` deterministically from the sorted diff |
| **Project detection** | `run` is typed in a folder | Evaluates in strict order (first match wins), prints the command, and executes with `shell: false` and separate argument arrays:<br>1. `package.json` with `scripts.start` -> runs `npm install` first if dependencies exist & `node_modules` is missing, then `npm start`<br>2. `index.html` -> opens in default browser<br>3. `main.py` / `app.py` -> `python <file>`<br>4. `go.mod` / `main.go` -> `go run .` / `go run main.go`<br>5. `Cargo.toml` -> `cargo run`<br>6. `Makefile` / `makefile` -> `make`<br>7. None -> prints everything it looked for and stops |
| **Safe backup, ignores & quota check** | `commit`, `push`, `status`, `diff`, or `restore` runs | Automatically ignores `.commitx`, `node_modules`, common build folders, AND any custom local store or backup folder placed inside the project (case-insensitively, regardless of trailing slash or relative path); verifies local/backup store availability (`ready` vs `missing`), detects divergence or backup holding another project's history (`changed-elsewhere`), verifies every object hash in backup on `push`, and enforces `maxSizeMb` before writing |

---

## Precision Test Index (All 130 Tests Mapped 1-to-1)

Every entry below matches an exact `it(...)` test name executed by `npm test`. No untested claims are listed.

### `test/engine.test.js` (35 tests)
- `starts with empty history and ready state on a fresh store`
- `returns a defined message without crashing when committing an empty folder`
- `commits files to local store, generates an auto message, and verifies every object`
- `uses a custom commit message when provided`
- `refuses to create a duplicate snapshot when nothing changed`
- `deduplicates identical content across files and commits`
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
- `reports CORRUPTED_SNAPSHOT naming the missing parent id when a middle snapshot is deleted`
- `stops commit and restore when local storage is missing (unmounted)`
- `stops commit and restore when local storage changed elsewhere`
- `detects concurrent forked tips in storage as changed-elsewhere`
- `computes pure file-map diffs deterministically`
- `refuses restore if a crafted manifest with a valid hash contains a traversal path`
- `handles filenames matching Object.prototype keys safely (constructor, toString)`
- `enforces maxSizeMb on commit, refuses before writing when over limit, and respects deduplication`
- `rejects invalid maxSizeMb values cleanly`
- `refuses push with NO_BACKUP_CONFIGURED when no backup storage is set`
- `auto-commits working changes and copies only missing verified objects and snapshots to backup`
- `refuses push when the backup folder is missing (unmounted)`
- `refuses push when an existing object in the backup is corrupted and writes no new snapshot to backup`
- `refuses push when projected size exceeds maxSizeMb without writing to local or backup`
- `refuses push when the backup is already ahead (changed elsewhere)`

### `test/storage.test.js` (21 tests)
- `init on a fresh folder creates local store with empty history`
- `init run twice keeps existing snapshots and returns a warning`
- `throws NOT_INITIALIZED when loading a folder before init`
- `throws INVALID_CONFIG on malformed .commitx/config.json`
- `stores objects under objects/<ab>/<cdef...> and snapshots under snapshots/<id>.json`
- `round-trips empty file, Unicode/emoji names & content, and a 5 MB file on real disk`
- `refuses restore on disk when a stored object is corrupted and touches nothing`
- `refuses restore on disk when a snapshot JSON file is corrupted`
- `supports optional backup folder sync on push and stops cleanly when backup folder is missing`
- `detects backup already ahead when a second project folder pushes to the same backup folder`
- `refuses disk push when an object inside the backup folder is corrupted`
- `allows setting a backup folder later with setProjectBackup without wiping local snapshots`
- `ignores OS/Drive metadata files like desktop.ini inside snapshots directory`
- `atomicWriteFile overwrites target cleanly and leaves no temp files`
- `DiskWorkspace refuses any path escaping the project folder on apply`
- `persists maxSizeMb in config.json and refuses disk commit exceeding limit`
- `rejects non-numeric, null, zero, or negative maxSizeMb in config.json with INVALID_CONFIG`
- `cleans up stale .tmp-* files older than 10 minutes on commit/push while preserving fresh concurrent .tmp-* files`
- `leaves zero objects, snapshots, or temp files when first commit exceeds maxSizeMb, and allows deduplicated re-commit within limit`
- `ignores custom local store and backup folders inside the project across scan, commit, status, and diff (case, trailing slash, relative paths)`
- `keeps a newly configured backup folder empty until first push and reports a friendly message when backup holds another project history`

### `test/rules.test.js` (15 tests)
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
- `ignores custom store/backup relative prefixes regardless of case or trailing slash without matching sibling names`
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

### `test/cli.test.js` (21 tests)
- `parses plain words, quoted arguments, and preserves Windows backslashes`
- `rejects unclosed quotes cleanly`
- `exposes commitx, commit, push, and run bin entries in package.json and runs bare commands`
- `fails with non-zero exit code and no stack trace when running commands before init`
- `handles empty folder commit with a defined message and no crash`
- `runs complete local lifecycle: init, commit, status, diff, history, restore`
- `refuses restore on corrupted object or malformed id with exit code 1 and no stack trace`
- `tells user how to configure a backup when push runs with no backup set, and syncs once backup is set`
- `stops cleanly on hostile backup cases: missing backup, corrupted backup object, and backup already ahead`
- `handles run command: unknown folder lists checked stacks and auto-runs Node without Enter`
- `asks for local folder, optional backup folder, and size limit in MB during init, and refuses oversize commit/push`
- `runs a crashing project without hanging on open stdin and reports its exit code cleanly`
- `installs missing local node_modules then starts a Node project automatically on run`
- `executes a Python main.py project automatically on run when python is installed`
- `starts commitx web bound to 127.0.0.1 only and shuts down cleanly`
- `supports interactive prompt mode with multiple commands and recovers from bad input`
- `rejects unknown commands with help text and exit code 1, and rejects missing arguments`
- `ignores in-project custom local store and backup folders in CLI status, commit, diff, and push`
- `runs commitx web --demo from an uninitialized folder, prints demo login, handles busy port, and cleans up temp files`
- `prints a broken-chain warning in history and CORRUPTED_SNAPSHOT on restore when a middle snapshot is deleted`
- `reports FILE_LOCKED with the filename and leaves no partial snapshot when a file is locked during commit`

### `test/web.test.js` (14 tests)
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
- `demo mode creates 2 sample repos (one with 3+ commits), generates fresh random passwords, and serves on 127.0.0.1`
- `demo mode uses isolated temp data and never reads or modifies ~/.commitx/web-auth.json or real stores`
- `demo mode picks another free 127.0.0.1 port automatically when the requested port is busy`
- `rejects requests with untrusted, missing, or IPv6 Host headers and allows 127.0.0.1 and localhost`

### `test/oracle.test.js` (6 tests)
- `test_scan_matches_oracle: production scan matches independent scan_oracle on random trees`
- `test_manifest_canonical_matches_oracle: production manifest files map matches independent manifest_oracle and directory walk`
- `test_hash_matches_node_crypto: production sha256 matches independent node:crypto stream and buffer hash`
- `test_diff_matches_oracle: production diff matches independent diff_oracle on random manifest pairs`
- `test_restore_result_matches_oracle: production restore matches independent restore_oracle byte-for-byte`
- `test_push_store_hashes_match_oracle: pushed backup objects match independent oracle hashes and manifest entries`

### `test/property.test.js` (7 tests)
- `property invariant commit_idempotence holds across 200 pinned seeds`
- `property invariant restore_roundtrip holds across 200 pinned seeds`
- `property invariant push_hash_consistency holds across 200 pinned seeds`
- `property invariant corruption_detected and untouched target workspace holds across 200 pinned seeds`
- `property invariant determinism with injected clock holds across 200 pinned seeds`
- `property invariant path_safety rejects hostile paths across 200 pinned seeds`
- `property invariant diff_path_set_symmetry holds across 200 pinned seeds`

### `test/fuzz.test.js` (3 tests)
- `test_fuzz_corpus_seeds: all static corpus seeds are handled safely with typed CommitXError`
- `test_fuzz_inprocess_3000_cases: 3,000 seeded in-process fuzz cases produce zero uncaught exceptions under 30s`
- `test_fuzz_cli_50_cases: 50 mutated CLI subprocesses exit 0 or 1 with documented error codes and no stack trace`

---

## Honest Limits (Not Handled in This Version)

CommitX is intentionally small and honest about what it does not do:

- **Bare global command names (`commit`, `push`, `run`):** `npm link` registers `commit`, `push`, and `run` on your `PATH` alongside `commitx`. If you already have another tool or shell alias with one of those names, `npm link` may conflict or shadow it; you can always invoke `commitx commit`, `commitx push`, and `commitx run` explicitly.
- **One-way backup push (no pull or merge):** `push` copies missing verified snapshots and objects from the local store to the configured backup folder. If another machine already pushed to the same backup folder (`changed-elsewhere`), CommitX stops and warns rather than pulling or merging.
- **Backup verification cost on large backups:** `push` verifies existing backup object hashes before writing new snapshots so corruption in the backup is caught loudly; on very large backup stores, this takes longer proportionally to total stored bytes.
- **No public/private visibility setting:** CommitX has no public or private repository toggle and no multi-user permission model. Anyone who signs in with the single local web login on `127.0.0.1` can view all registered repositories (in `--demo` mode, only the isolated temporary sample repositories are visible).
- **Web login protects the web page only — files on disk are NOT encrypted:** The `scryptSync` username/password and `HttpOnly; SameSite=Strict` cookie protect access to the local `127.0.0.1` web viewer only. Stored snapshots, objects, and project files inside the local or backup folder remain plain unencrypted files, so anyone with disk or Drive-folder access can read them.
- **Single global login lockout counter on `127.0.0.1`:** Because `commitx web` listens only on `127.0.0.1`, all local requests come from the same machine and share **one in-memory failure counter**. **5 consecutive failed logins** lock out login for **60 seconds** (`HTTP 429 Too Many Requests` with `Retry-After`). Any local process or browser tab guessing wrong 5 times will lock you out of the web page for 60 seconds (or until `commitx web` is restarted, since the counter and sessions live in memory).
- **No branches or tags:** History is a single linear chain of snapshots.
- **No direct GitHub or Google Drive API:** Cloud backup works by pointing the backup folder at a folder synced by Google Drive for Desktop. Without a local sync folder app, only local storage and local backup folders are available.
- **Not compatible with Git:** CommitX cannot read or write `.git` repositories.
- **Limited project detection:** `run` recognizes only the six explicit project rules (Node `package.json`, static `index.html`, Python `main.py`/`app.py`, Go `go.mod`/`main.go`, Rust `Cargo.toml`, and `Makefile`). Running projects still requires the corresponding runtime (`node`/`npm`, `python`, `go`, `cargo`, `make`) on the machine; Node projects with missing `node_modules` and external registry dependencies require internet for `npm install` itself.
- **Read-only web UI & local-only access:** `commitx web` listens strictly on `127.0.0.1` and does not accept commits or restores from the browser (use the CLI for write operations). Sessions are kept in memory, so restarting `commitx web` requires signing in again.
- **Whole-file storage (no delta compression):** Modifying 1 byte of a large file stores the full new version under its new SHA-256 hash.
- **Large repositories:** Very large folders will be slower because every tracked file is read and hashed on each `commit`/`status` (measured at ~46 s for the first `commit` and ~2 s for a no-op `commit` on 10,000 small files).
- **Force-closing demo mode leaves temp folders:** Closing the terminal window directly (instead of pressing `Ctrl+C`) during `commitx web --demo` skips cleanup and leaves `commitx-demo-*` directories in the OS temp folder.
- **Whole-file memory usage:** Files are read into RAM with `fs.readFileSync`; a very large single file may hit memory limits.
- **Restore Pass 2 has no rollback:** If a disk write fails mid-restore (such as disk full or permission denied), earlier files remain overwritten.
- **Case-colliding paths:** On Windows/macOS, manifests containing both `a.txt` and `A.txt` can overwrite one another on restore.
- **Commit messages are printed verbatim:** Raw ANSI/control sequences in a message execute in `history`/`status`/`diff` unless output is piped or `NO_COLOR` is set.
- **Empty directories, symbolic links, and POSIX mode bits:** CommitX tracks regular file contents (`path -> hash`); empty directories are not recorded, symbolic links are skipped during scan and rejected during restore to prevent path escape, and executable permission bits are not stored in manifests.
- **Manual browser & TTY checks not simulated in `node --test`:** Visual rendering at 375px/768px in DevTools, reloading with Wi-Fi physically disabled, live interactive TTY `Ctrl+C` signals, and clicking the real browser Back button after logout are supported by the implementation (`@media` breakpoints, zero external URLs + `default-src 'self'` CSP, `SIGINT` handlers, `Cache-Control: no-store` + DOM clearing) and should be verified directly in your own browser and terminal.

---

## AI Usage Disclosure

AI coding assistance (Google Antigravity) was used during development to help structure modules, implement the offline web viewer and scrypt session handling, expand hostile-input test cases, and refine documentation according to the CommitX design specification written by the author (`@vpawar2210`). All design decisions, storage layout, deterministic rules, and test expectations were directed from the project specification, verified locally by running `npm test`, and are fully understood and explainable by the team. **CommitX itself contains no AI models, API keys, or external services.**
