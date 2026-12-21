/**
 * Deterministic seeded generators for CommitX property-based tests.
 * Zero external dependencies. Uses mulberry32 PRNG for full reproducibility.
 */

export function createRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randInt(rng, min, maxInclusive) {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

export function pick(rng, items) {
  return items[randInt(rng, 0, items.length - 1)];
}

/**
 * Generates deterministic random byte buffers (0..maxLen bytes, full 0x00..0xFF).
 */
export function genBytes(rng, maxLen = 512) {
  const roll = rng();
  const len = roll < 0.12 ? 0 : randInt(rng, 1, maxLen);
  const buf = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    buf[i] = Math.floor(rng() * 256);
  }
  return buf;
}

const SAFE_DIRS = ['src', 'lib', 'app', 'pkg', 'core', 'util', 'data', 'docs', 'cfg', 'sub'];
const SAFE_STEMS = ['alpha', 'beta', 'gamma', 'delta', 'item', 'mod', 'note', 'file', 'spec', 'rec'];
const SAFE_EXTS = ['.js', '.txt', '.json', '.md', '.bin', '.css'];

/**
 * Generates a valid, cross-platform safe POSIX relative path.
 * Avoids case-colliding pairs, symlinks, NFD/NFC variants, and Windows reserved device names.
 */
export function genSafePath(rng, maxDepth = 3) {
  const depth = randInt(rng, 0, maxDepth);
  const parts = [];
  for (let i = 0; i < depth; i += 1) {
    parts.push(`${pick(rng, SAFE_DIRS)}${randInt(rng, 0, 9)}`);
  }
  parts.push(`${pick(rng, SAFE_STEMS)}_${randInt(rng, 0, 99)}${pick(rng, SAFE_EXTS)}`);
  return parts.join('/');
}

/**
 * Generates a collision-free Map<string, Buffer> file tree.
 * Guarantees no file/directory prefix conflicts and no case-colliding paths.
 */
export function genFileTree(rng, opts = {}) {
  const minFiles = opts.minFiles ?? 1;
  const maxFiles = opts.maxFiles ?? 8;
  const maxBytes = opts.maxBytes ?? 512;
  const maxDepth = opts.maxDepth ?? 3;

  const targetCount = randInt(rng, minFiles, maxFiles);
  const tree = new Map();
  const usedFilesLower = new Set();
  const usedDirsLower = new Set();

  let attempts = 0;
  while (tree.size < targetCount && attempts < targetCount * 10 + 10) {
    attempts += 1;
    const rel = genSafePath(rng, maxDepth);
    const lower = rel.toLowerCase();
    const parts = rel.split('/');

    if (usedFilesLower.has(lower) || usedDirsLower.has(lower)) {
      continue;
    }

    let conflict = false;
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      if (usedFilesLower.has(prefix.toLowerCase())) {
        conflict = true;
        break;
      }
    }
    if (conflict) {
      continue;
    }

    prefix = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      usedDirsLower.add(prefix.toLowerCase());
    }
    usedFilesLower.add(lower);
    tree.set(rel, genBytes(rng, maxBytes));
  }

  return tree;
}

/**
 * Generates a deterministic sequence of workspace mutation operations.
 */
export function genOpSequence(rng, len = 4) {
  const ops = [];
  const kinds = ['add', 'modify', 'remove', 'noop'];
  for (let i = 0; i < len; i += 1) {
    ops.push({
      kind: pick(rng, kinds),
      pathHint: genSafePath(rng, 2),
      payload: genBytes(rng, 256),
    });
  }
  return ops;
}

/**
 * Applies a generated operation sequence to a cloned Map<string, Buffer> safely.
 */
export function applyOpSequence(baseTree, ops, rng) {
  const next = new Map();
  for (const [k, v] of baseTree.entries()) {
    next.set(k, Buffer.from(v));
  }

  const hasConflict = (candidate) => {
    const lower = candidate.toLowerCase();
    const parts = candidate.split('/');
    for (const existing of next.keys()) {
      const exLower = existing.toLowerCase();
      if (exLower === lower) return true;
      if (exLower.startsWith(`${lower}/`) || lower.startsWith(`${exLower}/`)) return true;
    }
    let pfx = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      pfx = pfx ? `${pfx}/${parts[i]}` : parts[i];
      for (const existing of next.keys()) {
        if (existing.toLowerCase() === pfx.toLowerCase()) return true;
      }
    }
    return false;
  };

  for (const op of ops) {
    const keys = [...next.keys()];
    if (op.kind === 'add') {
      if (!hasConflict(op.pathHint)) {
        next.set(op.pathHint, Buffer.from(op.payload));
      }
    } else if (op.kind === 'modify' && keys.length > 0) {
      const target = pick(rng, keys);
      const prev = next.get(target);
      const mutated = Buffer.concat([prev, Buffer.from([randInt(rng, 0, 255)])]);
      next.set(target, mutated);
    } else if (op.kind === 'remove' && keys.length > 1) {
      const target = pick(rng, keys);
      next.delete(target);
    }
  }

  return next;
}

/**
 * Generates hostile paths that CommitX explicitly claims to reject:
 *   - parent traversal (..), dot segments (.), empty segments (//)
 *   - POSIX absolute paths (/...) and Windows rooted/UNC paths (\...)
 *   - Windows drive-letter paths (C:\..., C:/..., d:foo)
 *   - null bytes (\0)
 *   - trailing separators (/ or \)
 *   - empty string
 *
 * Intentionally excludes case-collision pairs, NFD/NFC variants, and symlinks
 * per README Honest Limits and Overrides B & C.
 */
export function genHostilePath(rng) {
  const name = `${pick(rng, SAFE_STEMS)}${randInt(rng, 0, 50)}.txt`;
  const dir = pick(rng, SAFE_DIRS);
  const drive = pick(rng, ['C', 'D', 'E', 'z', 'c']);
  const kind = randInt(rng, 0, 11);

  switch (kind) {
    case 0:
      return `../${name}`;
    case 1:
      return `${dir}/../../${name}`;
    case 2:
      return `..`;
    case 3:
      return `/${dir}/${name}`;
    case 4:
      return `\\${dir}\\${name}`;
    case 5:
      return `\\\\server\\share\\${name}`;
    case 6:
      return `${drive}:\\${dir}\\${name}`;
    case 7:
      return `${drive}:/${dir}/${name}`;
    case 8:
      return `${drive}:${name}`;
    case 9:
      return `${dir}/${name}\0.bak`;
    case 10:
      return `${dir}/${name}/`;
    default:
      return pick(rng, ['', '.', `./${name}`, `${dir}//${name}`, `${dir}/./${name}`, `${dir}\\..\\${name}`, '\0']);
  }
}

/**
 * Shuffles an array deterministically using Fisher-Yates and the given RNG.
 */
export function shuffle(rng, arr) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randInt(rng, 0, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
