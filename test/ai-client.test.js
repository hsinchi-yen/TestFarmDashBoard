const test = require('node:test');
const assert = require('node:assert/strict');
const aiClient = require('../server/ai-client');

test('extractJsonFromLlmText strips Qwen3 <think> blocks and markdown fences', () => {
  const raw = [
    '<think>',
    'Let me inspect the board name edm-g-8mp and match it to imx8mp.',
    '</think>',
    '```json',
    '{"osFamily":"yocto","boardKeywords":["edm-g-imx8mp"]}',
    '```'
  ].join('\n');

  const parsed = aiClient.extractJsonFromLlmText(raw);
  assert.deepEqual(parsed, {
    osFamily: 'yocto',
    boardKeywords: ['edm-g-imx8mp']
  });
});

test('extractBoardKeywords expands TechNexion shorthand such as 8mp -> imx8mp', () => {
  const keywords = aiClient.extractBoardKeywords({
    jobName: 'Yocto edm-g-8mp_w_edm-g-wb_hdmi Test',
    alias: 'EDM-G-8MP_EDM-G-WB'
  });

  assert.ok(keywords.includes('edm-g-8mp'));
  assert.ok(keywords.includes('edm-g-imx8mp'));
  assert.ok(keywords.includes('imx8mp'));
  assert.ok(keywords.includes('hdmi'));
});

test('sanitizeMappedParameters rejects hallucinated parameter names and invalid choices', () => {
  const defs = [
    { name: 'JENKINS_WEB_PATH', type: 'StringParameterDefinition', defaultValue: '' },
    { name: 'TEST_SUITE', type: 'ChoiceParameterDefinition', defaultValue: 'ALL', choices: ['ALL', 'SMOKE', 'AUDIO'] },
    { name: 'FORCE_FLASH', type: 'BooleanParameterDefinition', defaultValue: true }
  ];

  const sanitized = aiClient.sanitizeMappedParameters(
    {
      JENKINS_WEB_PATH: 'view/yocto/job/yocto-scarthgap_6.6.y-nightly/393/artifact/build-edm-g-imx8mp/',
      TEST_SUITE: 'INVALID_CHOICE',
      HALLUCINATED_PARAM: 'danger',
      FORCE_FLASH: true
    },
    defs
  );

  assert.deepEqual(sanitized, {
    JENKINS_WEB_PATH: 'view/yocto/job/yocto-scarthgap_6.6.y-nightly/393/artifact/build-edm-g-imx8mp/',
    FORCE_FLASH: true
  });
});

test('planJenkinsTriggerParameters maps selected image using LLM and validates against Jenkins defs', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, init) => {
    assert.match(String(url), /\/chat\/completions$/);
    assert.equal(init.headers.Authorization, 'Bearer test-token');
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '<think>map path</think>{"parameters":{"JENKINS_WEB_PATH":"view/yocto/job/yocto-scarthgap_6.6.y-nightly/401/artifact/edm-g-imx8mp/","TEST_SUITE":"ALL","NON_EXISTENT":"x"},"reasoning":"Run full suite with build 401."}'
            }
          }
        ]
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  try {
    const plan = await aiClient.planJenkinsTriggerParameters(
      { baseUrl: 'http://10.20.30.23:8000/v1', apiToken: 'test-token', model: 'Qwen3.8-27B-FP8' },
      'Yocto edm-g-8mp Test',
      [
        { name: 'JENKINS_WEB_PATH', type: 'StringParameterDefinition', defaultValue: '' },
        { name: 'TEST_SUITE', type: 'ChoiceParameterDefinition', defaultValue: 'SMOKE', choices: ['ALL', 'SMOKE'] }
      ],
      {
        osJobDir: 'yocto-scarthgap_6.6.y-nightly',
        kernel: '6.6.y',
        buildId: '401',
        platformDir: 'edm-g-imx8mp',
        imageFile: 'tn-image.wic.bz2',
        jenkinsWebPath: 'view/yocto/job/yocto-scarthgap_6.6.y-nightly/401/artifact/edm-g-imx8mp/'
      }
    );

    assert.equal(plan.usedAi, true);
    assert.deepEqual(plan.parameters, {
      JENKINS_WEB_PATH: 'view/yocto/job/yocto-scarthgap_6.6.y-nightly/401/artifact/edm-g-imx8mp/',
      TEST_SUITE: 'ALL'
    });
  } finally {
    global.fetch = originalFetch;
  }
});

test('sanitizeMappedParameters parses boolean string values accurately', () => {
  const defs = [
    { name: 'FORCE_FLASH', type: 'BooleanParameterDefinition', defaultValue: true },
    { name: 'SKIP_REBOOT', type: 'BooleanParameterDefinition', defaultValue: false },
    { name: 'VERBOSE', type: 'BooleanParameterDefinition', defaultValue: false }
  ];

  const sanitized = aiClient.sanitizeMappedParameters(
    { FORCE_FLASH: 'false', SKIP_REBOOT: '0', VERBOSE: 'true' },
    defs
  );

  assert.deepEqual(sanitized, {
    FORCE_FLASH: false,
    SKIP_REBOOT: false,
    VERBOSE: true
  });
});

test('chatCompletion disables Qwen3 thinking by default and retries without kwargs on HTTP 400', async () => {
  const originalFetch = global.fetch;
  const bodies = [];
  global.fetch = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    bodies.push(parsed);
    if (bodies.length === 1) {
      return new Response('Unknown field chat_template_kwargs', { status: 400 });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  try {
    const res = await aiClient.chatCompletion(
      { baseUrl: 'http://10.20.30.23:8000/v1', apiToken: 'tok', model: 'Qwen3.8-27B-FP8' },
      [{ role: 'user', content: 'hi' }]
    );
    assert.equal(res.content, '{"ok":true}');
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: false });
    assert.equal(bodies[1].chat_template_kwargs, undefined);
  } finally {
    global.fetch = originalFetch;
  }
});
