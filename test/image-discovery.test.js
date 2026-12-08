const test = require('node:test');
const assert = require('node:assert/strict');
const imageDiscovery = require('../server/image-discovery');

function dirEntry(filename, mtime = 1700000000) {
  return {
    filename,
    attrs: {
      mtime,
      size: 4096,
      isDirectory: () => true
    }
  };
}

function fileEntry(filename, size, mtime) {
  return {
    filename,
    attrs: {
      mtime,
      size,
      isDirectory: () => false
    }
  };
}

test('buildJenkinsWebPath generates paths compatible with OS_Image_Download.robot parser', () => {
  const yoctoPath = imageDiscovery.buildJenkinsWebPath(
    'yocto-scarthgap_6.6.y-nightly',
    '393',
    'build-pico-imx8mm-pi-mipi5/tmp/deploy/images/pico-imx8mm'
  );
  assert.equal(
    yoctoPath,
    'view/yocto/job/yocto-scarthgap_6.6.y-nightly/393/artifact/build-pico-imx8mm-pi-mipi5/tmp/deploy/images/pico-imx8mm/'
  );
  assert.deepEqual(imageDiscovery.parseJenkinsWebPath(yoctoPath), {
    osVersionClassifier: 'yocto-scarthgap_6.6.y-nightly/builds',
    buildId: '393',
    archivePath: 'archive/build-pico-imx8mm-pi-mipi5'
  });

  const debianPath = imageDiscovery.buildJenkinsWebPath(
    'debian-12_v25.06_6.6.y',
    '6',
    'edm-g-imx8mm'
  );
  assert.equal(
    debianPath,
    'view/ubuntu-debian/job/debian-12_v25.06_6.6.y/6/artifact/edm-g-imx8mm/'
  );
  assert.deepEqual(imageDiscovery.parseJenkinsWebPath(debianPath), {
    osVersionClassifier: 'debian-12_v25.06_6.6.y/builds',
    buildId: '6',
    archivePath: 'archive/edm-g-imx8mm'
  });
});

