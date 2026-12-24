const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
const SIDE = '/home/azrael/fluestermiete';

// The provider, the real webview script and the activation with a stub VS Code.
function fixture({ stored = {}, checkout = true, opened = ['/w/kylie'] } = {}) {
  const commands = {}, contexts = [], // contexts: the values of the section's context key
    shown = [], created = [], events = {}, scans = [], root = { innerHTML: '' };
  let provider, receive;
  const disposable = () => ({ dispose() {} });
  const terminal = (name, cwd) => ({ name, cwd, creationOptions: {}, show() { shown.push(this.name); } });
  const vscode = {
    EventEmitter: class { fire() {} dispose() {} event() {} },
    commands: { registerCommand: (id, fn) => { commands[id] = fn; return disposable(); },
      executeCommand: async (...args) => { if (args[1] === 'scmDiffStats.side') contexts.push(args[2]); } },
    window: {
      terminals: [], activeTerminal: undefined, createOutputChannel: () => ({ appendLine() {} }),
      createTerminal: (options) => { const t = { ...terminal('claude'), creationOptions: options }; created.push(options); return t; },
      onDidOpenTerminal: disposable, onDidCloseTerminal: disposable, onDidChangeActiveTerminal: disposable,
      registerWebviewViewProvider: (id, value) => { if (id === 'scmDiffStats') provider = value; return disposable(); },
      registerFileDecorationProvider: disposable, showErrorMessage() {},
    },
    workspace: { workspaceFolders: [{ uri: { fsPath: '/w/kylie' } }], getConfiguration: () => ({ get: () => [] }),
      registerTextDocumentContentProvider: disposable, registerFileSystemProvider: disposable,
      onDidSaveTextDocument: disposable, onDidChangeConfiguration: disposable },
    extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => ({
      repositories: opened.map((file) => ({ rootUri: { fsPath: file }, state: { onDidChange: disposable } })),
      onDidOpenRepository: disposable, onDidCloseRepository: disposable }) }) }) },
  };
  const api = vm.runInNewContext(source + `
    StatsViewProvider.prototype.refresh = function () { return Promise.resolve(); };
    scanAgents = () => ({});
    agentExecutable = (name) => '/bin/' + name;
    ({ activate, getHtml });
  `, {
    module: { exports: {} }, process, Buffer, clearTimeout() {}, clearInterval() {},
    setTimeout: disposable, setInterval: () => 1,
    require: (name) => name === 'vscode' ? vscode
      : name === 'fs' ? { existsSync: (file) => file !== SIDE + '/.git' || checkout }
      : name === 'child_process' ? { execFile: (command, args, options, done) => {
        if (args[0] === 'worktree') scans.push(options.cwd);
        setImmediate(() => done(null, args[0] === 'worktree' ? 'worktree ' + options.cwd + '\n' : ''));
      } }
      : require(name),
  });
  api.activate({ subscriptions: [], workspaceState: { get: (key, value) => value, update: async () => {} },
    globalState: { get: (key) => stored[key], update: async (key, value) => { stored[key] = value; } } });
  vm.runInNewContext(api.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ getState: () => undefined, setState() {}, postMessage: (m) => { provider.onMessage(m); } }),
    document: { getElementById: () => root, addEventListener: (name, fn) => { events[name] = fn; } },
    window: { addEventListener: (name, fn) => { receive = fn; } },
  });
  provider.view = { webview: { postMessage: (data) => receive({ data: plain(data) }) } };
  provider.terminalList.look = (t) => ({ label: t.name, cwd: t.cwd || '' });
  const row = (repoPath, extra) => provider.data.set(repoPath, { repoPath, name: path.basename(repoPath), branch: 'main', group: '',
    postponed: false, side: repoPath.startsWith(SIDE), totals: { add: 0, del: 0 }, staged: [], unstaged: [], untracked: [],
    vsMaster: null, commits: [], commitsLabel: '', ci: null, pr: null, ...extra });
  const click = (kind, value) => events.click({ target: { closest: (s) => s === `[data-${kind}]` ? { dataset: { [kind]: value } } : null } });
  return { provider, vscode, terminal, commands, contexts, stored, shown, created, scans, root, row, click };
}

const settle = async () => { for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve)); };
const labels = (html) => html.split('<div class="row ').slice(1)
  .map((r) => r.replace(/^[^]*?<span class="name">/, '').replace(/<svg[^]*?<\/svg>/g, '').replace(/<\/span><span class="spacer">[^]*$/, '')
    .replace(/<span class="dim">[^]*$/, '').replace(/<[^>]*>/g, ''));

