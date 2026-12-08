const REQUEST_TIMEOUT_MS = 15000;
const MAX_CONSOLE_TAIL_BYTES = 64 * 1024;
const ANSI_ESCAPE_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const CONSOLE_RESULT_PATTERN = /\|\s*(PASS|FAIL|SKIP|NOT RUN)\s*\|?\s*$/i;
const STANDALONE_RESULT_PATTERN = /^\|\s*(PASS|FAIL|SKIP|NOT RUN)\s*\|?\s*$/i;

function getAuthHeader(username, password) {
  if (!username || !password) return {};
  return {
    'Authorization': `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
  };
}

// Strip trailing slashes so `${url}/api/json` never becomes `//api/json`
function normalizeUrl(url) {
  return (url || '').trim().replace(/\/+$/, '');
}

// Every Jenkins call goes through here so a hung/unreachable controller can never
// stall the polling loop forever.
function jenkinsFetch(url, username, password, options = {}) {
  const { headers = {}, ...fetchOptions } = options;
  return fetch(url, {
    ...fetchOptions,
    headers: { ...getAuthHeader(username, password), ...headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
}

function cleanConsoleLine(line) {
  return line.replace(ANSI_ESCAPE_PATTERN, '').trimEnd();
}

function getConsoleResult(line) {
  const match = line.match(CONSOLE_RESULT_PATTERN);
  return match ? match[1].toLowerCase().replace(/\s+/g, '-') : null;
}

function isStandaloneConsoleResult(line) {
  return typeof line === 'string' && STANDALONE_RESULT_PATTERN.test(line.trim());
}

function isMeaningfulConsoleLine(line) {
  const trimmed = line.trim();
  return !!trimmed && !/^[\-=]{5,}$/.test(trimmed);
}

// Jenkins progressiveText can end halfway through a UTF-8/logical line. Keep
// that fragment for the next request and only promote complete lines to the UI.
function parseConsoleChunk(chunk, previous = {}) {
  const combined = `${previous.fragment || ''}${chunk || ''}`;
  const parts = combined.split(/\r?\n/);
  const endsWithNewline = /(?:\r?\n)$/.test(combined);
  const fragment = endsWithNewline ? '' : (parts.pop() || '');
  const lines = parts.map(cleanConsoleLine).filter(isMeaningfulConsoleLine);

  const latestResultLine = [...lines].reverse().find(line => getConsoleResult(line));
  const fallbackLine = [...lines].reverse().find(isMeaningfulConsoleLine);
  const standaloneResult = isStandaloneConsoleResult(latestResultLine);
  let text = latestResultLine || previous.text || fallbackLine || '';

  // Robot Framework can emit the TEST CASE description and its final status in
  // separate progressiveText chunks. Do not let a bare "| PASS |" replace the
  // description that was already cached.
  if (standaloneResult && previous.text) {
    text = getConsoleResult(previous.text)
      ? previous.text
      : `${previous.text.trimEnd()} ${latestResultLine.trim()}`;
  }

  return {
    text,
    result: latestResultLine ? getConsoleResult(latestResultLine) : (previous.result || null),
    fragment,
    standaloneResult
  };
}

async function fetchConsoleStatus(jenkinsConfig, jobName, buildNumber, previous = {}) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !jobName || !buildNumber) return null;

  const encodedJobName = encodeURIComponent(jobName);
  const consoleUrl = `${base}/job/${encodedJobName}/${buildNumber}/logText/progressiveText`;
  const sameBuild = previous.buildNumber === buildNumber;
  let start = sameBuild && Number.isFinite(previous.offset) ? previous.offset : null;

  // On first sight of a build, use Jenkins' size header to cap the initial read.
  // Subsequent calls continue exactly at X-Text-Size and only fetch new output.
  if (start === null) {
    try {
      const head = await jenkinsFetch(`${consoleUrl}?start=0`, username, password, { method: 'HEAD' });
      const size = Number(head.headers.get('x-text-size'));
      start = Number.isFinite(size) ? Math.max(0, size - MAX_CONSOLE_TAIL_BYTES) : 0;
    } catch (error) {
      start = 0;
    }
  }

  let response = await jenkinsFetch(`${consoleUrl}?start=${start}`, username, password);
  // Jenkins may reject an offset after a log rotation. Restart safely if so.
  if (response.status === 416 && start !== 0) {
    start = 0;
    response = await jenkinsFetch(`${consoleUrl}?start=0`, username, password);
  }
  if (!response.ok) {
    throw new Error(`Console fetch failed with status ${response.status}`);
  }

  const chunk = await response.text();
  let parsed = parseConsoleChunk(chunk, sameBuild ? previous : {});
  const headerOffset = Number(response.headers.get('x-text-size'));
  let offset = Number.isFinite(headerOffset)
    ? headerOffset
    : start + Buffer.byteLength(chunk, 'utf8');

  // If Jenkins only returned the trailing result token, re-read the bounded
  // tail. Jenkins' consolidated text contains the description and result on
  // one line, so this recovers the exact TEST CASE without downloading a large
  // log or guessing which earlier cached line it belongs to.
  if (parsed.standaloneResult) {
    const recoveryStart = Math.max(0, offset - MAX_CONSOLE_TAIL_BYTES);
    const recoveryResponse = await jenkinsFetch(
      `${consoleUrl}?start=${recoveryStart}`,
      username,
      password
    );
    if (recoveryResponse.ok) {
      const recoveryChunk = await recoveryResponse.text();
      const recovered = parseConsoleChunk(recoveryChunk);
      if (recovered.text && !recovered.standaloneResult) {
        parsed = recovered;
        const recoveryOffset = Number(recoveryResponse.headers.get('x-text-size'));
        offset = Number.isFinite(recoveryOffset)
          ? recoveryOffset
          : recoveryStart + Buffer.byteLength(recoveryChunk, 'utf8');
      }
    }
  }

  return {
    buildNumber,
    offset,
    fragment: parsed.fragment,
    text: parsed.text,
    result: parsed.result,
    updatedAt: Date.now()
  };
}

async function testConnection(url, username, password) {
  const base = normalizeUrl(url);
  if (!base) return { success: false, message: 'URL is required' };
  try {
    const response = await jenkinsFetch(`${base}/api/json`, username, password);
    if (response.ok) {
      return { success: true, message: 'Connection successful' };
    }
    return { success: false, message: `Failed with status ${response.status}` };
  } catch (error) {
    return { success: false, message: error.name === 'TimeoutError' ? 'Connection timed out' : error.message };
  }
}

async function fetchAllJobs(jenkinsConfig) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base) return [];

  try {
    const response = await jenkinsFetch(`${base}/api/json?tree=jobs[name,color,url]`, username, password);
    if (response.ok) {
      const data = await response.json();
      return data.jobs || [];
    }
    console.error(`Failed to fetch jobs: ${response.status}`);
    return [];
  } catch (error) {
    console.error('Error fetching jobs:', error.message);
    return [];
  }
}

async function fetchJobDetail(jenkinsConfig, jobName) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !jobName) return null;

  try {
    const encodedJobName = encodeURIComponent(jobName);
    const tree = [
      'name',
      'color',
      'labelExpression',
      'lastBuild[number,result,timestamp,duration,building,builtOn]',
      'lastSuccessfulBuild[number,timestamp]',
      'lastFailedBuild[number,timestamp]',
      'lastCompletedBuild[number,result,timestamp,duration]',
      'builds[number,result,timestamp,duration]{0,10}'
    ].join(',');
    const apiUrl = `${base}/job/${encodedJobName}/api/json?tree=${tree}`;

    const response = await jenkinsFetch(apiUrl, username, password);

    if (response.ok) {
      const data = await response.json();
      return {
        name: data.name,
        status: data.color,
        labelExpression: data.labelExpression || null,
        lastBuild: data.lastBuild || null,
        lastSuccessful: data.lastSuccessfulBuild || null,
        lastFailed: data.lastFailedBuild || null,
        // The most recent *finished* build - drives both the duration display and
        // the "recently completed" highlight on the dashboard.
        lastCompleted: data.lastCompletedBuild || null,
        lastDuration: data.lastCompletedBuild ? data.lastCompletedBuild.duration : null,
        builds: data.builds || []
      };
    }
    console.error(`Failed to fetch job detail for ${jobName}: ${response.status}`);
    return null;
  } catch (error) {
    console.error(`Error fetching job detail for ${jobName}:`, error.message);
    return null;
  }
}

