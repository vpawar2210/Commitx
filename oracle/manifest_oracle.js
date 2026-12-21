/**
 * Independent Manifest Oracle — intentionally naive, zero production imports.
 * Canonicalizes nested objects with keys sorted lexicographically by UTF-8 byte order
 * at every level, and builds canonical files maps (`path -> sha256`) from scan entries.
 *
 * Note: README.md does not specify top-level serialized JSON key order for manifests,
 * so oracle comparisons verify the canonical `files` map rather than top-level key order.
 */

function compareByteOrder(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Recursively rebuilds plain objects with keys sorted lexicographically at every level.
 * @param {unknown} value
 * @returns {unknown}
 */
export function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item));
  }
  if (value !== null && typeof value === 'object') {
    const sorted = Object.create(null);
    const keys = Object.keys(value).sort(compareByteOrder);
    for (const key of keys) {
      sorted[key] = sortKeysDeep(value[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a canonical JSON string with keys sorted lexicographically at every level.
 * @param {object} obj
 * @returns {string}
 */
export function canonicalJsonOracle(obj) {
  return JSON.stringify(sortKeysDeep(obj));
}

/**
 * Builds a lexicographically sorted `path -> sha256` files map from `scanOracle` entries.
 * @param {Array<{ path: string, type: string, sha256: string|null }>} scanEntries
 * @returns {Record<string, string>}
 */
export function buildFilesMapOracle(scanEntries) {
  const regular = scanEntries
    .filter((entry) => entry.type === 'file')
    .slice()
    .sort((a, b) => compareByteOrder(a.path, b.path));

  const filesMap = Object.create(null);
  for (const entry of regular) {
    filesMap[entry.path] = entry.sha256;
  }
  return filesMap;
}

/**
 * Returns the canonical JSON string for a `path -> sha256` files map.
 * @param {Record<string, string>} filesMap
 * @returns {string}
 */
export function canonicalFilesJsonOracle(filesMap) {
  return canonicalJsonOracle(filesMap);
}
