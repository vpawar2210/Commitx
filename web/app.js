/**
 * CommitX Offline Read-Only GitHub-Style Vault Client
 *
 * Plain ES module JavaScript — zero libraries, zero CDNs, zero external requests.
 * Pages:
 *   - First-run Setup / Sign In (scrypt + HttpOnly SameSite=Strict cookie)
 *   - #/repos                             Repositories list
 *   - #/repo/:id/files[?ref=...&dir=...]  File browser
 *   - #/repo/:id/blob?path=...&ref=...    Read-only SHA-256 verified file viewer
 *   - #/repo/:id/commits                  Commit history
 *   - #/repo/:id/commit/:sha              Commit detail & unified line-by-line diff
 */

const state = {
  auth: { configured: false, authenticated: false, username: null },
  repos: [],
  activeRepoId: null,
  activeRef: null,
  activeDir: '',
};

const el = {
  authScreen: document.getElementById('authScreen'),
  authHeading: document.getElementById('authHeading'),
  authIntro: document.getElementById('authIntro'),
  authError: document.getElementById('authError'),
  authForm: document.getElementById('authForm'),
  authUsername: document.getElementById('authUsername'),
  authPassword: document.getElementById('authPassword'),
  authConfirmWrap: document.getElementById('authConfirmWrap'),
  authConfirm: document.getElementById('authConfirm'),
  authSubmitBtn: document.getElementById('authSubmitBtn'),

  appShell: document.getElementById('appShell'),
  breadcrumbs: document.getElementById('breadcrumbs'),
  navUser: document.getElementById('navUser'),
  logoutBtn: document.getElementById('logoutBtn'),
  pageAlert: document.getElementById('pageAlert'),

  viewRepos: document.getElementById('viewRepos'),
  repoSearch: document.getElementById('repoSearch'),
  refreshReposBtn: document.getElementById('refreshReposBtn'),
  repoList: document.getElementById('repoList'),

  repoFrame: document.getElementById('repoFrame'),
  repoTitle: document.getElementById('repoTitle'),
  repoStatePill: document.getElementById('repoStatePill'),
  repoQuotaChip: document.getElementById('repoQuotaChip'),
  repoPathLine: document.getElementById('repoPathLine'),
  tabCode: document.getElementById('tabCode'),
  tabCommits: document.getElementById('tabCommits'),
  tabCommitBadge: document.getElementById('tabCommitBadge'),

  viewFiles: document.getElementById('viewFiles'),
  refSelect: document.getElementById('refSelect'),
  dirBreadcrumbs: document.getElementById('dirBreadcrumbs'),
  commitBanner: document.getElementById('commitBanner'),
  bannerCommitLink: document.getElementById('bannerCommitLink'),
  bannerCommitMsg: document.getElementById('bannerCommitMsg'),
  bannerCommitMeta: document.getElementById('bannerCommitMeta'),
  fileTreeCard: document.getElementById('fileTreeCard'),
  fileTreeList: document.getElementById('fileTreeList'),

  fileViewerCard: document.getElementById('fileViewerCard'),
  backToTreeBtn: document.getElementById('backToTreeBtn'),
  viewerPath: document.getElementById('viewerPath'),
  viewerSize: document.getElementById('viewerSize'),
  viewerHash: document.getElementById('viewerHash'),
  viewerBody: document.getElementById('viewerBody'),

  viewCommits: document.getElementById('viewCommits'),
  commitHistoryList: document.getElementById('commitHistoryList'),

  viewCommitDetail: document.getElementById('viewCommitDetail'),
  diffCommitMsg: document.getElementById('diffCommitMsg'),
  diffCommitTime: document.getElementById('diffCommitTime'),
  diffCommitParent: document.getElementById('diffCommitParent'),
  diffBrowseFilesBtn: document.getElementById('diffBrowseFilesBtn'),
  diffCommitFullSha: document.getElementById('diffCommitFullSha'),
  diffStatsBar: document.getElementById('diffStatsBar'),
  diffFilesContainer: document.getElementById('diffFilesContainer'),
};

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '--';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(iso) {
  if (!iso) return '--';
  return String(iso).replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

function showPageAlert(kind, msg) {
  if (!msg) {
    el.pageAlert.className = 'alert hidden';
    el.pageAlert.textContent = '';
    return;
  }
  el.pageAlert.className = `alert alert-${kind}`;
  el.pageAlert.textContent = msg;
}

function showAuthError(msg) {
  if (!msg) {
    el.authError.classList.add('hidden');
    el.authError.textContent = '';
    return;
  }
  el.authError.classList.remove('hidden');
  el.authError.textContent = msg;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    state.auth.authenticated = false;
    renderAuthGate();
    const err = new Error(data.error || 'Session expired. Please sign in again.');
    err.code = 'UNAUTHORIZED';
    throw err;
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.code = data.code || 'API_ERROR';
    throw err;
  }
  return data;
}

