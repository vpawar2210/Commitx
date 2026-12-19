/**
 * CommitX Web Vault Client (zero dependencies, runs 100% offline).
 * Drives the local CommitXEngine HTTP API exposed by src/web.js.
 */

const state = {
  vault: null,
  selectedSnapshotId: null,
  selectedDetail: null,
  initStorageType: 'local',
  activeTab: 'manifest',
  logCounter: 0,
};

const el = {
  projectDir: document.getElementById('projectDir'),
  storageBadge: document.getElementById('storageBadge'),
  refreshBtn: document.getElementById('refreshBtn'),
  bannerAlert: document.getElementById('bannerAlert'),
  initPanel: document.getElementById('initPanel'),
  initPathLabel: document.getElementById('initPathLabel'),
  initStorePath: document.getElementById('initStorePath'),
  initSubmitBtn: document.getElementById('initSubmitBtn'),
  dashboard: document.getElementById('dashboard'),
  storePathPill: document.getElementById('storePathPill'),
  statTracked: document.getElementById('statTracked'),
  statAdded: document.getElementById('statAdded'),
  statModified: document.getElementById('statModified'),
  statRemoved: document.getElementById('statRemoved'),
  workspaceDiff: document.getElementById('workspaceDiff'),
  autoMsgPreview: document.getElementById('autoMsgPreview'),
  pushMessageInput: document.getElementById('pushMessageInput'),
  pushBtn: document.getElementById('pushBtn'),
  runnerBox: document.getElementById('runnerBox'),
  historyCount: document.getElementById('historyCount'),
  historyList: document.getElementById('historyList'),
  selectedShortId: document.getElementById('selectedShortId'),
  inspectorEmpty: document.getElementById('inspectorEmpty'),
  inspectorBody: document.getElementById('inspectorBody'),
  inspId: document.getElementById('inspId'),
  inspParent: document.getElementById('inspParent'),
  inspTime: document.getElementById('inspTime'),
  inspMessage: document.getElementById('inspMessage'),
  verifyBtn: document.getElementById('verifyBtn'),
  restoreBtn: document.getElementById('restoreBtn'),
  restoreConfirmBar: document.getElementById('restoreConfirmBar'),
  confirmRestoreYes: document.getElementById('confirmRestoreYes'),
  confirmRestoreNo: document.getElementById('confirmRestoreNo'),
  verifyBanner: document.getElementById('verifyBanner'),
  tabManifest: document.getElementById('tabManifest'),
  tabDiff: document.getElementById('tabDiff'),
  eventLog: document.getElementById('eventLog'),
  clearLogBtn: document.getElementById('clearLogBtn'),
};

function formatTime(iso) {
  if (!iso) return '--';
  return String(iso).replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

function logEvent(kind, tag, message) {
  state.logCounter += 1;
  const num = String(state.logCounter).padStart(2, '0');
  const now = new Date().toTimeString().slice(0, 8);

  const row = document.createElement('div');
  row.className = 'log-line';

  const timeSpan = document.createElement('span');
  timeSpan.className = 'log-time';
  timeSpan.textContent = `[${now}] ${num} //`;

  const msgSpan = document.createElement('span');
  msgSpan.className = `log-${kind}`;
  msgSpan.textContent = `${tag}: ${message}`;

  row.append(timeSpan, msgSpan);
  el.eventLog.prepend(row);
}

function showAlert(kind, text) {
  if (!text) {
    el.bannerAlert.className = 'alert hidden';
    el.bannerAlert.textContent = '';
    return;
  }
  el.bannerAlert.className = `alert alert-${kind}`;
  el.bannerAlert.textContent = text;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.code = data.code || 'API_ERROR';
    throw err;
  }
  return data;
}

function renderDiffRows(container, diff, emptyMessage) {
  container.replaceChildren();
  const added = diff?.added ?? [];
  const modified = diff?.modified ?? [];
  const removed = diff?.removed ?? [];

  if (added.length === 0 && modified.length === 0 && removed.length === 0) {
    const note = document.createElement('div');
    note.className = 'empty-note';
    note.textContent = emptyMessage;
    container.append(note);
    return;
  }

  const groups = [
    { items: added, cls: 'diff-add', sym: '+', label: 'added' },
    { items: modified, cls: 'diff-mod', sym: '~', label: 'modified' },
    { items: removed, cls: 'diff-rem', sym: '-', label: 'removed' },
  ];

  for (const group of groups) {
    for (const filePath of group.items) {
      const row = document.createElement('div');
      row.className = `diff-row ${group.cls}`;

      const left = document.createElement('div');
      left.className = 'diff-left';

      const sym = document.createElement('span');
      sym.className = 'diff-sym';
      sym.textContent = group.sym;

      const name = document.createElement('span');
      name.className = 'diff-path';
      name.textContent = filePath;
      name.title = filePath;

      const tag = document.createElement('span');
      tag.className = 'diff-tag';
      tag.textContent = group.label;

      left.append(sym, name);
      row.append(left, tag);
      container.append(row);
    }
  }
}

