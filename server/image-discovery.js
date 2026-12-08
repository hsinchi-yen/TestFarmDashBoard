const path = require('path');
const aiClient = require('./ai-client');

const SSH_TIMEOUT_MS = 15000;
const DISCOVERY_CACHE_TTL_MS = 2 * 60 * 1000;
// Prefer Jenkins lastSuccessful (and other recent successes) from the last 30
// days, then keep only the newest valid image per OS job / kernel.
const RECENT_SUCCESS_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BUILDS_PER_JOB_TO_SCAN = 8;
const MAX_FALLBACK_BUILDS_PER_JOB = 3;
const MAX_VALID_BUILDS_PER_JOB = 1;
const MAX_ARCHIVE_WALK_DEPTH = 4;
const MAX_CONCURRENT_JOB_SCANS = 4;

// Matches both Yocto (*.wic.bz2, *.img.xz, *.sdcard.bz2, *.tar.bz2) and
// TechNexion Debian/Ubuntu (*_wic_20261207.xz, *_wic_20261207.bz2, *_wic_20261207.zst).
const IMAGE_FILE_PATTERN = /(?:(?:\.(?:wic|img|sdcard)(?:\.(?:bz2|xz|gz|zst))?|\.(?:iso|tar\.(?:bz2|xz|gz)))|(?:[_-](?:wic|img|sdcard)[^/]*\.(?:bz2|xz|gz|zst)))$/i;
const BMAP_FILE_PATTERN = /\.bmap$/i;

const discoveryCache = new Map();

function loadSsh2Client() {
  // Lazy-require so unit tests with mocked SFTP sessions don't fail if ssh2 isn't loaded
  const { Client } = require('ssh2');
  return Client;
}

function isImageArtifact(filename) {
  return IMAGE_FILE_PATTERN.test(String(filename || '')) && !BMAP_FILE_PATTERN.test(String(filename || ''));
}

function isBmapArtifact(filename) {
  return BMAP_FILE_PATTERN.test(String(filename || ''));
}

function inferViewSegment(osJobDir) {
  const lower = String(osJobDir || '').toLowerCase();
  if (lower.includes('yocto')) return 'yocto';
  if (lower.includes('debian') || lower.includes('ubuntu')) return 'ubuntu-debian';
  if (lower.includes('android')) return 'android';
  return 'all';
}

// Constructs a Jenkins web path compatible with OS_Image_Download.robot's
// `Parse Jenkins Web Path` keyword:
//   view/<view>/job/<osJobDir>/<buildId>/artifact/<archiveRelDir>/
function buildJenkinsWebPath(osJobDir, buildId, archiveRelDir) {
  const cleanJob = String(osJobDir || '').replace(/^\/+|\/+$/g, '');
  const cleanBuild = String(buildId || '').replace(/^\/+|\/+$/g, '');
  const cleanArchive = String(archiveRelDir || '').replace(/^\/+|\/+$/g, '');
  const viewSegment = inferViewSegment(cleanJob);
  return `view/${viewSegment}/job/${cleanJob}/${cleanBuild}/artifact/${cleanArchive}/`;
}

// Mirrors OS_Image_Download.robot's Parse Jenkins Web Path for self-verification
function parseJenkinsWebPath(webPath) {
  const parts = String(webPath || '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
  const jobIndex = parts.indexOf('job');
  const artifactIndex = parts.indexOf('artifact');
  if (jobIndex === -1 || artifactIndex === -1) {
    throw new Error('Could not find job or artifact in Jenkins web path');
  }
  const osVersion = parts[jobIndex + 1];
  const buildId = parts[jobIndex + 2];
  const archiveFirst = parts[artifactIndex + 1];
  if (!osVersion || !buildId || !archiveFirst) {
    throw new Error('Incomplete Jenkins web path');
  }
  return {
    osVersionClassifier: `${osVersion}/builds`,
    buildId,
    archivePath: `archive/${archiveFirst}`
  };
}

function isDirectoryEntry(entry) {
  if (!entry) return false;
  if (entry.attrs && typeof entry.attrs.isDirectory === 'function') {
    return entry.attrs.isDirectory();
  }
  if (entry.attrs && typeof entry.attrs.mode === 'number') {
    return (entry.attrs.mode & 0o170000) === 0o040000;
  }
  return typeof entry.longname === 'string' && entry.longname.startsWith('d');
}

function sftpReaddir(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (err, list) => {
      if (err) return reject(err);
      resolve(Array.isArray(list) ? list : []);
    });
  });
}

