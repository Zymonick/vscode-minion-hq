const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

// The extension host with a stand-in for its global state and the webview.
function host() {
  const infos = [], sent = [];
  const stored = {};
  const vscode = { window: { createOutputChannel: () => ({ appendLine() {} }), showInformationMessage: (m) => infos.push(m) } };
  const { StatsViewProvider } = vm.runInNewContext(source + '\n({ StatsViewProvider });', {
    module: { exports: {} }, Buffer, setTimeout, clearTimeout, process,
    require: (name) => (name === 'vscode' ? vscode : require(name)),
  });
  const provider = new StatsViewProvider();
  provider.store = { get: (key) => stored[key], update: async (key, value) => { stored[key] = plain(value); } };
  provider.view = { webview: { postMessage: (m) => sent.push(m) } };
  for (const n of [3, 5, 7, 9, 11]) {
    const repoPath = '/w/pr-' + n;
    provider.repos.push(repoPath);
    provider.data.set(repoPath, { repoPath, name: 'pr-' + n, pr: { serial: n, status: 'wip' } });
  }
  provider.repos.push('/w/kylie');
  provider.data.set('/w/kylie', { repoPath: '/w/kylie', name: 'kylie', pr: null });
  return { provider, stored, infos, pins: () => plain(sent.at(-1).pins) };
}

test('a click pins or unpins a PR row; a fourth pin is refused while three rows are pinned', async () => {
  const h = host();
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-3' });
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-5' });
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/kylie' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-5']);
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-7' });
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-9' });
  assert.deepEqual(h.infos, ['You can pin only 3 sessions. Unpin one first.']);
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-5', '/w/pr-7']);
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-5' });
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-9' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-7', '/w/pr-9']);
});

test('a landed PR keeps its pin while its row stays; a removed or postponed PR loses its pin and frees its place', async () => {
  const h = host();
  for (const n of [3, 5, 7]) await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-' + n });
  h.provider.repos.splice(h.provider.repos.indexOf('/w/pr-3'), 1); // `ci land` deleted the worktree
  h.provider.data.delete('/w/pr-3');
  h.provider.landed.set('/w/pr-3', { repoPath: '/w/pr-3', name: 'pr-3', postponed: false, pr: { serial: 3, status: 'landed' } });
  h.provider.data.get('/w/pr-5').postponed = true;
  h.provider.push();
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-7']);
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-5' });
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-9' });
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-11' });
  assert.deepEqual(h.infos, ['You can pin only 3 sessions. Unpin one first.']);
  assert.deepEqual(Object.keys(h.stored['minionHq.pins']), ['/w/pr-3', '/w/pr-7', '/w/pr-9']);
  h.provider.landed.delete('/w/pr-3'); // the last terminal of the landed PR closed
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-11' });
  assert.deepEqual(Object.keys(h.stored['minionHq.pins']), ['/w/pr-7', '/w/pr-9', '/w/pr-11']);
});

test('a click pins and unpins a landed PR without a worktree', async () => {
  const h = host();
  h.provider.landed.set('/w/pr-1', { repoPath: '/w/pr-1', name: 'pr-1', postponed: false, pr: { serial: 1, status: 'deployed' } });
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-1' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-1']);
  await h.provider.onMessage({ type: 'pin', repoPath: '/w/pr-1' });
  assert.deepEqual(h.pins(), {});
});

function view() {
  const { getHtml } = vm.runInNewContext(source + '\n({ getHtml });', {
    module: { exports: {} }, process, Buffer,
    require: (name) => (name === 'vscode' ? { window: { createOutputChannel: () => ({}) } } : require(name)),
  });
  const root = { innerHTML: '' }, posted = [];
  let receive, click, saved = 0;
  vm.runInNewContext(getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ getState: () => ({}), setState: () => { saved++; }, postMessage: (m) => posted.push(m) }),
    document: { getElementById: () => root, addEventListener: (type, handler) => { if (type === 'click') click = handler; } },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  return { root, posted, send: (data) => receive({ data }), click, saved: () => saved };
}