function renderRunner(projectRun) {
  el.runnerBox.replaceChildren();

  if (!projectRun) {
    const line = document.createElement('div');
    line.className = 'muted';
    line.textContent =
      'No known project type detected (checked: 1. package.json start script, 2. index.html, 3. main.py).';
    el.runnerBox.append(line);
    return;
  }

  const ruleLine = document.createElement('div');
  ruleLine.innerHTML = `<span class="muted">MATCHED RULE:</span> `;
  const ruleVal = document.createElement('span');
  ruleVal.textContent = projectRun.rule;
  ruleLine.append(ruleVal);

  const cmdLine = document.createElement('div');
  cmdLine.className = 'runner-cmd';
  cmdLine.textContent = `$ ${projectRun.displayCommand}`;

  const argsLine = document.createElement('div');
  argsLine.className = 'muted break-all';
  argsLine.textContent = `spawn: ${projectRun.command} ${JSON.stringify(projectRun.args)} (shell: false)`;

  const safetyLine = document.createElement('div');
  safetyLine.className = 'muted';
  safetyLine.textContent =
    'Safety rule: CommitX never auto-runs code without explicit Enter confirmation in the terminal ("commitx run").';

  el.runnerBox.append(ruleLine, cmdLine, argsLine, safetyLine);
}

function renderVault(vault) {
  state.vault = vault;
  el.projectDir.textContent = vault.projectDir;
  renderRunner(vault.projectRun);

  if (!vault.initialized) {
    el.storageBadge.className = 'status-pill status-neutral';
    el.storageBadge.textContent = 'NOT INITIALIZED';
    el.initPanel.classList.remove('hidden');
    el.dashboard.classList.add('hidden');
    return;
  }

  el.initPanel.classList.add('hidden');
  el.dashboard.classList.remove('hidden');
  el.storePathPill.textContent = vault.storePath || '--';
  el.storePathPill.title = vault.storePath || '';

  const st = vault.storageState?.state || 'ready';
  const typeTag = String(vault.storageType || 'local').toUpperCase();
  if (st === 'ready') {
    el.storageBadge.className = 'status-pill status-ready';
    el.storageBadge.textContent = `${typeTag} // READY`;
  } else if (st === 'changed-elsewhere') {
    el.storageBadge.className = 'status-pill status-warn';
    el.storageBadge.textContent = `${typeTag} // CHANGED ELSEWHERE`;
    showAlert('warn', `ERR[STORAGE_CHANGED_ELSEWHERE] ${vault.storageState.reason}`);
  } else if (st === 'missing') {
    el.storageBadge.className = 'status-pill status-error';
    el.storageBadge.textContent = `${typeTag} // STORE MISSING`;
    showAlert('error', `ERR[STORAGE_MISSING] ${vault.storageState.reason}`);
  }

  // Workspace stats & diff
  const status = vault.status;
  if (!status) {
    el.statTracked.textContent = '--';
    el.statAdded.textContent = '--';
    el.statModified.textContent = '--';
    el.statRemoved.textContent = '--';
    el.workspaceDiff.replaceChildren();
    const note = document.createElement('div');
    note.className = 'empty-note';
    note.textContent = 'Store folder is unavailable.';
    el.workspaceDiff.append(note);
    el.autoMsgPreview.textContent = 'Unavailable while store is missing.';
    el.pushBtn.disabled = true;
  } else {
    el.statTracked.textContent = String(status.fileCount);
    el.statAdded.textContent = String(status.diff.added.length);
    el.statModified.textContent = String(status.diff.modified.length);
    el.statRemoved.textContent = String(status.diff.removed.length);

    const emptyMsg = status.emptyFolder
      ? 'Project folder is empty (no trackable files).'
      : 'Working folder is clean — no changes since last snapshot.';
    renderDiffRows(el.workspaceDiff, status.diff, emptyMsg);

    el.autoMsgPreview.textContent =
      vault.autoMessagePreview ||
      (status.emptyFolder
        ? 'Nothing to push: project folder is empty.'
        : 'Nothing to push: no changes since last snapshot.');

    el.pushBtn.disabled = st !== 'ready' || !status.hasChanges;
  }

  // History
  const history = vault.history || [];
  el.historyCount.textContent = `${history.length} ${history.length === 1 ? 'SNAPSHOT' : 'SNAPSHOTS'}`;
  el.historyList.replaceChildren();

  if (history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-note';
    empty.textContent = 'History is empty. Save your first verified snapshot with PUSH.';
    el.historyList.append(empty);
    clearInspector();
  } else {
    for (const snap of history) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `history-item${snap.id === state.selectedSnapshotId ? ' selected' : ''}`;
      btn.addEventListener('click', () => selectSnapshot(snap.id));

      const top = document.createElement('div');
      top.className = 'history-top';

      const hash = document.createElement('span');
      hash.className = 'history-hash';
      hash.textContent = snap.shortId;

      const meta = document.createElement('span');
      meta.className = 'history-meta';
      meta.textContent = `${formatTime(snap.timestamp)}  [${snap.fileCount} ${snap.fileCount === 1 ? 'file' : 'files'}]`;

      const msg = document.createElement('div');
      msg.className = 'history-msg';
      msg.textContent = snap.message;
      msg.title = snap.message;

      top.append(hash, meta);
      btn.append(top, msg);
      el.historyList.append(btn);
    }

    // Keep current selection or auto-select latest snapshot
    const stillExists = history.some((s) => s.id === state.selectedSnapshotId);
    if (!stillExists) {
      selectSnapshot(history[0].id);
    } else if (state.selectedSnapshotId) {
      selectSnapshot(state.selectedSnapshotId, { silent: true });
    }
  }
}

