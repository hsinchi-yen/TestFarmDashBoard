document.addEventListener('DOMContentLoaded', init);

/* ------------------------------------------------------------------ *
 * Constants
 * ------------------------------------------------------------------ */
// Android System WebView on the panel SoC spends less time thrashing if we poll less often.
const IS_ANDROID_WEBVIEW = /; wv\)/i.test(navigator.userAgent);
let DATA_REFRESH_MS = IS_ANDROID_WEBVIEW ? 20000 : 10000;
const TICK_MS = IS_ANDROID_WEBVIEW ? 60000 : 30000;
const IDLE_RESUME_MS = 60000;       // resume auto-rotation this long after user input
const DEFAULT_ROTATE_SEC = 30;
const RECENT_HIGHLIGHT_MS = 8 * 60 * 60 * 1000;  // blink the newest finished test for 8h
const STALE_DATA_MS = 5 * 60 * 1000;             // warn when the poller stops updating

const DUAL_GRID_CAPACITY = {
  '3x3': 6,
  '4x4': 8,
  '5x5': 12
};

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */
let preferredGridSize = GridPreference.loadGridSize(localStorage);
let settings = {
  gridSize: GridPreference.resolveGridSize(preferredGridSize, null),
  autoRotateInterval: DEFAULT_ROTATE_SEC
};

let savedViewPrefs = ViewPreference.loadViewState(localStorage);
let viewState = {
  mode: savedViewPrefs.mode || 'single',
  activeView: savedViewPrefs.activeView || 'ALL Test',
  leftView: savedViewPrefs.leftView || 'Debian Test Farm',
  rightView: savedViewPrefs.rightView || 'Yocto Test Farm'
};
let focusedPane = 'left';

let configuredCards = [];
let availableViews = [];
let jobsByName = {};
let activeTriggers = [];
let allKnownCards = [];

let clockOffset = 0;          // serverTime - browser time, corrects a skewed kiosk clock
let lastPollAt = null;
let latestCardId = null;      // card holding the most recently finished build
let latestFinishedAt = null;

let pageInterval = null;
let dataInterval = null;
let tickInterval = null;
let rotationTimeout = null;
let resizeTimeout = null;
let toastTimeout = null;
let idleRaf = 0;

// Trigger & Summary modal state
let triggerModalCard = null;
let triggerDiscoveryData = null;
let selectedImageCandidate = null;
let previewedMapping = null;
let discoveryRequestSeq = 0;
let discoveryAbortController = null;
let previewRequestSeq = 0;
let previewAbortController = null;
let activeSummaryTriggerId = null;
const dismissedTriggerIds = new Set();

// Per-pane state so Single, Left, and Right panes reuse DOM nodes cleanly without flicker
const panes = {
  single: {
    key: 'single',
    gridEl: document.getElementById('card-grid'),
    page: 1,
    cards: [],
    cardNodes: new Map()
  },
  left: {
    key: 'left',
    gridEl: document.getElementById('card-grid-left'),
    page: 1,
    cards: [],
    cardNodes: new Map()
  },
  right: {
    key: 'right',
    gridEl: document.getElementById('card-grid-right'),
    page: 1,
    cards: [],
    cardNodes: new Map()
  }
};

const dom = {
  dashboardMain: document.getElementById('dashboard-main'),
  grid: document.getElementById('card-grid'),
  dualBoard: document.getElementById('dual-board'),
  gridBtns: document.querySelectorAll('.grid-btn'),
  modeBtns: document.querySelectorAll('.mode-btn'),
  viewTabs: document.getElementById('view-tabs'),
  singlePageIndicator: document.getElementById('single-page-indicator'),
  pagePrevBtn: document.getElementById('page-prev-btn'),
  pageNextBtn: document.getElementById('page-next-btn'),
  pageCurrent: document.querySelector('.page-current'),
  pageTotal: document.querySelector('.page-total'),
  lastUpdated: document.querySelector('.last-updated'),
  themeToggle: document.getElementById('theme-toggle'),
  currentDate: document.getElementById('current-date'),
  aiStatusChip: document.getElementById('ai-status-chip'),
  aiStatusLabel: document.querySelector('#ai-status-chip .ai-status-chip__label'),
  latestChip: document.getElementById('latest-chip'),
  activeRunsChip: document.getElementById('active-runs-chip'),
  toast: document.getElementById('toast'),

  paneLeft: document.getElementById('pane-left'),
  paneRight: document.getElementById('pane-right'),
  paneLeftSelect: document.getElementById('pane-left-select'),
  paneRightSelect: document.getElementById('pane-right-select'),
  paneLeftCount: document.getElementById('pane-left-count'),
  paneRightCount: document.getElementById('pane-right-count'),
  paneLeftPage: document.getElementById('pane-left-page'),
  paneRightPage: document.getElementById('pane-right-page'),

  // Trigger modal
  triggerModal: document.getElementById('trigger-modal'),
  triggerModalTitle: document.getElementById('trigger-modal-title'),
  triggerModalSubtitle: document.getElementById('trigger-modal-subtitle'),
  triggerRefreshBtn: document.getElementById('trigger-refresh-btn'),
  triggerLoading: document.getElementById('trigger-loading'),
  triggerLoadingText: document.getElementById('trigger-loading-text'),
  triggerError: document.getElementById('trigger-error'),
  triggerResults: document.getElementById('trigger-results'),
  triggerBusyWarning: document.getElementById('trigger-busy-warning'),
  triggerLatestBox: document.getElementById('trigger-latest-box'),
  triggerAiModel: document.getElementById('trigger-ai-model'),
  triggerLatestTitle: document.getElementById('trigger-latest-title'),
  triggerLatestMeta: document.getElementById('trigger-latest-meta'),
  triggerLatestReason: document.getElementById('trigger-latest-reason'),
  triggerKernels: document.getElementById('trigger-kernels'),
  triggerParamsSection: document.getElementById('trigger-params-section'),
  triggerPreviewBtn: document.getElementById('trigger-preview-btn'),
  triggerParamsBody: document.getElementById('trigger-params-body'),
  triggerSelectedSummary: document.getElementById('trigger-selected-summary'),
  triggerSubmitBtn: document.getElementById('trigger-submit-btn'),

  // Summary modal
  summaryModal: document.getElementById('summary-modal'),
  summaryModalTitle: document.getElementById('summary-modal-title'),
  summaryModalSubtitle: document.getElementById('summary-modal-subtitle'),
  summaryResultBadge: document.getElementById('summary-result-badge'),
  summaryMeta: document.getElementById('summary-meta'),
  summaryTotal: document.getElementById('summary-total'),
  summaryPassed: document.getElementById('summary-passed'),
  summaryFailed: document.getElementById('summary-failed'),
  summarySkipped: document.getElementById('summary-skipped'),
  summaryFailedSection: document.getElementById('summary-failed-section'),
  summaryFailedList: document.getElementById('summary-failed-list'),
  summaryJenkinsLink: document.getElementById('summary-jenkins-link'),
  summaryAckBtn: document.getElementById('summary-ack-btn')
};

function now() {
  return Date.now() + clockOffset;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, type = 'success') {
  if (!dom.toast) return;
  dom.toast.textContent = message;
  dom.toast.className = `toast toast--${type} show`;
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    dom.toast.classList.remove('show');
  }, 4000);
}

function isAnyModalOpen() {
  return (dom.triggerModal && dom.triggerModal.style.display !== 'none') ||
    (dom.summaryModal && dom.summaryModal.style.display !== 'none');
}

/* ------------------------------------------------------------------ *
 * Bootstrap
 * ------------------------------------------------------------------ */
