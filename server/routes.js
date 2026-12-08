const express = require('express');
const defaultAiClient = require('./ai-client');
const defaultImageDiscovery = require('./image-discovery');
const defaultTriggerTracker = require('./trigger-tracker');

module.exports = function(store, jenkins, scheduler, deps = {}) {
  const aiClient = deps.aiClient || defaultAiClient;
  const imageDiscovery = deps.imageDiscovery || defaultImageDiscovery;
  const triggerTracker = deps.triggerTracker || defaultTriggerTracker;
  const router = express.Router();

  router.post('/jenkins/test', async (req, res) => {
    try {
      const { url, username, password } = req.body;
      // A blank password field means "keep the saved one" - test with that,
      // otherwise "測試連線" fails for a user who only wants to verify the URL.
      const existing = store.getJenkinsConfig();
      const result = await jenkins.testConnection(url, username, password || existing.password);
      res.json(result);
    } catch (err) {
      console.error('Test connection error:', err);
      res.json({ success: false, message: err.message });
    }
  });

  router.post('/jenkins/save', async (req, res) => {
    try {
      const { url, username, password } = req.body;
      const existing = store.getJenkinsConfig();
      // url/username are always sent by the form, so take them as-is (allowing
      // them to be cleared). The password field is blank when unchanged.
      const configToSave = {
        url: jenkins.normalizeUrl(url !== undefined ? url : existing.url),
        username: username !== undefined ? username : existing.username,
        password: password ? password : existing.password
      };
      store.saveJenkinsConfig(configToSave);
      scheduler.startPolling(store, jenkins);
      res.json({ success: true });
    } catch (err) {
      console.error('Save jenkins config error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/jenkins/config', (req, res) => {
    const config = store.getJenkinsConfig();
    res.json({
      url: config.url,
      username: config.username,
      password: '',
      hasPassword: !!config.password
    });
  });

  router.get('/jenkins/jobs', async (req, res) => {
    try {
      const config = store.getJenkinsConfig();
      if (!config.url) {
        return res.json([]);
      }
      const jobs = await jenkins.fetchAllJobs(config);
      res.json(jobs);
    } catch (err) {
      console.error('Fetch jobs error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/dashboard/data', (req, res) => {
    res.json(scheduler.getCachedData());
  });

  // Single round-trip for the dashboard: cards + build data + settings + clock.
  // serverTime lets the browser correct for a skewed kiosk clock when it renders
  // relative times and the "recently completed" highlight.
  router.get('/dashboard/state', (req, res) => {
    res.json({
      cards: store.getCards(),
      views: typeof scheduler.getCachedViews === 'function' ? scheduler.getCachedViews() : [],
      jobs: scheduler.getCachedData(),
      triggers: triggerTracker ? triggerTracker.getTriggers() : [],
      settings: store.getSettings(),
      lastPollAt: scheduler.getLastPollAt(),
      aiStatus: typeof scheduler.getAiStatus === 'function'
        ? scheduler.getAiStatus()
        : { connected: false, model: '', message: 'AI status unavailable', checkedAt: null },
      serverTime: Date.now()
    });
  });

  // Integration settings (AI vLLM + Image Build Server SSH) — secrets masked
  router.get('/integrations/config', (req, res) => {
    const ai = store.getAiConfig();
    const imageServer = store.getImageServerConfig();
    res.json({
      ai: {
        baseUrl: ai.baseUrl,
        model: ai.model,
        apiToken: '',
        hasApiToken: !!ai.apiToken
      },
      imageServer: {
        host: imageServer.host,
        port: imageServer.port,
        username: imageServer.username,
        password: '',
        hasPassword: !!imageServer.password,
        remoteBasePath: imageServer.remoteBasePath
      }
    });
  });

  router.post('/integrations/ai/test', async (req, res) => {
    try {
      const existing = store.getAiConfig();
      const { baseUrl, apiToken, model } = req.body || {};
      const result = await aiClient.testAiConnection({
        baseUrl: baseUrl !== undefined ? baseUrl : existing.baseUrl,
        apiToken: apiToken ? apiToken : existing.apiToken,
        model: model || existing.model
      });
      res.json(result);
    } catch (err) {
      console.error('AI test connection error:', err);
      res.json({ success: false, models: [], message: err.message });
    }
  });

  router.post('/integrations/ai/save', (req, res) => {
    try {
      const existing = store.getAiConfig();
      const { baseUrl, apiToken, model } = req.body || {};
      store.saveAiConfig({
        baseUrl: baseUrl !== undefined ? baseUrl : existing.baseUrl,
        apiToken: apiToken ? apiToken : existing.apiToken,
        model: model !== undefined ? model : existing.model
      });
      imageDiscovery.clearDiscoveryCache();
      if (scheduler && typeof scheduler.pollAiStatusOnce === 'function') {
        scheduler.pollAiStatusOnce(store, aiClient).catch(() => {});
      }
      res.json({ success: true });
    } catch (err) {
      console.error('Save AI config error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/integrations/ssh/test', async (req, res) => {
    try {
      const existing = store.getImageServerConfig();
      const { host, port, username, password, remoteBasePath } = req.body || {};
      const result = await imageDiscovery.testSshConnection({
        host: host !== undefined ? host : existing.host,
        port: port !== undefined ? port : existing.port,
        username: username !== undefined ? username : existing.username,
        password: password ? password : existing.password,
        remoteBasePath: remoteBasePath !== undefined ? remoteBasePath : existing.remoteBasePath
      });
      res.json(result);
    } catch (err) {
      console.error('SSH test connection error:', err);
      res.json({ success: false, message: err.message });
    }
  });

  router.post('/integrations/ssh/save', (req, res) => {
    try {
      const existing = store.getImageServerConfig();
      const { host, port, username, password, remoteBasePath } = req.body || {};
      store.saveImageServerConfig({
        host: host !== undefined ? host : existing.host,
        port: port !== undefined ? port : existing.port,
        username: username !== undefined ? username : existing.username,
        password: password ? password : existing.password,
        remoteBasePath: remoteBasePath !== undefined ? remoteBasePath : existing.remoteBasePath
      });
      imageDiscovery.clearDiscoveryCache();
      res.json({ success: true });
    } catch (err) {
      console.error('Save SSH config error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // AI-powered SSH image discovery for a dashboard card
  router.post('/ai/discover-images', async (req, res) => {
    try {
      const jobName = typeof req.body.jobName === 'string' ? req.body.jobName.trim() : '';
      if (!jobName) {
        return res.status(400).json({ error: 'jobName is required' });
      }
      const alias = typeof req.body.alias === 'string' ? req.body.alias.trim() : jobName;
      const viewName = typeof req.body.viewName === 'string' ? req.body.viewName.trim() : '';
      const refresh = !!req.body.refresh;

      const imageServerConfig = store.getImageServerConfig();
      const aiConfig = store.getAiConfig();
      const jenkinsConfig = store.getJenkinsConfig();

      const [discovery, jobMeta] = await Promise.all([
        imageDiscovery.discoverImagesForCard(
          imageServerConfig,
          aiConfig,
          { jobName, alias, viewName },
          { refresh }
        ),
        jenkinsConfig.url
          ? jenkins.fetchJobParameters(jenkinsConfig, jobName).catch(err => ({
              error: err.message,
              parameterDefinitions: []
            }))
          : Promise.resolve({ parameterDefinitions: [] })
      ]);

      res.json({
        ...discovery,
        jenkinsJob: jobMeta
      });
    } catch (err) {
      console.error('AI image discovery error:', err);
      res.status(502).json({ error: err.message || 'Image discovery failed' });
    }
  });

  // Preview LLM-mapped Jenkins parameters for a selected image
  router.post('/ai/preview-trigger', async (req, res) => {
    try {
      const jobName = typeof req.body.jobName === 'string' ? req.body.jobName.trim() : '';
      const selectedImage = req.body.selectedImage;
      if (!jobName || !selectedImage) {
        return res.status(400).json({ error: 'jobName and selectedImage are required' });
      }
      const jenkinsConfig = store.getJenkinsConfig();
      if (!jenkinsConfig.url) {
        return res.status(400).json({ error: 'Jenkins URL is not configured' });
      }

      const jobMeta = await jenkins.fetchJobParameters(jenkinsConfig, jobName);
      const plan = await aiClient.planJenkinsTriggerParameters(
        store.getAiConfig(),
        jobName,
        jobMeta.parameterDefinitions,
        selectedImage
      );

      res.json({
        jobName,
        parameterDefinitions: jobMeta.parameterDefinitions,
        mappedParameters: plan.parameters,
        reasoning: plan.reasoning,
        usedAi: plan.usedAi
      });
    } catch (err) {
      console.error('AI trigger preview error:', err);
      res.status(502).json({ error: err.message || 'Failed to plan Jenkins trigger' });
    }
  });

  // Trigger Jenkins build with LLM-mapped parameters & start tracking until completion
  router.post('/ai/trigger-build', async (req, res) => {
    try {
      const jobName = typeof req.body.jobName === 'string' ? req.body.jobName.trim() : '';
      const alias = typeof req.body.alias === 'string' ? req.body.alias.trim() : jobName;
      const selectedImage = req.body.selectedImage;
      const parameterOverrides = req.body.parameterOverrides;
      const providedMappedParameters = req.body.mappedParameters;
      const providedReasoning = typeof req.body.reasoning === 'string' ? req.body.reasoning.trim() : '';

      if (!jobName || !selectedImage) {
        return res.status(400).json({ error: 'jobName and selectedImage are required' });
      }
      const jenkinsConfig = store.getJenkinsConfig();
      if (!jenkinsConfig.url) {
        return res.status(400).json({ error: 'Jenkins URL is not configured' });
      }

      const jobMeta = await jenkins.fetchJobParameters(jenkinsConfig, jobName);
      if (jobMeta && jobMeta.buildable === false) {
        return res.status(409).json({ error: `Jenkins job "${jobName}" is disabled and cannot be triggered` });
      }

      const defs = Array.isArray(jobMeta.parameterDefinitions) ? jobMeta.parameterDefinitions : [];
      let plan;
      let finalParams;

      // Reuse already-previewed/edited parameters when provided so the triggered
      // build matches what the user inspected and avoids a redundant LLM call.
      if (providedMappedParameters && typeof providedMappedParameters === 'object' && !Array.isArray(providedMappedParameters)) {
        finalParams = aiClient.sanitizeMappedParameters(providedMappedParameters, defs);
        plan = {
          parameters: finalParams,
          reasoning: providedReasoning || 'Used user-inspected parameters.',
          usedAi: Boolean(req.body.usedAi)
        };
      } else {
        plan = await aiClient.planJenkinsTriggerParameters(
          store.getAiConfig(),
          jobName,
          defs,
          selectedImage
        );
        finalParams = { ...plan.parameters };
      }

      if (parameterOverrides && typeof parameterOverrides === 'object' && !Array.isArray(parameterOverrides)) {
        const sanitizedOverrides = aiClient.sanitizeMappedParameters(parameterOverrides, defs);
        finalParams = { ...finalParams, ...sanitizedOverrides };
      }

      const triggerResult = await jenkins.triggerJobBuild(
        jenkinsConfig,
        jobName,
        finalParams,
        { isParameterized: defs.length > 0 }
      );
      const tracked = triggerTracker.registerTrigger({
        jobName,
        alias,
        selectedImage,
        mappedParameters: finalParams,
        queueId: triggerResult.queueId,
        queueUrl: triggerResult.queueUrl,
        aiReasoning: plan.reasoning,
        preTriggerBuildNumber: jobMeta.lastBuildNumber
      });

      res.json({
        success: true,
        trigger: tracked,
        mappedParameters: finalParams,
        reasoning: plan.reasoning,
        usedAi: plan.usedAi
      });
    } catch (err) {
      console.error('AI trigger build error:', err);
      res.status(502).json({ error: err.message || 'Failed to trigger Jenkins build' });
    }
  });

  router.get('/triggers', (req, res) => {
    res.json(triggerTracker.getTriggers());
  });

  router.post('/triggers/:id/ack', (req, res) => {
    const updated = triggerTracker.acknowledgeTrigger(req.params.id);
    if (!updated) {
      return res.status(404).json({ error: 'Trigger record not found' });
    }
    res.json({ success: true, trigger: updated });
  });

  // Stop an in-flight AI-triggered run (cancel queue item or abort Jenkins build)
  router.post('/triggers/:id/stop', async (req, res) => {
    try {
      if (typeof triggerTracker.stopTrigger !== 'function') {
        return res.status(501).json({ error: 'Stop is not supported by this tracker' });
      }
      const updated = await triggerTracker.stopTrigger(req.params.id);
      if (!updated) {
        return res.status(404).json({ error: 'Trigger record not found' });
      }
      res.json({ success: true, trigger: updated });
    } catch (err) {
      console.error('Stop trigger error:', err);
      res.status(502).json({ error: err.message || 'Failed to stop trigger' });
    }
  });

  // Stop the currently building Jenkins job for a card (fallback when no tracked trigger id)
  router.post('/jenkins/stop-build', async (req, res) => {
    try {
      const jobName = typeof req.body.jobName === 'string' ? req.body.jobName.trim() : '';
      const buildNumber = req.body.buildNumber != null ? Number(req.body.buildNumber) : null;
      if (!jobName || !Number.isFinite(buildNumber)) {
        return res.status(400).json({ error: 'jobName and buildNumber are required' });
      }
      const jenkinsConfig = store.getJenkinsConfig();
      if (!jenkinsConfig.url) {
        return res.status(400).json({ error: 'Jenkins URL is not configured' });
      }
      const result = await jenkins.stopBuild(jenkinsConfig, jobName, buildNumber);
      if (typeof scheduler.refreshJob === 'function') {
        scheduler.refreshJob(store, jenkins, jobName).catch(() => {});
      }
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('Stop Jenkins build error:', err);
      res.status(502).json({ error: err.message || 'Failed to stop Jenkins build' });
    }
  });

  router.post('/cards', async (req, res) => {
    const jobName = typeof req.body.jobName === 'string' ? req.body.jobName.trim() : '';
    if (!jobName) {
      return res.status(400).json({ error: 'jobName is required' });
    }
    const newCard = store.addCard({ jobName });

    // Trigger an immediate poll so the new card is not blank until the next tick
    const config = store.getJenkinsConfig();
    if (config.url) {
      jenkins.fetchJobDetail(config, jobName)
        .then(detail => scheduler.setCachedJob(jobName, detail))
        .catch(err => console.error('Immediate poll failed for new card:', err.message));
    }

    res.json(newCard);
  });

  router.delete('/cards/:id', (req, res) => {
    const removed = store.removeCard(req.params.id);
    if (removed) scheduler.removeCachedJob(removed.jobName);
    res.json({ success: true });
  });

  router.put('/cards/reorder', (req, res) => {
    const { cardIds } = req.body;
    if (Array.isArray(cardIds)) {
      store.reorderCards(cardIds);
      res.json({ success: true });
    } else {
      res.status(400).json({ error: 'cardIds array is required' });
    }
  });

  router.put('/cards/:id', (req, res) => {
    const updatedCard = store.updateCard(req.params.id, req.body);
    if (updatedCard) {
      res.json(updatedCard);
    } else {
      res.status(404).json({ error: 'Card not found' });
    }
  });

  router.get('/settings', (req, res) => {
    res.json(store.getSettings());
  });

  router.put('/settings', (req, res) => {
    res.json(store.updateSettings(req.body));
  });

  router.get('/cards', (req, res) => {
    res.json(store.getCards());
  });

  return router;
};
