const AI_TIMEOUT_MS = 60000;
const DEFAULT_MODEL = 'Qwen3.8-27B-FP8';

function normalizeBaseUrl(url) {
  return (url || '').trim().replace(/\/+$/, '');
}

function buildAuthHeaders(apiToken) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiToken) {
    headers['Authorization'] = `Bearer ${apiToken}`;
  }
  return headers;
}

// Qwen3 models frequently emit <think>...</think> blocks or markdown fences
// around JSON payloads. Strip those safely before parsing.
function extractJsonFromLlmText(rawText) {
  if (typeof rawText !== 'string') return null;
  let cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    cleaned = fenced[1].trim();
  }

  try {
    return JSON.parse(cleaned);
  } catch (err) {
    // Fall through to bracket extraction
  }

  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  let start = -1;
  let openChar = '{';
  let closeChar = '}';
  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    start = firstObj;
  } else if (firstArr !== -1) {
    start = firstArr;
    openChar = '[';
    closeChar = ']';
  }
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        const candidate = cleaned.slice(start, i + 1);
        try {
          return JSON.parse(candidate);
        } catch (err) {
          return null;
        }
      }
    }
  }
  return null;
}

async function testAiConnection(aiConfig) {
  const baseUrl = normalizeBaseUrl(aiConfig && aiConfig.baseUrl);
  if (!baseUrl) {
    return { success: false, models: [], message: 'AI Base URL is required' };
  }
  try {
    const response = await fetch(`${baseUrl}/models`, {
      headers: buildAuthHeaders(aiConfig.apiToken),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) {
      return { success: false, models: [], message: `AI server returned HTTP ${response.status}` };
    }
    const data = await response.json();
    const models = Array.isArray(data.data)
      ? data.data.map(item => item && item.id).filter(Boolean)
      : [];
    return {
      success: true,
      models,
      message: models.length
        ? `Connected (${models.length} model${models.length === 1 ? '' : 's'} available)`
        : 'Connected to AI server'
    };
  } catch (error) {
    return {
      success: false,
      models: [],
      message: error.name === 'TimeoutError' ? 'Connection timed out' : error.message
    };
  }
}

async function chatCompletion(aiConfig, messages, options = {}) {
  const baseUrl = normalizeBaseUrl(aiConfig && aiConfig.baseUrl);
  if (!baseUrl) {
    throw new Error('AI Base URL is not configured');
  }
  const model = (aiConfig && aiConfig.model) || DEFAULT_MODEL;
  const basePayload = {
    model,
    messages,
    temperature: options.temperature !== undefined ? options.temperature : 0.1,
    max_tokens: options.maxTokens || 2048
  };

  const send = (payload) => fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: buildAuthHeaders(aiConfig && aiConfig.apiToken),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(options.timeoutMs || AI_TIMEOUT_MS)
  });

  // Disable Qwen3 thinking blocks on vLLM by default so structured JSON calls
  // complete in <1s without exhausting max_tokens inside <think>. If an OpenAI-
  // compatible endpoint rejects chat_template_kwargs (HTTP 400/422), retry once
  // with the standard payload.
  const payloadWithKwargs = options.enableThinking === true
    ? basePayload
    : { ...basePayload, chat_template_kwargs: { enable_thinking: false } };

  let response = await send(payloadWithKwargs);
  if (!response.ok && (response.status === 400 || response.status === 422) && payloadWithKwargs !== basePayload) {
    response = await send(basePayload);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`AI API returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }

  const data = await response.json();
  const message = data && data.choices && data.choices[0] && data.choices[0].message;
  const content = (message && (message.content || message.reasoning_content)) || '';
  return { content, model: data.model || model };
}

function extractKernelFromName(name) {
  const match = String(name || '').match(/(\d+\.\d+\.(?:y|\d+))/i);
  return match ? match[1].toLowerCase() : 'unknown';
}

function detectOsFamily(cardContext) {
  const combined = `${cardContext.viewName || ''} ${cardContext.jobName || ''} ${cardContext.alias || ''}`.toLowerCase();
  if (combined.includes('yocto')) return 'yocto';
  if (combined.includes('debian')) return 'debian';
  if (combined.includes('ubuntu')) return 'ubuntu';
  if (combined.includes('android')) return 'android';
  return 'unknown';
}

const DISPLAY_KEYWORDS = new Set([
  'hdmi', 'lcd', 'lvds', 'lvds10', 'lvds7', 'lvds15', 'mipi', 'mipi5', 'mipi8',
  'mipilcd', 'edp', 'vga', 'dsi', 'dp', 'rgb'
]);

const SOM_FAMILY_PATTERN = /^(edm-g|edm|pico|axon|flex|wand|tek|tep|rodin|xore|ts|t[0-9]{2}|imx)-/i;

function isDisplayKeyword(token) {
  const lower = String(token || '').toLowerCase().trim();
  return DISPLAY_KEYWORDS.has(lower) || /^(?:lvds|mipi|lcd|hdmi)\d*$/.test(lower);
}

function extractPrimarySomKeywords(cardContext) {
  const all = extractBoardKeywords(cardContext);
  const fullSom = all.filter(kw => SOM_FAMILY_PATTERN.test(kw) && /imx\d|am\d|mt\d|rk\d/i.test(kw));
  if (fullSom.length) return fullSom;
  return all.filter(kw => SOM_FAMILY_PATTERN.test(kw) && !isDisplayKeyword(kw));
}

function extractBoardKeywords(cardContext) {
  const raw = `${cardContext.jobName || ''} ${cardContext.alias || ''}`.toLowerCase();
  const stopWords = new Set([
    'yocto', 'debian', 'ubuntu', 'android', 'test', 'farm', 'nightly', 'release',
    'robot', 'ci', 'cd', 'w', 'with', 'board', 'som', 'auto', 'full', 'suite', 'lance'
  ]);
  const tokens = raw
    .split(/[^a-z0-9-]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2 && !stopWords.has(t));

  const expanded = new Set(tokens);
  // TechNexion shorthand expansion: edm-g-8mp -> edm-g-imx8mp, pico-8mm -> pico-imx8mm, etc.
  for (const token of tokens) {
    const imxShort = token.match(/^(.*-)?(8m[mpqn]|8q[mx]|9[135]|6u[ll]{1,2}|7d)(.*)$/);
    if (imxShort && !token.includes('imx')) {
      expanded.add(`${imxShort[1] || ''}imx${imxShort[2]}${imxShort[3] || ''}`);
      expanded.add(`imx${imxShort[2]}`);
    }
  }
  return [...expanded];
}

function heuristicMatchImageJobs(cardContext, remoteJobDirs) {
  const osFamily = detectOsFamily(cardContext);
  const boardKeywords = extractBoardKeywords(cardContext);
  const matched = [];

  for (const dir of remoteJobDirs) {
    const lower = dir.toLowerCase();
    const matchesOs =
      osFamily === 'unknown' ||
      lower.includes(osFamily) ||
      (osFamily === 'debian' && lower.includes('ubuntu-debian'));
    if (!matchesOs) continue;
    // Skip clearly unrelated utility/non-image jobs in fallback mode
    if (/^(?:ota-|lavalab-|ti[-_]|nxp-evk-|enersys-)/i.test(dir) || /layers|script|reproducibility/i.test(lower)) {
      continue;
    }
    matched.push({
      jobDir: dir,
      kernel: extractKernelFromName(dir),
      osRelease: dir
    });
  }

  return {
    osFamily,
    boardKeywords,
    matchedJobDirs: matched
  };
}

async function selectMatchingImageJobs(aiConfig, cardContext, remoteJobDirs) {
  const fallback = heuristicMatchImageJobs(cardContext, remoteJobDirs);
  if (!aiConfig || !aiConfig.baseUrl || !remoteJobDirs.length) {
    return { ...fallback, usedAi: false };
  }

  // Narrow the directory list sent to the LLM by OS family when known
  // so the prompt stays compact and avoids unrelated OS jobs.
  const osFamily = fallback.osFamily;
  const candidateDirs = osFamily === 'unknown'
    ? remoteJobDirs
    : remoteJobDirs.filter(dir => {
        const lower = dir.toLowerCase();
        return lower.includes(osFamily) || (osFamily === 'debian' && lower.includes('ubuntu-debian'));
      });
  const dirsForPrompt = candidateDirs.length ? candidateDirs : remoteJobDirs;

  const dirSet = new Set(remoteJobDirs);
  const systemPrompt = [
    'You are an embedded Linux CI/CD assistant for TechNexion Test Farm.',
    'Given a Test Farm Jenkins job and a list of image-builder job directories on the Jenkins image server,',
    'identify the OS family, board/SoM matching keywords (note shorthand like 8mp=imx8mp, 8mm=imx8mm, 93=imx93, 95=imx95),',
    'and ONLY the TechNexion OS image-builder directories across available kernel versions that produce bootable images for this board (exclude TI/NXP-EVK/customer-specific/ota-layers/test-script directories).',
    'Return ONLY valid JSON with schema:',
    '{"osFamily":"yocto|debian|ubuntu|android|unknown","boardKeywords":["string"],"matchedJobDirs":[{"jobDir":"exact dir name","kernel":"e.g. 6.6.y","osRelease":"human label"}]}'
  ].join(' ');

  const userPrompt = JSON.stringify({
    testFarmCard: {
      jobName: cardContext.jobName,
      alias: cardContext.alias || '',
      viewName: cardContext.viewName || ''
    },
    remoteJobDirectories: dirsForPrompt
  });

  try {
    const { content } = await chatCompletion(aiConfig, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], { temperature: 0.05, maxTokens: 2048 });

    const parsed = extractJsonFromLlmText(content);
    if (!parsed || !Array.isArray(parsed.matchedJobDirs)) {
      return { ...fallback, usedAi: false };
    }

    const validMatches = [];
    const seen = new Set();
    for (const entry of parsed.matchedJobDirs) {
      if (!entry || typeof entry.jobDir !== 'string') continue;
      if (!dirSet.has(entry.jobDir) || seen.has(entry.jobDir)) continue;
      seen.add(entry.jobDir);
      validMatches.push({
        jobDir: entry.jobDir,
        kernel: (entry.kernel && String(entry.kernel).trim()) || extractKernelFromName(entry.jobDir),
        osRelease: (entry.osRelease && String(entry.osRelease).trim()) || entry.jobDir
      });
    }

    if (!validMatches.length) {
      return { ...fallback, usedAi: false };
    }

    const keywords = Array.isArray(parsed.boardKeywords) && parsed.boardKeywords.length
      ? [...new Set([...parsed.boardKeywords.map(k => String(k).toLowerCase().trim()).filter(Boolean), ...fallback.boardKeywords])]
      : fallback.boardKeywords;

    return {
      osFamily: parsed.osFamily || fallback.osFamily,
      boardKeywords: keywords,
      matchedJobDirs: validMatches,
      usedAi: true
    };
  } catch (error) {
    console.warn('AI selectMatchingImageJobs failed, using heuristic fallback:', error.message);
    return { ...fallback, usedAi: false };
  }
}

function compareKernelVersionsDesc(a, b) {
  const parse = (k) => {
    const m = String(k || '').match(/(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2])] : [-1, -1];
  };
  const [aMaj, aMin] = parse(a);
  const [bMaj, bMin] = parse(b);
  if (aMaj !== bMaj) return bMaj - aMaj;
  if (aMin !== bMin) return bMin - aMin;
  return String(b || '').localeCompare(String(a || ''));
}

function buildDeterministicRanking(candidates) {
  const byKernel = new Map();
  for (const item of candidates) {
    const key = item.kernel || extractKernelFromName(item.osJobDir);
    if (!byKernel.has(key)) byKernel.set(key, []);
    byKernel.get(key).push(item);
  }

  const kernels = [...byKernel.entries()]
    .sort(([kA], [kB]) => compareKernelVersionsDesc(kA, kB))
    .map(([kernel, items]) => {
      const sorted = [...items].sort((a, b) => {
        if ((b.matchScore || 0) !== (a.matchScore || 0)) {
          return (b.matchScore || 0) - (a.matchScore || 0);
        }
        const timeDiff = (b.modifiedMs || 0) - (a.modifiedMs || 0);
        if (timeDiff !== 0) return timeDiff;
        return Number(b.buildId) - Number(a.buildId);
      });
      // Keep only the single latest build per kernel to shrink the Run modal
      // and the SSH/AI discovery payload.
      const seenBuilds = new Set();
      const topVersions = [];
      for (const item of sorted) {
        const buildKey = `${item.osJobDir}#${item.buildId}`;
        if (seenBuilds.has(buildKey)) continue;
        seenBuilds.add(buildKey);
        topVersions.push(item);
        if (topVersions.length >= 1) break;
      }
      return {
        kernel,
        osJobDir: topVersions[0] ? topVersions[0].osJobDir : '',
        versions: topVersions
      };
    })
    .filter(group => group.versions.length > 0);

  const allTop = kernels.flatMap(g => g.versions);
  allTop.sort((a, b) => {
    const timeDiff = (b.modifiedMs || 0) - (a.modifiedMs || 0);
    if (timeDiff !== 0) return timeDiff;
    return compareKernelVersionsDesc(a.kernel, b.kernel);
  });

  const latest = allTop[0] || null;
  return {
    latestRecommendation: latest
      ? {
          ...latest,
          reason: `Latest verified build (#${latest.buildId}) on kernel ${latest.kernel} (${latest.osJobDir}).`
        }
      : null,
    kernels
  };
}