test('discoverImagesForCard keeps only latest 30-day success per kernel', async () => {
  imageDiscovery.clearDiscoveryCache();

  // Anchor "now" near the fixture mtimes so the 30-day gate is deterministic.
  const nowMs = Date.UTC(2025, 11, 8, 12, 0, 0); // 2025-12-08

  // Virtual SFTP directory tree simulating 10.20.30.18:/home/admin/jenkins_home/jobs
  const fsTree = {
    'jenkins_home/jobs': [
      dirEntry('yocto-scarthgap_6.6.y-nightly'),
      dirEntry('yocto-walnascar_6.12.y-nightly'),
      dirEntry('debian-12_v25.06_6.6.y')
    ],
    // 6.6.y: 404 empty, 403/402/401 within 30 days, 350 older than 30 days
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds': [
      dirEntry('404', 1764804000),
      dirEntry('403', 1764803000),
      dirEntry('402', 1764802000),
      dirEntry('401', 1764801000),
      dirEntry('350', 1760000000), // older than 30 days
      dirEntry('lastSuccessfulBuild', 1764803000)
    ],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/404/archive': [],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/403/archive': [dirEntry('build-edm-g-imx8mp-wb-hdmi')],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/403/archive/build-edm-g-imx8mp-wb-hdmi': [
      fileEntry('tn-image-6.6-403.wic.bz2', 1600000000, 1764803000),
      fileEntry('tn-image-6.6-403.wic.bmap', 4096, 1764803000)
    ],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/402/archive': [dirEntry('build-edm-g-imx8mp-wb-hdmi')],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/402/archive/build-edm-g-imx8mp-wb-hdmi': [
      fileEntry('tn-image-6.6-402.wic.bz2', 1600000000, 1764802000)
    ],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/401/archive': [dirEntry('build-edm-g-imx8mp-wb-hdmi')],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/401/archive/build-edm-g-imx8mp-wb-hdmi': [
      fileEntry('tn-image-6.6-401.wic.bz2', 1600000000, 1764801000)
    ],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/350/archive': [dirEntry('build-edm-g-imx8mp-wb-hdmi')],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/350/archive/build-edm-g-imx8mp-wb-hdmi': [
      fileEntry('tn-image-6.6-350.wic.bz2', 1600000000, 1760000000)
    ],
    // 6.12.y has build 12 (newest overall)
    'jenkins_home/jobs/yocto-walnascar_6.12.y-nightly/builds': [
      dirEntry('12', 1764900000),
      dirEntry('11', 1764850000)
    ],
    'jenkins_home/jobs/yocto-walnascar_6.12.y-nightly/builds/12/archive': [dirEntry('build-edm-g-imx8mp-wb-hdmi')],
    'jenkins_home/jobs/yocto-walnascar_6.12.y-nightly/builds/12/archive/build-edm-g-imx8mp-wb-hdmi': [
      fileEntry('tn-image-6.12-12.wic.bz2', 1700000000, 1764900000),
      fileEntry('tn-image-6.12-12.wic.bmap', 4096, 1764900000)
    ],
    'jenkins_home/jobs/yocto-walnascar_6.12.y-nightly/builds/11/archive': [dirEntry('build-edm-g-imx8mp-wb-hdmi')],
    'jenkins_home/jobs/yocto-walnascar_6.12.y-nightly/builds/11/archive/build-edm-g-imx8mp-wb-hdmi': [
      fileEntry('tn-image-6.12-11.wic.bz2', 1700000000, 1764850000)
    ]
  };

  const mockSftp = {
    readdir(remotePath, cb) {
      if (Object.prototype.hasOwnProperty.call(fsTree, remotePath)) {
        cb(null, fsTree[remotePath]);
      } else {
        cb(new Error(`ENOENT: ${remotePath}`));
      }
    },
    readlink(remotePath, cb) {
      if (remotePath.endsWith('/yocto-scarthgap_6.6.y-nightly/builds/lastSuccessfulBuild')) {
        cb(null, '403');
      } else {
        cb(new Error(`ENOENT link: ${remotePath}`));
      }
    }
  };

  const result = await imageDiscovery.discoverImagesForCard(
    { host: '10.20.30.18', port: 22, username: 'admin', password: 'pw', remoteBasePath: 'jenkins_home/jobs' },
    { baseUrl: '', apiToken: '', model: 'Qwen3.8-27B-FP8' },
    { jobName: 'Yocto edm-g-8mp_w_edm-g-wb_hdmi Test', alias: 'EDM-G-8MP_EDM-G-WB', viewName: 'Yocto Test Farm' },
    { withSftp: async (_cfg, fn) => fn(mockSftp), refresh: true, nowMs }
  );

  assert.equal(result.osFamily, 'yocto');
  assert.equal(result.kernels.length, 2);
  assert.equal(result.kernels[0].kernel, '6.12.y');
  assert.deepEqual(result.kernels[0].versions.map(v => v.buildId), ['12']);
  assert.equal(result.kernels[1].kernel, '6.6.y');
  // lastSuccessfulBuild -> 403 is preferred over newer empty 404 / older 402
  assert.deepEqual(result.kernels[1].versions.map(v => v.buildId), ['403']);
  assert.equal(result.latestRecommendation.kernel, '6.12.y');
  assert.equal(result.latestRecommendation.buildId, '12');
  assert.equal(result.latestRecommendation.bmapFile, 'tn-image-6.12-12.wic.bmap');
});

test('isModifiedWithinRecentWindow keeps last 30 days including today', () => {
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0); // 2026-12-08
  const { startMs, endMs } = imageDiscovery.getRecentSuccessWindow(nowMs);
  assert.ok(imageDiscovery.isModifiedWithinRecentWindow(startMs, nowMs));
  assert.ok(imageDiscovery.isModifiedWithinRecentWindow(nowMs, nowMs));
  assert.equal(imageDiscovery.isModifiedWithinRecentWindow(endMs + 1, nowMs), false);
  assert.equal(imageDiscovery.isModifiedWithinRecentWindow(startMs - 1, nowMs), false);
  // Compat aliases still work
  assert.ok(imageDiscovery.isModifiedInCurrentMonth(nowMs, nowMs));
});