async function fetchNodesStatus(jenkinsConfig) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base) return [];

  try {
    const response = await jenkinsFetch(`${base}/computer/api/json?tree=computer[displayName,offline]`, username, password);
    if (response.ok) {
      const data = await response.json();
      return data.computer || [];
    }
    console.error(`Failed to fetch nodes status: ${response.status}`);
    return [];
  } catch (error) {
    console.error('Error fetching nodes status:', error.message);
    return [];
  }
}

async function fetchViews(jenkinsConfig) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base) return [];

  try {
    const response = await jenkinsFetch(
      `${base}/api/json?tree=views[name,url,jobs[name,color]]`,
      username,
      password
    );
    if (!response.ok) {
      console.error(`Failed to fetch Jenkins views: ${response.status}`);
      return [];
    }
    const data = await response.json();
    const views = Array.isArray(data.views) ? data.views : [];
    return views
      .filter(v => v && v.name)
      .map(v => ({
        name: v.name,
        url: v.url || '',
        jobNames: Array.isArray(v.jobs) ? v.jobs.map(j => j && j.name).filter(Boolean) : []
      }));
  } catch (error) {
    console.error('Error fetching Jenkins views:', error.message);
    return [];
  }
}

async function fetchJobParameters(jenkinsConfig, jobName) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !jobName) {
    throw new Error('Jenkins URL and jobName are required');
  }

  const encodedJobName = encodeURIComponent(jobName);
  const tree = [
    'name',
    'buildable',
    'inQueue',
    'lastBuild[number,building]',
    'property[parameterDefinitions[name,type,description,defaultParameterValue[value],choices]]'
  ].join(',');

  const response = await jenkinsFetch(
    `${base}/job/${encodedJobName}/api/json?tree=${tree}`,
    username,
    password
  );
  if (!response.ok) {
    throw new Error(`Failed to fetch job parameters for "${jobName}": HTTP ${response.status}`);
  }
  const data = await response.json();
  const properties = Array.isArray(data.property) ? data.property : [];
  const parameterDefinitions = [];
  for (const prop of properties) {
    if (prop && Array.isArray(prop.parameterDefinitions)) {
      for (const def of prop.parameterDefinitions) {
        if (!def || !def.name) continue;
        parameterDefinitions.push({
          name: def.name,
          type: def.type || 'StringParameterDefinition',
          description: def.description || '',
          defaultValue: def.defaultParameterValue ? def.defaultParameterValue.value : '',
          choices: Array.isArray(def.choices) ? def.choices : null
        });
      }
    }
  }

  return {
    name: data.name || jobName,
    buildable: data.buildable !== false,
    inQueue: !!data.inQueue,
    building: !!(data.lastBuild && data.lastBuild.building),
    lastBuildNumber: data.lastBuild ? data.lastBuild.number : null,
    parameterDefinitions
  };
}