async function init() {
  if (IS_ANDROID_WEBVIEW) {
    document.documentElement.classList.add('kiosk-webview');
  }
  initTheme();
  dom.themeToggle.addEventListener('click', toggleTheme);

  dom.gridBtns.forEach(btn => {
    btn.addEventListener('click', (e) => setGridSize(e.currentTarget.dataset.grid));
  });

  dom.modeBtns.forEach(btn => {
    btn.addEventListener('click', (e) => setViewMode(e.currentTarget.dataset.mode));
  });

  if (dom.pagePrevBtn) {
    dom.pagePrevBtn.addEventListener('click', () => renderPane(panes.single, panes.single.page - 1));
  }
  if (dom.pageNextBtn) {
    dom.pageNextBtn.addEventListener('click', () => renderPane(panes.single, panes.single.page + 1));
  }

  dom.paneLeftSelect.addEventListener('change', (e) => {
    setFocusedPane('left');
    viewState.leftView = e.target.value;
    ViewPreference.saveViewState(localStorage, { leftView: viewState.leftView });
    syncViewControls();
    rebuildAndRenderBoards({ rebuild: true });
  });

  dom.paneRightSelect.addEventListener('change', (e) => {
    setFocusedPane('right');
    viewState.rightView = e.target.value;
    ViewPreference.saveViewState(localStorage, { rightView: viewState.rightView });
    syncViewControls();
    rebuildAndRenderBoards({ rebuild: true });
  });

  dom.paneLeft.addEventListener('mousedown', () => setFocusedPane('left'));
  dom.paneRight.addEventListener('mousedown', () => setFocusedPane('right'));

  document.querySelectorAll('[data-pane-prev]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pane = panes[btn.dataset.panePrev];
      if (pane) renderPane(pane, pane.page - 1);
    });
  });

  document.querySelectorAll('[data-pane-next]').forEach(btn => {
    btn.addEventListener('click', () => {
      const pane = panes[btn.dataset.paneNext];
      if (pane) renderPane(pane, pane.page + 1);
    });
  });

  // Modal listeners
  document.querySelectorAll('[data-close-modal="trigger"]').forEach(el => {
    el.addEventListener('click', closeTriggerModal);
  });
  document.querySelectorAll('[data-close-modal="summary"]').forEach(el => {
    el.addEventListener('click', closeSummaryModal);
  });
  dom.triggerRefreshBtn.addEventListener('click', () => {
    if (triggerModalCard) loadTriggerDiscovery(triggerModalCard, { refresh: true });
  });
  dom.triggerPreviewBtn.addEventListener('click', previewAiTriggerMapping);
  dom.triggerSubmitBtn.addEventListener('click', submitTriggerBuild);
  dom.summaryAckBtn.addEventListener('click', closeSummaryModal);

  if (dom.activeRunsChip) {
    dom.activeRunsChip.addEventListener('click', onActiveRunsChipClick);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (dom.triggerModal.style.display !== 'none') closeTriggerModal();
      else if (dom.summaryModal.style.display !== 'none') closeSummaryModal();
    }
  });

  // mousemove fires per pixel; coalesce into one call per animation frame
  document.addEventListener('mousemove', onUserActivity, { passive: true });
  document.addEventListener('keydown', onUserActivity);
  document.addEventListener('touchstart', onUserActivity, { passive: true });
  window.addEventListener('resize', onWindowResize);
  document.addEventListener('visibilitychange', onVisibilityChange);

  applyViewModeUI();
  applyGridSize(settings.gridSize);

  updateDateDisplay();
  tickInterval = setInterval(tick, TICK_MS);
  await startLiveMode();
}

async function startLiveMode() {
  await fetchDashboardData();
  clearInterval(dataInterval);
  dataInterval = setInterval(fetchDashboardData, DATA_REFRESH_MS);
  startRotation();
}

/* ------------------------------------------------------------------ *
 * Theme / chrome
 * ------------------------------------------------------------------ */
function initTheme() {
  if (localStorage.getItem('theme') === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
}

function toggleTheme() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  if (isDark) {
    document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('theme', 'light');
  } else {
    document.documentElement.setAttribute('data-theme', 'dark');
    localStorage.setItem('theme', 'dark');
  }
  redrawAllCharts();
}

function updateDateDisplay() {
  if (!dom.currentDate) return;
  const options = { year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' };
  dom.currentDate.textContent = new Date(now()).toLocaleDateString('en-US', options);
}

/* ------------------------------------------------------------------ *
 * View Perspective (Single / Dual Side-by-Side)
 * ------------------------------------------------------------------ */
function setFocusedPane(paneKey) {
  focusedPane = paneKey === 'right' ? 'right' : 'left';
  dom.paneLeft.classList.toggle('board-pane--active', focusedPane === 'left');
  dom.paneRight.classList.toggle('board-pane--active', focusedPane === 'right');
}

function setViewMode(mode) {
  if (!ViewPreference.VALID_MODES.includes(mode) || mode === viewState.mode) return;
  viewState.mode = mode;
  ViewPreference.saveViewState(localStorage, { mode });
  applyViewModeUI();
  syncViewControls();
  rebuildAndRenderBoards({ rebuild: true });
  startRotation();
}

function applyViewModeUI() {
  const isDual = viewState.mode === 'dual';
  dom.modeBtns.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === viewState.mode);
  });
  dom.dashboardMain.classList.toggle('dashboard--dual', isDual);
  dom.grid.hidden = isDual;
  dom.dualBoard.hidden = !isDual;
  if (dom.singlePageIndicator) {
    dom.singlePageIndicator.style.display = isDual ? 'none' : '';
  }
}

function onViewTabClick(viewName) {
  if (viewState.mode === 'single') {
    viewState.activeView = viewName;
    ViewPreference.saveViewState(localStorage, { activeView: viewName });
    panes.single.page = 1;
  } else {
    if (focusedPane === 'right') {
      viewState.rightView = viewName;
      ViewPreference.saveViewState(localStorage, { rightView: viewName });
      panes.right.page = 1;
    } else {
      viewState.leftView = viewName;
      ViewPreference.saveViewState(localStorage, { leftView: viewName });
      panes.left.page = 1;
    }
  }
  syncViewControls();
  rebuildAndRenderBoards({ rebuild: true });
  startRotation();
}

function syncViewControls() {
  // Update View Bar pills
  if (dom.viewTabs) {
    const fragment = document.createDocumentFragment();
    availableViews.forEach(view => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'view-tab';
      btn.dataset.view = view.name;

      const isSingleActive = viewState.mode === 'single' && viewState.activeView === view.name;
      const isLeft = viewState.mode === 'dual' && viewState.leftView === view.name;
      const isRight = viewState.mode === 'dual' && viewState.rightView === view.name;

      if (isSingleActive) btn.classList.add('active');
      if (isLeft) btn.classList.add('view-tab--left');
      if (isRight) btn.classList.add('view-tab--right');

      const count = Array.isArray(view.jobNames) ? view.jobNames.length : 0;
      const sideBadge = (isLeft && isRight)
        ? '<span class="view-tab__side">L/R</span>'
        : isLeft
          ? '<span class="view-tab__side">L</span>'
          : isRight
            ? '<span class="view-tab__side">R</span>'
            : '';

      btn.innerHTML = `${sideBadge}<span>${escapeHtml(view.name)}</span><span class="view-tab__count">${count}</span>`;
      btn.addEventListener('click', () => onViewTabClick(view.name));
      fragment.appendChild(btn);
    });
    dom.viewTabs.replaceChildren(fragment);
  }

  // Update Left / Right pane selects
  populatePaneSelect(dom.paneLeftSelect, viewState.leftView);
  populatePaneSelect(dom.paneRightSelect, viewState.rightView);
}

function populatePaneSelect(selectEl, selectedValue) {
  if (!selectEl) return;
  const currentOptions = [...selectEl.options].map(o => o.value).join('|');
  const nextOptions = availableViews.map(v => v.name).join('|');
  if (currentOptions !== nextOptions) {
    selectEl.innerHTML = '';
    availableViews.forEach(v => {
      const opt = document.createElement('option');
      opt.value = v.name;
      opt.textContent = v.name;
      selectEl.appendChild(opt);
    });
  }
  if (selectedValue && selectEl.value !== selectedValue) {
    selectEl.value = selectedValue;
  }
}

/* ------------------------------------------------------------------ *
 * Grid size
 * ------------------------------------------------------------------ */
