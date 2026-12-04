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

test('discoverImagesForCard skips empty builds and returns top 3 valid builds per kernel', async () => {
  imageDiscovery.clearDiscoveryCache();

  // Virtual SFTP directory tree simulating 10.20.30.18:/home/admin/jenkins_home/jobs
  const fsTree = {
    'jenkins_home/jobs': [
      dirEntry('yocto-scarthgap_6.6.y-nightly'),
      dirEntry('yocto-walnascar_6.12.y-nightly'),
      dirEntry('debian-12_v25.06_6.6.y')
    ],
    // 6.6.y has builds 404 (empty/failed), 403, 402, 401, 400 -> should return 403, 402, 401
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds': [
      dirEntry('404', 1764804000),
      dirEntry('403', 1764803000),
      dirEntry('402', 1764802000),
      dirEntry('401', 1764801000),
      dirEntry('400', 1764800000),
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
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/400/archive': [dirEntry('build-edm-g-imx8mp-wb-hdmi')],
    'jenkins_home/jobs/yocto-scarthgap_6.6.y-nightly/builds/400/archive/build-edm-g-imx8mp-wb-hdmi': [
      fileEntry('tn-image-6.6-400.wic.bz2', 1600000000, 1764800000)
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
    }
  };

  const result = await imageDiscovery.discoverImagesForCard(
    { host: '10.20.30.18', port: 22, username: 'admin', password: 'pw', remoteBasePath: 'jenkins_home/jobs' },
    { baseUrl: '', apiToken: '', model: 'Qwen3.8-27B-FP8' },
    { jobName: 'Yocto edm-g-8mp_w_edm-g-wb_hdmi Test', alias: 'EDM-G-8MP_EDM-G-WB', viewName: 'Yocto Test Farm' },
    { withSftp: async (_cfg, fn) => fn(mockSftp), refresh: true }
  );

  assert.equal(result.osFamily, 'yocto');
  assert.equal(result.kernels.length, 2);
  assert.equal(result.kernels[0].kernel, '6.12.y');
  assert.deepEqual(result.kernels[0].versions.map(v => v.buildId), ['12', '11']);
  assert.equal(result.kernels[1].kernel, '6.6.y');
  assert.deepEqual(result.kernels[1].versions.map(v => v.buildId), ['403', '402', '401']);
  assert.equal(result.latestRecommendation.kernel, '6.12.y');
  assert.equal(result.latestRecommendation.buildId, '12');
  assert.equal(result.latestRecommendation.bmapFile, 'tn-image-6.12-12.wic.bmap');
});
