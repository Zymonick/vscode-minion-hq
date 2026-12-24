const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
// activate() claims the restore of the host in HOME. With the real HOME, a
// window that starts during a deploy would leave its restore to this test.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-open-home-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

class Uri {
  constructor(parts) { Object.assign(this, { scheme: 'file', query: '' }, parts); }
  static file(file) { return new Uri({ path: file, fsPath: file }); }
  with(parts) { return new Uri({ ...this, ...parts }); }
}

function fixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-open-test-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'file.py'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'Base');
  const base = git('rev-parse', 'HEAD');
  return { repo, git, base };
}

function harness(childProcess = cp) {
  const commands = [], errors = [], infos = [], contents = new Map(), fileSystems = new Map();
  // The main window's group and one floating window group.
  const groups = [{ viewColumn: 1 }, { viewColumn: 2 }];
  const layout = { orientation: 0, groups: [{}] };
  let provider;
  const disposable = () => ({ dispose() {} });
  const vscode = {
    Uri, FileType: { File: 1 }, ViewColumn: { Active: -1 },
    FileSystemError: {
      NoPermissions: () => new Error('Read only'),
      FileNotADirectory: () => new Error('Not a directory'),
    },
    EventEmitter: class { event() {} fire() {} dispose() {} },
    commands: {
      registerCommand: disposable,
      // Only editor and window commands; context keys and the startup view are no open.
      executeCommand: async (...args) => {
        if (args[0] === 'vscode.getEditorLayout') return layout;
        if (args[0] === 'workbench.action.newEmptyEditorWindow') groups.push({ viewColumn: groups.length + 1 });
        if (args[0] !== 'setContext' && args[0] !== 'scmDiffStats.focus') commands.push(args);
      },
    },
    window: {
      tabGroups: { all: groups },
      terminals: [],
      createTerminal: () => ({ show() {}, sendText() {} }),
      createOutputChannel: () => ({ appendLine() {} }),
      onDidOpenTerminal: disposable,
      onDidCloseTerminal: disposable,
      onDidChangeActiveTerminal: disposable,
      showErrorMessage: async (message) => { errors.push(message); },
      showInformationMessage: async (message) => { infos.push(message); },
      registerWebviewViewProvider: (name, value) => { provider = value; return disposable(); },
      registerFileDecorationProvider: disposable,
    },
    workspace: {
      workspaceFolders: [], getConfiguration: () => ({ get: () => '' }),
      registerTextDocumentContentProvider: (scheme, value) => { contents.set(scheme, value); return disposable(); },
      registerFileSystemProvider: (scheme, value) => { fileSystems.set(scheme, value); return disposable(); },
      onDidSaveTextDocument: disposable, onDidChangeConfiguration: disposable,
    },
    tasks: { onDidEndTaskProcess: disposable },
    // No Git extension, discovered repositories, or repository registration.
    extensions: { getExtension: () => undefined },
  };
  const context = {
    // The timers that activate() starts, such as the minute-long watch for
    // reconnected shells, must not keep the test process open.
    module: { exports: {} }, Buffer, setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    process: Object.assign(Object.create(process), { env: { ...process.env, HOME: home } }),
    setInterval: () => 0, clearInterval() {},
    require: (name) => name === 'vscode' ? vscode : name === 'child_process' ? childProcess : require(name),
  };
  vm.runInNewContext(source, context);
  context.module.exports.activate({ subscriptions: [], workspaceState: { get: (key, value) => value, update: async () => {} } });
  assert.ok(fs.existsSync(path.join(home, '.local', 'state', 'minion-hq', 'claude-sessions.json.lock')), 'the restore claim stays in the test HOME');
  async function read(uri) {
    if (uri.scheme === 'file') return fs.readFileSync(uri.fsPath);
    if (fileSystems.has(uri.scheme)) return fileSystems.get(uri.scheme).readFile(uri);
    assert.ok(contents.has(uri.scheme), `unregistered scheme: ${uri.scheme}`);
    return Buffer.from(await contents.get(uri.scheme).provideTextDocumentContent(uri));
  }
  return { provider, commands, errors, infos, read, fileSystems, groups, layout };
}

test('files and diffs open in the floating window, so the main layout stays unchanged', async (t) => {
  const { repo } = fixture(t);
  fs.writeFileSync(path.join(repo, 'file.py'), 'working\n');
  fs.writeFileSync(path.join(repo, 'new.py'), 'new\n');
  const h = harness();
  await h.provider.onMessage({ type: 'open', mode: 'working', repoPath: repo, path: 'file.py' });
  assert.equal(h.commands.at(-1)[0], 'vscode.diff');
  assert.equal(h.commands.at(-1)[4].viewColumn, 2);
  await h.provider.onMessage({ type: 'open', mode: 'working', repoPath: repo, path: 'new.py' });
  assert.equal(h.commands.at(-1)[0], 'vscode.open');
  assert.equal(h.commands.at(-1)[2], 2);
  assert.equal(h.commands.length, 2, 'an existing floating window is reused');
  assert.deepEqual(h.errors, []);
});