async function setGridSize(size) {
  if (!GridPreference.isValidGridSize(size)) return;

  preferredGridSize = size;
  GridPreference.saveGridSize(localStorage, size);
  if (size !== settings.gridSize) applyGridSize(size);

  try {
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gridSize: size }),
      keepalive: true
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (error) {
    console.error('Error saving grid size', error);
  }
}

function applyGridSize(size) {
  settings.gridSize = size;
  dom.gridBtns.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.grid === size);
  });
  Object.values(panes).forEach(pane => {
    if (pane.gridEl) pane.gridEl.className = `card-grid grid-${size}`;
    pane.page = 1;
  });
  rebuildAndRenderBoards({ rebuild: true });
  if (dataInterval) startRotation();
}

function getPageSize(paneKey) {
  if (viewState.mode === 'dual' && paneKey !== 'single') {
    return DUAL_GRID_CAPACITY[settings.gridSize] || 8;
  }
  return GridPreference.getGridCapacity(settings.gridSize);
}

/* ------------------------------------------------------------------ *
 * Data Fetching
 * ------------------------------------------------------------------ */
async function fetchDashboardData() {
  try {
    const res = await fetch('/api/dashboard/state', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const state = await res.json();

    if (state.serverTime) clockOffset = state.serverTime - Date.now();
    lastPollAt = state.lastPollAt || null;

    let gridChanged = false;
    if (state.settings && state.settings.gridSize) {
      const nextGridSize = GridPreference.resolveGridSize(
        preferredGridSize,
        state.settings.gridSize,
        settings.gridSize
      );
      gridChanged = settings.gridSize !== nextGridSize;
      settings.gridSize = nextGridSize;
      if (gridChanged) {
        dom.gridBtns.forEach(btn => {
          btn.classList.toggle('active', btn.dataset.grid === settings.gridSize);
        });
        Object.values(panes).forEach(pane => {
          if (pane.gridEl) pane.gridEl.className = `card-grid grid-${settings.gridSize}`;
          pane.page = 1;
        });
      }
    }
    if (state.settings && state.settings.autoRotateInterval) {
      const changed = settings.autoRotateInterval !== state.settings.autoRotateInterval;
      settings.autoRotateInterval = state.settings.autoRotateInterval;
      if (changed) startRotation();
    }

    configuredCards = Array.isArray(state.cards) ? state.cards : [];
    jobsByName = state.jobs || {};
    activeTriggers = Array.isArray(state.triggers) ? state.triggers : [];

    availableViews = ViewPreference.normalizeViews(state.views, configuredCards);
    viewState = ViewPreference.resolveViewState(viewState, availableViews);

    syncViewControls();
    rebuildAndRenderBoards({ rebuild: gridChanged });
    if (gridChanged) startRotation();

    updateActiveRunsChip();
    checkCompletedTriggers();
    updateAiStatusChip(state.aiStatus);
    updateFreshnessLabel();
  } catch (e) {
    console.error('Error fetching dashboard data', e);
    updateFreshnessLabel(e.message);
  }
}

function updateAiStatusChip(aiStatus) {
  if (!dom.aiStatusChip || !dom.aiStatusLabel) return;

  const model = (aiStatus && aiStatus.model) || 'LLM';
  const message = (aiStatus && aiStatus.message) || '';
  let stateClass = 'ai-status-chip--unknown';
  let label = `AI: ${model}`;

  if (!aiStatus || aiStatus.checkedAt == null) {
    stateClass = 'ai-status-chip--unknown';
    label = 'AI: checking...';
  } else if (aiStatus.connected) {
    stateClass = 'ai-status-chip--ok';
    label = `AI: ${model}`;
  } else if (/not configured/i.test(message)) {
    stateClass = 'ai-status-chip--unknown';
    label = 'AI: not set';
  } else {
    stateClass = 'ai-status-chip--down';
    label = `AI: down`;
  }

  dom.aiStatusChip.classList.remove(
    'ai-status-chip--ok',
    'ai-status-chip--down',
    'ai-status-chip--unknown'
  );
  dom.aiStatusChip.classList.add(stateClass);
  dom.aiStatusLabel.textContent = label;
  dom.aiStatusChip.title = message
    ? `AI model status: ${message}`
    : 'AI model status';
}

function rebuildAndRenderBoards({ rebuild = false } = {}) {
  // Build full deduped card set for the global "Latest completed" highlight
  const allJobSet = new Map();
  availableViews.forEach(view => {
    const viewCards = ViewPreference.buildCardsForView(view.name, availableViews, configuredCards, jobsByName);
    viewCards.forEach(card => {
      if (!allJobSet.has(card.jobName)) allJobSet.set(card.jobName, card);
    });
  });
  allKnownCards = [...allJobSet.values()];
  computeLatestFinished();

  if (viewState.mode === 'single') {
    const prevIds = panes.single.cards.map(c => c.id).join('|');
    panes.single.cards = ViewPreference.buildCardsForView(
      viewState.activeView,
      availableViews,
      configuredCards,
      jobsByName
    );
    const idsChanged = prevIds !== panes.single.cards.map(c => c.id).join('|');
    renderPane(panes.single, panes.single.page, { rebuild: rebuild || idsChanged });
  } else {
    const prevLeft = panes.left.cards.map(c => c.id).join('|');
    panes.left.cards = ViewPreference.buildCardsForView(
      viewState.leftView,
      availableViews,
      configuredCards,
      jobsByName
    );
    const leftChanged = prevLeft !== panes.left.cards.map(c => c.id).join('|');
    renderPane(panes.left, panes.left.page, { rebuild: rebuild || leftChanged });

    const prevRight = panes.right.cards.map(c => c.id).join('|');
    panes.right.cards = ViewPreference.buildCardsForView(
      viewState.rightView,
      availableViews,
      configuredCards,
      jobsByName
    );
    const rightChanged = prevRight !== panes.right.cards.map(c => c.id).join('|');
    renderPane(panes.right, panes.right.page, { rebuild: rebuild || rightChanged });
  }
}

function updateFreshnessLabel(errorMessage) {
  if (!dom.lastUpdated) return;
  const stale = lastPollAt && (now() - lastPollAt) > STALE_DATA_MS;

  if (errorMessage) {
    dom.lastUpdated.textContent = `⚠️ Connection failed (${errorMessage})`;
    dom.lastUpdated.classList.add('last-updated--stale');
  } else if (stale) {
    dom.lastUpdated.textContent = `⚠️ Data is stale - ${formatRelativeTime(lastPollAt)}`;
    dom.lastUpdated.classList.add('last-updated--stale');
  } else {
    dom.lastUpdated.textContent = `Last updated: ${new Date(now()).toLocaleTimeString('en-US')}`;
    dom.lastUpdated.classList.remove('last-updated--stale');
  }
}

/* ------------------------------------------------------------------ *
 * "Most recently finished test" highlight
 * ------------------------------------------------------------------ */
function getFinishedAt(card) {
  const b = card.lastCompleted;
  if (b && b.timestamp) return b.timestamp + (b.duration || 0);
  const lb = card.lastBuild;
  if (lb && lb.timestamp && lb.result && !lb.building) return lb.timestamp + (lb.duration || 0);
  return null;
}

function computeLatestFinished() {
  latestCardId = null;
  latestFinishedAt = null;

  allKnownCards.forEach(card => {
    const finishedAt = getFinishedAt(card);
    if (finishedAt && (latestFinishedAt === null || finishedAt > latestFinishedAt)) {
      latestFinishedAt = finishedAt;
      latestCardId = card.id;
    }
  });

  if (latestFinishedAt === null || (now() - latestFinishedAt) > RECENT_HIGHLIGHT_MS) {
    latestCardId = null;
    latestFinishedAt = null;
  }
  updateLatestChip();
}

function isHighlighted(card) {
  return latestCardId !== null && card.id === latestCardId;
}

function updateLatestChip() {
  if (!dom.latestChip) return;
  if (!latestCardId) {
    dom.latestChip.style.display = 'none';
    return;
  }
  const card = allKnownCards.find(c => c.id === latestCardId);
  if (!card) {
    dom.latestChip.style.display = 'none';
    return;
  }
  const result = (card.lastCompleted && card.lastCompleted.result) || (card.lastBuild && card.lastBuild.result) || '';
  dom.latestChip.style.display = 'inline-flex';
  dom.latestChip.dataset.result = result.toLowerCase();
  dom.latestChip.textContent = `🆕 Latest completed: ${card.alias || card.jobName} - ${formatRelativeTime(latestFinishedAt)}`;
  dom.latestChip.title = `Completed at ${new Date(latestFinishedAt).toLocaleString('en-US')}`;
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */
function getActiveTriggerForJob(jobName) {
  return activeTriggers.find(
    t => t.jobName === jobName && (t.state === 'QUEUED' || t.state === 'BUILDING')
  ) || null;
}

function getPaneViewName(paneKey) {
  if (paneKey === 'left') return viewState.leftView;
  if (paneKey === 'right') return viewState.rightView;
  return viewState.activeView;
}

function renderPane(pane, pageNum, { rebuild = false } = {}) {
  const pageSize = getPageSize(pane.key);
  const totalPages = Math.max(1, Math.ceil(pane.cards.length / pageSize));

  if (pageNum > totalPages) pageNum = 1;
  if (pageNum < 1) pageNum = totalPages;
  const pageChanged = pageNum !== pane.page;
  pane.page = pageNum;

  if (pane.key === 'single') {
    dom.pageCurrent.textContent = pane.page;
    dom.pageTotal.textContent = totalPages;
  } else if (pane.key === 'left') {
    dom.paneLeftCount.textContent = pane.cards.length;
    dom.paneLeftPage.textContent = `${pane.page} / ${totalPages}`;
  } else if (pane.key === 'right') {
    dom.paneRightCount.textContent = pane.cards.length;
    dom.paneRightPage.textContent = `${pane.page} / ${totalPages}`;
  }

  const start = (pane.page - 1) * pageSize;
  const pageCards = pane.cards.slice(start, start + pageSize);
  const wantIds = pageCards.map(c => c.id);
  const haveIds = [...pane.gridEl.children].map(el => el.dataset.id);
  const structureChanged = rebuild || pageChanged || wantIds.join('|') !== haveIds.join('|');

  if (structureChanged) {
    const liveIds = new Set(pane.cards.map(c => c.id));
    [...pane.cardNodes.keys()].forEach(id => {
      if (!liveIds.has(id)) pane.cardNodes.delete(id);
    });

    if (pageCards.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'board-empty';
      empty.textContent = `No jobs found in "${getPaneViewName(pane.key)}"`;
      pane.gridEl.replaceChildren(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    pageCards.forEach((card, index) => {
      let node = pane.cardNodes.get(card.id);
      if (!node) {
        node = createCardNode(card, pane.key);
        pane.cardNodes.set(card.id, node);
      }
      node.el.style.animationDelay = `${Math.min(index, 12) * 0.04}s`;
      node.el.classList.remove('card--entering');
      fragment.appendChild(node.el);
    });
    pane.gridEl.replaceChildren(fragment);
  }

  pageCards.forEach(card => updateCardNode(pane.cardNodes.get(card.id), card, pane.key));

  if (structureChanged) {
    void pane.gridEl.offsetWidth;
    pageCards.forEach(card => {
      const node = pane.cardNodes.get(card.id);
      if (node) node.el.classList.add('card--entering');
    });
  }

  const palette = readChartPalette();
  pageCards.forEach(card => {
    const node = pane.cardNodes.get(card.id);
    if (node) drawTrendChart(node.canvas, TrendHistory.prepareTrendBuilds(card.builds), palette, structureChanged);
  });
}

function createCardNode(card, paneKey) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.id = card.id;
  el.innerHTML = `
    <div class="card__status-bar"></div>
    <div class="card__body">
      <div class="card__header">
        <span class="card__name"></span>
        <div class="card__header-right">
          <span class="card__build-number"></span>
          <button type="button" class="card__trigger-btn" title="Discover image with AI &amp; run test">▶ Run</button>
        </div>
      </div>
      <div class="card__status-row">
        <span class="card__status-label"></span>
        <span class="card__trigger-badge" hidden></span>
        <span class="card__latest-badge">🆕 Just finished</span>
      </div>
      <div class="card__console" data-ref="console" hidden>
        <span class="card__console-prompt">&gt;_</span>
        <span class="card__console-text"></span>
        <span class="card__console-result"></span>
      </div>
      <div class="card__info">
        <div class="card__info-item">
          <span class="label">✅ Last success</span>
          <span class="value" data-ref="success"></span>
        </div>
        <div class="card__info-item">
          <span class="label">❌ Last failure</span>
          <span class="value" data-ref="failure"></span>
        </div>
        <div class="card__info-item card__info-item--duration">
          <span class="label">⏱ Last duration</span>
          <span class="value" data-ref="duration"></span>
        </div>
      </div>
      <div class="card__node-row">
        <span class="card__node"></span>
      </div>
      <div class="card__trend">
        <canvas class="trend-canvas"></canvas>
      </div>
    </div>
  `;

  const node = {
    el,
    paneKey,
    cardRef: card,
    canvas: el.querySelector('.trend-canvas'),
    name: el.querySelector('.card__name'),
    buildNumber: el.querySelector('.card__build-number'),
    triggerBtn: el.querySelector('.card__trigger-btn'),
    triggerBadge: el.querySelector('.card__trigger-badge'),
    statusLabel: el.querySelector('.card__status-label'),
    console: el.querySelector('[data-ref="console"]'),
    consoleText: el.querySelector('.card__console-text'),
    consoleResult: el.querySelector('.card__console-result'),
    success: el.querySelector('[data-ref="success"]'),
    failure: el.querySelector('[data-ref="failure"]'),
    duration: el.querySelector('[data-ref="duration"]'),
    node: el.querySelector('.card__node')
  };

  node.triggerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onCardTriggerButtonClick(node);
  });

  return node;
}

function setCardTriggerButton(node, mode, meta = {}) {
  if (!node || !node.triggerBtn) return;
  node.triggerBtn.classList.remove('card__trigger-btn--stop', 'card__trigger-btn--busy');
  node.triggerBtn.disabled = false;
  node.triggerMode = mode;

  if (mode === 'stop') {
    node.triggerBtn.classList.add('card__trigger-btn--stop');
    node.triggerBtn.textContent = '⏹ Stop';
    node.triggerBtn.title = meta.title || 'Stop the running test';
    return;
  }

  if (mode === 'stopping') {
    node.triggerBtn.classList.add('card__trigger-btn--busy');
    node.triggerBtn.disabled = true;
    node.triggerBtn.textContent = 'Stopping…';
    node.triggerBtn.title = 'Stopping the running test';
    return;
  }

  node.triggerBtn.textContent = '▶ Run';
  node.triggerBtn.title = 'Discover image with AI & run test';
}

async function onCardTriggerButtonClick(node) {
  const card = node.cardRef;
  if (!card) return;

  if (node.triggerMode === 'stop') {
    await stopCardTest(node, card);
    return;
  }

  openTriggerModal(card, getPaneViewName(node.paneKey));
}

async function stopCardTest(node, card) {
  const activeRun = getActiveTriggerForJob(card.jobName);
  setCardTriggerButton(node, 'stopping');

  try {
    if (activeRun && activeRun.id) {
      const res = await fetch(`/api/triggers/${encodeURIComponent(activeRun.id)}/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showToast(`Stopping ${card.alias || card.jobName}…`, 'success');
    } else if (card.lastBuild && card.lastBuild.building && card.lastBuild.number) {
      const res = await fetch('/api/jenkins/stop-build', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobName: card.jobName,
          buildNumber: card.lastBuild.number
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showToast(`Stopping build #${card.lastBuild.number}…`, 'success');
    } else {
      showToast('No running test to stop', 'error');
      setCardTriggerButton(node, 'run');
      return;
    }

    await fetchDashboardData();
  } catch (err) {
    console.error('Stop test failed:', err);
    showToast(`Stop failed: ${err.message}`, 'error');
    updateCardTriggerButtonState(node, card);
  }
}

function updateCardTriggerButtonState(node, card) {
  const activeRun = getActiveTriggerForJob(card.jobName);
  const jenkinsBuilding = isBuildRunning(card);
  if (activeRun || jenkinsBuilding) {
    setCardTriggerButton(node, 'stop', {
      title: activeRun
        ? (activeRun.state === 'QUEUED'
          ? 'Cancel queued AI test'
          : `Stop running AI test${activeRun.buildNumber ? ' #' + activeRun.buildNumber : ''}`)
        : `Stop Jenkins build #${card.lastBuild.number}`
    });
  } else {
    setCardTriggerButton(node, 'run');
  }
}

function updateCardNode(node, card, paneKey) {
  if (!node) return;
  node.cardRef = card;
  node.paneKey = paneKey;

  const statusClass = getStatusClass(card);
  const isOffline = !!card.nodeOffline;
  const highlighted = isHighlighted(card);

  node.el.className = `card card--${statusClass}` +
    (isOffline ? ' card--offline' : '') +
    (highlighted ? ' card--latest' : '') +
    (node.el.classList.contains('card--entering') ? ' card--entering' : '');
  node.el.dataset.id = card.id;
  node.el.dataset.activity = isBuildRunning(card) ? 'building' : 'idle';

  const displayName = card.alias || card.jobName || '(Unnamed)';
  setText(node.name, displayName);
  node.name.title = card.jobName || displayName;

  setText(node.buildNumber, card.lastBuild ? `#${card.lastBuild.number}` : '#-');
  setText(node.statusLabel, getStatusLabel(card));

  const activeRun = getActiveTriggerForJob(card.jobName);
  if (activeRun) {
    node.triggerBadge.hidden = false;
    setText(
      node.triggerBadge,
      activeRun.state === 'QUEUED'
        ? '🤖 Queued'
        : (activeRun.stopRequestedAt
          ? `⏹ Stopping #${activeRun.buildNumber || ''}`
          : `🤖 Running #${activeRun.buildNumber || ''}`)
    );
  } else {
    node.triggerBadge.hidden = true;
  }

  if (node.triggerMode !== 'stopping') {
    updateCardTriggerButtonState(node, card);
  }

  const consoleStatus = isBuildRunning(card) && card.consoleStatus;
  const consoleText = consoleStatus && consoleStatus.text ? consoleStatus.text : '';
  const resultMatch = consoleText.match(/\|\s*(PASS|FAIL|SKIP|NOT RUN)\s*\|?\s*$/i);
  const consoleMessage = resultMatch
    ? consoleText.slice(0, resultMatch.index).trimEnd()
    : consoleText;
  const consoleResult = resultMatch ? `| ${resultMatch[1].toUpperCase()} |` : '';
  node.console.hidden = !consoleText;
  node.console.dataset.result = consoleStatus && consoleStatus.result ? consoleStatus.result : '';
  setText(node.consoleText, consoleMessage);
  setText(node.consoleResult, consoleResult);
  node.consoleResult.hidden = !consoleResult;
  node.console.title = consoleText;

  setText(node.success, card.lastSuccessful
    ? `#${card.lastSuccessful.number} (${formatRelativeTime(card.lastSuccessful.timestamp)})`
    : 'N/A');
  node.success.title = card.lastSuccessful ? new Date(card.lastSuccessful.timestamp).toLocaleString('en-US') : '';

  setText(node.failure, card.lastFailed
    ? `#${card.lastFailed.number} (${formatRelativeTime(card.lastFailed.timestamp)})`
    : 'N/A');
  node.failure.title = card.lastFailed ? new Date(card.lastFailed.timestamp).toLocaleString('en-US') : '';

  setText(node.duration, formatDuration(getDisplayDuration(card)));

  const nodeLabel = card.nodeName && card.nodeName !== 'Unknown' ? card.nodeName : '';
  setText(node.node, `${isOffline ? '🔌🔴' : '🔌🟢'} ${isOffline ? 'Offline' : 'Online'}${nodeLabel ? ' - ' + nodeLabel : ''}`);
  node.node.classList.toggle('card__node--offline', isOffline);
}

function setText(el, value) {
  if (el.textContent !== value) el.textContent = value;
}

function getDisplayDuration(card) {
  if (card.lastBuild && !card.lastBuild.building && card.lastBuild.duration) {
    return card.lastBuild.duration;
  }
  return card.lastDuration || (card.lastCompleted && card.lastCompleted.duration) || null;
}

/* ------------------------------------------------------------------ *
 * AI Image Discovery & Test Trigger Modal
 * ------------------------------------------------------------------ */
function abortPendingTriggerRequests() {
  discoveryRequestSeq += 1;
  previewRequestSeq += 1;
  if (discoveryAbortController) {
    discoveryAbortController.abort();
    discoveryAbortController = null;
  }
  if (previewAbortController) {
    previewAbortController.abort();
    previewAbortController = null;
  }
}

function isTriggerJobDisabled() {
  return Boolean(
    triggerDiscoveryData &&
    triggerDiscoveryData.jenkinsJob &&
    triggerDiscoveryData.jenkinsJob.buildable === false
  );
}

function renderDefaultParamsHint() {
  const paramDefs = (triggerDiscoveryData && triggerDiscoveryData.jenkinsJob && triggerDiscoveryData.jenkinsJob.parameterDefinitions) || [];
  dom.triggerParamsSection.style.display = 'block';
  dom.triggerParamsBody.innerHTML = paramDefs.length
    ? `<p class="trigger-params-hint">Target Jenkins job defines ${paramDefs.length} parameter${paramDefs.length === 1 ? '' : 's'} (${escapeHtml(paramDefs.map(p => p.name).join(', '))}). Click "Inspect AI Mapping" to review/edit, or trigger directly to let AI populate them automatically.</p>`
    : '<p class="trigger-params-hint">Target Jenkins job has no configurable parameters; triggering will launch a standard build.</p>';
}

function openTriggerModal(card, viewName) {
  abortPendingTriggerRequests();
  triggerModalCard = {
    jobName: card.jobName,
    alias: card.alias || card.jobName,
    viewName: viewName || ''
  };
  triggerDiscoveryData = null;
  selectedImageCandidate = null;
  previewedMapping = null;

  stopRotation();
  dom.triggerModalTitle.textContent = `Run Test — ${triggerModalCard.alias}`;
  dom.triggerModalSubtitle.textContent = `Jenkins Job: ${triggerModalCard.jobName}${triggerModalCard.viewName ? ` (${triggerModalCard.viewName})` : ''}`;
  dom.triggerModal.style.display = 'flex';
  dom.triggerSubmitBtn.disabled = true;
  dom.triggerSubmitBtn.textContent = '▶ Run Full Test Suite';
  dom.triggerSelectedSummary.textContent = 'Scanning available images...';

  loadTriggerDiscovery(triggerModalCard, { refresh: false });
}

function closeTriggerModal() {
  abortPendingTriggerRequests();
  dom.triggerModal.style.display = 'none';
  triggerModalCard = null;
  triggerDiscoveryData = null;
  selectedImageCandidate = null;
  previewedMapping = null;
  checkCompletedTriggers();
  if (!isAnyModalOpen()) {
    startRotation();
  }
}

async function loadTriggerDiscovery(cardInfo, { refresh = false } = {}) {
  abortPendingTriggerRequests();
  const reqSeq = ++discoveryRequestSeq;
  const controller = new AbortController();
  discoveryAbortController = controller;

  previewedMapping = null;
  selectedImageCandidate = null;
  dom.triggerLoading.style.display = 'flex';
  dom.triggerLoadingText.textContent = refresh
    ? 'Re-scanning SSH image server and querying AI model...'
    : 'Connecting via SSH to scan image server and querying AI model...';
  dom.triggerError.style.display = 'none';
  dom.triggerResults.style.display = 'none';
  dom.triggerRefreshBtn.disabled = true;
  dom.triggerSubmitBtn.disabled = true;

  try {
    const res = await fetch('/api/ai/discover-images', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobName: cardInfo.jobName,
        alias: cardInfo.alias,
        viewName: cardInfo.viewName,
        refresh
      }),
      signal: controller.signal
    });
    const data = await res.json();
    if (reqSeq !== discoveryRequestSeq || !triggerModalCard) return;
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    triggerDiscoveryData = data;
    renderTriggerDiscovery(data);
  } catch (err) {
    if (err.name === 'AbortError' || reqSeq !== discoveryRequestSeq || !triggerModalCard) return;
    dom.triggerError.textContent = `Failed to discover images: ${err.message}`;
    dom.triggerError.style.display = 'block';
    dom.triggerSelectedSummary.textContent = 'Discovery failed';
  } finally {
    if (reqSeq === discoveryRequestSeq) {
      discoveryAbortController = null;
      dom.triggerLoading.style.display = 'none';
      dom.triggerRefreshBtn.disabled = false;
    }
  }
}