async function rankDiscoveredImages(aiConfig, cardContext, candidates) {
  const deterministic = buildDeterministicRanking(candidates);
  if (!candidates.length || !aiConfig || !aiConfig.baseUrl) {
    return { ...deterministic, usedAi: false };
  }

  const byId = new Map(candidates.map(c => [c.candidateId, c]));
  const topCandidates = [...candidates]
    .sort((a, b) => {
      if ((b.matchScore || 0) !== (a.matchScore || 0)) return (b.matchScore || 0) - (a.matchScore || 0);
      return (b.modifiedMs || 0) - (a.modifiedMs || 0);
    })
    .slice(0, 60);

  const compactCandidates = topCandidates.map(c => ({
    candidateId: c.candidateId,
    kernel: c.kernel,
    osJobDir: c.osJobDir,
    buildId: c.buildId,
    platformDir: c.platformDir,
    imageFile: c.imageFile,
    modifiedAt: c.modifiedAt,
    sizeBytes: c.sizeBytes
  }));

  const systemPrompt = [
    'You are an embedded Linux QA assistant selecting the best matching OS images for a Test Farm board.',
    'You are given verified SSH-discovered image candidates with candidateId values.',
    '1. Select ONLY candidates whose SoM/board strictly matches the target board (reject different SoM families such as axon vs edm-g or different SoCs such as imx93/imx6 vs imx8mp).',
    '2. Pick ONE overall latestRecommendation candidateId (the newest valid release for this board) with a concise 1-sentence reason.',
    '3. Group valid candidates by kernel version (newest kernel first), listing ONLY the single most recent candidateId per kernel.',
    'NEVER invent candidateIds. Return ONLY valid JSON:',
    '{"latestCandidateId":"string","latestReason":"string","kernels":[{"kernel":"string","candidateIds":["id1"]}]}'
  ].join(' ');

  const userPrompt = JSON.stringify({
    testFarmCard: {
      jobName: cardContext.jobName,
      alias: cardContext.alias || '',
      viewName: cardContext.viewName || ''
    },
    candidates: compactCandidates
  });

  try {
    const { content } = await chatCompletion(aiConfig, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], { temperature: 0.05, maxTokens: 2048 });

    const parsed = extractJsonFromLlmText(content);
    if (!parsed || !Array.isArray(parsed.kernels)) {
      return { ...deterministic, usedAi: false };
    }

    const kernels = [];
    for (const group of parsed.kernels) {
      if (!group || !Array.isArray(group.candidateIds)) continue;
      const versions = [];
      const seen = new Set();
      for (const cid of group.candidateIds) {
        if (seen.has(cid) || !byId.has(cid)) continue;
        seen.add(cid);
        versions.push(byId.get(cid));
        if (versions.length >= 1) break;
      }
      if (versions.length) {
        kernels.push({
          kernel: String(group.kernel || versions[0].kernel || 'unknown'),
          osJobDir: versions[0].osJobDir,
          versions
        });
      }
    }

    if (!kernels.length) {
      return { ...deterministic, usedAi: false };
    }

    const latestBase = (parsed.latestCandidateId && byId.get(parsed.latestCandidateId)) || kernels[0].versions[0];
    return {
      latestRecommendation: {
        ...latestBase,
        reason: (parsed.latestReason && String(parsed.latestReason).trim()) ||
          `Latest matched image (#${latestBase.buildId}) on kernel ${latestBase.kernel}.`
      },
      kernels,
      usedAi: true
    };
  } catch (error) {
    console.warn('AI rankDiscoveredImages failed, using deterministic fallback:', error.message);
    return { ...deterministic, usedAi: false };
  }
}