test('without a floating window, one opens and later clicks reuse it', async (t) => {
  const { repo } = fixture(t);
  fs.writeFileSync(path.join(repo, 'file.py'), 'working\n');
  fs.writeFileSync(path.join(repo, 'new.py'), 'new\n');
  const h = harness();
  h.groups.pop();
  await Promise.all([
    h.provider.onMessage({ type: 'open', mode: 'working', repoPath: repo, path: 'file.py' }),
    h.provider.onMessage({ type: 'open', mode: 'working', repoPath: repo, path: 'new.py' }),
  ]);
  assert.deepEqual(h.commands.map((c) => c[0]).sort(), ['vscode.diff', 'vscode.open', 'workbench.action.newEmptyEditorWindow']);
  assert.equal(h.commands[0][0], 'workbench.action.newEmptyEditorWindow', 'the window opens before either editor');
  assert.equal(h.commands.find((c) => c[0] === 'vscode.diff')[4].viewColumn, 2);
  assert.equal(h.commands.find((c) => c[0] === 'vscode.open')[2], 2);
  // Two main groups, one of them split, and no floating window.
  h.commands.length = 0;
  h.groups.splice(0, h.groups.length, { viewColumn: 1 }, { viewColumn: 2 }, { viewColumn: 3 });
  h.layout.groups = [{ groups: [{}, {}] }, {}];
  await h.provider.onMessage({ type: 'open', mode: 'working', repoPath: repo, path: 'file.py' });
  assert.deepEqual(h.commands.map((c) => c[0]), ['workbench.action.newEmptyEditorWindow', 'vscode.diff']);
  assert.equal(h.commands[1][4].viewColumn, 4);
  assert.deepEqual(h.errors, []);
});

test('Vs master opens the selected worktree while Git discovery and panel refresh are pending', async (t) => {
  const { repo, git, base } = fixture(t);
  const worktree = path.join(repo, 'linked-worktree');
  git('worktree', 'add', '--detach', worktree, base);
  fs.writeFileSync(path.join(worktree, 'file.py'), 'working\n');
  const h = harness();
  h.provider.refreshPromise = new Promise(() => {});
  await h.provider.onMessage({ type: 'open', mode: 'vsmaster', repoPath: worktree, mergeBase: base, path: 'file.py' });
  const [command, left, right] = h.commands.at(-1);
  assert.equal(command, 'vscode.diff');
  assert.equal((await h.read(left)).toString(), 'base\n');
  assert.equal((await h.read(right)).toString(), 'working\n');
  assert.deepEqual(h.errors, []);
});

test('commit diffs open both revisions without the Git extension', async (t) => {
  const { repo, git, base } = fixture(t);
  fs.writeFileSync(path.join(repo, 'file.py'), 'committed\n');
  git('commit', '-qam', 'Change');
  const hash = git('rev-parse', 'HEAD');
  const h = harness();
  await h.provider.onMessage({ type: 'open', mode: 'commit', repoPath: repo, hash, path: 'file.py' });
  assert.equal(h.commands.at(-1)[0], 'vscode.diff');
  assert.equal((await h.read(h.commands.at(-1)[1])).toString(), 'base\n');
  assert.equal((await h.read(h.commands.at(-1)[2])).toString(), 'committed\n');
  await h.provider.onMessage({ type: 'open', mode: 'commit', repoPath: repo, hash: base, path: 'file.py' });
  assert.equal((await h.read(h.commands.at(-1)[1])).length, 0, 'root commit has an empty parent');
  // A landed PR without a worktree reads its squash commit in the Kylie checkout.
  const gone = path.join(repo, 'gone', 'pr-9');
  h.provider.landed.set(gone, { repoPath: gone, name: 'pr-9', landed: { kylie: repo, hash } });
  await h.provider.onMessage({ type: 'open', mode: 'commit', repoPath: gone, hash, path: 'file.py' });
  assert.equal((await h.read(h.commands.at(-1)[2])).toString(), 'committed\n');
  assert.deepEqual(h.errors, []);
});