function sftpReadlink(sftp, remotePath) {
  return new Promise((resolve) => {
    if (!sftp || typeof sftp.readlink !== 'function') return resolve(null);
    sftp.readlink(remotePath, (err, target) => {
      if (err || !target) return resolve(null);
      resolve(String(target));
    });
  });
}

function resolveSymlinkBuildId(linkTarget) {
  if (!linkTarget) return null;
  const normalized = String(linkTarget).replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return /^\d+$/.test(last) ? last : null;
}

function withSftpSession(imageServerConfig, fn) {
  return new Promise((resolve, reject) => {
    const host = imageServerConfig && imageServerConfig.host;
    const username = imageServerConfig && imageServerConfig.username;
    const password = imageServerConfig && imageServerConfig.password;
    const port = Number(imageServerConfig && imageServerConfig.port) || 22;

    if (!host || !username) {
      return reject(new Error('Image server host and username are required'));
    }

    const Client = loadSsh2Client();
    const conn = new Client();
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch (e) { /* ignore */ }
      if (err) reject(err);
      else resolve(value);
    };

    conn.on('ready', () => {
      conn.sftp((sftpErr, sftp) => {
        if (sftpErr) return finish(sftpErr);
        Promise.resolve(fn(sftp))
          .then(result => finish(null, result))
          .catch(err => finish(err));
      });
    });

    conn.on('error', err => finish(err));
    conn.connect({
      host,
      port,
      username,
      password,
      readyTimeout: SSH_TIMEOUT_MS
    });
  });
}

async function testSshConnection(imageServerConfig, options = {}) {
  const basePath = (imageServerConfig && imageServerConfig.remoteBasePath) || 'jenkins_home/jobs';
  const sessionRunner = options.withSftp || withSftpSession;
  try {
    const dirs = await sessionRunner(imageServerConfig, async (sftp) => {
      const entries = await sftpReaddir(sftp, basePath);
      return entries.filter(isDirectoryEntry).map(e => e.filename);
    });
    return {
      success: true,
      jobCount: dirs.length,
      message: `Connected via SSH (${dirs.length} job director${dirs.length === 1 ? 'y' : 'ies'} in ${basePath})`
    };
  } catch (error) {
    return {
      success: false,
      jobCount: 0,
      message: error.message || 'SSH connection failed'
    };
  }
}

function normalizeIdentifier(value) {
  return String(value || '').toLowerCase().replace(/_/g, '-').trim();
}

function scorePlatformName(dirName, boardKeywords, primarySomKeywords = []) {
  const normDir = normalizeIdentifier(dirName);
  if (!normDir) return 0;

  const normPrimary = (primarySomKeywords || []).map(normalizeIdentifier).filter(Boolean);
  let matchedPrimarySom = false;
  if (normPrimary.length > 0) {
    matchedPrimarySom = normPrimary.some(som => normDir.includes(som));
    // Reject directories belonging to a different SoM family/chip when we know
    // the target board's exact SoM identifier (e.g. edm-g-imx8mp vs axon-imx8mp).
    if (!matchedPrimarySom) {
      return 0;
    }
  }

  let boardScore = matchedPrimarySom ? 20 : 0;
  let displayBonus = 0;

  for (const rawKw of (boardKeywords || [])) {
    const kw = normalizeIdentifier(rawKw);
    if (!kw) continue;
    const isDisplay = aiClient.isDisplayKeyword(kw);
    if (normDir === kw) {
      if (isDisplay) displayBonus += 3;
      else boardScore += 10;
    } else if (normDir.includes(kw)) {
      const pts = Math.max(2, Math.min(8, Math.floor(kw.length / 2)));
      if (isDisplay) displayBonus += Math.min(3, pts);
      else boardScore += pts;
    }
  }

  // Never match solely on display tokens (e.g. "hdmi", "lcd") without a board/SoM match
  if (boardScore === 0) return 0;
  return boardScore + displayBonus;
}

