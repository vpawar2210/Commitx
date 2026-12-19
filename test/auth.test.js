import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CommitXError } from '../src/engine.js';
import {
  AuthStore,
  SESSION_COOKIE_NAME,
  hashPassword,
  verifyPassword,
  parseCookies,
} from '../src/auth.js';

const tempDirs = [];

function makeTempDir(prefix = 'commitx-auth-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Web Auth (scryptSync hashing & HttpOnly SameSite=Strict sessions)', () => {
  it('hashes passwords with scryptSync and unique random salts and verifies accurately', () => {
    const h1 = hashPassword('correct-horse-battery');
    const h2 = hashPassword('correct-horse-battery');

    assert.equal(h1.algorithm, 'scrypt');
    assert.notEqual(h1.salt, h2.salt);
    assert.notEqual(h1.hash, h2.hash);
    assert.equal(h1.hash.includes('correct-horse-battery'), false);

    assert.equal(verifyPassword('correct-horse-battery', h1), true);
    assert.equal(verifyPassword('wrong-password', h1), false);
    assert.equal(verifyPassword('', h1), false);
  });

  it('sets up an account once, blocks duplicate setup, and issues HttpOnly SameSite=Strict cookie', () => {
    const dir = makeTempDir();
    const authPath = path.join(dir, 'web-auth.json');
    const store = new AuthStore({ authFilePath: authPath });

    assert.equal(store.isConfigured(), false);

    // Rejects weak password and hostile username
    assert.throws(
      () => store.setup('a', 'secret123'),
      (err) => err instanceof CommitXError && err.code === 'INVALID_INPUT'
    );
    assert.throws(
      () => store.setup('../admin', 'secret123'),
      (err) => err instanceof CommitXError && err.code === 'INVALID_INPUT'
    );
    assert.throws(
      () => store.setup('alice', 'short'),
      (err) => err instanceof CommitXError && err.code === 'INVALID_INPUT'
    );

    const created = store.setup('alice', 's3cure-pass');
    assert.equal(store.isConfigured(), true);
    assert.equal(created.username, 'alice');
    assert.match(created.cookieHeader, new RegExp(`^${SESSION_COOKIE_NAME}=`));
    assert.match(created.cookieHeader, /HttpOnly/);
    assert.match(created.cookieHeader, /SameSite=Strict/);

    // Stored JSON never contains plaintext password
    const savedRaw = fs.readFileSync(authPath, 'utf8');
    assert.equal(savedRaw.includes('s3cure-pass'), false);

    // Second setup attempt is refused
    assert.throws(
      () => store.setup('bob', 'another-pass'),
      (err) => err instanceof CommitXError && err.code === 'AUTH_ALREADY_CONFIGURED'
    );
  });

  it('logs in, rejects wrong credentials, expires sessions, and clears cookie on logout', () => {
    const dir = makeTempDir();
    let clock = 1_000_000;
    const store = new AuthStore({
      authFilePath: path.join(dir, 'web-auth.json'),
      ttlSeconds: 60,
      now: () => clock,
    });

    store.setup('dev_user', 'my-strong-pw');

    assert.throws(
      () => store.login('dev_user', 'wrong-pw'),
      (err) => err instanceof CommitXError && err.code === 'UNAUTHORIZED'
    );
    assert.throws(
      () => store.login('other_user', 'my-strong-pw'),
      (err) => err instanceof CommitXError && err.code === 'UNAUTHORIZED'
    );

    const session = store.login('dev_user', 'my-strong-pw');
    assert.ok(store.validateSession(session.token));
    assert.equal(store.validateSession(session.token).username, 'dev_user');

    // Cookie parsing extracts session token cleanly
    const parsed = parseCookies(`foo=bar; ${SESSION_COOKIE_NAME}=${session.token}; theme=dark`);
    assert.equal(parsed[SESSION_COOKIE_NAME], session.token);

    // Logout revokes session and clears cookie
    const loggedOut = store.logout(session.token);
    assert.match(loggedOut.cookieHeader, /Max-Age=0/);
    assert.match(loggedOut.cookieHeader, /HttpOnly/);
    assert.match(loggedOut.cookieHeader, /SameSite=Strict/);
    assert.equal(store.validateSession(session.token), null);

    // Session expiration after TTL
    const s2 = store.login('dev_user', 'my-strong-pw');
    assert.ok(store.validateSession(s2.token));
    clock += 61_000;
    assert.equal(store.validateSession(s2.token), null);
  });

  it('locks login after repeated wrong passwords and unlocks after lockout window', () => {
    const dir = makeTempDir();
    let clock = 5_000_000;
    const store = new AuthStore({
      authFilePath: path.join(dir, 'web-auth.json'),
      maxFailedAttempts: 5,
      lockoutMs: 60_000,
      now: () => clock,
    });

    store.setup('alice', 'correct-pass');

    for (let i = 0; i < 5; i += 1) {
      assert.throws(
        () => store.login('alice', 'wrong-pass'),
        (err) => err instanceof CommitXError && err.code === 'UNAUTHORIZED'
      );
    }

    // Attempts 6..10 are locked out immediately (even with the right password during lockout)
    for (let i = 0; i < 5; i += 1) {
      assert.throws(
        () => store.login('alice', 'correct-pass'),
        (err) => err instanceof CommitXError && err.code === 'AUTH_LOCKED'
      );
    }

    // After lockout window expires, valid login succeeds again
    clock += 61_000;
    const session = store.login('alice', 'correct-pass');
    assert.equal(session.username, 'alice');
  });
});