async function fetchCrumb(jenkinsConfig) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base) return null;

  try {
    const response = await jenkinsFetch(`${base}/crumbIssuer/api/json`, username, password);
    if (!response.ok) return null;
    const data = await response.json();
    if (data && data.crumbRequestField && data.crumb) {
      // Jenkins Strict Crumb Issuer binds the crumb to the JSESSIONID cookie
      // issued on the /crumbIssuer/api/json response; forward it on the POST.
      let rawCookies = [];
      if (response.headers && typeof response.headers.getSetCookie === 'function') {
        rawCookies = response.headers.getSetCookie();
      } else if (response.headers && typeof response.headers.get === 'function') {
        const single = response.headers.get('set-cookie');
        if (single) rawCookies = [single];
      }
      const cookie = rawCookies
        .map(entry => String(entry).split(';')[0].trim())
        .filter(Boolean)
        .join('; ');
      return {
        field: data.crumbRequestField,
        crumb: data.crumb,
        cookie: cookie || null
      };
    }
    return null;
  } catch (error) {
    return null;
  }
}

function extractQueueIdFromLocation(locationHeader) {
  if (!locationHeader) return null;
  const match = String(locationHeader).match(/\/queue\/item\/(\d+)/);
  return match ? Number(match[1]) : null;
}