function renderTriggerDiscovery(data) {
  dom.triggerResults.style.display = 'block';
  previewedMapping = null;

  // Busy or disabled warning
  if (data.jenkinsJob && data.jenkinsJob.buildable === false) {
    dom.triggerBusyWarning.textContent = 'This Jenkins job is currently disabled and cannot be triggered.';
    dom.triggerBusyWarning.style.display = 'block';
  } else if (data.jenkinsJob && (data.jenkinsJob.building || data.jenkinsJob.inQueue)) {
    dom.triggerBusyWarning.textContent = data.jenkinsJob.building
      ? `Note: Build #${data.jenkinsJob.lastBuildNumber || ''} is currently running on Jenkins. Triggering now will place the new test in the Jenkins build queue.`
      : 'Note: This job already has a build queued on Jenkins.';
    dom.triggerBusyWarning.style.display = 'block';
  } else {
    dom.triggerBusyWarning.style.display = 'none';
  }

  // Latest recommendation box
  const latest = data.latestRecommendation;
  if (latest) {
    dom.triggerLatestBox.style.display = 'block';
    dom.triggerAiModel.textContent = data.usedAi
      ? `AI: ${data.model || 'LLM'}`
      : 'SSH Auto-Match';
    dom.triggerLatestTitle.textContent = `${latest.osJobDir}  •  Build #${latest.buildId}  (Kernel ${latest.kernel})`;
    dom.triggerLatestMeta.textContent = `${latest.imageFile} (${formatBytes(latest.sizeBytes)}) • ${latest.modifiedAt ? new Date(latest.modifiedAt).toLocaleString('en-US') : 'Unknown date'}`;
    dom.triggerLatestReason.textContent = latest.reason || '';
  } else {
    dom.triggerLatestBox.style.display = 'none';
  }

  // Kernels list (latest current-month build per kernel)
  const kernels = Array.isArray(data.kernels) ? data.kernels : [];
  dom.triggerKernels.innerHTML = '';

  if (!kernels.length) {
    dom.triggerKernels.innerHTML = '<div class="modal-alert modal-alert--warning">No matching software images were found on the SSH image server for this board. Verify the SSH settings and board job name.</div>';
    dom.triggerParamsSection.style.display = 'none';
    dom.triggerSubmitBtn.disabled = true;
    dom.triggerSelectedSummary.textContent = 'No matching image found';
    return;
  }

  const defaultCandidateId = latest ? latest.candidateId : (kernels[0].versions[0] && kernels[0].versions[0].candidateId);

  kernels.forEach(group => {
    const groupEl = document.createElement('div');
    groupEl.className = 'kernel-group';

    const header = document.createElement('div');
    header.className = 'kernel-group__header';
    header.innerHTML = `
      <span class="kernel-group__badge">Kernel ${escapeHtml(group.kernel)}</span>
      <span class="kernel-group__job">${escapeHtml(group.osJobDir || '')}</span>
      <span class="kernel-group__count">${group.versions.length} version${group.versions.length === 1 ? '' : 's'}</span>
    `;
    groupEl.appendChild(header);

    const listEl = document.createElement('div');
    listEl.className = 'version-list';

    group.versions.forEach((ver, idx) => {
      const optionEl = document.createElement('label');
      optionEl.className = 'version-option';
      optionEl.dataset.candidateId = ver.candidateId;
      const isLatestMatch = latest && latest.candidateId === ver.candidateId;
      const isChecked = ver.candidateId === defaultCandidateId;

      optionEl.innerHTML = `
        <input type="radio" name="selected-image" value="${escapeHtml(ver.candidateId)}" ${isChecked ? 'checked' : ''}>
        <div class="version-option__body">
          <div class="version-option__top">
            <strong>Build #${escapeHtml(ver.buildId)}</strong>
            ${idx === 0 ? '<span class="version-tag version-tag--newest">Newest in kernel</span>' : ''}
            ${isLatestMatch ? '<span class="version-tag version-tag--recommended">⭐ Recommended</span>' : ''}
            <span class="version-option__date">${escapeHtml(ver.modifiedAt ? new Date(ver.modifiedAt).toLocaleString('en-US') : '')}</span>
          </div>
          <div class="version-option__file">${escapeHtml(ver.imageFile)} <span class="version-option__size">(${escapeHtml(formatBytes(ver.sizeBytes))})</span></div>
          <div class="version-option__path" title="${escapeHtml(ver.jenkinsWebPath)}">${escapeHtml(ver.jenkinsWebPath)}</div>
        </div>
      `;

      const radio = optionEl.querySelector('input[type="radio"]');
      radio.addEventListener('change', () => selectImageVersion(ver));
      if (isChecked) {
        optionEl.classList.add('version-option--selected');
      }
      listEl.appendChild(optionEl);
    });

    groupEl.appendChild(listEl);
    dom.triggerKernels.appendChild(groupEl);
  });

  renderDefaultParamsHint();

  // Select default candidate
  const initialCandidate = kernels
    .flatMap(k => k.versions)
    .find(v => v.candidateId === defaultCandidateId) || kernels[0].versions[0];
  if (initialCandidate) {
    selectImageVersion(initialCandidate);
  }
}

