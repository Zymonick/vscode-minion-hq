const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

// The extension host with a stand-in for its global state, the webview, the
// window's terminals, a HOME that holds the record of Claude sessions, and a
// tmux that lists the Codex sessions of tmux.out.
function host(stored = {}) {
  const infos = [], sent = [], errors = [], ci = { calls: [], error: null };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-hq-pins-'));
  const bin = path.join(home, 'bin'), tmuxOut = path.join(home, 'tmux.out');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\n[ -f '${tmuxOut}' ] || exit 1\nexec /bin/cat '${tmuxOut}'\n`, { mode: 0o755 });
  const vscode = { window: { terminals: [], createOutputChannel: () => ({ appendLine() {} }), showInformationMessage: (m) => infos.push(m), showErrorMessage: (m) => errors.push(m) } };
  // No test runs the real scripts/ci: its calls are recorded, and ci.error fails them.
  const childProcess = { ...require('node:child_process'), execFile: (cmd, args, options, done) => (cmd.endsWith('/scripts/ci')
    ? (ci.calls.push([...args]), done(ci.error, '', '')) : require('node:child_process').execFile(cmd, args, options, done)) };
  const { StatsViewProvider, terminalSessions, writeRestoreRecord } = vm.runInNewContext(
    source + '\n({ StatsViewProvider, terminalSessions, writeRestoreRecord });', {
      module: { exports: {} }, Buffer, setTimeout, clearTimeout,
      process: Object.assign(Object.create(process), { env: { ...process.env, HOME: home, PATH: bin } }),
      require: (name) => (name === 'vscode' ? vscode : name === 'child_process' ? childProcess : require(name)),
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
  // A terminal of the window that shows the Claude session id, which the scan recorded.
  const session = (id) => {
    const terminal = {};
    vscode.window.terminals.push(terminal);
    terminalSessions.set(terminal, { id, cwd: home });
    return terminal;
  };
  const record = (ids) => writeRestoreRecord(ids.map((id) => ({ id, cwd: home })));
  const codexSessions = (names) => fs.writeFileSync(tmuxOut, names.map((n) => `S\t${n}\t1\t1\t1\n`).join(''));
  return { provider, stored, infos, errors, ci, session, record, codexSessions, vscode, sent, pins: () => plain(sent.at(-1).pins) };
}

test('a click pins or unpins a PR row; any number of rows can be pinned', async () => {
  const h = host();
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-3' });
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-5' });
  await h.provider.onMessage({ type: 'pin', key: '/w/kylie' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-5']);
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-7' });
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-9' });
  assert.deepEqual(h.infos, []);
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-5', '/w/pr-7', '/w/pr-9']);
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-5' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-7', '/w/pr-9']);
});

test('a landed PR keeps its pin while its row stays; a removed or postponed PR loses its pin', async () => {
  const h = host();
  for (const n of [3, 5, 7]) await h.provider.onMessage({ type: 'pin', key: '/w/pr-' + n });
  h.provider.repos.splice(h.provider.repos.indexOf('/w/pr-3'), 1); // `ci land` deleted the worktree
  h.provider.data.delete('/w/pr-3');
  h.provider.landed.set('/w/pr-3', { repoPath: '/w/pr-3', name: 'pr-3', postponed: false, pr: { serial: 3, status: 'landed' } });
  h.provider.data.get('/w/pr-5').postponed = true;
  h.provider.push();
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-7']);
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-5' });
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-9' });
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-11' });
  assert.deepEqual(Object.keys(h.stored['minionHq.pins']), ['/w/pr-3', '/w/pr-7', '/w/pr-9', '/w/pr-11']);
  h.provider.landed.delete('/w/pr-3'); // the last terminal of the landed PR closed
  h.provider.push();
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-7', '/w/pr-9', '/w/pr-11']);
});

test('a click pins and unpins a landed PR without a worktree', async () => {
  const h = host();
  h.provider.landed.set('/w/pr-1', { repoPath: '/w/pr-1', name: 'pr-1', postponed: false, pr: { serial: 1, status: 'deployed' } });
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-1' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-1']);
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-1' });
  assert.deepEqual(h.pins(), {});
});

test('a Claude session without a PR pins while a terminal shows it, and keeps its pin while the record holds it', async () => {
  const h = host();
  h.session('s1');
  h.record(['s1', 's2']);
  await h.provider.onMessage({ type: 'pin', key: 'session:s2' }); // no terminal of the window shows it
  assert.equal(h.stored['minionHq.pins'], undefined);
  await h.provider.onMessage({ type: 'pin', key: 'session:s1' });
  for (const n of [3, 5, 7]) await h.provider.onMessage({ type: 'pin', key: '/w/pr-' + n });
  assert.deepEqual(Object.keys(h.pins()), ['session:s1', '/w/pr-3', '/w/pr-5', '/w/pr-7']);
  h.vscode.window.terminals.length = 0; // the window closed; its session stays recorded
  h.provider.push();
  assert.deepEqual(Object.keys(h.pins()), ['session:s1', '/w/pr-3', '/w/pr-5', '/w/pr-7']);
  h.record(['s2']); // the session ended
  h.provider.push();
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-5', '/w/pr-7']);
  h.session('s2');
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-5' });
  await h.provider.onMessage({ type: 'pin', key: 'session:s2' });
  await h.provider.onMessage({ type: 'pin', key: 'session:s2' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', '/w/pr-7']);
});

test('a pinned Claude session that opens a PR hands its pin time to the PR row; a postponed PR takes no pin', async () => {
  const h = host();
  h.provider.terminalList = { track: (t) => t.key, look: (t) => ({ label: t.label }) };
  h.record(['s1', 's2']);
  const ideas = Object.assign(h.session('s1'), { key: '1', label: '✳ Ideas' });
  const mail = Object.assign(h.session('s2'), { key: '2', label: '✳ Mail' });
  for (const key of ['/w/pr-3', 'session:s1', 'session:s2']) await h.provider.onMessage({ type: 'pin', key });
  const times = { ...h.stored['minionHq.pins'] };
  ideas.label = '✳ pr-9 Ideas'; // scripts/rename-session titles the session after `ci new`
  h.provider.pushTerminals();
  assert.deepEqual(h.pins(), { '/w/pr-3': times['/w/pr-3'], 'session:s2': times['session:s2'], '/w/pr-9': times['session:s1'] });
  h.provider.data.get('/w/pr-5').postponed = true;
  mail.label = '✳ pr-5 Mail';
  h.provider.pushTerminals();
  assert.deepEqual(Object.keys(h.stored['minionHq.pins']), ['/w/pr-3', 'session:s2', '/w/pr-9']);
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-9' });
  assert.deepEqual(Object.keys(h.pins()), ['/w/pr-3', 'session:s2']);
});

test('a session that leaves its pinned landed PR for its next PR takes the pin along, also before the new row shows', async () => {
  const h = host();
  h.provider.terminalList = { track: (t) => t.key, look: (t) => ({ label: t.label }) };
  h.record(['s1', 's2']);
  for (const n of [1, 2]) h.provider.landed.set('/w/pr-' + n, { repoPath: '/w/pr-' + n, name: 'pr-' + n, postponed: false, pr: { serial: n, status: 'landed' } });
  const ideas = Object.assign(h.session('s1'), { key: '1', label: '✳ pr-1 [landed] Ideas' });
  const mail = Object.assign(h.session('s2'), { key: '2', label: '✳ pr-2 [landed] Mail' });
  h.vscode.window.terminals.push({ key: '3', label: 'pr-2 shell' }); // a second terminal keeps the landed row
  for (const key of ['/w/pr-1', '/w/pr-2', '/w/pr-3']) await h.provider.onMessage({ type: 'pin', key });
  const times = { ...h.stored['minionHq.pins'] };
  ideas.label = '✳ pr-12 Ideas'; // `ci new` made pr-12, which the scan has not read yet
  h.provider.pushTerminals();
  assert.deepEqual(h.pins(), { '/w/pr-2': times['/w/pr-2'], '/w/pr-3': times['/w/pr-3'], 'session:s1': times['/w/pr-1'] });
  h.provider.repos.push('/w/pr-12');
  h.provider.data.set('/w/pr-12', { repoPath: '/w/pr-12', name: 'pr-12', pr: { serial: 12, status: 'wip' } });
  h.provider.push();
  assert.deepEqual(h.pins(), { '/w/pr-2': times['/w/pr-2'], '/w/pr-3': times['/w/pr-3'], '/w/pr-12': times['/w/pr-1'] });
  mail.label = '✳ pr-9 Mail';
  h.provider.pushTerminals();
  assert.deepEqual(Object.keys(h.stored['minionHq.pins']), ['/w/pr-2', '/w/pr-3', '/w/pr-12']);
});

function view() {
  const { getHtml } = vm.runInNewContext(source + '\n({ getHtml });', {
    module: { exports: {} }, process, Buffer,
    require: (name) => (name === 'vscode' ? { window: { createOutputChannel: () => ({}) } } : require(name)),
  });
  const root = { innerHTML: '' }, posted = [], on = {};
  let receive, saved = 0;
  // The rows of the terminals group, as the page shows them.
  const orderRows = () => [...(root.innerHTML.match(/<div class="order">(.*?)<\/div><\/div>/)?.[1] || '').matchAll(/data-drag="([^"]*)"/g)]
    .map((m) => ({ dataset: { drag: m[1] } }));
  vm.runInNewContext(getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ getState: () => ({}), setState: () => { saved++; }, postMessage: (m) => posted.push(m) }),
    document: { getElementById: () => root, addEventListener: (type, handler) => { on[type] = handler; },
      body: { classList: { add() {}, remove() {} } }, querySelectorAll: (selector) => (selector === '.order .row' ? orderRows() : []) },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  return { root, posted, send: (data) => receive({ data }), click: (ev) => on.click(ev), on, saved: () => saved };
}

// Stand-ins for a drag: the postponed rows, and an event on the dragged row
// `drag`, on the postponed rows `drop` or on the row `over` of the terminals
// group, which spans 100 px to 122 px. `marks` takes the class that shows a
// drop on that row.
const zone = { classList: { add() {}, remove() {} } };
const dragEvent = ({ drag, drop, over, clientY, marks = [] } = {}) => ({ clientY, prevented: false,
  preventDefault() { this.prevented = true; }, dataTransfer: { setData() {} },
  target: { closest: (selector) => (selector === '[data-drag]' ? drag && { dataset: { drag } }
    : selector === '.drop' ? drop || null
    : selector === '.order .row' ? over && { dataset: { drag: over }, getBoundingClientRect: () => ({ top: 100, height: 22 }),
      classList: { add: (cls) => marks.push(over + ' ' + cls) } }
    : null) } });

// The names of the shown rows; the postponed drop zone shows only during a drag.
const names = (html) => [...html.replace(/<div class="drop drop-new">.*?<\/div><\/div>/, '')
  .matchAll(/<span class="name">((?:<span class="pfx">pr-<\/span>)?[^<]*)<\/span>/g)].map((m) => m[1].replace(/<[^>]*>/g, ''));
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
  assert.deepEqual(plain(v.posted.filter((m) => m.type === 'order')), [{ type: 'order', keys: ['2', '3', '1', '4'],
    paths: ['/w/pr-7', '/w/pr-3', '/w/pr-5'] }], 'Continue Next PR follows the PR rows in the order of the rows');

  const pins = [...v.root.innerHTML.matchAll(/<span class="pin( pin-on)?" data-pin="([^"]*)" title="([^"]*)">/g)];
  assert.deepEqual(pins.map((m) => [m[2], !!m[1], m[3]]),
    [['/w/pr-7', true, 'Unpin'], ['/w/pr-3', true, 'Unpin'], ['/w/pr-5', false, 'Pin to the top']]);
  v.posted.length = 0;
  v.click({ target: { closest: (selector) => (selector === '.pin' ? { dataset: { pin: '/w/pr-5' } } : null) } });
  assert.deepEqual(plain(v.posted), [{ type: 'pin', key: '/w/pr-5' }]);
  assert.equal(v.saved(), 0, 'the pin control must not collapse or expand its row');
});

test('a pinned Claude session without a PR row leaves the terminals and leads with the pinned PRs, the newest pin first', () => {
  const v = view();
  const terminals = [
    { key: '1', name: 'bash local', repoPath: null, pin: null },
    { key: '2', name: '✳ Ideas', repoPath: null, pin: 'session:s1' },
    { key: '3', name: '✳ pr-3', repoPath: '/w/pr-3', pin: 'session:s3' },
    { key: '4', name: '✳ Mail', repoPath: null, pin: 'session:s4' },
  ];
  const repos = [row('kylie'), row('pr-3'), row('pr-5')];
  v.send({ type: 'data', terminals, pins: {}, repos });
  assert.deepEqual(names(v.root.innerHTML), ['terminals (3)', 'bash local', '✳ Ideas', '✳ Mail', 'kylie', 'pr-3', 'pr-5']);
  assert.deepEqual([...v.root.innerHTML.matchAll(/<span class="pin" data-pin="([^"]*)"/g)].map((m) => m[1]),
    ['session:s1', 'session:s4', '/w/pr-3', '/w/pr-5']);
  v.send({ type: 'data', terminals, pins: { 'session:s1': 300, '/w/pr-3': 200, 'session:s4': 100 }, repos });
  assert.deepEqual(names(v.root.innerHTML), ['pinned (3)', '✳ Ideas', 'pr-3', '✳ Mail', 'terminals (1)', 'bash local', 'kylie', 'no group (1)', 'pr-5']);
  assert.match(v.root.innerHTML, /<span class="pin pin-on" data-pin="session:s1" title="Unpin">/);
  assert.deepEqual(plain(v.posted.filter((m) => m.type === 'order')).at(-1).keys, ['2', '3', '4', '1']);
  v.click({ target: { closest: (selector) => (selector === '.pin' ? { dataset: { pin: 'session:s1' } } : null) } });
  assert.deepEqual(plain(v.posted.at(-1)), { type: 'pin', key: 'session:s1' });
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

test('the title button keeps the PR order in the global state and sends it with the rows', async () => {
  const h = host();
  const contexts = [];
  h.vscode.commands = { executeCommand: (...args) => contexts.push(args) };
  h.provider.push();
  assert.equal(h.sent.at(-1).byPr, false);
  await h.provider.sortByPr(true);
  assert.equal(h.stored['minionHq.byPr'], true);
  assert.equal(h.sent.at(-1).byPr, true);
  await h.provider.sortByPr(false);
  assert.equal(h.sent.at(-1).byPr, false);
  assert.deepEqual(plain(contexts), [['setContext', 'scmDiffStats.byPr', true], ['setContext', 'scmDiffStats.byPr', false]]);
});

test('a terminal without a PR row postpones and resumes; a Claude session stays postponed in the global state while the record holds it and loses its pin', async () => {
  const h = host();
  h.provider.terminalList = { track: (t) => t.key, look: (t) => ({ label: t.label }) };
  h.record(['s1', 's2']);
  Object.assign(h.session('s1'), { key: '1', label: '✳ Ideas' });
  h.vscode.window.terminals.push({ key: '2', label: 'bash local' });
  const flags = () => plain(h.sent.at(-1).terminals).map((t) => [t.key, !!t.postponed]);
  await h.provider.onMessage({ type: 'pin', key: 'session:s1' });
  await h.provider.onMessage({ type: 'postpone', key: '1', on: true });
  await h.provider.onMessage({ type: 'postpone', key: '2', on: true });
  await h.provider.onMessage({ type: 'postpone', key: 'gone', on: true });
  assert.deepEqual(flags(), [['1', true], ['2', true]]);
  assert.deepEqual(h.stored['minionHq.postponedTerminals'], ['session:s1'], 'a plain shell stays postponed only while it is open');
  assert.deepEqual(h.pins(), {}, 'a postponed session loses its pin');
  await h.provider.onMessage({ type: 'postpone', key: '2', on: false });
  assert.deepEqual(flags(), [['1', true], ['2', false]]);
  h.record(['s2']); // the session s1 ended
  Object.assign(h.session('s2'), { key: '3', label: '✳ Mail' });
  await h.provider.onMessage({ type: 'postpone', key: '3', on: true });
  assert.deepEqual(h.stored['minionHq.postponedTerminals'], ['session:s2']);
  await h.provider.onMessage({ type: 'postpone', key: '3', on: false });
  assert.deepEqual(h.stored['minionHq.postponedTerminals'], []);
});

test('a Codex terminal without a PR row stays postponed in the global state while its tmux session runs, also across a window restart', async () => {
  const stored = {};
  const h = host(stored);
  const list = { track: (t) => t.key, look: (t) => ({ label: t.label }) };
  h.provider.terminalList = list;
  h.codexSessions(['new-a1', 'new-b2']);
  const codex = (key, name) => ({ key, label: '◇ Codex', creationOptions: { env: { MINION_HQ_CODEX: name } } });
  h.vscode.window.terminals.push(codex('1', 'new-a1'), codex('2', 'new-b2'));
  await h.provider.onMessage({ type: 'postpone', key: '1', on: true });
  assert.deepEqual(stored['minionHq.postponedTerminals'], ['codex:new-a1']);
  // The restarted window attaches the same tmux session in a new terminal.
  const after = host(stored);
  after.provider.terminalList = list;
  after.codexSessions(['new-a1', 'new-b2']);
  after.vscode.window.terminals.push(codex('7', 'new-a1'), codex('8', 'new-b2'));
  after.provider.pushTerminals();
  assert.deepEqual(plain(after.sent.at(-1).terminals).map((t) => [t.key, !!t.postponed]), [['7', true], ['8', false]]);
  after.codexSessions(['new-b2']); // the tmux session new-a1 ended
  await after.provider.onMessage({ type: 'postpone', key: '8', on: true });
  assert.deepEqual(stored['minionHq.postponedTerminals'], ['codex:new-b2']);
  await after.provider.onMessage({ type: 'postpone', key: '8', on: false });
  assert.deepEqual(stored['minionHq.postponedTerminals'], []);
});

test('a terminal row drags to the postponed rows and back, and the rows wait for the end of the drag', () => {
  const v = view();
  const bash = { key: '1', name: 'bash local', repoPath: null, pin: null };
  const ideas = { key: '2', name: '✳ Ideas', repoPath: null, pin: 'session:s1' };
  const repos = [row('kylie'), row('pr-3')];
  v.send({ type: 'data', terminals: [bash, ideas], pins: {}, repos });
  assert.deepEqual(names(v.root.innerHTML), ['terminals (2)', 'bash local', '✳ Ideas', 'kylie', 'pr-3']);
  assert.match(v.root.innerHTML, /<div class="row " draggable="true" data-drag="2" style="--depth:1" data-act="x\|2">/);
  assert.match(v.root.innerHTML, /<div class="drop drop-new"><div class="row grp" style="--depth:0" data-act=""><span class="twist"><\/span><span class="name">postponed<\/span>/,
    'without postponed rows, a drag shows an empty postponed header');

  v.on.dragstart(dragEvent({ drag: '2' }));
  const shown = v.root.innerHTML;
  v.send({ type: 'data', terminals: [bash], pins: {}, repos });
  assert.equal(v.root.innerHTML, shown, 'the rows stay in place while the drag runs');
  const outside = dragEvent();
  v.on.dragover(outside);
  assert.equal(outside.prevented, false, 'a terminal row that is not postponed drops only on the postponed rows');
  const over = dragEvent({ drop: zone });
  v.on.dragover(over);
  assert.equal(over.prevented, true);
  v.on.drop(dragEvent({ drop: zone }));
  assert.deepEqual(plain(v.posted.at(-1)), { type: 'postpone', key: '2', on: true });
  v.on.dragend();
  assert.deepEqual(names(v.root.innerHTML), ['terminals (1)', 'bash local', 'kylie', 'pr-3']);

  v.send({ type: 'data', terminals: [bash, { ...ideas, postponed: true }], pins: { 'session:s1': 100 }, repos });
  assert.deepEqual(names(v.root.innerHTML), ['terminals (1)', 'bash local', 'kylie', 'no group (1)', 'pr-3', 'postponed (1)']);
  assert.match(v.root.innerHTML, /<div class="drop"><div class="row grp" style="--depth:0" data-act="t\|p\|~postponed\|1">/);
  assert.doesNotMatch(v.root.innerHTML, /drop-new/);
  v.click({ target: { closest: (selector) => (selector === '.row' ? { dataset: { act: 't|p|~postponed|1' } } : null) } });
  assert.deepEqual(names(v.root.innerHTML), ['terminals (1)', 'bash local', 'kylie', 'no group (1)', 'pr-3', 'postponed (1)', '✳ Ideas']);
  assert.doesNotMatch(v.root.innerHTML, /data-pin="session:s1"/, 'a postponed terminal row has no pin control');
  assert.deepEqual(plain(v.posted.filter((m) => m.type === 'order')).at(-1).keys, ['1', '2']);

  v.on.dragstart(dragEvent({ drag: '2' }));
  const inside = dragEvent({ drop: zone });
  v.on.dragover(inside);
  assert.equal(inside.prevented, false, 'a postponed terminal row drops only outside the postponed rows');
  v.on.drop(dragEvent());
  assert.deepEqual(plain(v.posted.at(-1)), { type: 'postpone', key: '2', on: false });
  v.on.dragend();
});

test('a PR row postpones and resumes with scripts/ci and loses its pin; a failure shows an error and the row stays', async () => {
  const h = host();
  let scans = 0;
  h.provider.refresh = () => { scans++; };
  const postponed = () => plain(h.sent.at(-1).repos).filter((r) => r.postponed).map((r) => r.name);
  await h.provider.onMessage({ type: 'pin', key: '/w/pr-3' });
  await h.provider.onMessage({ type: 'postpone', key: '/w/pr-3', on: true });
  assert.deepEqual(h.ci.calls, [['postpone', '3']]);
  assert.deepEqual(postponed(), ['pr-3']);
  assert.deepEqual(h.stored['minionHq.pins'], {}, 'the pin does not return when the PR resumes');
  await h.provider.onMessage({ type: 'postpone', key: '/w/pr-3', on: false });
  assert.deepEqual(h.ci.calls.at(-1), ['resume', '3']);
  assert.deepEqual(postponed(), []);
  assert.equal(scans, 2);

  h.ci.error = new Error('refused');
  await h.provider.onMessage({ type: 'postpone', key: '/w/pr-5', on: true });
  assert.deepEqual(h.errors, ['Could not postpone pr-5: refused']);
  assert.deepEqual(postponed(), []);
  h.ci.calls.length = 0;
  await h.provider.onMessage({ type: 'postpone', key: '/w/kylie', on: true });
  assert.deepEqual(h.ci.calls, [], 'Kylie cannot be postponed');
});

test('a PR row that has not landed drags to the postponed rows and back', () => {
  const v = view();
  const drag = (from, to) => {
    v.on.dragstart(dragEvent({ drag: from }));
    v.on.drop(dragEvent({ drop: to }));
    v.on.dragend();
    return plain(v.posted.at(-1));
  };
  v.send({ type: 'data', pins: {}, repos: [row('kylie'), row('pr-3'), row('pr-5', { postponed: true }),
    row('pr-7', { pr: { serial: 7, status: 'landed' } })] });
  v.click({ target: { closest: (selector) => (selector === '.row' ? { dataset: { act: 't|p|~postponed|1' } } : null) } });
  assert.deepEqual([...v.root.innerHTML.matchAll(/data-drag="([^"]*)"/g)].map((m) => m[1]), ['/w/pr-3', '/w/pr-5']);
  assert.deepEqual(drag('/w/pr-3', zone), { type: 'postpone', key: '/w/pr-3', on: true });
  assert.deepEqual(drag('/w/pr-5', null), { type: 'postpone', key: '/w/pr-5', on: false });
  v.send({ type: 'data', pins: {}, repos: [row('kylie'), row('pr-3')] });
  assert.match(v.root.innerHTML, /drop-new/, 'without a terminal row, a PR row also has a drop target');
});

test('a drop inside the terminals group orders its terminals; a Claude session and a Codex terminal keep their place across a window restart', async () => {
  const stored = {};
  const list = { track: (t) => t.key, look: (t) => ({ label: t.label }) };
  const codex = (key, name) => ({ key, label: '◇ Codex', creationOptions: { env: { MINION_HQ_CODEX: name } } });
  const places = (h) => plain(h.sent.at(-1).terminals).map((t) => [t.key, t.at]);
  const h = host(stored);
  h.provider.terminalList = list;
  Object.assign(h.session('s1'), { key: 'terminal-1', label: '✳ Ideas' });
  h.vscode.window.terminals.push({ key: 'terminal-2', label: 'bash local' }, codex('terminal-3', 'new-a1'));
  h.provider.pushTerminals();
  assert.deepEqual(places(h), [['terminal-1', undefined], ['terminal-2', undefined], ['terminal-3', undefined]]);
  await h.provider.onMessage({ type: 'move', keys: ['terminal-3', 'terminal-2', 'gone', 'terminal-1'] });
  assert.deepEqual(places(h), [['terminal-1', 2], ['terminal-2', 1], ['terminal-3', 0]], 'the terminals stay in opening order with their place');
  assert.deepEqual(stored['minionHq.terminalOrder'], ['codex:new-a1', 'session:s1'], 'a plain shell keeps its place only in this window');
  // The restarted window shows the same sessions in new terminals.
  const after = host(stored);
  after.provider.terminalList = list;
  Object.assign(after.session('s1'), { key: 'terminal-1', label: '✳ Ideas' });
  after.vscode.window.terminals.push({ key: 'terminal-2', label: 'bash other' }, codex('terminal-3', 'new-a1'));
  after.provider.pushTerminals();
  assert.deepEqual(places(after), [['terminal-1', 1], ['terminal-2', undefined], ['terminal-3', 0]]);
});

test('the moved terminals lead the terminals group in their order, and a drop on a row of the group moves the dragged row before or after it', () => {
  const v = view();
  const term = (key, name, extra) => ({ key, name, repoPath: null, pin: null, ...extra });
  const repos = [row('kylie'), row('pr-3')];
  const marks = [];
  const drag = (from, to, clientY) => {
    const before = v.posted.length;
    v.on.dragstart(dragEvent({ drag: from }));
    const over = dragEvent({ over: to, clientY, marks });
    v.on.dragover(over);
    v.on.drop(dragEvent({ over: to, clientY }));
    v.on.dragend();
    return { prevented: over.prevented, posted: plain(v.posted.slice(before)) };
  };
  v.send({ type: 'data', terminals: [term('1', 'bash a'), term('2', 'bash b', { at: 4 }), term('3', 'bash c', { at: 0 }), term('4', 'bash d'),
    term('5', 'bash e', { at: 2, postponed: true })], pins: {}, repos });
  assert.deepEqual(names(v.root.innerHTML), ['terminals (4)', 'bash c', 'bash b', 'bash a', 'bash d', 'kylie', 'no group (1)', 'pr-3', 'postponed (1)']);
  assert.deepEqual(plain(v.posted.filter((m) => m.type === 'order')).at(-1).keys, ['3', '2', '1', '4', '5'], 'the terminal keys follow the rows');

  assert.deepEqual(drag('1', '3', 105), { prevented: true, posted: [{ type: 'move', keys: ['1', '3', '2', '4'] }] }, 'the upper half of a row');
  assert.deepEqual(drag('3', '4', 120), { prevented: true, posted: [{ type: 'move', keys: ['2', '1', '4', '3'] }] }, 'the lower half of a row');
  assert.deepEqual(drag('3', '2', 120), { prevented: true, posted: [{ type: 'move', keys: ['2', '3', '1', '4'] }] });
  assert.deepEqual(marks, ['3 ins-before', '4 ins-after', '2 ins-after'], 'a line shows the place of the drop');
  assert.deepEqual(drag('2', '2', 105), { prevented: false, posted: [] }, 'a row does not drop on itself');
  assert.deepEqual(drag('5', '2', 105), { prevented: true, posted: [{ type: 'postpone', key: '5', on: false }] },
    'a postponed row that drops on the group resumes and takes no place');
  assert.deepEqual(drag('/w/pr-3', '2', 105), { prevented: false, posted: [] }, 'a PR row takes no place in the group');
});