async function triggerJobBuild(jenkinsConfig, jobName, parameters = {}, options = {}) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !jobName) {
    throw new Error('Jenkins URL and jobName are required');
  }

  const encodedJobName = encodeURIComponent(jobName);
  const crumb = await fetchCrumb(jenkinsConfig);
  const headers = {};
  if (crumb) {
    headers[crumb.field] = crumb.crumb;
    if (crumb.cookie) {
      headers['Cookie'] = crumb.cookie;
    }
  }

  const paramEntries = Object.entries(parameters || {}).filter(
    ([key, value]) => key && value !== undefined && value !== null
  );
  const hasParams = paramEntries.length > 0;
  const useParamEndpoint = hasParams || Boolean(options && options.isParameterized);
  const endpoint = useParamEndpoint
    ? `${base}/job/${encodedJobName}/buildWithParameters`
    : `${base}/job/${encodedJobName}/build`;

  const fetchOptions = {
    method: 'POST',
    headers
  };

  if (hasParams) {
    const body = new URLSearchParams();
    for (const [key, value] of paramEntries) {
      body.append(key, String(value));
    }
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    fetchOptions.body = body.toString();
  }

  const response = await jenkinsFetch(endpoint, username, password, fetchOptions);
  if (!response.ok && response.status !== 201 && response.status !== 202 && response.status !== 302) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(
      `Jenkins rejected trigger for "${jobName}" (HTTP ${response.status})${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`
    );
  }

  const queueUrl = response.headers.get('location') || '';
  const queueId = extractQueueIdFromLocation(queueUrl);

  return {
    queued: true,
    queueId,
    queueUrl,
    usedParameters: useParamEndpoint
  };
}

async function fetchQueueItem(jenkinsConfig, queueId) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !queueId) return null;

  const response = await jenkinsFetch(
    `${base}/queue/item/${encodeURIComponent(queueId)}/api/json?tree=id,cancelled,why,executable[number,url]`,
    username,
    password
  );
  if (response.status === 404) {
    return { expired: true };
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch queue item ${queueId}: HTTP ${response.status}`);
  }
  return response.json();
}

async function withJenkinsCrumbHeaders(jenkinsConfig, extraHeaders = {}) {
  const crumb = await fetchCrumb(jenkinsConfig);
  const headers = { ...extraHeaders };
  if (crumb) {
    headers[crumb.field] = crumb.crumb;
    if (crumb.cookie) {
      headers.Cookie = crumb.cookie;
    }
  }
  return headers;
}

async function cancelQueueItem(jenkinsConfig, queueId) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !queueId) {
    throw new Error('Jenkins URL and queueId are required');
  }

  const headers = await withJenkinsCrumbHeaders(jenkinsConfig);
  const response = await jenkinsFetch(
    `${base}/queue/cancelItem?id=${encodeURIComponent(queueId)}`,
    username,
    password,
    { method: 'POST', headers }
  );

  if (!response.ok && response.status !== 404 && response.status !== 302) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(
      `Failed to cancel queue item ${queueId} (HTTP ${response.status})${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`
    );
  }

  return { cancelled: true, queueId: Number(queueId) };
}

async function stopBuild(jenkinsConfig, jobName, buildNumber) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !jobName || !buildNumber) {
    throw new Error('Jenkins URL, jobName, and buildNumber are required');
  }

  const encodedJobName = encodeURIComponent(jobName);
  const headers = await withJenkinsCrumbHeaders(jenkinsConfig);
  const response = await jenkinsFetch(
    `${base}/job/${encodedJobName}/${encodeURIComponent(buildNumber)}/stop`,
    username,
    password,
    { method: 'POST', headers }
  );

  if (!response.ok && response.status !== 302 && response.status !== 303) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(
      `Failed to stop build "${jobName}" #${buildNumber} (HTTP ${response.status})${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`
    );
  }

  return {
    stopped: true,
    jobName,
    buildNumber: Number(buildNumber)
  };
}

