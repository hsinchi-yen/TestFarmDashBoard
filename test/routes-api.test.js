const test = require('node:test');
const assert = require('node:assert/strict');
const createRoutes = require('../server/routes');
const { createTriggerTracker } = require('../server/trigger-tracker');

function invokeRoute(router, method, url, body = {}) {
  return new Promise((resolve, reject) => {
    const req = {
      method: method.toUpperCase(),
      url,
      body,
      headers: { 'content-type': 'application/json' },
      params: {},
      query: {}
    };
    const res = {
      statusCode: 200,
      headers: {},
      status(code) { this.statusCode = code; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      json(payload) { resolve({ statusCode: this.statusCode, body: payload }); },
      send(payload) { resolve({ statusCode: this.statusCode, body: payload }); },
      end() { resolve({ statusCode: this.statusCode, body: null }); }
    };
    router.handle(req, res, (err) => {
      if (err) reject(err);
      else resolve({ statusCode: 404, body: null });
    });
  });
}

test('routes expose views, triggers, masked integration secrets, and end-to-end trigger ack flow', async () => {
  const tracker = createTriggerTracker();
  const mockStore = {
    getCards: () => [{ id: 'c1', jobName: 'Yocto edm-g-8mp Test', alias: 'EDM-G-8MP', order: 0 }],
    getSettings: () => ({ gridSize: '4x4', autoRotateInterval: 30 }),
    getJenkinsConfig: () => ({ url: 'http://10.88.95.1:8080', username: 'sitrobot', password: 'pw' }),
    getAiConfig: () => ({ baseUrl: 'http://10.20.30.23:8000/v1', apiToken: 'secret-token', model: 'Qwen3.8-27B-FP8' }),
    getImageServerConfig: () => ({ host: '10.20.30.18', port: 22, username: 'admin', password: 'secret-password', remoteBasePath: 'jenkins_home/jobs' })
  };
  const mockScheduler = {
    getCachedData: () => ({ 'Yocto edm-g-8mp Test': { status: 'blue' } }),
    getCachedViews: () => [
      { name: 'Debian Test Farm', jobNames: ['Debian edm-g-8mm Test'] },
      { name: 'Yocto Test Farm', jobNames: ['Yocto edm-g-8mp Test'] }
    ],
    getLastPollAt: () => 1764800000000,
    getAiStatus: () => ({
      connected: true,
      model: 'Qwen3.8-27B-FP8',
      message: 'Connected (1 model available)',
      checkedAt: 1764800000000
    })
  };
  const mockJenkins = {
    fetchJobParameters: async () => ({
      name: 'Yocto edm-g-8mp Test',
      building: false,
      inQueue: false,
      parameterDefinitions: [
        { name: 'JENKINS_WEB_PATH', type: 'StringParameterDefinition', defaultValue: '' }
      ]
    }),
    triggerJobBuild: async (_cfg, _job, params) => ({
      queued: true,
      queueId: 42,
      queueUrl: 'http://10.88.95.1:8080/queue/item/42/',
      usedParameters: Object.keys(params).length > 0
    })
  };
  const mockAiClient = {
    planJenkinsTriggerParameters: async (_cfg, _job, _defs, img) => ({
      parameters: { JENKINS_WEB_PATH: img.jenkinsWebPath },
      reasoning: 'Mapped JENKINS_WEB_PATH for full suite run.',
      usedAi: true
    }),
    sanitizeMappedParameters: (raw) => raw
  };
  const mockImageDiscovery = {
    discoverImagesForCard: async () => ({
      card: { jobName: 'Yocto edm-g-8mp Test', alias: 'EDM-G-8MP' },
      model: 'Qwen3.8-27B-FP8',
      usedAi: true,
      latestRecommendation: {
        candidateId: 'yocto-6.6::393::edm-g-imx8mp',
        kernel: '6.6.y',
        osJobDir: 'yocto-scarthgap_6.6.y-nightly',
        buildId: '393',
        imageFile: 'tn.wic.bz2',
        jenkinsWebPath: 'view/yocto/job/yocto-scarthgap_6.6.y-nightly/393/artifact/edm-g-imx8mp/'
      },
      kernels: []
    })
  };

  const router = createRoutes(mockStore, mockJenkins, mockScheduler, {
    aiClient: mockAiClient,
    imageDiscovery: mockImageDiscovery,
    triggerTracker: tracker
  });

  // 1. Dashboard state includes views, triggers, and AI status
  const stateRes = await invokeRoute(router, 'GET', '/dashboard/state');
  assert.equal(stateRes.statusCode, 200);
  assert.equal(stateRes.body.views.length, 2);
  assert.deepEqual(stateRes.body.triggers, []);
  assert.equal(stateRes.body.aiStatus.connected, true);
  assert.equal(stateRes.body.aiStatus.model, 'Qwen3.8-27B-FP8');

  // 2. Integration secrets are masked
  const integRes = await invokeRoute(router, 'GET', '/integrations/config');
  assert.equal(integRes.statusCode, 200);
  assert.equal(integRes.body.ai.apiToken, '');
  assert.equal(integRes.body.ai.hasApiToken, true);
  assert.equal(integRes.body.imageServer.password, '');
  assert.equal(integRes.body.imageServer.hasPassword, true);

  // 3. Discover images endpoint
  const discRes = await invokeRoute(router, 'POST', '/ai/discover-images', {
    jobName: 'Yocto edm-g-8mp Test',
    alias: 'EDM-G-8MP',
    viewName: 'Yocto Test Farm'
  });
  assert.equal(discRes.statusCode, 200);
  assert.equal(discRes.body.latestRecommendation.buildId, '393');
  assert.equal(discRes.body.jenkinsJob.parameterDefinitions.length, 1);

  // 4. Trigger build endpoint registers tracked run
  const trigRes = await invokeRoute(router, 'POST', '/ai/trigger-build', {
    jobName: 'Yocto edm-g-8mp Test',
    alias: 'EDM-G-8MP',
    selectedImage: discRes.body.latestRecommendation
  });
  assert.equal(trigRes.statusCode, 200);
  assert.equal(trigRes.body.success, true);
  assert.equal(trigRes.body.mappedParameters.JENKINS_WEB_PATH, discRes.body.latestRecommendation.jenkinsWebPath);

  // 5. Acknowledge endpoint
  const ackRes = await invokeRoute(router, 'POST', `/triggers/${trigRes.body.trigger.id}/ack`);
  assert.equal(ackRes.statusCode, 200);
  assert.equal(ackRes.body.trigger.acknowledged, true);

  tracker.stop();
});

test('trigger-build rejects disabled jobs with 409 and reuses user-inspected mappedParameters', async () => {
  const tracker = createTriggerTracker();
  let llmPlanCalls = 0;
  let buildable = false;

  const mockStore = {
    getJenkinsConfig: () => ({ url: 'http://10.88.95.1:8080', username: 'sitrobot', password: 'pw' }),
    getAiConfig: () => ({ baseUrl: 'http://10.20.30.23:8000/v1', apiToken: 'tok', model: 'Qwen3.8-27B-FP8' })
  };
  const mockScheduler = {};
  const mockJenkins = {
    fetchJobParameters: async () => ({
      name: 'Yocto edm-g-8mp Test',
      buildable,
      lastBuildNumber: 50,
      parameterDefinitions: [
        { name: 'image_src_path', type: 'StringParameterDefinition', defaultValue: '' }
      ]
    }),
    triggerJobBuild: async (_cfg, _job, params, opts) => ({
      queued: true,
      queueId: 99,
      queueUrl: 'http://10.88.95.1:8080/queue/item/99/',
      usedParameters: Boolean(opts && opts.isParameterized),
      params
    })
  };
  const mockAiClient = {
    planJenkinsTriggerParameters: async () => {
      llmPlanCalls += 1;
      return { parameters: { image_src_path: 'from-llm' }, reasoning: 'llm', usedAi: true };
    },
    sanitizeMappedParameters: (raw) => ({ image_src_path: String(raw.image_src_path || '') })
  };

  const router = createRoutes(mockStore, mockJenkins, mockScheduler, {
    aiClient: mockAiClient,
    imageDiscovery: { clearDiscoveryCache() {} },
    triggerTracker: tracker
  });

  // Disabled job -> 409
  const disabledRes = await invokeRoute(router, 'POST', '/ai/trigger-build', {
    jobName: 'Yocto edm-g-8mp Test',
    selectedImage: { jenkinsWebPath: 'view/yocto/job/x/1/artifact/y/' }
  });
  assert.equal(disabledRes.statusCode, 409);

  // Enabled job with pre-inspected mappedParameters -> skips redundant LLM call
  buildable = true;
  const okRes = await invokeRoute(router, 'POST', '/ai/trigger-build', {
    jobName: 'Yocto edm-g-8mp Test',
    selectedImage: { jenkinsWebPath: 'view/yocto/job/x/1/artifact/y/' },
    mappedParameters: { image_src_path: 'view/yocto/job/x/1/artifact/y/' },
    reasoning: 'Reviewed by tester',
    usedAi: true
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(llmPlanCalls, 0);
  assert.equal(okRes.body.mappedParameters.image_src_path, 'view/yocto/job/x/1/artifact/y/');

  tracker.stop();
});