function setBreadcrumbs(items) {
  el.breadcrumbs.replaceChildren();
  items.forEach((item, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.textContent = '/';
      el.breadcrumbs.append(sep);
    }
    if (item.href) {
      const a = document.createElement('a');
      a.href = item.href;
      a.textContent = item.label;
      el.breadcrumbs.append(a);
    } else {
      const span = document.createElement('span');
      span.className = 'cyan';
      span.textContent = item.label;
      el.breadcrumbs.append(span);
    }
  });
}

function applyStatePill(node, storageType, storageState) {
  const st = storageState?.state || 'ready';
  const prefix = String(storageType || 'local').toUpperCase();
  if (st === 'ready') {
    node.className = 'pill pill-ok mono';
    node.textContent = `${prefix} · READY`;
  } else if (st === 'changed-elsewhere') {
    node.className = 'pill pill-warn mono';
    node.textContent = `${prefix} · CHANGED`;
  } else {
    node.className = 'pill pill-err mono';
    node.textContent = `${prefix} · ${st.toUpperCase()}`;
  }
}

// ---- Auth UI ----

function clearRenderedData() {
  state.repos = [];
  state.activeRepoId = null;
  state.activeRef = null;
  state.activeDir = '';
  el.breadcrumbs.replaceChildren();
  el.repoList.replaceChildren();
  el.fileTreeList.replaceChildren();
  el.viewerBody.replaceChildren();
  el.commitHistoryList.replaceChildren();
  el.diffFilesContainer.replaceChildren();
  el.diffStatsBar.replaceChildren();
  el.refSelect.replaceChildren();
  el.dirBreadcrumbs.replaceChildren();
}

function renderAuthGate() {
  clearRenderedData();
  el.appShell.classList.add('hidden');
  el.authScreen.classList.remove('hidden');
  showAuthError('');
  el.authPassword.value = '';
  el.authConfirm.value = '';

  if (!state.auth.configured) {
    el.authHeading.textContent = 'Create CommitX offline vault login';
    el.authIntro.textContent =
      'First-run setup: choose a local username and password for this offline viewer.';
    el.authConfirmWrap.classList.remove('hidden');
    el.authConfirm.required = true;
    el.authPassword.autocomplete = 'new-password';
    el.authSubmitBtn.textContent = 'Create login and enter';
  } else {
    el.authHeading.textContent = 'CommitX offline vault sign in';
    el.authIntro.textContent =
      'Sign in with your local credentials to browse repositories, files, and diffs.';
    el.authConfirmWrap.classList.add('hidden');
    el.authConfirm.required = false;
    el.authPassword.autocomplete = 'current-password';
    el.authSubmitBtn.textContent = 'Sign in';
  }
}

el.authForm.addEventListener('submit', async (evt) => {
  evt.preventDefault();
  showAuthError('');

  const username = el.authUsername.value.trim();
  const password = el.authPassword.value;

  if (!state.auth.configured) {
    if (password !== el.authConfirm.value) {
      showAuthError('Passwords do not match.');
      return;
    }
  }

  const endpoint = state.auth.configured ? '/api/auth/login' : '/api/auth/setup';
  try {
    const res = await api(endpoint, {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    state.auth = {
      configured: true,
      authenticated: true,
      username: res.username,
    };
    enterApp();
  } catch (err) {
    showAuthError(err.message);
  }
});

el.logoutBtn.addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST', body: '{}' });
  } catch {
    // ignore network error on logout
  }
  state.auth.authenticated = false;
  state.auth.username = null;
  renderAuthGate();
  window.history.replaceState(null, '', '#/login');
});

// ---- Routing ----

function parseHash() {
  const raw = window.location.hash || '#/repos';
  const stripped = raw.startsWith('#') ? raw.slice(1) : raw;
  const [pathPart, queryPart] = stripped.split('?');
  const params = new URLSearchParams(queryPart || '');
  const segments = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  return { segments, params };
}