async function fetchBuildStatus(jenkinsConfig, jobName, buildNumber) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !jobName || !buildNumber) return null;

  const encodedJobName = encodeURIComponent(jobName);
  const response = await jenkinsFetch(
    `${base}/job/${encodedJobName}/${buildNumber}/api/json?tree=number,result,building,duration,timestamp,url,fullDisplayName`,
    username,
    password
  );
  if (response.status === 404) {
    return { notFound: true };
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch build #${buildNumber} for "${jobName}": HTTP ${response.status}`);
  }
  return response.json();
}

const MAX_SUMMARY_CONSOLE_BYTES = 512 * 1024;
const ROBOT_SUMMARY_LINE_PATTERN = /(\d+)\s+tests?(?:\s+total)?,\s*(\d+)\s+passed,\s*(\d+)\s+failed(?:,\s*(\d+)\s+skipped)?/i;

function parseRobotSummaryFromConsole(consoleText) {
  const lines = String(consoleText || '')
    .split(/\r?\n/)
    .map(cleanConsoleLine);

  let summaryMatch = null;
  let passedLines = 0;
  let failedLines = 0;
  let skippedLines = 0;
  const failedCases = [];
  const seenFailed = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const sum = trimmed.match(ROBOT_SUMMARY_LINE_PATTERN);
    if (sum) {
      summaryMatch = {
        total: Number(sum[1]),
        passed: Number(sum[2]),
        failed: Number(sum[3]),
        skipped: sum[4] ? Number(sum[4]) : 0
      };
      continue;
    }

    const resMatch = trimmed.match(CONSOLE_RESULT_PATTERN);
    if (!resMatch) continue;

    const status = resMatch[1].toUpperCase();
    const caseName = trimmed.slice(0, resMatch.index).trim();
    // Skip suite-level banners and standalone tokens
    if (!caseName || /^[=\-]{3,}$/.test(caseName)) continue;

    if (status === 'PASS') {
      passedLines += 1;
    } else if (status === 'FAIL') {
      failedLines += 1;
      if (!seenFailed.has(caseName)) {
        seenFailed.add(caseName);
        failedCases.push(caseName);
      }
    } else if (status === 'SKIP') {
      skippedLines += 1;
    }
  }

  if (summaryMatch) {
    return {
      source: 'console-summary',
      total: summaryMatch.total,
      passed: summaryMatch.passed,
      failed: summaryMatch.failed,
      skipped: summaryMatch.skipped,
      failedCases: failedCases.slice(0, 50)
    };
  }

  const totalFromLines = passedLines + failedLines + skippedLines;
  return {
    source: totalFromLines > 0 ? 'console-lines' : 'none',
    total: totalFromLines,
    passed: passedLines,
    failed: failedLines,
    skipped: skippedLines,
    failedCases: failedCases.slice(0, 50)
  };
}

function collectRobotFailedCases(suites, out = []) {
  if (!Array.isArray(suites)) return out;
  for (const suite of suites) {
    if (!suite) continue;
    if (Array.isArray(suite.cases)) {
      for (const tc of suite.cases) {
        if (tc && String(tc.status || '').toUpperCase() === 'FAIL') {
          out.push(tc.name || '(Unnamed test)');
        }
      }
    }
    if (Array.isArray(suite.suites)) {
      collectRobotFailedCases(suite.suites, out);
    }
  }
  return out;
}

