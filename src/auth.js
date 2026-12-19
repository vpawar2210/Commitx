/**
 * CommitX Local Web UI Authentication
 *
 * Uses Node.js built-in `node:crypto` only:
 *  - Password hashing: crypto.scryptSync with per-user 16-byte random salt
 *  - Verification: crypto.timingSafeEqual (constant-time comparison)
 *  - Sessions: random 32-byte server-side tokens delivered via
 *    `HttpOnly; SameSite=Strict` cookies.
 *
 * Honest security boundary: this protects access to the local web UI only.
 * Stored snapshots and project files on disk are NOT encrypted.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CommitXError } from './engine.js';
import { atomicWriteFile, getCommitxHome } from './storage.js';

export const SESSION_COOKIE_NAME = 'commitx_session';
const DEFAULT_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const SCRYPT_KEYLEN = 64;
const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;

export function getDefaultAuthPath(env = process.env) {
  return path.join(getCommitxHome(env), 'web-auth.json');
}

export function validateUsername(rawUsername) {
  if (typeof rawUsername !== 'string') {
    throw new CommitXError(
      'INVALID_INPUT',
      'Username must be 2 to 32 characters (letters, digits, ".", "_", or "-").'
    );
  }
  const trimmed = rawUsername.trim();
  if (!USERNAME_RE.test(trimmed)) {
    throw new CommitXError(
      'INVALID_INPUT',
      'Username must be 2 to 32 characters using only letters, digits, ".", "_", or "-".'
    );
  }
  return trimmed;
}

export function validatePassword(rawPassword) {
  if (typeof rawPassword !== 'string' || rawPassword.length < 6) {
    throw new CommitXError('INVALID_INPUT', 'Password must be at least 6 characters long.');
  }
  if (rawPassword.length > 256) {
    throw new CommitXError('INVALID_INPUT', 'Password must not exceed 256 characters.');
  }
  return rawPassword;
}

/**
 * Hashes a password with crypto.scryptSync and a random 16-byte salt.
 */
export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  validatePassword(password);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return {
    algorithm: 'scrypt',
    keylen: SCRYPT_KEYLEN,
    salt,
    hash: derived,
  };
}

/**
 * Verifies a password against a stored scrypt hash using constant-time comparison.
 */
export function verifyPassword(password, record) {
  if (
    typeof password !== 'string' ||
    !record ||
    typeof record.salt !== 'string' ||
    typeof record.hash !== 'string' ||
    record.salt.length === 0 ||
    record.hash.length === 0
  ) {
    return false;
  }

  try {
    const storedBuf = Buffer.from(record.hash, 'hex');
    const derivedBuf = crypto.scryptSync(password, record.salt, storedBuf.length || SCRYPT_KEYLEN);
    if (derivedBuf.length !== storedBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(derivedBuf, storedBuf);
  } catch {
    return false;
  }
}

export function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string' || cookieHeader.trim().length === 0) {
    return cookies;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key.length > 0) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function buildSessionCookie(token, maxAgeSeconds = DEFAULT_TTL_SECONDS) {
  const safeToken = token ? encodeURIComponent(token) : '';
  return `${SESSION_COOKIE_NAME}=${safeToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

export class AuthStore {
  constructor(options = {}) {
    this.authFilePath = path.resolve(options.authFilePath ?? getDefaultAuthPath());
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    this.maxFailedAttempts = options.maxFailedAttempts ?? 5;
    this.lockoutMs = options.lockoutMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    this._sessions = new Map();
    this._failedAttempts = 0;
    this._lockedUntil = 0;
  }

  _readRecord() {
    if (!fs.existsSync(this.authFilePath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.authFilePath, 'utf8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.username === 'string' &&
        typeof parsed.salt === 'string' &&
        typeof parsed.hash === 'string'
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  isConfigured() {
    return this._readRecord() !== null;
  }

  /**
   * One-time initial account creation during setup.
   * Refuses if credentials already exist so existing login cannot be overwritten.
   */
  setup(rawUsername, rawPassword) {
    if (this.isConfigured()) {
      throw new CommitXError(
        'AUTH_ALREADY_CONFIGURED',
        'Web login credentials are already configured.'
      );
    }

    const username = validateUsername(rawUsername);
    const password = validatePassword(rawPassword);
    const hashed = hashPassword(password);

    const record = {
      version: 1,
      username,
      algorithm: hashed.algorithm,
      keylen: hashed.keylen,
      salt: hashed.salt,
      hash: hashed.hash,
      createdAt: new Date(this.now()).toISOString(),
    };

    atomicWriteFile(this.authFilePath, JSON.stringify(record, null, 2) + '\n');
    try {
      fs.chmodSync(this.authFilePath, 0o600);
    } catch {
      // chmod may be a no-op on Windows file systems
    }

    return this.createSession(username);
  }

  createSession(username) {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = this.now() + this.ttlSeconds * 1000;
    this._sessions.set(token, { username, expiresAt });
    return {
      token,
      username,
      expiresAt,
      cookieHeader: buildSessionCookie(token, this.ttlSeconds),
    };
  }

  login(rawUsername, rawPassword) {
    const nowMs = this.now();
    if (this._lockedUntil > nowMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((this._lockedUntil - nowMs) / 1000));
      throw new CommitXError(
        'AUTH_LOCKED',
        `Too many failed login attempts. Try again in ${retryAfterSeconds} seconds.`,
        { retryAfterSeconds }
      );
    }
    if (this._lockedUntil !== 0 && nowMs >= this._lockedUntil) {
      this._failedAttempts = 0;
      this._lockedUntil = 0;
    }

    const record = this._readRecord();
    if (!record) {
      throw new CommitXError(
        'AUTH_NOT_CONFIGURED',
        'Web login is not set up yet. Create a username and password first.'
      );
    }

    const candidateUser = typeof rawUsername === 'string' ? rawUsername.trim() : '';
    const candidatePass = typeof rawPassword === 'string' ? rawPassword : '';

    // Always run scrypt verification to reduce timing differences
    const passwordOk = verifyPassword(candidatePass, record);
    const userOk =
      candidateUser.length === record.username.length &&
      crypto.timingSafeEqual(
        Buffer.from(candidateUser, 'utf8'),
        Buffer.from(record.username, 'utf8')
      );

    if (!passwordOk || !userOk) {
      this._failedAttempts += 1;
      if (this._failedAttempts >= this.maxFailedAttempts) {
        this._lockedUntil = nowMs + this.lockoutMs;
      }
      throw new CommitXError('UNAUTHORIZED', 'Invalid username or password.');
    }

    this._failedAttempts = 0;
    this._lockedUntil = 0;
    return this.createSession(record.username);
  }

  getSessionFromRequest(req) {
    const cookies = parseCookies(req?.headers?.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token) {
      return null;
    }
    return this.validateSession(token);
  }

  validateSession(token) {
    if (typeof token !== 'string' || token.length === 0) {
      return null;
    }
    const session = this._sessions.get(token);
    if (!session) {
      return null;
    }
    if (this.now() >= session.expiresAt) {
      this._sessions.delete(token);
      return null;
    }
    return { token, username: session.username, expiresAt: session.expiresAt };
  }

  logout(token) {
    if (typeof token === 'string' && token.length > 0) {
      this._sessions.delete(token);
    }
    return {
      cookieHeader: buildSessionCookie('', 0),
    };
  }
}