function showView(viewName) {
  el.viewRepos.classList.toggle('hidden', viewName !== 'repos');
  el.repoFrame.classList.toggle('hidden', viewName === 'repos');
  el.viewFiles.classList.toggle('hidden', viewName !== 'files' && viewName !== 'blob');
  el.viewCommits.classList.toggle('hidden', viewName !== 'commits');
  el.viewCommitDetail.classList.toggle('hidden', viewName !== 'commit');

  el.tabCode.classList.toggle('active', viewName === 'files' || viewName === 'blob');
  el.tabCommits.classList.toggle('active', viewName === 'commits' || viewName === 'commit');
}

async function route() {
  if (!state.auth.authenticated) {
    renderAuthGate();
    return;
  }
  showPageAlert(null, '');
  const { segments, params } = parseHash();

  if (segments.length === 0 || segments[0] === 'repos') {
    await renderReposPage();
    return;
  }

  if (segments[0] === 'repo' && segments[1]) {
    const repoId = segments[1];
    const sub = segments[2] || 'files';

    if (sub === 'commits') {
      await renderCommitsPage(repoId);
      return;
    }
    if (sub === 'commit' && segments[3]) {
      await renderCommitDetailPage(repoId, segments[3]);
      return;
    }
    if (sub === 'blob') {
      await renderFileBlobPage(repoId, params.get('path') || '', params.get('ref') || '');
      return;
    }
    await renderFilesPage(repoId, params.get('ref') || '', params.get('dir') || '');
    return;
  }

  window.location.hash = '#/repos';
}

// ---- Page 1: Repositories List ----

async function renderReposPage() {
  showView('repos');
  setBreadcrumbs([{ label: 'Repositories' }]);

  try {
    const res = await api('/api/repos');
    state.repos = res.repos || [];
    drawRepoCards();
  } catch (err) {
    showPageAlert('error', `ERR[${err.code}] ${err.message}`);
  }
}

function drawRepoCards() {
  const query = el.repoSearch.value.trim().toLowerCase();
  const filtered = state.repos.filter(
    (r) => !query || r.name.toLowerCase().includes(query) || r.projectDir.toLowerCase().includes(query)
  );

  el.repoList.replaceChildren();
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'card empty-state';
    empty.textContent =
      state.repos.length === 0
        ? 'No initialized CommitX repositories found yet. Run "commitx init" and "commit" in a project folder.'
        : 'No repositories match your filter.';
    el.repoList.append(empty);
    return;
  }

  for (const repo of filtered) {
    const card = document.createElement('article');
    card.className = 'repo-card';

    const main = document.createElement('div');
    main.className = 'repo-card-main';

    const titleRow = document.createElement('div');
    titleRow.className = 'repo-card-title-row';

    const nameLink = document.createElement('a');
    nameLink.className = 'repo-card-name';
    nameLink.href = `#/repo/${encodeURIComponent(repo.id)}/files`;
    nameLink.textContent = repo.name;

    const pill = document.createElement('span');
    applyStatePill(pill, repo.storageType, repo.storageState);

    titleRow.append(nameLink, pill);

    if (repo.projectType) {
      const typePill = document.createElement('span');
      typePill.className = 'pill mono';
      typePill.textContent = repo.projectType;
      titleRow.append(typePill);
    }

    const pathDiv = document.createElement('div');
    pathDiv.className = 'repo-card-path mono';
    pathDiv.textContent = repo.projectDir;

    const latestDiv = document.createElement('div');
    latestDiv.className = 'repo-card-latest mono';
    if (repo.latestCommit) {
      const shaLink = document.createElement('a');
      shaLink.className = 'sha-pill';
      shaLink.href = `#/repo/${encodeURIComponent(repo.id)}/commit/${encodeURIComponent(repo.latestCommit.id)}`;
      shaLink.textContent = repo.latestCommit.shortId;

      const msgSpan = document.createElement('span');
      msgSpan.textContent = repo.latestCommit.message;

      const timeSpan = document.createElement('span');
      timeSpan.className = 'muted';
      timeSpan.textContent = `· ${formatTime(repo.latestCommit.timestamp)}`;

      latestDiv.append(shaLink, msgSpan, timeSpan);
    } else {
      latestDiv.classList.add('muted');
      latestDiv.textContent = 'No commits saved yet.';
    }

    main.append(titleRow, pathDiv, latestDiv);

    const side = document.createElement('div');
    side.className = 'repo-card-side';

    const quotaWrap = document.createElement('div');
    quotaWrap.className = 'quota-wrap mono';
    const usedText = formatBytes(repo.usedBytes);
    const limitText = repo.maxSizeMb ? `${repo.maxSizeMb} MB limit` : 'unlimited';
    const qLabel = document.createElement('span');
    qLabel.textContent = `${repo.commitCount} ${repo.commitCount === 1 ? 'commit' : 'commits'} · ${usedText} / ${limitText}`;
    quotaWrap.append(qLabel);

    if (repo.maxSizeMb && repo.usedBytes !== null) {
      const pct = Math.min(100, (repo.usedBytes / (repo.maxSizeMb * 1024 * 1024)) * 100);
      const bar = document.createElement('div');
      bar.className = 'quota-bar';
      const fill = document.createElement('div');
      fill.className = `quota-fill${pct >= 90 ? ' over' : pct >= 70 ? ' warn' : ''}`;
      fill.style.width = `${pct.toFixed(1)}%`;
      bar.append(fill);
      quotaWrap.append(bar);
    }

    const actions = document.createElement('div');
    actions.className = 'repo-card-actions';

    const filesBtn = document.createElement('a');
    filesBtn.className = 'btn btn-outline btn-sm';
    filesBtn.href = `#/repo/${encodeURIComponent(repo.id)}/files`;
    filesBtn.textContent = 'FILES';

    const commitsBtn = document.createElement('a');
    commitsBtn.className = 'btn btn-ghost btn-sm';
    commitsBtn.href = `#/repo/${encodeURIComponent(repo.id)}/commits`;
    commitsBtn.textContent = 'COMMITS';

    actions.append(filesBtn, commitsBtn);
    side.append(quotaWrap, actions);

    card.append(main, side);
    el.repoList.append(card);
  }
}

