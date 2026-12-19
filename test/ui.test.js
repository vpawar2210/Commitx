import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ANSI, createUI, shouldUseColor, stripAnsi } from '../src/ui.js';

describe('Terminal UI & Cyberpunk Formatting', () => {
  it('enables colour only when TTY is true and NO_COLOR is absent', () => {
    assert.equal(shouldUseColor({ isTTY: true, env: {} }), true);
    assert.equal(shouldUseColor({ isTTY: false, env: {} }), false);
    assert.equal(shouldUseColor({ isTTY: true, env: { NO_COLOR: '1' } }), false);
    assert.equal(shouldUseColor({ isTTY: true, env: { NO_COLOR: '' } }), false);
    assert.equal(shouldUseColor({ isTTY: true, env: { TERM: 'dumb' } }), false);
  });

  it('strips all ANSI codes when colour is disabled (NO_COLOR or piped)', () => {
    const plain = createUI({ isTTY: false, env: {} });
    const noColor = createUI({ isTTY: true, env: { NO_COLOR: '1' } });

    const sample = [
      plain.banner({ projectDir: '/proj', storageLabel: 'local (ready)' }),
      plain.section(1, 'push'),
      ...plain.diffLines({ added: ['style.css'], modified: ['app.js'], removed: ['old.txt'] }),
      plain.verifiedSummary(3, '9f2c41a0123456789'),
      plain.warn('already exists'),
      plain.error('missing store', 'STORAGE_MISSING'),
    ].join('\n');

    assert.equal(sample.includes('\x1b['), false);
    assert.equal(noColor.banner().includes('\x1b['), false);
    assert.match(sample, /COMMITX \/\/ version vault/);
    assert.match(sample, /01 \/\/ PUSH/);
    assert.match(sample, /\+ style\.css\s+added/);
    assert.match(sample, /~ app\.js\s+modified/);
    assert.match(sample, /- old\.txt\s+removed/);
    assert.match(sample, /verified 3 files\s+snapshot 9f2c41a/);
  });

  it('emits cyan accent and green/yellow/red status colours when TTY colour is active', () => {
    const ui = createUI({ isTTY: true, env: {} });

    const banner = ui.banner();
    assert.equal(banner.includes(ANSI.boldCyan), true);
    assert.equal(stripAnsi(banner), '  COMMITX // version vault');

    const lines = ui.diffLines({
      added: ['a.js'],
      modified: ['b.js'],
      removed: ['c.js'],
    });
    assert.equal(lines[0].includes(ANSI.green), true);
    assert.equal(lines[1].includes(ANSI.yellow), true);
    assert.equal(lines[2].includes(ANSI.red), true);
  });

  it('formats empty and non-empty history cleanly', () => {
    const ui = createUI({ color: false });

    assert.match(ui.historyTable([]), /History is empty/i);

    const out = ui.historyTable([
      {
        id: '9f2c41a01234567890abcdef1234567890abcdef1234567890abcdef12345678',
        timestamp: '2026-12-19T18:00:00.000Z',
        message: '[auto] 1 file: app.js (added)',
        files: { 'app.js': '0'.repeat(64) },
      },
    ]);
    assert.match(out, /9f2c41a/);
    assert.match(out, /2026-12-19 18:00:00Z/);
    assert.match(out, /\[auto\] 1 file: app\.js \(added\)/);
  });
});