function heuristicPlanJenkinsParameters(parameterDefinitions, selectedImage) {
  const params = {};
  if (!Array.isArray(parameterDefinitions) || !parameterDefinitions.length) {
    return {
      parameters: {},
      reasoning: 'Target Jenkins job defines no build parameters; triggering default build.'
    };
  }

  for (const def of parameterDefinitions) {
    const name = def.name;
    const lower = `${name} ${def.description || ''}`.toLowerCase();
    if (/jenkins_?web_?path|image_?web_?path|web_?path|image_?path|image_?url|os_?image/i.test(name) ||
        (lower.includes('jenkins') && lower.includes('path'))) {
      params[name] = selectedImage.jenkinsWebPath;
    } else if (/^build_?id$|^image_?build/i.test(name)) {
      params[name] = String(selectedImage.buildId);
    } else if (/^os_?version|classifier/i.test(name)) {
      params[name] = selectedImage.osJobDir;
    } else if (/test_?suite|suite|scope|test_?case/i.test(name)) {
      if (Array.isArray(def.choices) && def.choices.length) {
        const allChoice = def.choices.find(c => /^all\b|full|entire/i.test(String(c)));
        params[name] = allChoice || def.defaultValue || def.choices[0];
      } else if (def.defaultValue !== undefined && def.defaultValue !== '') {
        params[name] = def.defaultValue;
      }
    } else if (def.defaultValue !== undefined && def.defaultValue !== '') {
      params[name] = def.defaultValue;
    }
  }

  return {
    parameters: params,
    reasoning: 'Mapped selected image path and full test suite defaults onto Jenkins job parameters.'
  };
}

