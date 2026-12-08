const test = require('node:test');
const assert = require('node:assert/strict');
const jenkins = require('../server/jenkins');
const { createTriggerTracker } = require('../server/trigger-tracker');

test('parseRobotSummaryFromConsole extracts pass, fail, skip counts and failed cases', () => {
  const consoleOutput = [
    '==============================================================================',
    'TS01 Boot Test :: Verify kernel boot                                  | PASS |',
    '------------------------------------------------------------------------------',
    'TS02 WiFi Throughput :: Check WiFi speed                              | FAIL |',
    'Throughput below threshold',
    '------------------------------------------------------------------------------',
    'TS03 Bluetooth Scan :: Check BT scan                                  | SKIP |',
    '------------------------------------------------------------------------------',
    'TS04 HDMI Audio :: Play test tone                                     | PASS |',
    '==============================================================================',
    'EDM-G-8MP Suite                                                       | FAIL |',
    '4 tests, 2 passed, 1 failed, 1 skipped',
    '=============================================================================='
  ].join('\n');

  const summary = jenkins.parseRobotSummaryFromConsole(consoleOutput);
  assert.equal(summary.source, 'console-summary');
  assert.equal(summary.total, 4);
  assert.equal(summary.passed, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.skipped, 1);
  assert.ok(summary.failedCases.some(name => name.includes('TS02 WiFi Throughput')));
});