el.repoSearch.addEventListener('input', drawRepoCards);
el.refreshReposBtn.addEventListener('click', () => renderReposPage());

// ---- Shared Repo Header ----

function setRouteTarget(elNode, hashUrl) {
  if (elNode.tagName === 'A') {
    elNode.href = hashUrl;
  } else {
    elNode.dataset.route = hashUrl;
  }
}

document.addEventListener('click', (evt) => {
  const btn = evt.target.closest('[data-route]');
  if (btn && btn.dataset.route) {
    window.location.hash = btn.dataset.route;
  }
});

function updateRepoHeader(repo) {
  state.activeRepoId = repo.id;
  el.repoTitle.textContent = repo.name;
  el.repoPathLine.textContent = `${repo.projectDir}  ->  store: ${repo.storePath || '--'}`;
  applyStatePill(el.repoStatePill, repo.storageType, repo.storageState);

  const used = formatBytes(repo.usedBytes);
  const limit = repo.maxSizeMb ? `${repo.maxSizeMb} MB max` : 'unlimited';
  el.repoQuotaChip.textContent = `${used} / ${limit}`;
  el.tabCommitBadge.textContent = String(repo.commitCount ?? 0);

  setRouteTarget(el.tabCode, `#/repo/${encodeURIComponent(repo.id)}/files`);
  setRouteTarget(el.tabCommits, `#/repo/${encodeURIComponent(repo.id)}/commits`);
}

// ---- Page 2: File Browser ----