function rows(f) {
  f.row('/w/kylie');
  f.row('/w/pr-7', { group: 'order', pr: { serial: 7, status: 'wip' } });
  f.row('/w/pr-8', { pr: { serial: 8, status: 'landed' } });
  if (f.provider.repos.includes(SIDE)) f.row(SIDE);
  else f.provider.data.delete(SIDE);
}

test('the side project has the last section with its checkout and its sessions', async () => {
  const f = fixture();
  await settle();
  assert.deepEqual(plain(f.provider.repos), ['/w/kylie', SIDE], 'the checkout needs no workspace folder');
  f.provider.repos = ['/w/kylie', '/w/pr-7', '/w/pr-8', SIDE];
  rows(f);
  f.vscode.window.terminals.push(f.terminal('✳ Flüstermiete.ch revival', '/w/kylie'), f.terminal('✳ other topic', '/w/kylie'),
    f.terminal('✳ login page', SIDE + '/accounts'), f.terminal('✳ pr-7 order fluestermiete', '/w/kylie'),
    f.terminal('bash local', SIDE));
  f.provider.push();
  const expected = ['terminals (2)', 'other topic', 'bash local', 'kylie', 'order (1)', 'pr-7[wip]', 'landed (1)', 'pr-8[landed]',
    'Flüstermiete (3)', 'fluestermiete', 'Flüstermiete.ch revival', 'login page'];
  assert.deepEqual(labels(f.root.innerHTML).filter((l) => l !== 'postponed' && l !== 'queue'), expected);
  const own = f.root.innerHTML.split('Flüstermiete (3)')[1];
  assert.doesNotMatch(own, /data-drag|class="pin/, 'no pin and no postpone in the section');
  await f.provider.sortByPr(true);
  assert.ok(labels(f.root.innerHTML).includes('Flüstermiete (3)'), 'the header stays in PR order');
});

test('the title button hides the section, its scan and its terminals for the keys, and shows them again', async () => {
  const f = fixture({ opened: ['/w/kylie', SIDE + '/.claude/worktrees/a'] });
  await settle();
  assert.deepEqual(f.contexts, [true]);
  rows(f);
  const w = f.vscode.window;
  w.terminals.push(f.terminal('✳ one', '/w/kylie'), f.terminal('✳ Fluestermiete', '/w/kylie'), f.terminal('✳ two', '/w/kylie'));
  w.activeTerminal = w.terminals[0];
  f.provider.terminalList.withPanes = (done) => done();

  f.scans.length = 0;
  await f.commands['scmDiffStats.hideSide']();
  assert.equal(f.stored['minionHq.sideOff'], true);
  assert.deepEqual(f.contexts, [true, false]);
  assert.deepEqual(plain(f.provider.repos), ['/w/kylie'], 'also a checkout that VS Code opened');
  assert.ok(!f.scans.includes(SIDE));
  assert.doesNotMatch(f.root.innerHTML, /fl(ü|ue)stermiete/i);
  assert.deepEqual(plain(f.provider.terminals()).map((t) => t.name), ['✳ one', '✳ two']);
  f.commands['scmDiffStats.terminal.focusNext']();
  assert.deepEqual(f.shown, ['✳ two']);

  await f.commands['scmDiffStats.showSide']();
  assert.equal(f.stored['minionHq.sideOff'], false);
  assert.deepEqual(f.contexts, [true, false, true]);
  assert.ok(f.provider.repos.includes(SIDE));
  assert.match(f.root.innerHTML, /Flüstermiete \(\d\)/);
});

test('without a checkout the section shows only its sessions; a hidden section stays hidden at the next start', async () => {
  const f = fixture({ checkout: false });
  await settle();
  rows(f);
  assert.deepEqual(plain(f.provider.repos), ['/w/kylie']);
  f.vscode.window.terminals.push(f.terminal('✳ Flüstermiete', '/w/kylie'));
  f.provider.push();
  assert.ok(labels(f.root.innerHTML).includes('Flüstermiete (1)'));

  const hidden = fixture({ stored: { 'minionHq.sideOff': true } });
  await settle();
  assert.deepEqual(plain(hidden.provider.repos), ['/w/kylie']);
  assert.deepEqual(hidden.contexts, [false]);
});

test('the controls of the checkout row start a new session in the checkout', async () => {
  const f = fixture();
  await settle();
  rows(f);
  f.provider.push();
  assert.equal(f.root.innerHTML.match(/data-claude="[^"]*fluestermiete"/g).length, 1);
  assert.equal(f.root.innerHTML.match(/data-codex="[^"]*fluestermiete"/g).length, 1);
  f.click('claude', SIDE);
  await settle();
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].cwd, SIDE);
  assert.deepEqual(plain(f.created[0].shellArgs), ['-ic', 'claude']);
});
