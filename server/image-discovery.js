const path = require('path');
const aiClient = require('./ai-client');

const SSH_TIMEOUT_MS = 15000;
const DISCOVERY_CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_BUILDS_PER_JOB_TO_SCAN = 20;
const MAX_VALID_BUILDS_PER_JOB = 3;
const MAX_ARCHIVE_WALK_DEPTH = 4;

const IMAGE_FILE_PATTERN = /\.(?:wic(?:\.(?:bz2|xz|gz|zst))?|img(?:\.(?:bz2|xz|gz|zst))?|sdcard(?:\.(?:bz2|xz|gz|zst))?|iso|tar\.(?:bz2|xz|gz))$/i;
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

function scorePlatformName(dirName, boardKeywords) {
  const lower = String(dirName || '').toLowerCase();
  if (!lower) return 0;
  let score = 0;
  for (const kw of (boardKeywords || [])) {
    if (!kw) continue;
    if (lower === kw) {
      score += 10;
    } else if (lower.includes(kw)) {
      // Longer keyword matches (e.g. "edm-g-imx8mp") carry stronger signal
      score += Math.max(2, Math.min(8, Math.floor(kw.length / 2)));
    }
  }
  return score;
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

async function scanJobBuildsForBoard(sftp, remoteBasePath, matchedJob, boardKeywords) {
  const buildsRoot = path.posix.join(remoteBasePath, matchedJob.jobDir, 'builds');
  let entries;
  try {
    entries = await sftpReaddir(sftp, buildsRoot);
  } catch (err) {
    return [];
  }

  const numericBuilds = entries
    .filter(e => isDirectoryEntry(e) && /^\d+$/.test(e.filename))
    .map(e => ({
      buildId: e.filename,
      buildNum: Number(e.filename),
      mtimeMs: ((e.attrs && e.attrs.mtime) || 0) * 1000
    }))
    .sort((a, b) => b.buildNum - a.buildNum)
    .slice(0, MAX_BUILDS_PER_JOB_TO_SCAN);

  const candidates = [];
  let validBuildCount = 0;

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
        score: scorePlatformName(e.filename, boardKeywords)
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
        const jenkinsWebPath = buildJenkinsWebPath(
          matchedJob.jobDir,
          build.buildId,
          artifact.archiveRelDir
        );
        const modifiedMs = artifact.modifiedMs || build.mtimeMs;
        candidates.push({
          candidateId: `${matchedJob.jobDir}::${build.buildId}::${artifact.archiveRelDir}`,
          osJobDir: matchedJob.jobDir,
          kernel: matchedJob.kernel || aiClient.extractKernelFromName(matchedJob.jobDir),
          osRelease: matchedJob.osRelease || matchedJob.jobDir,
          buildId: build.buildId,
          platformDir: platform.name,
          archivePath: `archive/${platform.name}`,
          archiveRelDir: artifact.archiveRelDir,
          imageFile: artifact.imageFile,
          bmapFile: artifact.bmapFile,
          sizeBytes: artifact.sizeBytes,
          modifiedMs,
          modifiedAt: modifiedMs ? new Date(modifiedMs).toISOString() : null,
          jenkinsWebPath,
          matchScore: platform.score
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

  const discovered = await sessionRunner(imageServerConfig, async (sftp) => {
    const rootEntries = await sftpReaddir(sftp, basePath);
    const remoteJobDirs = rootEntries
      .filter(e => isDirectoryEntry(e) && !e.filename.startsWith('.'))
      .map(e => e.filename)
      .sort();

    const matchPlan = await ai.selectMatchingImageJobs(aiConfig, cardContext, remoteJobDirs);
    const allCandidates = [];

    for (const matchedJob of matchPlan.matchedJobDirs) {
      const jobCandidates = await scanJobBuildsForBoard(
        sftp,
        basePath,
        matchedJob,
        matchPlan.boardKeywords
      );
      allCandidates.push(...jobCandidates);
    }

    return { matchPlan, allCandidates, remoteJobDirsCount: remoteJobDirs.length };
  });

  const ranked = await ai.rankDiscoveredImages(aiConfig, cardContext, discovered.allCandidates);

  const result = {
    card: {
      jobName: cardContext.jobName,
      alias: cardContext.alias || cardContext.jobName,
      viewName: cardContext.viewName || ''
    },
    model: (aiConfig && aiConfig.model) || aiClient.DEFAULT_MODEL,
    osFamily: discovered.matchPlan.osFamily,
    boardKeywords: discovered.matchPlan.boardKeywords,
    matchedJobDirs: discovered.matchPlan.matchedJobDirs.map(m => m.jobDir),
    usedAi: Boolean(discovered.matchPlan.usedAi || ranked.usedAi),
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
  testSshConnection,
  discoverImagesForCard,
  clearDiscoveryCache
};
