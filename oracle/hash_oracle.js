/**
 * Independent Hash Oracle — intentionally naive, zero production imports.
 * Uses only node:fs and node:crypto.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * Computes the SHA-256 hex digest of a file using a stream (independent of readFileSync).
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Computes the SHA-256 hex digest of a Buffer or Uint8Array directly with node:crypto.
 * @param {Buffer|Uint8Array} bytes
 * @returns {string}
 */
export function sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
