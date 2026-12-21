/**
 * Independent Directory Scan Oracle — intentionally naive, zero production imports.
 * Walks a directory recursively, records symlinks explicitly (never skips silently),
 * hashes every regular file via streaming sha256File, and sorts strictly by UTF-8 path byte order.
 */

import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from './hash_oracle.js';

function compareByteOrder(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Recursively walks `rootDir`.
 * @param {string} rootDir
 * @param {{ ignoreNames?: Iterable<string> }} [options]
 * @returns {Promise<Array<{ path: string, type: 'file'|'symlink', size: number, sha256: string|null, target?: string }>>}
 */
export async function scanOracle(rootDir, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const ignoreSet = new Set(options.ignoreNames ?? []);
  const entries = [];

  async function walk(currentDir, relPrefix) {
    const names = fs.readdirSync(currentDir);
    names.sort(compareByteOrder);

    for (const name of names) {
      if (ignoreSet.has(name)) {
        continue;
      }
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const fullPath = path.join(currentDir, name);
      const stat = fs.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        // Explicitly record symlinks; never skip silently
        entries.push({
          path: relPosix,
          type: 'symlink',
          size: 0,
          sha256: null,
          target: fs.readlinkSync(fullPath),
        });
      } else if (stat.isDirectory()) {
        await walk(fullPath, relPosix);
      } else if (stat.isFile()) {
        const digest = await sha256File(fullPath);
        entries.push({
          path: relPosix,
          type: 'file',
          size: stat.size,
          sha256: digest,
        });
      }
    }
  }

  await walk(resolvedRoot, '');
  entries.sort((a, b) => compareByteOrder(a.path, b.path));
  return entries;
}