const names = (html) => [...html.matchAll(/<span class="name">((?:<span class="pfx">pr-<\/span>)?[^<]*)<\/span>/g)]
  .map((m) => m[1].replace(/<[^>]*>/g, ''));
const row = (name, extra) => ({ repoPath: '/w/' + name, name, branch: name, totals: { add: 0, del: 0 },
  staged: [], unstaged: [], untracked: [], commits: [], pr: name === 'kylie' ? null : { serial: +name.slice(3), status: 'wip' }, ...extra });

test('pinned rows lead under an open header, the newest pin first, before the terminals without a PR row', () => {
  const v = view();
  const terminals = [
    { key: '1', name: 'bash', repoPath: null },
    { key: '2', name: '✳ pr-7', repoPath: '/w/pr-7' },
    { key: '3', name: '✳ pr-3', repoPath: '/w/pr-3' },
    { key: '4', name: '✳ pr-5', repoPath: '/w/pr-5' },
  ];
  v.send({ type: 'data', terminals, pins: { '/w/pr-3': 100, '/w/pr-7': 200 },
    repos: [row('kylie'), row('pr-3'), row('pr-5', { group: 'invoice' }), row('pr-7', { group: 'invoice' })] });
  assert.deepEqual(names(v.root.innerHTML).filter((n) => !/^(✳|bash)/.test(n)),
    ['pinned (2)', 'pr-7', 'pr-3', 'terminals (1)', 'kylie', 'invoice (1)', 'pr-5']);
  assert.ok(v.root.innerHTML.indexOf('pr-3') < v.root.innerHTML.indexOf('bash'));
  assert.deepEqual(plain(v.posted.filter((m) => m.type === 'terminalOrder')), [{ type: 'terminalOrder', keys: ['2', '3', '1', '4'] }]);

  const pins = [...v.root.innerHTML.matchAll(/<span class="pin( pin-on)?" data-pin="([^"]*)" title="([^"]*)">/g)];
  assert.deepEqual(pins.map((m) => [m[2], !!m[1], m[3]]),
    [['/w/pr-7', true, 'Unpin'], ['/w/pr-3', true, 'Unpin'], ['/w/pr-5', false, 'Pin to the top']]);
  v.posted.length = 0;
  v.click({ target: { closest: (selector) => (selector === '.pin' ? { dataset: { pin: '/w/pr-5' } } : null) } });
  assert.deepEqual(plain(v.posted), [{ type: 'pin', repoPath: '/w/pr-5' }]);
  assert.equal(v.saved(), 0, 'the pin control must not collapse or expand its row');
});

test('a postponed PR shows no pin and keeps its place; a landed PR shows a pin and leads when pinned', () => {
  const v = view();
  const repos = [row('kylie'), row('pr-3', { postponed: true }), row('pr-5', { pr: { serial: 5, status: 'landed' } }),
    row('pr-6', { pr: { serial: 6, status: 'deployed' } }), row('pr-7')];
  v.send({ type: 'data', pins: {}, repos });
  assert.deepEqual(names(v.root.innerHTML), ['kylie', 'no group (1)', 'pr-7', 'postponed (1)', 'landed (2)', 'pr-5', 'pr-6']);
  assert.deepEqual([...v.root.innerHTML.matchAll(/data-pin="([^"]*)"/g)].map((m) => m[1]), ['/w/pr-7', '/w/pr-5', '/w/pr-6']);
  v.send({ type: 'data', pins: { '/w/pr-5': 200 }, repos });
  assert.deepEqual(names(v.root.innerHTML), ['pinned (1)', 'pr-5', 'kylie', 'no group (1)', 'pr-7', 'postponed (1)', 'landed (1)', 'pr-6']);
  assert.match(v.root.innerHTML, /<span class="pin pin-on" data-pin="\/w\/pr-5" title="Unpin">/);
});