async function mapWithConcurrency(items, limit, worker) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function findArtifactsUnderDir(sftp, baseArchiveDir, relPath, depth = 0) {
  const fullPath = relPath ? path.posix.join(baseArchiveDir, relPath) : baseArchiveDir;
  let entries;
  try {
    entries = await sftpReaddir(sftp, fullPath);
  } catch (err) {
    return [];
  }

  const images = [];
  const bmaps = [];
  const subdirs = [];

  for (const entry of entries) {
    if (!entry || !entry.filename || entry.filename.startsWith('.')) continue;
    if (isDirectoryEntry(entry)) {
      subdirs.push(entry.filename);
    } else if (isImageArtifact(entry.filename)) {
      images.push(entry);
    } else if (isBmapArtifact(entry.filename)) {
      bmaps.push(entry);
    }
  }

  const results = [];
  if (images.length > 0) {
    // Pick the largest image file in this directory (usually the main .wic.bz2/.img.xz)
    images.sort((a, b) => ((b.attrs && b.attrs.size) || 0) - ((a.attrs && a.attrs.size) || 0));
    const bestImg = images[0];
    const matchingBmap = bmaps.find(b => bestImg.filename.startsWith(b.filename.replace(/\.bmap$/i, ''))) || bmaps[0] || null;
    const mtimeSec = (bestImg.attrs && bestImg.attrs.mtime) || 0;
    results.push({
      archiveRelDir: relPath,
      imageFile: bestImg.filename,
      bmapFile: matchingBmap ? matchingBmap.filename : null,
      sizeBytes: (bestImg.attrs && bestImg.attrs.size) || 0,
      modifiedMs: mtimeSec * 1000,
      modifiedAt: mtimeSec ? new Date(mtimeSec * 1000).toISOString() : null
    });
  }

  if (depth < MAX_ARCHIVE_WALK_DEPTH && results.length === 0) {
    for (const sub of subdirs) {
      const childRel = relPath ? `${relPath}/${sub}` : sub;
      const childResults = await findArtifactsUnderDir(sftp, baseArchiveDir, childRel, depth + 1);
      results.push(...childResults);
    }
  }

  return results;
}

function getRecentSuccessWindow(nowMs = Date.now(), windowMs = RECENT_SUCCESS_WINDOW_MS) {
  const endMs = nowMs;
  const startMs = Math.max(0, endMs - windowMs);
  return { startMs, endMs };
}

function isModifiedWithinRecentWindow(mtimeMs, nowMs = Date.now(), windowMs = RECENT_SUCCESS_WINDOW_MS) {
  if (!mtimeMs) return false;
  const { startMs, endMs } = getRecentSuccessWindow(nowMs, windowMs);
  return mtimeMs >= startMs && mtimeMs <= endMs;
}

// Backward-compatible aliases used by older tests / callers.
function getMonthWindow(nowMs = Date.now()) {
  return getRecentSuccessWindow(nowMs, RECENT_SUCCESS_WINDOW_MS);
}

function isModifiedInCurrentMonth(mtimeMs, nowMs = Date.now()) {
  return isModifiedWithinRecentWindow(mtimeMs, nowMs, RECENT_SUCCESS_WINDOW_MS);
}

async function resolveLastSuccessfulBuildId(sftp, buildsRoot, entries) {
  const hasPermalink = (entries || []).some(
    e => e && String(e.filename) === 'lastSuccessfulBuild'
  );
  if (!hasPermalink) return null;

  const linkPath = path.posix.join(buildsRoot, 'lastSuccessfulBuild');
  const target = await sftpReadlink(sftp, linkPath);
  const fromLink = resolveSymlinkBuildId(target);
  if (fromLink) return fromLink;

  // Some SFTP servers expose the permalink as a plain directory copy of the
  // successful build. Infer the numeric id from sibling mtime matches later.
  return 'lastSuccessfulBuild';
}