async function renderFilesPage(repoId, ref = '', dir = '') {
  showView('files');
  el.fileTreeCard.classList.remove('hidden');
  el.fileViewerCard.classList.add('hidden');

  const query = new URLSearchParams();
  if (ref) query.set('ref', ref);
  if (dir) query.set('dir', dir);
  const qs = query.toString() ? `?${query.toString()}` : '';

  try {
    const data = await api(`/api/repos/${encodeURIComponent(repoId)}${qs}`);
    updateRepoHeader(data.repo);
    state.activeRef = data.activeCommit?.id || '';
    state.activeDir = data.tree?.dir || '';

    setBreadcrumbs([
      { label: 'Repositories', href: '#/repos' },
      { label: data.repo.name, href: `#/repo/${encodeURIComponent(repoId)}/files` },
      { label: 'Code' },
    ]);

    // Populate snapshot selector
    el.refSelect.replaceChildren();
    if (!data.refs || data.refs.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '(no snapshots)';
      el.refSelect.append(opt);
    } else {
      for (const item of data.refs) {
        const opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = `${item.shortId} — ${item.message.slice(0, 48)}`;
        opt.selected = item.id === state.activeRef;
        el.refSelect.append(opt);
      }
    }

    // Folder breadcrumbs
    renderDirBreadcrumbs(repoId, state.activeRef, state.activeDir);

    // Active commit banner
    if (data.activeCommit) {
      el.commitBanner.classList.remove('hidden');
      setRouteTarget(
        el.bannerCommitLink,
        `#/repo/${encodeURIComponent(repoId)}/commit/${encodeURIComponent(data.activeCommit.id)}`
      );
      el.bannerCommitLink.textContent = data.activeCommit.shortId;
      el.bannerCommitMsg.textContent = data.activeCommit.message;
      el.bannerCommitMeta.textContent = `${formatTime(data.activeCommit.timestamp)} · ${data.activeCommit.fileCount} ${data.activeCommit.fileCount === 1 ? 'file' : 'files'}`;
    } else {
      el.commitBanner.classList.add('hidden');
    }

    // Tree listing
    el.fileTreeList.replaceChildren();
    if (state.activeDir) {
      const parentDir = state.activeDir.includes('/')
        ? state.activeDir.slice(0, state.activeDir.lastIndexOf('/'))
        : '';
      const upRow = document.createElement('a');
      upRow.className = 'tree-row';
      upRow.href = buildFilesUrl(repoId, state.activeRef, parentDir);
      upRow.innerHTML = `<div class="tree-name"><span class="tree-icon dir">..</span><span>Parent directory</span></div><span class="tree-hash"></span><span class="tree-size"></span>`;
      el.fileTreeList.append(upRow);
    }

    const entries = data.tree?.entries || [];
    if (entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = data.activeCommit
        ? 'No files in this directory.'
        : 'This repository has no commits yet. Run "commit" in the terminal.';
      el.fileTreeList.append(empty);
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('a');
      row.className = 'tree-row';
      row.href =
        entry.type === 'dir'
          ? buildFilesUrl(repoId, state.activeRef, entry.path)
          : buildBlobUrl(repoId, entry.path, state.activeRef);

      const nameWrap = document.createElement('div');
      nameWrap.className = 'tree-name';

      const icon = document.createElement('span');
      icon.className = `tree-icon ${entry.type}`;
      icon.textContent = entry.type === 'dir' ? '[D]' : '[F]';

      const label = document.createElement('span');
      label.textContent = entry.type === 'dir' ? `${entry.name}/` : entry.name;

      nameWrap.append(icon, label);

      const hashCol = document.createElement('span');
      hashCol.className = 'tree-hash';
      hashCol.textContent =
        entry.type === 'dir'
          ? `${entry.fileCount} ${entry.fileCount === 1 ? 'file' : 'files'}`
          : entry.shortHash;

      const sizeCol = document.createElement('span');
      sizeCol.className = 'tree-size';
      sizeCol.textContent = entry.type === 'dir' ? '' : formatBytes(entry.size);

      row.append(nameWrap, hashCol, sizeCol);
      el.fileTreeList.append(row);
    }
  } catch (err) {
    showPageAlert('error', `ERR[${err.code}] ${err.message}`);
  }
}

function buildFilesUrl(repoId, ref, dir) {
  const q = new URLSearchParams();
  if (ref) q.set('ref', ref);
  if (dir) q.set('dir', dir);
  const qs = q.toString() ? `?${q.toString()}` : '';
  return `#/repo/${encodeURIComponent(repoId)}/files${qs}`;
}

function buildBlobUrl(repoId, filePath, ref) {
  const q = new URLSearchParams({ path: filePath });
  if (ref) q.set('ref', ref);
  return `#/repo/${encodeURIComponent(repoId)}/blob?${q.toString()}`;
}

function renderDirBreadcrumbs(repoId, ref, dir) {
  el.dirBreadcrumbs.replaceChildren();
  const rootLink = document.createElement('a');
  rootLink.href = buildFilesUrl(repoId, ref, '');
  rootLink.textContent = 'root';
  el.dirBreadcrumbs.append(rootLink);

  if (!dir) return;
  const parts = dir.split('/');
  let acc = '';
  for (const part of parts) {
    const sep = document.createElement('span');
    sep.className = 'muted';
    sep.textContent = '/';
    el.dirBreadcrumbs.append(sep);

    acc = acc ? `${acc}/${part}` : part;
    const link = document.createElement('a');
    link.href = buildFilesUrl(repoId, ref, acc);
    link.textContent = part;
    el.dirBreadcrumbs.append(link);
  }
}

