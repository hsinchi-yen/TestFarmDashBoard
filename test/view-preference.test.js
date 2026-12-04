const test = require('node:test');
const assert = require('node:assert/strict');
const ViewPreference = require('../public/js/view-preference');

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); }
  };
}

test('orders Jenkins views with Debian, Yocto, Lance, and ALL Test prioritized', () => {
  const ordered = ViewPreference.orderViews([
    { name: 'ALL Test', jobNames: ['j1', 'j2'] },
    { name: 'Zebra View', jobNames: ['z1'] },
    { name: 'Yocto Test Farm', jobNames: ['j2'] },
    { name: 'Lance Test Farm', jobNames: ['j3'] },
    { name: 'Debian Test Farm', jobNames: ['j1'] }
  ]);

  assert.deepEqual(
    ordered.map(v => v.name),
    ['Debian Test Farm', 'Yocto Test Farm', 'Lance Test Farm', 'ALL Test', 'Zebra View']
  );
});

test('picks Debian Test Farm (left) and Yocto Test Farm (right) as dual defaults', () => {
  const ordered = ViewPreference.orderViews([
    { name: 'ALL Test', jobNames: [] },
    { name: 'Yocto Test Farm', jobNames: [] },
    { name: 'Debian Test Farm', jobNames: [] }
  ]);

  const dual = ViewPreference.pickDefaultDualViews(ordered);
  assert.deepEqual(dual, {
    leftView: 'Debian Test Farm',
    rightView: 'Yocto Test Farm'
  });
});

test('merges Jenkins view jobs with config.json aliases and order', () => {
  const views = [
    {
      name: 'Yocto Test Farm',
      jobNames: ['Yocto pico-8mm Test', 'Yocto edm-g-8mp Test', 'Yocto axon-93 Test']
    }
  ];
  const configuredCards = [
    { id: 'c1', jobName: 'Yocto edm-g-8mp Test', alias: 'EDM-G-8MP Custom', order: 0 }
  ];
  const jobsMap = {
    'Yocto edm-g-8mp Test': { status: 'blue' },
    'Yocto axon-93 Test': { status: 'red' },
    'Yocto pico-8mm Test': { status: 'yellow' }
  };

  const cards = ViewPreference.buildCardsForView('Yocto Test Farm', views, configuredCards, jobsMap);

  assert.equal(cards.length, 3);
  assert.equal(cards[0].id, 'c1');
  assert.equal(cards[0].alias, 'EDM-G-8MP Custom');
  assert.equal(cards[0].status, 'blue');
  // Unconfigured view jobs follow alphabetically with deterministic view: ids
  assert.equal(cards[1].id, 'view:Yocto axon-93 Test');
  assert.equal(cards[1].status, 'red');
  assert.equal(cards[2].id, 'view:Yocto pico-8mm Test');
});

test('persists and restores single/dual view state from storage', () => {
  const storage = createStorage();
  ViewPreference.saveViewState(storage, {
    mode: 'dual',
    activeView: 'Lance Test Farm',
    leftView: 'Debian Test Farm',
    rightView: 'Yocto Test Farm'
  });

  const loaded = ViewPreference.loadViewState(storage);
  assert.deepEqual(loaded, {
    mode: 'dual',
    activeView: 'Lance Test Farm',
    leftView: 'Debian Test Farm',
    rightView: 'Yocto Test Farm'
  });
});