test('scorePlatformName enforces SoM match, ignores display-only hits, and normalizes underscores', () => {
  const boardKeywords = ['edm-g-8mp', 'edm-g-imx8mp', 'imx8mp', 'edm-g-wb', 'hdmi'];
  const primarySom = ['edm-g-imx8mp'];

  assert.ok(imageDiscovery.scorePlatformName('build-edm-g-imx8mp-wb-hdmi', boardKeywords, primarySom) >= 20);
  assert.ok(imageDiscovery.scorePlatformName('build_edm_g_imx8mp_wb_hdmi', boardKeywords, primarySom) >= 20);
  assert.equal(imageDiscovery.scorePlatformName('build-axon-imx8mp-wb-hdmi', boardKeywords, primarySom), 0);
  assert.equal(imageDiscovery.scorePlatformName('build-imx93-11x11-lpddr4x-frdm-hdmi', boardKeywords, primarySom), 0);
  assert.equal(imageDiscovery.scorePlatformName('generic-hdmi-demo', ['hdmi'], []), 0);
});

test('isImageArtifact matches both Yocto and Debian _wic_<date> artifacts while excluding metadata', () => {
  assert.equal(imageDiscovery.isImageArtifact('imx-image-full-edm-g-imx8mp.rootfs-20261203153700.wic.bz2'), true);
  assert.equal(imageDiscovery.isImageArtifact('edm-g-imx8mp_debian13_v26.6_wic_20261207.xz'), true);
  assert.equal(imageDiscovery.isImageArtifact('edm-g-imx8mp_debian13_v26.6_wic_20261207.zst'), true);
  assert.equal(imageDiscovery.isImageArtifact('edm-g-imx8mp_debian13_v25.12_wic_20260703.bz2'), true);
  assert.equal(imageDiscovery.isImageArtifact('edm-g-imx8mp_debian13_v26.6_wic_20261207.bmap'), false);
  assert.equal(imageDiscovery.isImageArtifact('edm-g-imx8mp_debian13_v25.12_wic_20260703.md5sum'), false);
});

test('discoverImagesForCard falls back to latest older release when nothing is within 30 days', async () => {
  imageDiscovery.clearDiscoveryCache();
  const nowMs = Date.UTC(2026, 11, 8, 12, 0, 0); // 2026-12-08
  const juneSec = Math.floor(Date.UTC(2026, 5, 15, 8, 0, 0) / 1000);

  const fsTree = {
    'jenkins_home/jobs': [dirEntry('debian-13_v26.06_6.12.y')],
    'jenkins_home/jobs/debian-13_v26.06_6.12.y/builds': [dirEntry('7', juneSec)],
    'jenkins_home/jobs/debian-13_v26.06_6.12.y/builds/7/archive': [dirEntry('edm-g-imx8mp')],
    'jenkins_home/jobs/debian-13_v26.06_6.12.y/builds/7/archive/edm-g-imx8mp': [
      fileEntry('tn-debian13-edm-g-imx8mp.img.xz', 1400000000, juneSec)
    ]
  };
  const mockSftp = {
    readdir(remotePath, cb) {
      if (Object.prototype.hasOwnProperty.call(fsTree, remotePath)) {
        cb(null, fsTree[remotePath]);
      } else {
        cb(new Error(`ENOENT: ${remotePath}`));
      }
    }
  };

  const result = await imageDiscovery.discoverImagesForCard(
    { host: '10.20.30.18', port: 22, username: 'admin', password: 'pw', remoteBasePath: 'jenkins_home/jobs' },
    { baseUrl: '', apiToken: '', model: 'Qwen3.8-27B-FP8' },
    { jobName: 'Debian edm-g-8mp_w_edm-g-wb_hdmi Test', alias: 'Debian EDM-G-8MP', viewName: 'Debian Test Farm' },
    { withSftp: async (_cfg, fn) => fn(mockSftp), refresh: true, nowMs }
  );

  assert.equal(result.osFamily, 'debian');
  assert.equal(result.kernels.length, 1);
  assert.equal(result.latestRecommendation.buildId, '7');
  assert.equal(result.latestRecommendation.kernel, '6.12.y');
});
