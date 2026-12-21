import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  commit_idempotence,
  restore_roundtrip,
  push_hash_consistency,
  corruption_detected,
  determinism,
  path_safety,
  diff_path_set_symmetry,
} from '../support/property_invariants.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEEDS_DATA = JSON.parse(
  fs.readFileSync(path.join(ROOT_DIR, 'support', 'property_seeds.json'), 'utf8')
);

function resolveSeeds() {
  const cliArg = process.argv.find((a) => a.startsWith('--seeds='));
  const raw = cliArg ? cliArg.slice('--seeds='.length) : process.env.COMMITX_PROPERTY_SEEDS;
  if (raw) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) {
      if (n <= SEEDS_DATA.seeds.length) {
        return SEEDS_DATA.seeds.slice(0, n);
      }
      const extra = [...SEEDS_DATA.seeds];
      let next = extra[extra.length - 1] + 1;
      while (extra.length < n) {
        extra.push(next);
        next += 1;
      }
      return extra;
    }
  }
  return SEEDS_DATA.seeds;
}

const SEEDS = resolveSeeds();

describe('Property-Based Invariants (200 pinned seeds)', () => {
  it('property invariant commit_idempotence holds across 200 pinned seeds', () => {
    for (let i = 0; i < SEEDS.length; i += 1) {
      commit_idempotence(SEEDS[i], i);
    }
  });

  it('property invariant restore_roundtrip holds across 200 pinned seeds', () => {
    for (let i = 0; i < SEEDS.length; i += 1) {
      restore_roundtrip(SEEDS[i], i);
    }
  });

  it('property invariant push_hash_consistency holds across 200 pinned seeds', () => {
    for (let i = 0; i < SEEDS.length; i += 1) {
      push_hash_consistency(SEEDS[i], i);
    }
  });

  it('property invariant corruption_detected and untouched target workspace holds across 200 pinned seeds', () => {
    for (let i = 0; i < SEEDS.length; i += 1) {
      corruption_detected(SEEDS[i], i);
    }
  });

  it('property invariant determinism with injected clock holds across 200 pinned seeds', () => {
    for (let i = 0; i < SEEDS.length; i += 1) {
      determinism(SEEDS[i], i);
    }
  });

  it('property invariant path_safety rejects hostile paths across 200 pinned seeds', () => {
    for (let i = 0; i < SEEDS.length; i += 1) {
      path_safety(SEEDS[i], i);
    }
  });

  it('property invariant diff_path_set_symmetry holds across 200 pinned seeds', () => {
    for (let i = 0; i < SEEDS.length; i += 1) {
      diff_path_set_symmetry(SEEDS[i], i);
    }
  });
});