el.refSelect.addEventListener('change', () => {
  if (!state.activeRepoId) return;
  window.location.hash = buildFilesUrl(state.activeRepoId, el.refSelect.value, '');
});

// ---- Read-Only File Viewer ----

async function renderFileBlobPage(repoId, filePath, ref = '') {
  showView('blob');
  el.fileTreeCard.classList.add('hidden');
  el.fileViewerCard.classList.remove('hidden');

  try {
    // Load repo header context + verified file bytes in parallel
    const qRepo = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const qFile = new URLSearchParams({ path: filePath });
    if (ref) qFile.set('ref', ref);

    const [repoData, fileData] = await Promise.all([
      api(`/api/repos/${encodeURIComponent(repoId)}${qRepo}`),
      api(`/api/repos/${encodeURIComponent(repoId)}/file?${qFile.toString()}`),
    ]);

    updateRepoHeader(repoData.repo);
    state.activeRef = fileData.commitId;

    setBreadcrumbs([
      { label: 'Repositories', href: '#/repos' },
      { label: repoData.repo.name, href: buildFilesUrl(repoId, fileData.commitId, '') },
      { label: fileData.path },
    ]);

    const parentDir = fileData.path.includes('/')
      ? fileData.path.slice(0, fileData.path.lastIndexOf('/'))
      : '';
    el.backToTreeBtn.onclick = () => {
      window.location.hash = buildFilesUrl(repoId, fileData.commitId, parentDir);
    };

    el.viewerPath.textContent = fileData.path;
    el.viewerSize.textContent = `${formatBytes(fileData.size)} · ${fileData.lineCount} lines`;
    el.viewerHash.textContent = fileData.hash.slice(0, 12);
    el.viewerHash.title = `SHA-256: ${fileData.hash}`;

    el.viewerBody.replaceChildren();
    if (fileData.binary) {
      const note = document.createElement('div');
      note.className = 'empty-state';
      note.textContent = `Binary file (${formatBytes(fileData.size)}) — SHA-256 verified (${fileData.hash}). Inline text preview is skipped for binary data.`;
      el.viewerBody.append(note);
      return;
    }

    if (fileData.truncated) {
      const warn = document.createElement('div');
      warn.className = 'alert alert-warn';
      warn.textContent = 'File exceeds 512 KB preview limit; showing verified leading text only.';
      el.viewerBody.append(warn);
    }

    const lines = fileData.content === '' ? [] : fileData.content.replace(/\r\n/g, '\n').split('\n');
    if (lines.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '(empty 0-byte file — SHA-256 verified)';
      el.viewerBody.append(empty);
      return;
    }

    const table = document.createElement('table');
    table.className = 'code-table';
    const tbody = document.createElement('tbody');
    lines.forEach((line, idx) => {
      const tr = document.createElement('tr');
      const ln = document.createElement('td');
      ln.className = 'code-ln';
      ln.textContent = String(idx + 1);
      const code = document.createElement('td');
      code.className = 'code-text';
      code.textContent = line;
      tr.append(ln, code);
      tbody.append(tr);
    });
    table.append(tbody);
    el.viewerBody.append(table);
  } catch (err) {
    showPageAlert('error', `ERR[${err.code}] ${err.message}`);
  }
}

// ---- Page 3: Commit History ----