function selectImageVersion(version) {
  const changed = !selectedImageCandidate || selectedImageCandidate.candidateId !== version.candidateId;
  selectedImageCandidate = version;
  if (changed) {
    previewRequestSeq += 1;
    if (previewAbortController) {
      previewAbortController.abort();
      previewAbortController = null;
    }
    previewedMapping = null;
    dom.triggerPreviewBtn.disabled = false;
    dom.triggerPreviewBtn.textContent = 'Inspect AI Mapping';
    renderDefaultParamsHint();
  }
  dom.triggerKernels.querySelectorAll('.version-option').forEach(el => {
    el.classList.toggle('version-option--selected', el.dataset.candidateId === version.candidateId);
  });
  dom.triggerSelectedSummary.textContent = `Selected: Kernel ${version.kernel} • Build #${version.buildId} (${version.osJobDir})`;
  dom.triggerSubmitBtn.disabled = isTriggerJobDisabled();
}

function renderEditableParamPreview(data, candidateId) {
  const defs = Array.isArray(data.parameterDefinitions) ? data.parameterDefinitions : [];
  const mapped = { ...(data.mappedParameters || {}) };
  previewedMapping = {
    candidateId,
    parameters: mapped,
    reasoning: data.reasoning || '',
    usedAi: Boolean(data.usedAi)
  };

  const keys = defs.length ? defs.map(d => d.name) : Object.keys(mapped);
  if (!keys.length) {
    dom.triggerParamsBody.innerHTML = `<p class="trigger-params-hint">${escapeHtml(data.reasoning || 'No build parameters will be passed.')}</p>`;
    return;
  }

  const defMap = new Map(defs.map(d => [d.name, d]));
  const reasonEl = document.createElement('p');
  reasonEl.className = 'trigger-params-reason';
  reasonEl.textContent = data.reasoning || '';

  const listEl = document.createElement('div');
  listEl.className = 'param-preview-list';

  keys.forEach(name => {
    const def = defMap.get(name) || {};
    const currentVal = mapped[name] !== undefined ? mapped[name] : (def.defaultValue !== undefined ? def.defaultValue : '');
    const row = document.createElement('div');
    row.className = 'param-preview-row';

    const label = document.createElement('code');
    label.textContent = name;
    label.title = def.description || name;
    row.appendChild(label);

    if (Array.isArray(def.choices) && def.choices.length > 0) {
      const select = document.createElement('select');
      select.className = 'param-preview-input param-preview-select';
      def.choices.forEach(choice => {
        const opt = document.createElement('option');
        opt.value = String(choice);
        opt.textContent = String(choice);
        if (String(choice) === String(currentVal)) opt.selected = true;
        select.appendChild(opt);
      });
      mapped[name] = select.value;
      select.addEventListener('change', () => {
        if (previewedMapping) previewedMapping.parameters[name] = select.value;
      });
      row.appendChild(select);
    } else if (String(def.type || '').includes('Boolean')) {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'param-preview-checkbox';
      checkbox.checked = currentVal === true || String(currentVal).toLowerCase() === 'true';
      mapped[name] = checkbox.checked;
      checkbox.addEventListener('change', () => {
        if (previewedMapping) previewedMapping.parameters[name] = checkbox.checked;
      });
      row.appendChild(checkbox);
    } else {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'param-preview-input';
      input.value = String(currentVal);
      mapped[name] = input.value;
      input.addEventListener('input', () => {
        if (previewedMapping) previewedMapping.parameters[name] = input.value;
      });
      row.appendChild(input);
    }

    listEl.appendChild(row);
  });

  dom.triggerParamsBody.replaceChildren(reasonEl, listEl);
}