function parseBooleanParam(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off' || norm === '') {
      return false;
    }
    if (norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') {
      return true;
    }
  }
  return Boolean(value);
}

function sanitizeMappedParameters(rawParams, parameterDefinitions) {
  const allowed = new Map((parameterDefinitions || []).map(def => [def.name, def]));
  const safe = {};

  if (rawParams && typeof rawParams === 'object') {
    for (const [key, value] of Object.entries(rawParams)) {
      if (!allowed.has(key) || value === undefined || value === null) continue;
      const def = allowed.get(key);
      if (Array.isArray(def.choices) && def.choices.length > 0) {
        const strVal = String(value);
        if (def.choices.map(String).includes(strVal)) {
          safe[key] = strVal;
        }
      } else if (String(def.type || '').includes('Boolean')) {
        safe[key] = parseBooleanParam(value);
      } else {
        safe[key] = String(value);
      }
    }
  }
  return safe;
}

async function planJenkinsTriggerParameters(aiConfig, jobName, parameterDefinitions, selectedImage) {
  const defs = Array.isArray(parameterDefinitions) ? parameterDefinitions : [];
  if (!defs.length) {
    return {
      parameters: {},
      reasoning: 'Target Jenkins job has no configurable parameters; triggering standard build.',
      usedAi: false
    };
  }

  const fallback = heuristicPlanJenkinsParameters(defs, selectedImage);
  if (!aiConfig || !aiConfig.baseUrl) {
    return { ...fallback, usedAi: false };
  }

  const systemPrompt = [
    'You are a Jenkins CI automation agent for TechNexion Test Farm.',
    'Map the tester-selected OS image version onto the target Jenkins job parameterDefinitions to run the ENTIRE test suite.',
    'Rules:',
    '1. ONLY use exact parameter names from parameterDefinitions.',
    '2. For ChoiceParameterDefinition, ONLY choose a value present in choices (prefer running the full/all test suite).',
    '3. Pass selectedImage.jenkinsWebPath to the parameter that expects the Jenkins image/web path (as used by OS_Image_Download.robot).',
    '4. Keep safe defaultValue for unrelated parameters.',
    'Return ONLY valid JSON: {"parameters":{"PARAM_NAME":"value"},"reasoning":"short 1-sentence explanation"}'
  ].join(' ');

  const userPrompt = JSON.stringify({
    jenkinsJobName: jobName,
    parameterDefinitions: defs,
    selectedImage: {
      osJobDir: selectedImage.osJobDir,
      kernel: selectedImage.kernel,
      buildId: selectedImage.buildId,
      platformDir: selectedImage.platformDir,
      imageFile: selectedImage.imageFile,
      bmapFile: selectedImage.bmapFile || '',
      jenkinsWebPath: selectedImage.jenkinsWebPath
    }
  });

  try {
    const { content } = await chatCompletion(aiConfig, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ], { temperature: 0.05, maxTokens: 1024 });

    const parsed = extractJsonFromLlmText(content);
    if (!parsed || !parsed.parameters || typeof parsed.parameters !== 'object') {
      return { ...fallback, usedAi: false };
    }

    const sanitized = sanitizeMappedParameters(parsed.parameters, defs);
    if (Object.keys(sanitized).length === 0) {
      return { ...fallback, usedAi: false };
    }

    return {
      parameters: sanitized,
      reasoning: (parsed.reasoning && String(parsed.reasoning).trim()) || fallback.reasoning,
      usedAi: true
    };
  } catch (error) {
    console.warn('AI planJenkinsTriggerParameters failed, using heuristic fallback:', error.message);
    return { ...fallback, usedAi: false };
  }
}

module.exports = {
  DEFAULT_MODEL,
  extractJsonFromLlmText,
  testAiConnection,
  chatCompletion,
  extractKernelFromName,
  detectOsFamily,
  isDisplayKeyword,
  extractBoardKeywords,
  extractPrimarySomKeywords,
  heuristicMatchImageJobs,
  selectMatchingImageJobs,
  rankDiscoveredImages,
  planJenkinsTriggerParameters,
  parseBooleanParam,
  sanitizeMappedParameters
};