test('triggerJobBuild fetches CSRF crumb and posts buildWithParameters', async () => {
  const originalFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers, body: init.body });
    if (String(url).includes('/crumbIssuer/api/json')) {
      return new Response(
        JSON.stringify({ crumbRequestField: 'Jenkins-Crumb', crumb: 'abc123' }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'JSESSIONID.12345=node0abc; Path=/; HttpOnly'
          }
        }
      );
    }
    return new Response('', {
      status: 201,
      headers: { location: 'http://10.88.95.1:8080/queue/item/987/' }
    });
  };

  try {
    const res = await jenkins.triggerJobBuild(
      { url: 'http://10.88.95.1:8080', username: 'sitrobot', password: 'secret' },
      'Yocto edm-g-8mp Test',
      { JENKINS_WEB_PATH: 'view/yocto/job/yocto-scarthgap_6.6.y-nightly/393/artifact/edm-g-imx8mp/' }
    );

    assert.equal(res.queued, true);
    assert.equal(res.queueId, 987);
    assert.equal(calls.length, 2);
    assert.match(calls[1].url, /\/buildWithParameters$/);
    assert.equal(calls[1].headers['Jenkins-Crumb'], 'abc123');
    assert.equal(calls[1].headers['Cookie'], 'JSESSIONID.12345=node0abc');
    assert.match(calls[1].body, /JENKINS_WEB_PATH=/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('triggerTracker transitions QUEUED -> BUILDING -> COMPLETED with summary and acknowledgement', async () => {
  const tracker = createTriggerTracker();
  let queueCallCount = 0;
  let buildPollCount = 0;

  const mockStore = {
    getJenkinsConfig: () => ({ url: 'http://10.88.95.1:8080', username: 'u', password: 'p' })
  };
  const mockJenkins = {
    async fetchQueueItem(_cfg, queueId) {
      queueCallCount += 1;
      assert.equal(queueId, 555);
      return { id: 555, executable: { number: 88, url: 'http://10.88.95.1:8080/job/Test/88/' } };
    },
    async fetchBuildStatus(_cfg, _job, buildNum) {
      buildPollCount += 1;
      assert.equal(buildNum, 88);
      return {
        number: 88,
        building: false,
        result: 'UNSTABLE',
        duration: 120000,
        url: 'http://10.88.95.1:8080/job/Test/88/'
      };
    },
    async fetchBuildSummary(_cfg, _job, buildNum) {
      return {
        buildNumber: buildNum,
        result: 'UNSTABLE',
        duration: 120000,
        total: 10,
        passed: 8,
        failed: 2,
        skipped: 0,
        failedCases: ['TS05 Camera', 'TS09 Audio'],
        source: 'robot-plugin'
      };
    }
  };
  const mockScheduler = { refreshJob: async () => null };

  tracker.bind({ store: mockStore, jenkins: mockJenkins, scheduler: mockScheduler });

  const record = tracker.registerTrigger({
    jobName: 'Yocto edm-g-8mp Test',
    alias: 'EDM-G-8MP',
    selectedImage: { kernel: '6.6.y', buildId: '393', osJobDir: 'yocto-scarthgap_6.6.y-nightly' },
    mappedParameters: { JENKINS_WEB_PATH: 'view/yocto/...' },
    queueId: 555,
    queueUrl: 'http://10.88.95.1:8080/queue/item/555/'
  });

  assert.equal(record.state, 'QUEUED');

  // Tick 1: QUEUED -> BUILDING
  await tracker.pollOnce();
  assert.equal(queueCallCount, 1);
  assert.equal(tracker.getTriggers()[0].state, 'BUILDING');
  assert.equal(tracker.getTriggers()[0].buildNumber, 88);

  // Tick 2: BUILDING -> COMPLETED with summary
  await tracker.pollOnce();
  assert.equal(buildPollCount, 1);
  const completed = tracker.getTriggers()[0];
  assert.equal(completed.state, 'COMPLETED');
  assert.equal(completed.summary.passed, 8);
  assert.equal(completed.summary.failed, 2);
  assert.equal(completed.acknowledged, false);

  tracker.acknowledgeTrigger(record.id);
  assert.equal(tracker.getTriggers()[0].acknowledged, true);
  tracker.stop();
});

test('triggerJobBuild uses buildWithParameters when job is parameterized even with empty params', async () => {
  const originalFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).includes('/crumbIssuer/api/json')) {
      return new Response('', { status: 404 });
    }
    return new Response('', {
      status: 201,
      headers: { location: 'http://10.88.95.1:8080/queue/item/123/' }
    });
  };

  try {
    const res = await jenkins.triggerJobBuild(
      { url: 'http://10.88.95.1:8080', username: 'u', password: 'p' },
      'Parameterized Job',
      {},
      { isParameterized: true }
    );
    assert.equal(res.usedParameters, true);
    assert.match(calls[1].url, /\/buildWithParameters$/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('triggerTracker stays QUEUED while waiting in Jenkins queue and persists across restarts', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfd-tracker-'));
  const storagePath = path.join(tmpDir, 'triggers.json');

  try {
    const tracker = createTriggerTracker({ storagePath });
    let jobDetailCalls = 0;

    const mockStore = {
      getJenkinsConfig: () => ({ url: 'http://10.88.95.1:8080', username: 'u', password: 'p' })
    };
    const mockJenkins = {
      async fetchQueueItem() {
        return { id: 777, why: 'Build #50 is already in progress', executable: null };
      },
      async fetchJobDetail() {
        jobDetailCalls += 1;
        return { lastBuild: { number: 50, timestamp: Date.now() } };
      },
      async fetchBuildStatus() {
        return { notFound: true };
      }
    };
    tracker.bind({ store: mockStore, jenkins: mockJenkins, scheduler: { refreshJob: async () => null } });

    const rec = tracker.registerTrigger({
      jobName: 'Yocto edm-g-8mp Test',
      alias: 'EDM-G-8MP',
      queueId: 777,
      preTriggerBuildNumber: 50
    });

    // Tick while still legitimately queued: must NOT attach to pre-existing build #50
    await tracker.pollOnce();
    assert.equal(jobDetailCalls, 0);
    assert.equal(tracker.getTriggers()[0].state, 'QUEUED');
    assert.equal(tracker.getTriggers()[0].buildNumber, null);
    assert.equal(tracker.getTriggers()[0].queueWhy, 'Build #50 is already in progress');
    tracker.stop();

    // Reload a fresh tracker instance from disk and verify the active record survived
    const reloaded = createTriggerTracker({ storagePath });
    const list = reloaded.getTriggers();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, rec.id);
    assert.equal(list[0].state, 'QUEUED');
    reloaded.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