test('staged and working diffs use the correct index snapshot without Git discovery', async (t) => {
  const { repo, git } = fixture(t);
  fs.writeFileSync(path.join(repo, 'file.py'), 'staged\n');
  git('add', '.');
  fs.writeFileSync(path.join(repo, 'file.py'), 'working\n');
  const h = harness();
  await h.provider.onMessage({ type: 'open', mode: 'staged', repoPath: repo, path: 'file.py' });
  let [command, left, right] = h.commands.at(-1);
  assert.equal(command, 'vscode.diff');
  assert.equal((await h.read(left)).toString(), 'base\n');
  assert.equal((await h.read(right)).toString(), 'staged\n');
  await h.provider.onMessage({ type: 'open', mode: 'working', repoPath: repo, path: 'file.py' });
  [command, left, right] = h.commands.at(-1);
  assert.equal(command, 'vscode.diff');
  assert.equal((await h.read(left)).toString(), 'staged\n');
  assert.equal((await h.read(right)).toString(), 'working\n');
  git('add', '.');
  assert.equal((await h.read(left)).toString(), 'staged\n', 'already opened snapshot must not change with the index');
});

test('added and deleted files keep an empty side and binary snapshots preserve bytes', async (t) => {
  const { repo, git, base } = fixture(t);
  const bytes = Buffer.from([0, 255, 128, 13, 10]);
  fs.writeFileSync(path.join(repo, 'image.bin'), bytes);
  git('add', '.');
  git('commit', '-qm', 'Binary');
  fs.unlinkSync(path.join(repo, 'image.bin'));
  fs.unlinkSync(path.join(repo, 'file.py'));
  const h = harness();
  await h.provider.onMessage({ type: 'open', mode: 'vsmaster', repoPath: repo, mergeBase: base, path: 'file.py' });
  assert.equal((await h.read(h.commands.at(-1)[1])).toString(), 'base\n');
  assert.equal((await h.read(h.commands.at(-1)[2])).length, 0);
  await h.provider.onMessage({ type: 'open', mode: 'commit', repoPath: repo, hash: git('rev-parse', 'HEAD'), path: 'image.bin' });
  const [, left, right] = h.commands.at(-1);
  assert.equal((await h.read(left)).length, 0);
  assert.deepEqual(await h.read(right), bytes);
  const fileSystem = h.fileSystems.get(right.scheme);
  assert.equal((await fileSystem.stat(right)).size, bytes.length);
  assert.throws(() => fileSystem.writeFile(right, bytes), /Read only/);
});

test('failed revision reads report an error instead of silently opening a different view', async (t) => {
  const { repo } = fixture(t);
  const h = harness();
  await h.provider.onMessage({ type: 'open', mode: 'vsmaster', repoPath: repo, mergeBase: 'missing-ref', path: 'file.py' });
  assert.equal(h.commands.length, 0);
  assert.match(h.errors[0], /file.py/);
});

test('untracked files open directly and staged additions on an unborn branch have an empty base', async (t) => {
  const { repo, git } = fixture(t);
  const h = harness();
  fs.writeFileSync(path.join(repo, 'new.py'), 'new\n');
  await h.provider.onMessage({ type: 'open', mode: 'working', repoPath: repo, path: 'new.py' });
  assert.equal(h.commands.at(-1)[0], 'vscode.open');
  assert.equal((await h.read(h.commands.at(-1)[1])).toString(), 'new\n');
  git('checkout', '--orphan', 'unborn');
  git('add', '.');
  await h.provider.onMessage({ type: 'open', mode: 'staged', repoPath: repo, path: 'new.py' });
  const [command, left, right] = h.commands.at(-1);
  assert.equal(command, 'vscode.diff');
  assert.equal((await h.read(left)).length, 0);
  assert.equal((await h.read(right)).toString(), 'new\n');
});

test('renamed staged and branch files retain their original comparison path', async (t) => {
  const { repo, git, base } = fixture(t);
  git('mv', 'file.py', 'renamed.py');
  const h = harness();
  await h.provider.onMessage({ type: 'open', mode: 'staged', repoPath: repo, path: 'renamed.py' });
  assert.equal((await h.read(h.commands.at(-1)[1])).toString(), 'base\n');
  h.provider.data.set(repo, { vsMaster: { renames: { 'renamed.py': 'file.py' } } });
  await h.provider.onMessage({ type: 'open', mode: 'vsmaster', repoPath: repo, mergeBase: base, path: 'renamed.py' });
  assert.equal((await h.read(h.commands.at(-1)[1])).toString(), 'base\n');
});