async function scanJobBuildsForBoard(sftp, remoteBasePath, matchedJob, boardKeywords, options = {}) {
  const buildsRoot = path.posix.join(remoteBasePath, matchedJob.jobDir, 'builds');
  let entries;
  try {
    entries = await sftpReaddir(sftp, buildsRoot);
  } catch (err) {
    return [];
  }

  const nowMs = options.nowMs != null ? options.nowMs : Date.now();
  const restrictToRecentWindow = options.restrictToRecentWindow !== false
    && options.restrictToCurrentMonth !== false;
  const maxBuildsToScan = Number.isInteger(options.maxBuildsToScan) && options.maxBuildsToScan > 0
    ? options.maxBuildsToScan
    : MAX_BUILDS_PER_JOB_TO_SCAN;
  const lastSuccessfulBuildId = await resolveLastSuccessfulBuildId(sftp, buildsRoot, entries);

  // Prefer Jenkins lastSuccessfulBuild within the recent window, then other
  // recent numeric builds sorted by date/build number (newest first).
  const numericBuilds = entries
    .filter(e => isDirectoryEntry(e) && /^\d+$/.test(e.filename))
    .map(e => ({
      buildId: e.filename,
      buildNum: Number(e.filename),
      mtimeMs: ((e.attrs && e.attrs.mtime) || 0) * 1000,
      isLastSuccessful: lastSuccessfulBuildId === e.filename
    }))
    .filter(b => !restrictToRecentWindow || isModifiedWithinRecentWindow(b.mtimeMs, nowMs)
      || (b.isLastSuccessful && isModifiedWithinRecentWindow(b.mtimeMs, nowMs)))
    .sort((a, b) => {
      if (a.isLastSuccessful !== b.isLastSuccessful) {
        return a.isLastSuccessful ? -1 : 1;
      }
      if ((b.mtimeMs || 0) !== (a.mtimeMs || 0)) {
        return (b.mtimeMs || 0) - (a.mtimeMs || 0);
      }
      return b.buildNum - a.buildNum;
    })
    .slice(0, maxBuildsToScan);

  // If lastSuccessfulBuild is a non-numeric permalink dir, try it first when recent.
  if (lastSuccessfulBuildId === 'lastSuccessfulBuild') {
    const permalinkEntry = entries.find(e => e && e.filename === 'lastSuccessfulBuild');
    const permalinkMtime = ((permalinkEntry && permalinkEntry.attrs && permalinkEntry.attrs.mtime) || 0) * 1000;
    if (!restrictToRecentWindow || isModifiedWithinRecentWindow(permalinkMtime, nowMs)) {
      numericBuilds.unshift({
        buildId: 'lastSuccessfulBuild',
        buildNum: Number.MAX_SAFE_INTEGER,
        mtimeMs: permalinkMtime,
        isLastSuccessful: true
      });
    }
  }

  const candidates = [];
  let validBuildCount = 0;
  const primarySomKeywords = options.primarySomKeywords || [];

  for (const build of numericBuilds) {
    if (validBuildCount >= MAX_VALID_BUILDS_PER_JOB) break;
    const archiveDir = path.posix.join(buildsRoot, build.buildId, 'archive');
    let archiveEntries;
    try {
      archiveEntries = await sftpReaddir(sftp, archiveDir);
    } catch (err) {
      continue;
    }

    const platformDirs = archiveEntries
      .filter(e => isDirectoryEntry(e) && !e.filename.startsWith('.'))
      .map(e => ({
        name: e.filename,
        score: scorePlatformName(e.filename, boardKeywords, primarySomKeywords)
      }))
      .filter(p => p.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);

    if (!platformDirs.length) continue;

    let buildFoundArtifact = false;
    for (const platform of platformDirs) {
      const found = await findArtifactsUnderDir(sftp, archiveDir, platform.name, 0);
      for (const artifact of found) {
        buildFoundArtifact = true;
        // Prefer a real numeric build id in Jenkins paths when permalink resolved.
        const pathBuildId = /^\d+$/.test(build.buildId)
          ? build.buildId
          : (resolveSymlinkBuildId(build.buildId) || build.buildId);
        const jenkinsWebPath = buildJenkinsWebPath(
          matchedJob.jobDir,
          pathBuildId,
          artifact.archiveRelDir
        );
        const modifiedMs = artifact.modifiedMs || build.mtimeMs;
        candidates.push({
          candidateId: `${matchedJob.jobDir}::${pathBuildId}::${artifact.archiveRelDir}`,
          osJobDir: matchedJob.jobDir,
          kernel: matchedJob.kernel || aiClient.extractKernelFromName(matchedJob.jobDir),
          osRelease: matchedJob.osRelease || matchedJob.jobDir,
          buildId: pathBuildId,
          platformDir: platform.name,
          archivePath: `archive/${platform.name}`,
          archiveRelDir: artifact.archiveRelDir,
          imageFile: artifact.imageFile,
          bmapFile: artifact.bmapFile,
          sizeBytes: artifact.sizeBytes,
          modifiedMs,
          modifiedAt: modifiedMs ? new Date(modifiedMs).toISOString() : null,
          jenkinsWebPath,
          matchScore: platform.score + (build.isLastSuccessful ? 5 : 0),
          fromLastSuccessful: Boolean(build.isLastSuccessful)
        });
      }
    }

    if (buildFoundArtifact) {
      validBuildCount += 1;
    }
  }

  return candidates;
}

