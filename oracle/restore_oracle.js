/**
 * Independent Restore Oracle — intentionally naive, zero production imports.
 * Copies verified objects from a content-addressed `objects/<ab>/<rest>` store
 * into a fresh empty directory (refuses to overwrite an existing non-empty directory).
 */

import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from './hash_oracle.js';

function compareByteOrder(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Restores a `path -> sha256` files map from `objectsDir` into a fresh `targetDir`.
 * @param {Record<string, string>} filesMap
 * @param {string} objectsDir
 * @param {string} targetDir
 * @returns {Promise<string[]>} Sorted list of written relative POSIX paths
 */
export async function restoreOracle(filesMap, objectsDir, targetDir) {
  const resolvedTarget = path.resolve(targetDir);
  if (fs.existsSync(resolvedTarget)) {
    const existing = fs.readdirSync(resolvedTarget);
    if (existing.length > 0) {
      throw new Error(`restoreOracle refuses to overwrite non-empty directory: ${resolvedTarget}`);
    }
  } else {
    fs.mkdirSync(resolvedTarget, { recursive: true });
  }

  const relPaths = Object.keys(filesMap).sort(compareByteOrder);
  const written = [];

  for (const relPath of relPaths) {
    const expectedHash = filesMap[relPath];
    if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash)) {
      throw new Error(`Invalid hash in manifest for "${relPath}": ${String(expectedHash)}`);
    }

    const objPath = path.join(path.resolve(objectsDir), expectedHash.slice(0, 2), expectedHash.slice(2));
    if (!fs.existsSync(objPath)) {
      throw new Error(`Missing object ${expectedHash} for "${relPath}"`);
    }

    const actualHash = await sha256File(objPath);
    if (actualHash !== expectedHash) {
      throw new Error(`Oracle hash mismatch for "${relPath}": expected ${expectedHash}, got ${actualHash}`);
    }

    const segments = relPath.split('/');
    const destPath = path.resolve(resolvedTarget, ...segments);
    const rootWithSep = resolvedTarget.endsWith(path.sep) ? resolvedTarget : resolvedTarget + path.sep;
    if (!destPath.startsWith(rootWithSep)) {
      throw new Error(`Unsafe restore path escapes target directory: ${relPath}`);
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(objPath, destPath);
    written.push(relPath);
  }

  return written;
}