function clearInspector() {
  state.selectedSnapshotId = null;
  state.selectedDetail = null;
  el.selectedShortId.textContent = 'NONE SELECTED';
  el.inspectorEmpty.classList.remove('hidden');
  el.inspectorBody.classList.add('hidden');
}

function renderInspector(detail) {
  state.selectedDetail = detail;
  const snap = detail.snapshot;
  el.selectedShortId.textContent = snap.id.slice(0, 7);
  el.selectedShortId.className = 'badge badge-cyan';
  el.inspectorEmpty.classList.add('hidden');
  el.inspectorBody.classList.remove('hidden');
  el.restoreConfirmBar.classList.add('hidden');
  el.verifyBanner.className = 'verify-banner hidden';

  el.inspId.textContent = snap.id;
  el.inspParent.textContent = snap.parent || 'null (root snapshot)';
  el.inspTime.textContent = formatTime(snap.timestamp);
  el.inspMessage.textContent = snap.message;

  const isReady = state.vault?.storageState?.state === 'ready';
  el.restoreBtn.disabled = !isReady;

  // Manifest files tab
  el.tabManifest.replaceChildren();
  const entries = Object.entries(snap.files || {});
  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-note';
    empty.textContent = '(empty snapshot — 0 files)';
    el.tabManifest.append(empty);
  } else {
    for (const [filePath, hash] of entries) {
      const row = document.createElement('div');
      row.className = 'manifest-row';

      const p = document.createElement('span');
      p.textContent = filePath;

      const h = document.createElement('span');
      h.className = 'manifest-hash';
      h.textContent = hash.slice(0, 12);
      h.title = `SHA-256: ${hash}`;

      row.append(p, h);
      el.tabManifest.append(row);
    }
  }

  // Diff vs working folder tab
  renderDiffRows(
    el.tabDiff,
    detail.diffVsWorking,
    'Working folder matches this snapshot identically.'
  );
}

async function selectSnapshot(id, options = {}) {
  state.selectedSnapshotId = id;
  for (const node of el.historyList.querySelectorAll('.history-item')) {
    const hashEl = node.querySelector('.history-hash');
    node.classList.toggle('selected', hashEl && id.startsWith(hashEl.textContent));
  }

  try {
    const detail = await api(`/api/snapshot/${encodeURIComponent(id)}`);
    renderInspector(detail);
    if (!options.silent) {
      logEvent('info', 'INSPECT', `Loaded verified manifest ${id.slice(0, 7)}`);
    }
  } catch (err) {
    showAlert('error', `ERR[${err.code}] ${err.message}`);
    logEvent('error', err.code || 'ERR', err.message);
  }
}

async function refreshState(silent = false) {
  try {
    const vault = await api('/api/state');
    if (vault.storageState?.state === 'ready' || !vault.initialized) {
      showAlert(null, '');
    }
    renderVault(vault);
    if (!silent) {
      logEvent('info', 'STATUS', `Synced workspace (${vault.storageState?.label || 'ready'})`);
    }
  } catch (err) {
    showAlert('error', `ERR[${err.code || 'ERR'}] ${err.message}`);
    logEvent('error', err.code || 'ERR', err.message);
  }
}