async function fetchBuildSummary(jenkinsConfig, jobName, buildNumber) {
  const { username, password } = jenkinsConfig;
  const base = normalizeUrl(jenkinsConfig.url);
  if (!base || !jobName || !buildNumber) return null;

  const encodedJobName = encodeURIComponent(jobName);
  const buildInfo = await fetchBuildStatus(jenkinsConfig, jobName, buildNumber);

  // 1. Robot Framework Plugin API
  try {
    const robotRes = await jenkinsFetch(
      `${base}/job/${encodedJobName}/${buildNumber}/robot/api/json?tree=overallPassed,overallFailed,overallTotal,suites[cases[name,status],suites[cases[name,status]]]`,
      username,
      password
    );
    if (robotRes.ok) {
      const robotData = await robotRes.json();
      if (Number.isFinite(robotData.overallTotal)) {
        const failedCases = collectRobotFailedCases(robotData.suites).slice(0, 50);
        const passed = Number(robotData.overallPassed) || 0;
        const failed = Number(robotData.overallFailed) || 0;
        const total = Number(robotData.overallTotal) || (passed + failed);
        const skipped = Math.max(0, total - passed - failed);
        return {
          buildNumber,
          result: buildInfo ? buildInfo.result : null,
          duration: buildInfo ? buildInfo.duration : null,
          timestamp: buildInfo ? buildInfo.timestamp : null,
          buildUrl: (buildInfo && buildInfo.url) || `${base}/job/${encodedJobName}/${buildNumber}/`,
          source: 'robot-plugin',
          total,
          passed,
          failed,
          skipped,
          failedCases
        };
      }
    }
  } catch (error) {
    // Fall through to TestReport / Console parser
  }

  // 2. Jenkins Standard Test Report API
  try {
    const reportRes = await jenkinsFetch(
      `${base}/job/${encodedJobName}/${buildNumber}/testReport/api/json?tree=passCount,failCount,skipCount,suites[cases[name,className,status]]`,
      username,
      password
    );
    if (reportRes.ok) {
      const reportData = await reportRes.json();
      if (Number.isFinite(reportData.passCount) || Number.isFinite(reportData.failCount)) {
        const passed = Number(reportData.passCount) || 0;
        const failed = Number(reportData.failCount) || 0;
        const skipped = Number(reportData.skipCount) || 0;
        const failedCases = [];
        for (const suite of (reportData.suites || [])) {
          for (const tc of (suite.cases || [])) {
            const st = String(tc.status || '').toUpperCase();
            if (st === 'FAILED' || st === 'REGRESSION') {
              failedCases.push(tc.name || tc.className || '(Unnamed test)');
            }
          }
        }
        return {
          buildNumber,
          result: buildInfo ? buildInfo.result : null,
          duration: buildInfo ? buildInfo.duration : null,
          timestamp: buildInfo ? buildInfo.timestamp : null,
          buildUrl: (buildInfo && buildInfo.url) || `${base}/job/${encodedJobName}/${buildNumber}/`,
          source: 'test-report',
          total: passed + failed + skipped,
          passed,
          failed,
          skipped,
          failedCases: failedCases.slice(0, 50)
        };
      }
    }
  } catch (error) {
    // Fall through to Console parser
  }

  // 3. Console output fallback (bounded to the trailing 512 KiB)
  let consoleSummary = { source: 'none', total: 0, passed: 0, failed: 0, skipped: 0, failedCases: [] };
  try {
    const consoleUrl = `${base}/job/${encodedJobName}/${buildNumber}/logText/progressiveText`;
    let start = 0;
    try {
      const head = await jenkinsFetch(`${consoleUrl}?start=0`, username, password, { method: 'HEAD' });
      const size = Number(head.headers.get('x-text-size'));
      if (Number.isFinite(size)) {
        start = Math.max(0, size - MAX_SUMMARY_CONSOLE_BYTES);
      }
    } catch (headErr) {
      start = 0;
    }
    const textRes = await jenkinsFetch(`${consoleUrl}?start=${start}`, username, password);
    if (textRes.ok) {
      const text = await textRes.text();
      consoleSummary = parseRobotSummaryFromConsole(text);
    }
  } catch (error) {
    console.error(`Failed to parse console summary for ${jobName} #${buildNumber}:`, error.message);
  }

  return {
    buildNumber,
    result: buildInfo ? buildInfo.result : null,
    duration: buildInfo ? buildInfo.duration : null,
    timestamp: buildInfo ? buildInfo.timestamp : null,
    buildUrl: (buildInfo && buildInfo.url) || `${base}/job/${encodedJobName}/${buildNumber}/`,
    ...consoleSummary
  };
}

module.exports = {
  testConnection,
  fetchAllJobs,
  fetchJobDetail,
  fetchNodesStatus,
  fetchViews,
  fetchJobParameters,
  fetchCrumb,
  triggerJobBuild,
  fetchQueueItem,
  cancelQueueItem,
  stopBuild,
  fetchBuildStatus,
  fetchBuildSummary,
  parseRobotSummaryFromConsole,
  fetchConsoleStatus,
  parseConsoleChunk,
  normalizeUrl
};