async function previewAiTriggerMapping() {
  if (!triggerModalCard || !selectedImageCandidate) return;
  if (previewAbortController) {
    previewAbortController.abort();
  }
  const reqSeq = ++previewRequestSeq;
  const controller = new AbortController();
  previewAbortController = controller;
  const candidateId = selectedImageCandidate.candidateId;

  dom.triggerPreviewBtn.disabled = true;
  dom.triggerPreviewBtn.textContent = 'Analyzing...';
  dom.triggerParamsBody.innerHTML = '<p class="trigger-params-hint">Asking AI to map selected image onto Jenkins parameters...</p>';

  try {
    const res = await fetch('/api/ai/preview-trigger', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobName: triggerModalCard.jobName,
        selectedImage: selectedImageCandidate
      }),
      signal: controller.signal
    });
    const data = await res.json();
    if (reqSeq !== previewRequestSeq || !triggerModalCard || !selectedImageCandidate || selectedImageCandidate.candidateId !== candidateId) {
      return;
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    renderEditableParamPreview(data, candidateId);
  } catch (err) {
    if (err.name === 'AbortError' || reqSeq !== previewRequestSeq || !triggerModalCard) return;
    dom.triggerParamsBody.innerHTML = `<p class="modal-alert modal-alert--error">Preview failed: ${escapeHtml(err.message)}</p>`;
  } finally {
    if (reqSeq === previewRequestSeq) {
      previewAbortController = null;
      dom.triggerPreviewBtn.disabled = false;
      dom.triggerPreviewBtn.textContent = 'Inspect AI Mapping';
    }
  }
}