async function renderCommitsPage(repoId) {
  showView('commits');

  try {
    const [repoData, commitsData] = await Promise.all([
      api(`/api/repos/${encodeURIComponent(repoId)}`),
      api(`/api/repos/${encodeURIComponent(repoId)}/commits`),
    ]);

    updateRepoHeader(repoData.repo);
    setBreadcrumbs([
      { label: 'Repositories', href: '#/repos' },
      { label: repoData.repo.name, href: `#/repo/${encodeURIComponent(repoId)}/files` },
      { label: 'Commits' },
    ]);

    el.commitHistoryList.replaceChildren();
    const commits = commitsData.commits || [];
    if (commits.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'card empty-state';
      empty.textContent = 'No commits yet. Run "commit" in the terminal.';
      el.commitHistoryList.append(empty);
      return;
    }

    for (const c of commits) {
      const row = document.createElement('article');
      row.className = 'commit-row';

      const main = document.createElement('div');
      main.className = 'commit-row-main';

      const msgLink = document.createElement('a');
      msgLink.className = 'commit-row-msg';
      msgLink.href = `#/repo/${encodeURIComponent(repoId)}/commit/${encodeURIComponent(c.id)}`;
      msgLink.textContent = c.message;

      const meta = document.createElement('div');
      meta.className = 'commit-row-meta mono';
      const metaParts = [
        { cls: '', text: formatTime(c.timestamp) },
        { cls: '', text: `${c.fileCount} ${c.fileCount === 1 ? 'file' : 'files'}` },
        { cls: 'stat-add', text: `+${c.stats.added} added` },
        { cls: 'stat-mod', text: `~${c.stats.modified} modified` },
        { cls: 'stat-rem', text: `-${c.stats.removed} removed` },
      ];
      for (const mp of metaParts) {
        const sp = document.createElement('span');
        if (mp.cls) sp.className = mp.cls;
        sp.textContent = mp.text;
        meta.append(sp);
      }

      main.append(msgLink, meta);

      const actions = document.createElement('div');
      actions.className = 'commit-row-actions';

      const shaBtn = document.createElement('a');
      shaBtn.className = 'btn btn-outline btn-sm';
      shaBtn.href = `#/repo/${encodeURIComponent(repoId)}/commit/${encodeURIComponent(c.id)}`;
      shaBtn.textContent = c.shortId;

      const browseBtn = document.createElement('a');
      browseBtn.className = 'btn btn-ghost btn-sm';
      browseBtn.href = buildFilesUrl(repoId, c.id, '');
      browseBtn.textContent = 'FILES';

      actions.append(shaBtn, browseBtn);
      row.append(main, actions);
      el.commitHistoryList.append(row);
    }
  } catch (err) {
    showPageAlert('error', `ERR[${err.code}] ${err.message}`);
  }
}

// ---- Page 4: Commit Detail & Line-by-Line Diff ----