// ---- Event Listeners ----

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.initStorageType = btn.dataset.storage;
    if (state.initStorageType === 'drive') {
      el.initPathLabel.textContent = 'GOOGLE DRIVE FOR DESKTOP SYNCED FOLDER PATH (REQUIRED)';
      el.initStorePath.placeholder = 'G:\\My Drive\\CommitX\\my-project';
    } else {
      el.initPathLabel.textContent = 'LOCAL STORE PATH (OPTIONAL — LEAVE BLANK FOR .commitx)';
      el.initStorePath.placeholder = '.commitx';
    }
  });
});

el.initSubmitBtn.addEventListener('click', async () => {
  try {
    const storePath = el.initStorePath.value.trim() || null;
    const res = await api('/api/init', {
      method: 'POST',
      body: JSON.stringify({ storageType: state.initStorageType, storePath }),
    });
    if (res.alreadyExists) {
      showAlert('warn', res.warning);
      logEvent('warn', 'INIT', res.warning);
    } else {
      showAlert('ok', `Initialized ${res.config.storageType} store at ${res.storePath}`);
      logEvent('ok', 'INIT', `Created ${res.config.storageType} store`);
    }
    renderVault(res.state);
  } catch (err) {
    showAlert('error', `ERR[${err.code}] ${err.message}`);
    logEvent('error', err.code || 'INIT', err.message);
  }
});

el.pushBtn.addEventListener('click', async () => {
  el.pushBtn.disabled = true;
  try {
    const message = el.pushMessageInput.value.trim();
    const res = await api('/api/push', {
      method: 'POST',
      body: JSON.stringify({ message: message || null }),
    });
    if (!res.created) {
      showAlert('warn', res.reason);
      logEvent('warn', 'PUSH', res.reason);
    } else {
      el.pushMessageInput.value = '';
      const shortId = res.snapshot.id.slice(0, 7);
      const text = `verified ${res.verifiedFiles} ${res.verifiedFiles === 1 ? 'file' : 'files'}  snapshot ${shortId}  — ${res.snapshot.message}`;
      showAlert('ok', text);
      logEvent('ok', 'PUSH', text);
      state.selectedSnapshotId = res.snapshot.id;
    }
    renderVault(res.state);
  } catch (err) {
    showAlert('error', `ERR[${err.code}] ${err.message}`);
    logEvent('error', err.code || 'PUSH', err.message);
    await refreshState(true);
  }
});

el.verifyBtn.addEventListener('click', async () => {
  if (!state.selectedSnapshotId) return;
  try {
    const res = await api(`/api/verify/${encodeURIComponent(state.selectedSnapshotId)}`, {
      method: 'POST',
    });
    el.verifyBanner.className = 'verify-banner verify-ok';
    el.verifyBanner.textContent = `OK // ${res.message}`;
    logEvent('ok', 'VERIFY', `${res.snapshotId.slice(0, 7)} — ${res.message}`);
  } catch (err) {
    el.verifyBanner.className = 'verify-banner verify-fail';
    el.verifyBanner.textContent = `ERR[${err.code}] ${err.message}`;
    showAlert('error', `ERR[${err.code}] ${err.message}`);
    logEvent('error', err.code || 'VERIFY', err.message);
  }
});

el.restoreBtn.addEventListener('click', () => {
  if (!state.selectedSnapshotId) return;
  el.restoreConfirmBar.classList.remove('hidden');
});

el.confirmRestoreNo.addEventListener('click', () => {
  el.restoreConfirmBar.classList.add('hidden');
});

el.confirmRestoreYes.addEventListener('click', async () => {
  if (!state.selectedSnapshotId) return;
  el.restoreConfirmBar.classList.add('hidden');
  try {
    const res = await api(`/api/restore/${encodeURIComponent(state.selectedSnapshotId)}`, {
      method: 'POST',
    });
    const text = `Restored ${res.restoredCount} verified ${res.restoredCount === 1 ? 'file' : 'files'} from ${res.snapshotId.slice(0, 7)}`;
    showAlert('ok', text);
    logEvent('ok', 'RESTORE', text);
    renderVault(res.state);
  } catch (err) {
    el.verifyBanner.className = 'verify-banner verify-fail';
    el.verifyBanner.textContent = `ERR[${err.code}] ${err.message}`;
    showAlert('error', `ERR[${err.code}] ${err.message}`);
    logEvent('error', err.code || 'RESTORE', err.message);
  }
});

document.querySelectorAll('.tab').forEach((tabBtn) => {
  tabBtn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tabBtn.classList.add('active');
    state.activeTab = tabBtn.dataset.tab;
    el.tabManifest.classList.toggle('hidden', state.activeTab !== 'manifest');
    el.tabDiff.classList.toggle('hidden', state.activeTab !== 'diff');
  });
});

el.refreshBtn.addEventListener('click', () => refreshState(false));
el.clearLogBtn.addEventListener('click', () => el.eventLog.replaceChildren());

// Initial load
refreshState(false);
