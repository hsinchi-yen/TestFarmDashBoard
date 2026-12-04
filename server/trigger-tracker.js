const { v4: uuidv4 } = require('uuid');

const TRACKER_POLL_INTERVAL_MS = 5000;
const COMPLETED_RETENTION_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATES = new Set(['QUEUED', 'BUILDING']);

function createTriggerTracker() {
  const triggers = new Map();
  let intervalId = null;
  let pollInFlight = false;
  let boundDeps = null;

  function hasActiveTriggers() {
    for (const item of triggers.values()) {
      if (ACTIVE_STATES.has(item.state)) return true;
    }
    return false;
  }

  function pruneExpired() {
    const cutoff = Date.now() - COMPLETED_RETENTION_MS;
    for (const [id, item] of triggers.entries()) {
      if (!ACTIVE_STATES.has(item.state)) {
        const refTime = item.completedAt || item.triggeredAt;
        if (refTime < cutoff) {
          triggers.delete(id);
        }
      }
    }
  }

  function ensurePolling() {
    if (!boundDeps) return;
    if (hasActiveTriggers() && !intervalId) {
      intervalId = setInterval(() => {
        pollOnce().catch(err => console.error('Trigger tracker poll failed:', err.message));
      }, TRACKER_POLL_INTERVAL_MS);
    } else if (!hasActiveTriggers() && intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
  }

  function bind(deps) {
    boundDeps = deps;
    ensurePolling();
  }

  function registerTrigger({
    jobName,
    alias,
    selectedImage,
    mappedParameters,
    queueId,
    queueUrl,
    aiReasoning
  }) {
    const id = uuidv4();
    const record = {
      id,
      jobName,
      alias: alias || jobName,
      state: 'QUEUED',
      queueId: queueId || null,
      queueUrl: queueUrl || '',
      buildNumber: null,
      buildUrl: '',
      selectedImage: selectedImage || null,
      mappedParameters: mappedParameters || {},
      aiReasoning: aiReasoning || '',
      triggeredAt: Date.now(),
      startedAt: null,
      completedAt: null,
      summary: null,
      error: null,
      acknowledged: false
    };
    triggers.set(id, record);
    ensurePolling();
    return record;
  }

  async function pollOneTrigger(record, jenkinsConfig, jenkins, store, scheduler) {
    if (record.state === 'QUEUED') {
      let resolvedBuildNumber = null;
      let resolvedBuildUrl = '';

      if (record.queueId) {
        const queueItem = await jenkins.fetchQueueItem(jenkinsConfig, record.queueId);
        if (queueItem && queueItem.cancelled) {
          record.state = 'COMPLETED';
          record.completedAt = Date.now();
          record.summary = {
            buildNumber: null,
            result: 'ABORTED',
            duration: 0,
            total: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            failedCases: [],
            source: 'queue-cancelled'
          };
          return;
        }
        if (queueItem && queueItem.executable && queueItem.executable.number) {
          resolvedBuildNumber = queueItem.executable.number;
          resolvedBuildUrl = queueItem.executable.url || '';
        }
      }

      // Fallback: if queueId was absent or Jenkins already evicted the queue item,
      // check the job's lastBuild if its timestamp is near/after our trigger time.
      if (!resolvedBuildNumber) {
        const detail = await jenkins.fetchJobDetail(jenkinsConfig, record.jobName);
        if (detail && detail.lastBuild && detail.lastBuild.timestamp >= record.triggeredAt - 15000) {
          resolvedBuildNumber = detail.lastBuild.number;
        }
      }

      if (resolvedBuildNumber) {
        record.buildNumber = resolvedBuildNumber;
        record.buildUrl = resolvedBuildUrl;
        record.state = 'BUILDING';
        record.startedAt = Date.now();
        if (scheduler && typeof scheduler.refreshJob === 'function') {
          scheduler.refreshJob(store, jenkins, record.jobName).catch(() => {});
        }
      }
      return;
    }

    if (record.state === 'BUILDING' && record.buildNumber) {
      const status = await jenkins.fetchBuildStatus(jenkinsConfig, record.jobName, record.buildNumber);
      if (!status) return;
      if (status.url) record.buildUrl = status.url;

      if (!status.building && status.result) {
        const summary = await jenkins.fetchBuildSummary(jenkinsConfig, record.jobName, record.buildNumber);
        record.summary = summary || {
          buildNumber: record.buildNumber,
          result: status.result,
          duration: status.duration || 0,
          buildUrl: record.buildUrl,
          total: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          failedCases: [],
          source: 'build-status'
        };
        record.state = 'COMPLETED';
        record.completedAt = Date.now();
        if (scheduler && typeof scheduler.refreshJob === 'function') {
          scheduler.refreshJob(store, jenkins, record.jobName).catch(() => {});
        }
      }
    }
  }

  async function pollOnce() {
    if (pollInFlight || !boundDeps) return;
    const { store, jenkins, scheduler } = boundDeps;
    const jenkinsConfig = store.getJenkinsConfig();
    if (!jenkinsConfig || !jenkinsConfig.url) return;

    const active = [...triggers.values()].filter(t => ACTIVE_STATES.has(t.state));
    if (!active.length) {
      ensurePolling();
      return;
    }

    pollInFlight = true;
    try {
      for (const record of active) {
        try {
          await pollOneTrigger(record, jenkinsConfig, jenkins, store, scheduler);
        } catch (err) {
          console.error(`Error tracking trigger ${record.id} (${record.jobName}):`, err.message);
        }
      }
      pruneExpired();
    } finally {
      pollInFlight = false;
      ensurePolling();
    }
  }

  function getTriggers() {
    pruneExpired();
    return [...triggers.values()].sort((a, b) => b.triggeredAt - a.triggeredAt);
  }

  function acknowledgeTrigger(id) {
    const record = triggers.get(id);
    if (!record) return null;
    record.acknowledged = true;
    return record;
  }

  function stop() {
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
  }

  return {
    bind,
    registerTrigger,
    pollOnce,
    getTriggers,
    acknowledgeTrigger,
    stop
  };
}

const defaultTracker = createTriggerTracker();

module.exports = {
  TRACKER_POLL_INTERVAL_MS,
  createTriggerTracker,
  ...defaultTracker
};