test('rendered staged and working rows send their own comparison mode', () => {
  const html = vm.runInNewContext(source + '\ngetHtml("N");', {
    module: { exports: {} }, require: (name) => name === 'vscode' ? {} : require(name),
  });
  const root = {}, events = {}, messages = [], windowEvents = {};
  vm.runInNewContext(html.match(/<script nonce="N">([^]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ getState: () => ({}), setState() {}, postMessage: (m) => messages.push(m) }),
    document: { getElementById: () => root, addEventListener: (name, fn) => { events[name] = fn; } },
    window: { addEventListener: (name, fn) => { windowEvents[name] = fn; } },
  });
  windowEvents.message({ data: { type: 'data', repos: [{
    repoPath: '/repo', name: 'repo', branch: 'branch', totals: { add: 2, del: 1 },
    staged: [{ path: 'file.py', add: 1, del: 1 }], unstaged: [{ path: 'file.py', add: 1, del: 0 }],
    untracked: [], commits: [],
  }] } });
  const actions = [...root.innerHTML.matchAll(/data-act="([sw]\|[^"]+)"/g)].map((m) => m[1]);
  assert.equal(actions.length, 2);
  for (const act of actions) {
    events.click({ target: { closest: (selector) => selector === '.row' ? { dataset: { act } } : null } });
  }
  assert.deepEqual(messages.slice(-2).map((m) => m.mode), ['staged', 'working']);
});

test('the schema marker opens each models file from the last migration of its app', async (t) => {
  const { repo, git, base } = fixture(t);
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  write('shop/models.py', 'migrated\n');
  write('shop/migrations/0001_initial.py', '');
  write('shop/views.py', 'view\n');
  git('add', '.');
  git('commit', '-qm', 'Migrate shop');
  const migration = git('rev-parse', 'HEAD');
  write('shop/models.py', 'pending\n');
  write('shop/views.py', 'changed\n');
  write('stock/models/items.py', 'new\n');
  const h = harness();
  const files = [{ path: 'shop/models.py', letter: 'M' }, { path: 'shop/views.py', letter: 'M' },
    { path: 'stock/models/items.py', letter: 'A', uncommitted: true }];
  h.provider.data.set(repo, { name: 'pr-7', vsMaster: { mergeBase: base, files } });
  await h.provider.onMessage({ type: 'schema', repoPath: repo });
  assert.deepEqual(h.commands.map((c) => [c[0], c[3]]), [
    ['vscode.diff', `models.py (migration ${migration.slice(0, 7)} ↔ working tree)`],
    ['vscode.diff', `items.py (migration ${base.slice(0, 7)} ↔ working tree)`],
  ]);
  assert.equal((await h.read(h.commands[0][1])).toString(), 'migrated\n');
  assert.equal((await h.read(h.commands[0][2])).toString(), 'pending\n');
  assert.equal((await h.read(h.commands[1][1])).length, 0, 'an app without migrations compares with the merge base');
  assert.equal(h.commands[0][4].viewColumn, 2);
  write('shop/models.py', 'migrated\n');
  h.provider.data.set(repo, { name: 'pr-7', vsMaster: { mergeBase: base, files: files.slice(0, 2) } });
  await h.provider.onMessage({ type: 'schema', repoPath: repo });
  assert.equal(h.commands.length, 2);
  assert.deepEqual(h.infos, ['pr-7: no model change after the last migration']);
  assert.deepEqual(h.errors, []);
});

test('only the schema blocker marker is clickable and sends its worktree', () => {
  const html = vm.runInNewContext(source + '\ngetHtml("N");', {
    module: { exports: {} }, require: (name) => name === 'vscode' ? {} : require(name),
  });
  const root = {}, events = {}, messages = [], windowEvents = {};
  vm.runInNewContext(html.match(/<script nonce="N">([^]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ getState: () => ({}), setState() {}, postMessage: (m) => messages.push(m) }),
    document: { getElementById: () => root, addEventListener: (name, fn) => { events[name] = fn; } },
    window: { addEventListener: (name, fn) => { windowEvents[name] = fn; } },
  });
  const show = (statusLabel) => windowEvents.message({ data: { type: 'data', repos: [{
    repoPath: '/w/pr-7', name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 },
    staged: [], unstaged: [], untracked: [], commits: [],
    pr: { serial: 7, status: 'blocked', statusLabel, reason: 'blocked: ' + statusLabel },
  }] } });
  show('blocked: awaiting choice');
  assert.doesNotMatch(root.innerHTML, /prst-schema|data-schema/);
  show('blocked: awaiting schema');
  const marker = root.innerHTML.match(/<span class="prst prst-blocked prst-schema" title="([^"]*)" data-schema="([^"]*)">\[blocked: awaiting schema\]/);
  assert.ok(marker, root.innerHTML);
  assert.equal(marker[2], '/w/pr-7');
  assert.match(marker[1], /\nClick: open the model changes after the last migration$/);
  events.click({ target: { closest: (selector) => selector === '.prst-schema' ? { dataset: { schema: marker[2] } } : null } });
  assert.deepEqual({ ...messages.at(-1) }, { type: 'schema', repoPath: '/w/pr-7' });
});
