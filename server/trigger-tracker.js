const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const TRACKER_POLL_INTERVAL_MS = 5000;
const COMPLETED_RETENTION_MS = 24 * 60 * 60 * 1000;
const QUEUE_EXPIRED_GRACE_MS = 5 * 60 * 1000;
const ACTIVE_STATES = new Set(['QUEUED', 'BUILDING']);
const DEFAULT_STORAGE_PATH = path.join(__dirname, '..', 'data', 'triggers.json');

function createTriggerTracker(options = {}) {
  const storagePath = options.storagePath || null;
  const queueExpiredGraceMs = Number.isFinite(options.queueExpiredGraceMs)
    ? options.queueExpiredGraceMs
    : QUEUE_EXPIRED_GRACE_MS;
  const triggers = new Map();
  let intervalId = null;
  let pollInFlight = false;
  let boundDeps = null;

  function persist() {
    if (!storagePath) return;
    try {
      const dir = path.dirname(storagePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const payload = JSON.stringify([...triggers.values()], null, 2);
      const tmpFile = `${storagePath}.tmp`;
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, storagePath);
    } catch (err) {
      console.error('Failed to persist trigger tracker state:', err.message);
    }
  }

  function loadFromDisk() {
    if (!storagePath) return;
    try {
      if (!fs.existsSync(storagePath)) return;
      const raw = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (item && item.id && item.jobName) {
          triggers.set(item.id, item);
        }
      }
      pruneExpired();
    } catch (err) {
      console.error('Failed to load persisted triggers:', err.message);
    }
  }

  function hasActiveTriggers() {
    for (const item of triggers.values()) {
      if (ACTIVE_STATES.has(item.state)) return true;
    }
    return false;
  }

  function pruneExpired() {
    const cutoff = Date.now() - COMPLETED_RETENTION_MS;
    let changed = false;
    for (const [id, item] of triggers.entries()) {
      if (!ACTIVE_STATES.has(item.state)) {
        const refTime = item.completedAt || item.triggeredAt;
        if (refTime < cutoff) {
          triggers.delete(id);
          changed = true;
        }
      }
    }
    if (changed) persist();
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
    aiReasoning,
    preTriggerBuildNumber
  }) {
    const id = uuidv4();
    const record = {
      id,
      jobName,
      alias: alias || jobName,
      state: 'QUEUED',
      queueId: queueId || null,
      queueUrl: queueUrl || '',
      queueWhy: '',
      queueExpiredAt: null,
      preTriggerBuildNumber: Number.isFinite(Number(preTriggerBuildNumber))
        ? Number(preTriggerBuildNumber)
        : null,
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
    persist();
    ensurePolling();
    return record;
  }

  async function pollOneTrigger(record, jenkinsConfig, jenkins, store, scheduler) {
    if (record.state === 'QUEUED') {
      let resolvedBuildNumber = null;
      let resolvedBuildUrl = '';
      let queueExpired = !record.queueId;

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
          return true;
        }
        if (queueItem && queueItem.executable && queueItem.executable.number) {
          resolvedBuildNumber = queueItem.executable.number;
          resolvedBuildUrl = queueItem.executable.url || '';
        } else if (queueItem && queueItem.expired) {
          queueExpired = true;
        } else if (queueItem && queueItem.why) {
          record.queueWhy = queueItem.why;
        }
      }

      // Only fall back to job detail when no queueId exists or Jenkins already
      // evicted the queue item (404). Never attach to an older running build
      // while the new queue item is still actively waiting in Jenkins' queue.
      if (!resolvedBuildNumber && queueExpired) {
        const detail = await jenkins.fetchJobDetail(jenkinsConfig, record.jobName);
        if (detail && detail.lastBuild) {
          const isNewerBuildNumber = record.preTriggerBuildNumber != null
            ? detail.lastBuild.number > record.preTriggerBuildNumber
            : detail.lastBuild.timestamp >= record.triggeredAt - 15000;
          if (isNewerBuildNumber) {
            resolvedBuildNumber = detail.lastBuild.number;
          }
        }

        if (!resolvedBuildNumber) {
          if (!record.queueExpiredAt) {
            record.queueExpiredAt = Date.now();
            return true;
          }
          if (Date.now() - record.queueExpiredAt >= queueExpiredGraceMs) {
            record.state = 'COMPLETED';
            record.completedAt = Date.now();
            record.error = 'Jenkins queue item expired before a build started';
            record.summary = {
              buildNumber: null,
              result: 'ABORTED',
              duration: 0,
              total: 0,
              passed: 0,
              failed: 0,
              skipped: 0,
              failedCases: [],
              source: 'queue-expired'
            };
            return true;
          }
        }
      }

      if (resolvedBuildNumber) {
        record.buildNumber = resolvedBuildNumber;
        record.buildUrl = resolvedBuildUrl;
        record.queueWhy = '';
        record.state = 'BUILDING';
        record.startedAt = Date.now();
        if (scheduler && typeof scheduler.refreshJob === 'function') {
          scheduler.refreshJob(store, jenkins, record.jobName).catch(() => {});
        }
        return true;
      }
      return false;
    }

    if (record.state === 'BUILDING' && record.buildNumber) {
      const status = await jenkins.fetchBuildStatus(jenkinsConfig, record.jobName, record.buildNumber);
      if (!status) return false;
      if (status.notFound) {
        record.state = 'COMPLETED';
        record.completedAt = Date.now();
        record.error = `Build #${record.buildNumber} was deleted on Jenkins`;
        record.summary = {
          buildNumber: record.buildNumber,
          result: 'ABORTED',
          duration: 0,
          buildUrl: record.buildUrl,
          total: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          failedCases: [],
          source: 'build-not-found'
        };
        return true;
      }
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
        return true;
      }
    }
    return false;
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
    let mutated = false;
    try {
      for (const record of active) {
        try {
          const changed = await pollOneTrigger(record, jenkinsConfig, jenkins, store, scheduler);
          if (changed) mutated = true;
        } catch (err) {
          console.error(`Error tracking trigger ${record.id} (${record.jobName}):`, err.message);
        }
      }
      if (mutated) persist();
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
    persist();
    return record;
  }

  async function stopTrigger(id) {
    if (!boundDeps) {
      throw new Error('Trigger tracker is not bound');
    }
    const record = triggers.get(id);
    if (!record) return null;
    if (!ACTIVE_STATES.has(record.state)) {
      return record;
    }

    const { store, jenkins, scheduler } = boundDeps;
    const jenkinsConfig = store.getJenkinsConfig();
    if (!jenkinsConfig || !jenkinsConfig.url) {
      throw new Error('Jenkins URL is not configured');
    }

    if (record.state === 'QUEUED' && record.queueId && typeof jenkins.cancelQueueItem === 'function') {
      await jenkins.cancelQueueItem(jenkinsConfig, record.queueId);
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
        source: 'user-stop-queue'
      };
      persist();
      return record;
    }

    if (record.buildNumber && typeof jenkins.stopBuild === 'function') {
      await jenkins.stopBuild(jenkinsConfig, record.jobName, record.buildNumber);
      // Leave state as BUILDING briefly so the next poll can observe ABORTED and
      // fetch the final summary; mark a soft-stop hint for the UI immediately.
      record.stopRequestedAt = Date.now();
      if (scheduler && typeof scheduler.refreshJob === 'function') {
        scheduler.refreshJob(store, jenkins, record.jobName).catch(() => {});
      }
      persist();
      // Force one poll soon so ABORTED shows up without waiting a full interval.
      setTimeout(() => {
        pollOnce().catch(() => {});
      }, 1500);
      return record;
    }

    throw new Error(`Cannot stop trigger ${id}: no queue item or build number yet`);
  }

  function stop() {
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = null;
    }
  }

  loadFromDisk();

  return {
    bind,
    registerTrigger,
    pollOnce,
    getTriggers,
    acknowledgeTrigger,
    stopTrigger,
    stop
  };
}

const defaultTracker = createTriggerTracker({ storagePath: DEFAULT_STORAGE_PATH });

module.exports = {
  TRACKER_POLL_INTERVAL_MS,
  createTriggerTracker,
  ...defaultTracker
};