async function discoverImagesForCard(imageServerConfig, aiConfig, cardContext, options = {}) {
  const cacheKey = `${cardContext.jobName || ''}::${cardContext.alias || ''}::${cardContext.viewName || ''}`;
  const now = Date.now();
  if (!options.refresh && discoveryCache.has(cacheKey)) {
    const cached = discoveryCache.get(cacheKey);
    if (now - cached.cachedAt < DISCOVERY_CACHE_TTL_MS) {
      return { ...cached.result, fromCache: true };
    }
  }

  const basePath = (imageServerConfig && imageServerConfig.remoteBasePath) || 'jenkins_home/jobs';
  const sessionRunner = options.withSftp || withSftpSession;
  const ai = options.aiClient || aiClient;

  const nowMs = options.nowMs != null ? options.nowMs : now;

  // Step 1: Read remote job directory names in a short SFTP session, then close
  // before calling the LLM so an idle SSH timeout cannot drop the session.
  const remoteJobDirs = await sessionRunner(imageServerConfig, async (sftp) => {
    const rootEntries = await sftpReaddir(sftp, basePath);
    return rootEntries
      .filter(e => isDirectoryEntry(e) && !e.filename.startsWith('.'))
      .map(e => e.filename)
      .sort();
  });

  // Step 2: Ask AI (or heuristic fallback) which job directories to scan
  const matchPlan = await ai.selectMatchingImageJobs(aiConfig, cardContext, remoteJobDirs);
  const primarySomKeywords = typeof ai.extractPrimarySomKeywords === 'function'
    ? ai.extractPrimarySomKeywords(cardContext)
    : aiClient.extractPrimarySomKeywords(cardContext);

  // Step 3: Scan matched job directories concurrently over a fresh SFTP session.
  // Prefer Jenkins lastSuccessful / recent successes from the last 30 days.
  // If none exist (periodic Debian releases older than 30 days), fall back to
  // the latest few builds so the board remains runnable.
  const allCandidates = matchPlan.matchedJobDirs.length
    ? await sessionRunner(imageServerConfig, async (sftp) => {
        const recentLists = await mapWithConcurrency(
          matchPlan.matchedJobDirs,
          MAX_CONCURRENT_JOB_SCANS,
          (matchedJob) => scanJobBuildsForBoard(
            sftp,
            basePath,
            matchedJob,
            matchPlan.boardKeywords,
            { nowMs, primarySomKeywords, restrictToRecentWindow: true }
          )
        );
        const recentCandidates = recentLists.flat();
        if (recentCandidates.length > 0) {
          return recentCandidates;
        }
        const fallbackLists = await mapWithConcurrency(
          matchPlan.matchedJobDirs,
          MAX_CONCURRENT_JOB_SCANS,
          (matchedJob) => scanJobBuildsForBoard(
            sftp,
            basePath,
            matchedJob,
            matchPlan.boardKeywords,
            {
              nowMs,
              primarySomKeywords,
              restrictToRecentWindow: false,
              maxBuildsToScan: MAX_FALLBACK_BUILDS_PER_JOB
            }
          )
        );
        return fallbackLists.flat();
      })
    : [];

  const ranked = await ai.rankDiscoveredImages(aiConfig, cardContext, allCandidates);

  const result = {
    card: {
      jobName: cardContext.jobName,
      alias: cardContext.alias || cardContext.jobName,
      viewName: cardContext.viewName || ''
    },
    model: (aiConfig && aiConfig.model) || aiClient.DEFAULT_MODEL,
    osFamily: matchPlan.osFamily,
    boardKeywords: matchPlan.boardKeywords,
    matchedJobDirs: matchPlan.matchedJobDirs.map(m => m.jobDir),
    usedAi: Boolean(matchPlan.usedAi || ranked.usedAi),
    latestRecommendation: ranked.latestRecommendation,
    kernels: ranked.kernels,
    scannedAt: new Date(now).toISOString(),
    fromCache: false
  };

  discoveryCache.set(cacheKey, { cachedAt: now, result });
  return result;
}

function clearDiscoveryCache() {
  discoveryCache.clear();
}

module.exports = {
  isImageArtifact,
  isBmapArtifact,
  buildJenkinsWebPath,
  parseJenkinsWebPath,
  scorePlatformName,
  RECENT_SUCCESS_WINDOW_MS,
  getRecentSuccessWindow,
  isModifiedWithinRecentWindow,
  getMonthWindow,
  isModifiedInCurrentMonth,
  testSshConnection,
  discoverImagesForCard,
  clearDiscoveryCache
};
