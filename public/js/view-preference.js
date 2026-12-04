(function exposeViewPreference(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.ViewPreference = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function createViewPreference() {
  const STORAGE_KEYS = {
    mode: 'testFarmDashboard.viewMode',
    activeView: 'testFarmDashboard.activeView',
    leftView: 'testFarmDashboard.leftView',
    rightView: 'testFarmDashboard.rightView'
  };

  const VALID_MODES = ['single', 'dual'];
  const PRIORITY_VIEWS = [
    { pattern: /^debian\b/i, rank: 1 },
    { pattern: /^yocto\b/i, rank: 2 },
    { pattern: /^lance\b/i, rank: 3 },
    { pattern: /^all(\s+test)?$/i, rank: 4 }
  ];

  function getViewRank(name) {
    const trimmed = String(name || '').trim();
    for (const rule of PRIORITY_VIEWS) {
      if (rule.pattern.test(trimmed)) return rule.rank;
    }
    return 100;
  }

  function orderViews(views) {
    const list = Array.isArray(views) ? views.filter(v => v && v.name) : [];
    return [...list].sort((a, b) => {
      const rankDiff = getViewRank(a.name) - getViewRank(b.name);
      if (rankDiff !== 0) return rankDiff;
      return a.name.localeCompare(b.name);
    });
  }

  function normalizeViews(views, configuredCards) {
    const ordered = orderViews(views);
    if (ordered.length > 0) return ordered;
    const jobNames = (Array.isArray(configuredCards) ? configuredCards : [])
      .map(c => c && c.jobName)
      .filter(Boolean);
    return [{ name: 'ALL Test', url: '', jobNames }];
  }

  function pickDefaultSingleView(orderedViews) {
    if (!orderedViews.length) return 'ALL Test';
    const allView = orderedViews.find(v => /^all(\s+test)?$/i.test(v.name.trim()));
    return allView ? allView.name : orderedViews[0].name;
  }

  function pickDefaultDualViews(orderedViews) {
    if (!orderedViews.length) {
      return { leftView: 'Debian Test Farm', rightView: 'Yocto Test Farm' };
    }
    const debian = orderedViews.find(v => /debian/i.test(v.name));
    const yocto = orderedViews.find(v => /yocto/i.test(v.name));
    const leftView = debian ? debian.name : orderedViews[0].name;
    const rightFallback = orderedViews.find(v => v.name !== leftView) || orderedViews[0];
    const rightView = yocto ? yocto.name : rightFallback.name;
    return { leftView, rightView };
  }

  function findViewByName(views, name) {
    if (!Array.isArray(views) || !name) return null;
    const exact = views.find(v => v && v.name === name);
    if (exact) return exact;
    const lower = String(name).toLowerCase();
    return views.find(v => v && String(v.name).toLowerCase() === lower) || null;
  }

  function buildCardsForView(viewName, views, configuredCards, jobsMap) {
    const cardsList = Array.isArray(configuredCards) ? configuredCards : [];
    const jobs = jobsMap || {};
    const byJobName = new Map();
    cardsList.forEach((card, index) => {
      if (card && card.jobName && !byJobName.has(card.jobName)) {
        byJobName.set(card.jobName, {
          ...card,
          order: Number.isFinite(Number(card.order)) ? Number(card.order) : index
        });
      }
    });

    const targetView = findViewByName(views, viewName);
    if (!targetView) {
      return [...cardsList]
        .sort((a, b) => (a.order || 0) - (b.order || 0))
        .map(card => ({ ...card, ...(jobs[card.jobName] || {}) }));
    }

    const seen = new Set();
    const resolved = [];
    const viewJobNames = Array.isArray(targetView.jobNames) ? targetView.jobNames : [];

    for (const jobName of viewJobNames) {
      if (!jobName || seen.has(jobName)) continue;
      seen.add(jobName);
      const configured = byJobName.get(jobName);
      if (configured) {
        resolved.push({
          ...configured,
          ...(jobs[jobName] || {}),
          _configuredOrder: configured.order
        });
      } else {
        resolved.push({
          id: `view:${jobName}`,
          jobName,
          alias: jobName,
          order: Number.MAX_SAFE_INTEGER,
          ...(jobs[jobName] || {}),
          _configuredOrder: Number.MAX_SAFE_INTEGER
        });
      }
    }

    resolved.sort((a, b) => {
      if (a._configuredOrder !== b._configuredOrder) {
        return a._configuredOrder - b._configuredOrder;
      }
      return String(a.jobName).localeCompare(String(b.jobName));
    });

    return resolved.map(({ _configuredOrder, ...card }) => card);
  }

  function safeGet(storage, key) {
    try {
      return storage ? storage.getItem(key) : null;
    } catch (err) {
      return null;
    }
  }

  function safeSet(storage, key, value) {
    try {
      if (storage && value != null) {
        storage.setItem(key, String(value));
        return true;
      }
    } catch (err) {
      return false;
    }
    return false;
  }

  function loadViewState(storage) {
    const rawMode = safeGet(storage, STORAGE_KEYS.mode);
    return {
      mode: VALID_MODES.includes(rawMode) ? rawMode : 'single',
      activeView: safeGet(storage, STORAGE_KEYS.activeView) || null,
      leftView: safeGet(storage, STORAGE_KEYS.leftView) || null,
      rightView: safeGet(storage, STORAGE_KEYS.rightView) || null
    };
  }

  function saveViewState(storage, partial) {
    if (!partial || typeof partial !== 'object') return;
    if (VALID_MODES.includes(partial.mode)) safeSet(storage, STORAGE_KEYS.mode, partial.mode);
    if (partial.activeView) safeSet(storage, STORAGE_KEYS.activeView, partial.activeView);
    if (partial.leftView) safeSet(storage, STORAGE_KEYS.leftView, partial.leftView);
    if (partial.rightView) safeSet(storage, STORAGE_KEYS.rightView, partial.rightView);
  }

  function resolveViewState(saved, orderedViews) {
    const validNames = new Set(orderedViews.map(v => v.name));
    const defaults = pickDefaultDualViews(orderedViews);
    const defaultSingle = pickDefaultSingleView(orderedViews);

    const mode = VALID_MODES.includes(saved && saved.mode) ? saved.mode : 'single';
    const activeView = saved && validNames.has(saved.activeView) ? saved.activeView : defaultSingle;
    const leftView = saved && validNames.has(saved.leftView) ? saved.leftView : defaults.leftView;
    const rightView = saved && validNames.has(saved.rightView) ? saved.rightView : defaults.rightView;

    return { mode, activeView, leftView, rightView };
  }

  return {
    STORAGE_KEYS,
    VALID_MODES,
    orderViews,
    normalizeViews,
    pickDefaultSingleView,
    pickDefaultDualViews,
    findViewByName,
    buildCardsForView,
    loadViewState,
    saveViewState,
    resolveViewState
  };
}));