async function renderCommitDetailPage(repoId, commitId) {
  showView('commit');

  try {
    const [repoData, detail] = await Promise.all([
      api(`/api/repos/${encodeURIComponent(repoId)}`),
      api(`/api/repos/${encodeURIComponent(repoId)}/commits/${encodeURIComponent(commitId)}`),
    ]);

    updateRepoHeader(repoData.repo);
    setBreadcrumbs([
      { label: 'Repositories', href: '#/repos' },
      { label: repoData.repo.name, href: `#/repo/${encodeURIComponent(repoId)}/files` },
      { label: 'Commits', href: `#/repo/${encodeURIComponent(repoId)}/commits` },
      { label: detail.commit.shortId },
    ]);

    el.diffCommitMsg.textContent = detail.commit.message;
    el.diffCommitTime.textContent = formatTime(detail.commit.timestamp);
    el.diffCommitFullSha.textContent = detail.commit.id;
    setRouteTarget(el.diffBrowseFilesBtn, buildFilesUrl(repoId, detail.commit.id, ''));

    el.diffCommitParent.replaceChildren();
    if (detail.commit.parent) {
      const pLink = document.createElement('a');
      pLink.href = `#/repo/${encodeURIComponent(repoId)}/commit/${encodeURIComponent(detail.commit.parent)}`;
      pLink.textContent = detail.commit.shortParent;
      el.diffCommitParent.append(pLink);
    } else {
      el.diffCommitParent.textContent = 'none (root commit)';
    }

    el.diffStatsBar.replaceChildren();
    const s = detail.stats;
    const parts = [
      { cls: '', text: `${s.filesChanged} ${s.filesChanged === 1 ? 'file' : 'files'} changed` },
      { cls: 'stat-add', text: `+${s.insertions} additions` },
      { cls: 'stat-rem', text: `-${s.deletions} deletions` },
      { cls: 'muted', text: `(+${s.added} added, ~${s.modified} modified, -${s.removed} removed)` },
    ];
    for (const part of parts) {
      const span = document.createElement('span');
      if (part.cls) span.className = part.cls;
      span.textContent = part.text;
      el.diffStatsBar.append(span);
    }

    el.diffFilesContainer.replaceChildren();
    for (const file of detail.files || []) {
      const card = document.createElement('section');
      card.className = 'diff-file-card';

      const head = document.createElement('div');
      head.className = 'diff-file-head';

      const left = document.createElement('div');
      left.className = 'diff-file-left';

      const statusPill = document.createElement('span');
      statusPill.className =
        file.status === 'added'
          ? 'pill pill-ok'
          : file.status === 'removed'
            ? 'pill pill-err'
            : 'pill pill-warn';
      statusPill.textContent = file.status;

      const filePathEl =
        file.status !== 'removed' ? document.createElement('a') : document.createElement('span');
      filePathEl.textContent = file.path;
      if (file.status !== 'removed') {
        filePathEl.href = buildBlobUrl(repoId, file.path, detail.commit.id);
      }

      left.append(statusPill, filePathEl);

      const right = document.createElement('div');
      right.className = 'mono';
      const addSpan = document.createElement('span');
      addSpan.className = 'stat-add';
      addSpan.textContent = `+${file.insertions}`;
      const delSpan = document.createElement('span');
      delSpan.className = 'stat-rem';
      delSpan.textContent = `-${file.deletions}`;
      right.append(addSpan, document.createTextNode(' '), delSpan);

      head.append(left, right);
      card.append(head);

      const bodyWrap = document.createElement('div');
      bodyWrap.className = 'diff-scroll';

      if (file.binary) {
        const note = document.createElement('div');
        note.className = 'empty-state';
        note.textContent = `Binary file changed (${formatBytes(file.oldSize)} -> ${formatBytes(file.newSize)}). Both versions SHA-256 verified.`;
        bodyWrap.append(note);
      } else if (file.tooLarge) {
        const note = document.createElement('div');
        note.className = 'empty-state';
        note.textContent = `File exceeds inline diff limit (${formatBytes(Math.max(file.oldSize, file.newSize))}). Both versions SHA-256 verified.`;
        bodyWrap.append(note);
      } else if (!file.hunks || file.hunks.length === 0) {
        const note = document.createElement('div');
        note.className = 'empty-state';
        note.textContent = '(empty file change)';
        bodyWrap.append(note);
      } else {
        const table = document.createElement('table');
        table.className = 'diff-table';
        const tbody = document.createElement('tbody');

        for (const hunk of file.hunks) {
          const hTr = document.createElement('tr');
          hTr.className = 'diff-hunk-row';
          const hTd = document.createElement('td');
          hTd.colSpan = 4;
          hTd.textContent = hunk.header;
          hTr.append(hTd);
          tbody.append(hTr);

          for (const line of hunk.lines) {
            const tr = document.createElement('tr');
            if (line.type === 'add') tr.className = 'diff-row-add';
            if (line.type === 'del') tr.className = 'diff-row-del';

            const oldTd = document.createElement('td');
            oldTd.className = 'diff-ln';
            oldTd.textContent = line.oldLine === null ? '' : String(line.oldLine);

            const newTd = document.createElement('td');
            newTd.className = 'diff-ln';
            newTd.textContent = line.newLine === null ? '' : String(line.newLine);

            const signTd = document.createElement('td');
            signTd.className = 'diff-sign';
            signTd.textContent = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';

            const textTd = document.createElement('td');
            textTd.className = 'diff-code';
            textTd.textContent = line.text;

            tr.append(oldTd, newTd, signTd, textTd);
            tbody.append(tr);
          }
        }
        table.append(tbody);
        bodyWrap.append(table);
      }

      card.append(bodyWrap);
      el.diffFilesContainer.append(card);
    }
  } catch (err) {
    showPageAlert('error', `ERR[${err.code}] ${err.message}`);
  }
}

// ---- Boot ----

function enterApp() {
  el.authScreen.classList.add('hidden');
  el.appShell.classList.remove('hidden');
  el.navUser.textContent = `@${state.auth.username || 'user'}`;
  if (!window.location.hash || window.location.hash === '#/login') {
    window.location.hash = '#/repos';
  }
  route();
}

window.addEventListener('hashchange', route);
window.addEventListener('popstate', route);
window.addEventListener('pageshow', (evt) => {
  if (evt.persisted || !state.auth.authenticated) {
    boot();
  }
});

async function boot() {
  try {
    const status = await api('/api/auth/status');
    state.auth = {
      configured: Boolean(status.configured),
      authenticated: Boolean(status.authenticated),
      username: status.username || null,
    };
    if (state.auth.authenticated) {
      enterApp();
    } else {
      renderAuthGate();
    }
  } catch (err) {
    renderAuthGate();
    showAuthError(err.message);
  }
}

boot();
