/**
 * Independent Diff Oracle — intentionally naive set-operation diff.
 * Zero production imports. No performance optimizations.
 */

function compareByteOrder(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Computes naive set-level diff between two `path -> hash` maps.
 * @param {Record<string, string>} baseFiles
 * @param {Record<string, string>} targetFiles
 * @returns {{ added: string[], removed: string[], changed: string[] }}
 */
export function diffOracle(baseFiles = {}, targetFiles = {}) {
  const baseSet = new Set(Object.keys(baseFiles));
  const targetSet = new Set(Object.keys(targetFiles));

  const added = [];
  const removed = [];
  const changed = [];

  for (const p of targetSet) {
    if (!baseSet.has(p)) {
      added.push(p);
    }
  }

  for (const p of baseSet) {
    if (!targetSet.has(p)) {
      removed.push(p);
    }
  }

  for (const p of baseSet) {
    if (targetSet.has(p) && baseFiles[p] !== targetFiles[p]) {
      changed.push(p);
    }
  }

  added.sort(compareByteOrder);
  removed.sort(compareByteOrder);
  changed.sort(compareByteOrder);

  return { added, removed, changed };
}