async function submitTriggerBuild() {
  if (!triggerModalCard || !selectedImageCandidate || isTriggerJobDisabled()) return;

  dom.triggerSubmitBtn.disabled = true;
  dom.triggerSubmitBtn.textContent = '⏳ Triggering via AI...';
  dom.triggerError.style.display = 'none';

  try {
    const payload = {
      jobName: triggerModalCard.jobName,
      alias: triggerModalCard.alias,
      selectedImage: selectedImageCandidate
    };
    if (previewedMapping && previewedMapping.candidateId === selectedImageCandidate.candidateId) {
      payload.mappedParameters = previewedMapping.parameters;
      payload.reasoning = previewedMapping.reasoning;
      payload.usedAi = previewedMapping.usedAi;
    }

    const res = await fetch('/api/ai/trigger-build', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    const alias = triggerModalCard.alias;
    const buildId = selectedImageCandidate.buildId;
    const kernel = selectedImageCandidate.kernel;
    closeTriggerModal();
    showToast(`Triggered "${alias}" with Kernel ${kernel} Build #${buildId}. Tracking until completion...`, 'success');
    await fetchDashboardData();
  } catch (err) {
    dom.triggerError.textContent = `Trigger failed: ${err.message}`;
    dom.triggerError.style.display = 'block';
    dom.triggerSubmitBtn.disabled = false;
    dom.triggerSubmitBtn.textContent = '▶ Run Full Test Suite';
  }
}

/* ------------------------------------------------------------------ *
 * Active Runs Chip & Completion Summary Popup
 * ------------------------------------------------------------------ */
function updateActiveRunsChip() {
  if (!dom.activeRunsChip) return;
  const running = activeTriggers.filter(t => t.state === 'QUEUED' || t.state === 'BUILDING');
  const completed = activeTriggers.filter(t => t.state === 'COMPLETED');

  if (running.length > 0) {
    dom.activeRunsChip.style.display = 'inline-flex';
    dom.activeRunsChip.className = 'runs-chip runs-chip--active';
    dom.activeRunsChip.textContent = `🤖 ${running.length} AI test run${running.length === 1 ? '' : 's'} active`;
    dom.activeRunsChip.title = running.map(r => `${r.alias}: ${r.state}${r.buildNumber ? ' #' + r.buildNumber : ''}`).join('\n');
  } else if (completed.length > 0) {
    dom.activeRunsChip.style.display = 'inline-flex';
    dom.activeRunsChip.className = 'runs-chip';
    dom.activeRunsChip.textContent = `📋 Last AI summary (${completed[0].alias})`;
    dom.activeRunsChip.title = 'Click to view the latest test run summary';
  } else {
    dom.activeRunsChip.style.display = 'none';
  }
}

function onActiveRunsChipClick() {
  const latestCompleted = activeTriggers.find(t => t.state === 'COMPLETED');
  if (latestCompleted) {
    openSummaryModal(latestCompleted);
  } else {
    const running = activeTriggers.filter(t => t.state === 'QUEUED' || t.state === 'BUILDING');
    if (running.length) {
      showToast(`In progress: ${running.map(r => `${r.alias} (${r.state})`).join(', ')}`, 'success');
    }
  }
}

function checkCompletedTriggers() {
  if (isAnyModalOpen()) return;
  const nextCompleted = activeTriggers.find(
    t => t.state === 'COMPLETED' && !t.acknowledged && !dismissedTriggerIds.has(t.id)
  );
  if (nextCompleted) {
    openSummaryModal(nextCompleted);
  }
}

function openSummaryModal(triggerRecord) {
  activeSummaryTriggerId = triggerRecord.id;
  stopRotation();

  const summary = triggerRecord.summary || {};
  const result = String(summary.result || 'COMPLETED').toUpperCase();
  const img = triggerRecord.selectedImage || {};

  dom.summaryModalTitle.textContent = `Test Summary — ${triggerRecord.alias || triggerRecord.jobName}`;
  dom.summaryModalSubtitle.textContent = `${triggerRecord.jobName}${triggerRecord.buildNumber ? ` • Build #${triggerRecord.buildNumber}` : ''}`;

  dom.summaryResultBadge.textContent = result;
  dom.summaryResultBadge.dataset.result = result.toLowerCase();

  const metaParts = [];
  if (img.osJobDir) metaParts.push(`Image: ${img.osJobDir} #${img.buildId || ''}`);
  if (img.kernel) metaParts.push(`Kernel: ${img.kernel}`);
  if (summary.duration) metaParts.push(`Duration: ${formatDuration(summary.duration)}`);
  dom.summaryMeta.textContent = metaParts.join('  •  ');

  dom.summaryTotal.textContent = summary.total != null ? summary.total : 0;
  dom.summaryPassed.textContent = summary.passed != null ? summary.passed : 0;
  dom.summaryFailed.textContent = summary.failed != null ? summary.failed : 0;
  dom.summarySkipped.textContent = summary.skipped != null ? summary.skipped : 0;

  const failedCases = Array.isArray(summary.failedCases) ? summary.failedCases : [];
  if (failedCases.length > 0) {
    dom.summaryFailedSection.style.display = 'block';
    dom.summaryFailedList.innerHTML = failedCases
      .map(name => `<li>${escapeHtml(name)}</li>`)
      .join('');
  } else {
    dom.summaryFailedSection.style.display = 'none';
    dom.summaryFailedList.innerHTML = '';
  }

  const buildUrl = summary.buildUrl || triggerRecord.buildUrl;
  if (buildUrl) {
    dom.summaryJenkinsLink.href = buildUrl;
    dom.summaryJenkinsLink.style.display = 'inline-flex';
  } else {
    dom.summaryJenkinsLink.style.display = 'none';
  }

  dom.summaryModal.style.display = 'flex';
}

async function closeSummaryModal() {
  const idToAck = activeSummaryTriggerId;
  activeSummaryTriggerId = null;
  dom.summaryModal.style.display = 'none';

  if (idToAck) {
    dismissedTriggerIds.add(idToAck);
    fetch(`/api/triggers/${encodeURIComponent(idToAck)}/ack`, { method: 'POST' }).catch(() => {});
  }

  checkCompletedTriggers();
  if (!isAnyModalOpen()) {
    startRotation();
  }
}

/* ------------------------------------------------------------------ *
 * Status mapping (Jenkins ball colours)
 * ------------------------------------------------------------------ */
function getStatusClass(card) {
  const color = card.status || '';
  if (card.lastBuild && card.lastBuild.building) return 'building';
  if (!color) return 'not-built';
  if (color.endsWith('_anime')) return 'building';
  if (color.startsWith('blue')) return 'success';
  if (color.startsWith('red')) return 'failure';
  if (color.startsWith('yellow')) return 'unstable';
  if (color === 'aborted') return 'aborted';
  if (color === 'disabled') return 'disabled';
  return 'not-built';
}

function isBuildRunning(card) {
  return !!(card.lastBuild && card.lastBuild.building);
}

function getStatusLabel(card) {
  return isBuildRunning(card) ? 'BUILDING' : 'IDLE';
}

/* ------------------------------------------------------------------ *
 * Formatting
 * ------------------------------------------------------------------ */
function formatDuration(ms) {
  if (!ms || ms < 0) return 'N/A';
  const totalSecs = Math.floor(ms / 1000);
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const s = totalSecs % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatRelativeTime(timestamp) {
  if (!timestamp) return 'N/A';
  const diff = now() - timestamp;
  if (diff < 60000) return 'just now';
  const m = Math.floor(diff / 60000);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const days = Math.floor(h / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return 'size unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = num;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 10 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

/* ------------------------------------------------------------------ *
 * Trend chart
 * ------------------------------------------------------------------ */
let chartPalette = null;

function readChartPalette() {
  if (chartPalette) return chartPalette;
  const styles = getComputedStyle(document.documentElement);
  const pick = (name, fallback) => styles.getPropertyValue(name).trim() || fallback;
  chartPalette = {
    SUCCESS: pick('--color-success', 'hsl(142, 71%, 45%)'),
    FAILURE: pick('--color-failure', 'hsl(0, 84%, 60%)'),
    UNSTABLE: pick('--color-building', 'hsl(45, 93%, 47%)'),
    ABORTED: pick('--color-not-built', 'hsl(220, 10%, 65%)'),
    OTHER: pick('--color-not-built', 'hsl(220, 10%, 65%)')
  };
  return chartPalette;
}

function drawTrendChart(canvas, builds, palette, force) {
  if (!canvas) return;
  const list = builds || [];
  // Anything that moves a bar also changes this string.
  const signature = list.map(b => `${b.number}:${b.result}:${b.duration || 0}`).join('|');
  // Skip charts whose data did not move. The attribute writes below dirty layout,
  // so a 5x5 page of unchanged charts would otherwise force ~25 synchronous
  // layout flushes on every poll — the kiosk panel is UI-thread bound, not GPU bound.
  // Callers pass force=true when geometry or palette changed (resize, theme, relayout).
  if (!force && canvas.__trendSig === signature) return;
  canvas.__trendSig = signature;
  const buildNumbers = list.map(build => `#${build.number}`);
  canvas.dataset.buildNumbers = buildNumbers.join(',');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute(
    'aria-label',
    buildNumbers.length
      ? `Completed build trend, oldest to newest: ${buildNumbers.join(', ')}`
      : 'No completed build history'
  );
  const cssWidth = canvas.clientWidth;
  const cssHeight = canvas.clientHeight;
  if (!cssWidth || !cssHeight) return;

  // Cap DPR on Android WebView — full-DPR canvases thrash the i.MX8MP GPU.
  const dpr = IS_ANDROID_WEBVIEW ? 1 : (window.devicePixelRatio || 1);
  const targetW = Math.round(cssWidth * dpr);
  const targetH = Math.round(cssHeight * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);
  if (!builds || builds.length === 0) return;

  const colors = palette || readChartPalette();
  const slots = 10;
  const maxDuration = Math.max(...builds.map(b => b.duration || 0), 1);
  const slotWidth = cssWidth / slots;
  const barWidth = Math.max(2, slotWidth - 3);
  const offset = Math.max(0, slots - builds.length);

  builds.forEach((build, i) => {
    if (i >= slots) return;
    const x = (i + offset) * slotWidth + (slotWidth - barWidth) / 2;
    const barHeight = Math.max(2, ((build.duration || 0) / maxDuration) * cssHeight);
    const y = cssHeight - barHeight;

    ctx.fillStyle = colors[build.result] || colors.OTHER;
    ctx.globalAlpha = build.result ? 1 : 0.45;
    ctx.fillRect(x, y, barWidth, barHeight);
  });
  ctx.globalAlpha = 1;
}

function redrawAllCharts() {
  chartPalette = null;
  const palette = readChartPalette();
  const activePanes = viewState.mode === 'single' ? [panes.single] : [panes.left, panes.right];
  activePanes.forEach(pane => {
    const pageSize = getPageSize(pane.key);
    const start = (pane.page - 1) * pageSize;
    pane.cards.slice(start, start + pageSize).forEach(card => {
      const node = pane.cardNodes.get(card.id);
      if (node) drawTrendChart(node.canvas, TrendHistory.prepareTrendBuilds(card.builds), palette, true);
    });
  });
}

/* ------------------------------------------------------------------ *
 * Rotation + idle handling
 * ------------------------------------------------------------------ */
function startRotation() {
  stopRotation();
  if (isAnyModalOpen()) return;

  const activePanes = viewState.mode === 'single' ? [panes.single] : [panes.left, panes.right];
  const needsRotation = activePanes.some(
    pane => Math.ceil(pane.cards.length / getPageSize(pane.key)) > 1
  );
  if (!needsRotation) return;

  const intervalMs = Math.max(5, settings.autoRotateInterval || DEFAULT_ROTATE_SEC) * 1000;
  pageInterval = setInterval(() => {
    if (isAnyModalOpen()) return;
    activePanes.forEach(pane => {
      if (Math.ceil(pane.cards.length / getPageSize(pane.key)) > 1) {
        renderPane(pane, pane.page + 1);
      }
    });
  }, intervalMs);
}

function stopRotation() {
  clearInterval(pageInterval);
  pageInterval = null;
}

function onUserActivity() {
  if (idleRaf) return;
  idleRaf = requestAnimationFrame(() => {
    idleRaf = 0;
    stopRotation();
    clearTimeout(rotationTimeout);
    rotationTimeout = setTimeout(() => {
      startRotation();
    }, IDLE_RESUME_MS);
  });
}

function onWindowResize() {
  clearTimeout(resizeTimeout);
  resizeTimeout = setTimeout(redrawAllCharts, 200);
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') {
    fetchDashboardData();
  }
}

function tick() {
  updateDateDisplay();
  if (document.visibilityState !== 'visible') return;
  computeLatestFinished();
  const activePanes = viewState.mode === 'single' ? [panes.single] : [panes.left, panes.right];
  activePanes.forEach(pane => {
    const pageSize = getPageSize(pane.key);
    const start = (pane.page - 1) * pageSize;
    pane.cards.slice(start, start + pageSize).forEach(card => {
      updateCardNode(pane.cardNodes.get(card.id), card, pane.key);
    });
  });
  updateFreshnessLabel();
}
