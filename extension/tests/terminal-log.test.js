const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const bindings = require('../package.json').contributes.keybindings;
const thread = '00000000-1111-2222-3333-444444444444';
const repo = { pr: { serial: 7 }, repoPath: '/private/pr-7' };

function fixture() {
  const events = [], commands = new Map(), listeners = {};
  const prev = { name: 'private title', state: { isInteractedWith: true } };
  const hidden = { creationOptions: { hideFromUser: true } };
  const window = {
    terminals: [prev, hidden], activeTerminal: prev, state: { focused: true },
    createOutputChannel: () => ({ appendLine(line) {
      if (line.startsWith('terminal ')) events.push(JSON.parse(line.slice(9)));
    } }),
    registerWebviewViewProvider() {},
    onDidOpenTerminal: fn => { listeners.open = fn; },
    onDidCloseTerminal: fn => { listeners.close = fn; },
    onDidChangeActiveTerminal: fn => { listeners.active = fn; },
    onDidChangeTerminalState: fn => { listeners.state = fn; },
    createTerminal(creationOptions) {
      const t = { creationOptions, name: creationOptions.name, state: { isInteractedWith: false },
        show(preserve) { this.preserve = preserve; } };
      this.terminals.push(t);
      return t;
    },
    showErrorMessage() {},
  };
  const vscode = { window, workspace: {}, TerminalExitReason: { 3: 'User' },
    commands: { registerCommand: (id, fn) => commands.set(id, fn), executeCommand() {} } };
  const api = vm.runInNewContext(source + `
    agentExecutable = name => name;
    lookupCodex = async () => '${thread}';
    readTmuxState = async () => ({ sessions: [{ name: 'new-abcdef0123456789', attached: 0 }], clients: [] });
    ({ registerTerminals, TerminalList, StatsViewProvider, openCodex, restoreCodex, claudeTerminal });
  `, { module: { exports: {} }, process, Buffer, require: n => n === 'vscode' ? vscode : require(n) });
  const provider = new api.StatsViewProvider();
  provider.terminalList = new api.TerminalList();
  const prompts = api.registerTerminals({ subscriptions: [] }, provider);
  return { ...api, window, commands, provider, prompts, events, listeners, hidden, prev,
    by: event => events.filter(e => e.event === event) };
}

test('a shortcut, an untagged command, a PR resume and a restore have distinct sources', async () => {
  const f = fixture();
  const binding = bindings.find(b => b.command === 'scmDiffStats.codex.new');
  const run = f.commands.get(binding.command);
  await run(binding.args);
  await run({ unrelated: 'private' });
  await f.openCodex(repo);
  await f.openCodex(repo);
  await f.restoreCodex();
  const created = f.by('create');
  assert.deepEqual(created.map(e => [e.source, e.mode]), [
    ['codex.new.binding', 'start'], ['codex.new.command', 'start'],
    ['codex.pr', 'resume'], ['codex.restore', 'attach'],
  ]);
  assert.equal(new Set(created.map(e => e.id)).size, 4);
  assert.equal(new Set(created.map(e => e.pane)).size, 4);
  assert.equal(created[0].from, f.by('present')[0].id);
  assert.equal(created[2].pane, 'pr-7');
  assert.equal(created[3].pane, 'new-abcdef0123456789');
  assert.deepEqual(f.by('show').map(e => e.preserveFocus), [false, false, false, false, true]);
  assert.equal(f.by('active').length, 0, 'show requests do not imply a switch');
  assert.doesNotMatch(JSON.stringify(f.events), /private|resume.*00000000|shellArgs/);
});

test('Ctrl+Shift+J focuses the original Codex terminal by PR title and advances without a new turn', async () => {
  const f = fixture();
  const row = { ...repo, name: 'pr-7', pr: { serial: 7, status: 'ready-to-land' } };
  const next = { repoPath: '/private/pr-8', name: 'pr-8', pr: { serial: 8, status: 'blocked' } };
  f.provider.repos = [row.repoPath, next.repoPath];
  for (const r of [row, next]) f.provider.data.set(r.repoPath, r);
  await f.openCodex(null);
  const original = f.window.terminals.at(-1);
  const key = original.creationOptions.env.MINION_HQ_CODEX;
  f.provider.terminalList.panes.set('-L minion-codex\n=' + key, { title: '⠙ pr-7 [ready to land]', pid: 9 });
  f.provider.agents[row.repoPath] = [{ pid: 9, kind: 'codex', waiting: false }];

  const binding = bindings.find(b => b.key === 'ctrl+shift+j');
  const press = () => f.commands.get(binding.command)(binding.args);
  await press();
  assert.equal(f.by('create').length, 1, 'only the original Codex terminal exists');
  const shown = f.by('show').at(-1);
  assert.equal(shown.source, 'codex.next.binding');
  assert.equal(shown.pane, key);
  assert.equal(shown.preserveFocus, false);
  assert.equal(f.window.terminals.at(-1), original);
  await press();
  assert.equal(f.window.terminals.at(-1).creationOptions.env.MINION_HQ_CLAUDE_PR, next.repoPath);
  assert.equal(f.by('show').at(-1).source, 'claude.next.binding');
  await press();
  assert.equal(f.by('show').at(-1).pane, key);
  assert.equal(f.by('create').length, 2);
});

test('Ctrl+Shift+J resumes the recorded Codex thread without a prompt when its terminal is closed', async () => {
  const f = fixture();
  const row = { ...repo, name: 'pr-7', pr: { serial: 7, status: 'ready-to-land', lastAgent: { kind: 'codex' } } };
  f.provider.repos = [row.repoPath];
  f.provider.data.set(row.repoPath, row);
  const binding = bindings.find(b => b.key === 'ctrl+shift+j');
  await f.commands.get(binding.command)(binding.args);
  const options = f.window.terminals.at(-1).creationOptions;
  assert.deepEqual([...options.shellArgs.slice(-3)], ['codex', 'resume', thread]);
  assert.equal(f.by('create').at(-1).source, 'codex.next.binding');
  await f.commands.get(binding.command)(binding.args);
  assert.equal(f.by('create').length, 1);
  assert.equal(f.by('show').at(-1).pane, 'pr-7');
});

test('the Codex command, a blocked PR or another live Claude session still exclude a live Codex thread', async () => {
  const f = fixture();
  const row = { ...repo, name: 'pr-7', pr: { serial: 7, status: 'ready-to-land' } };
  f.provider.repos = [row.repoPath];
  f.provider.data.set(row.repoPath, row);
  const codex = { kind: 'codex', waiting: true };
  f.provider.agents[row.repoPath] = [codex];
  const skipped = [];
  f.window.showInformationMessage = message => skipped.push(message);
  await f.commands.get('scmDiffStats.codex.continueNext')();
  const next = f.commands.get('scmDiffStats.claude.continueNext');
  row.pr.status = 'blocked';
  await next();
  row.pr.status = 'ready-to-land';
  f.provider.agents[row.repoPath] = [codex, { kind: 'claude' }];
  await next();
  assert.equal(skipped.length, 3);
  assert.equal(f.by('create').length, 0);

  f.provider.agents[row.repoPath] = [codex];
  await next();
  assert.equal(f.by('create').at(-1).mode, 'resume');
  assert.equal(f.by('create').at(-1).source, 'codex.next.command');
});

test('open, first interaction, activation and exit use one id even when open arrives before create returns', async () => {
  const f = fixture();
  const create = f.window.createTerminal.bind(f.window);
  f.window.createTerminal = options => {
    const t = create(options);
    f.listeners.open(t);
    return t;
  };
  await f.openCodex(null);
  const t = f.window.terminals.at(-1);
  f.window.activeTerminal = t;
  f.listeners.active(t);
  f.listeners.state(t);
  t.state.isInteractedWith = true;
  f.listeners.state(t);
  f.listeners.state(t);
  f.listeners.state(f.prev);
  f.listeners.open(f.hidden);
  f.listeners.close(f.hidden);
  t.exitStatus = { code: 0, reason: 3 };
  f.listeners.close(t);
  assert.deepEqual(f.events.map(e => e.event),
    ['present', 'open', 'create', 'show', 'active', 'interaction', 'close']);
  const [first, ...rest] = f.events;
  assert.ok(rest.every(e => e.id === rest[0].id && e.pane === rest[0].pane && Number.isFinite(Date.parse(e.at))));
  assert.equal(f.by('active')[0].from, first.id);
  assert.equal(rest.at(-1).reason, 'User');
  assert.equal(rest.at(-1).code, 0);
});

test('state follows the row and activity, with no spinner noise, terminal text or paths', async () => {
  const f = fixture();
  await f.openCodex(null);
  const t = f.window.terminals.at(-1);
  const key = t.creationOptions.env.MINION_HQ_CODEX;
  const pane = { title: '⠙ Pin PR 7 private', cwd: '/private', pid: 8 };
  f.provider.terminalList.panes.set('-L minion-codex\n=' + key, pane);
  const read = () => f.provider.terminals().at(-1).repoPath;
  assert.equal(read(), null);
  pane.title = '⠧ private';
  read();
  pane.title = 'private';
  read();
  pane.title = 'pr-7 private';
  read();
  f.provider.data.set(repo.repoPath, repo);
  assert.equal(read(), repo.repoPath);
  pane.title = 'private';
  pane.cwd = repo.repoPath;
  read();
  t.creationOptions.env.MINION_HQ_CODEX_PR = repo.repoPath;
  read();
  read();
  assert.deepEqual(f.by('state').filter(e => e.pane === key).map(e => [e.pr, e.via, e.activity]), [
    [null, 'no-match', 'busy'], [null, 'no-match', 'idle'], [null, 'missing-row', 'idle'],
    [7, 'title', 'idle'], [7, 'folder', 'idle'], [7, 'launch', 'idle'],
  ]);
  assert.doesNotMatch(JSON.stringify(f.events), /private|Pin PR/);
});

test('observed terminals have no invented launch source and a failed create has no terminal id', async () => {
  const f = fixture();
  f.listeners.open({ name: 'private', creationOptions: { env: { MINION_HQ_CODEX: 'private' } } });
  assert.equal(f.by('open')[0].source, undefined);
  f.window.createTerminal = () => { throw new Error('private'); };
  await f.openCodex(null);
  assert.equal(f.by('create').length, 0);
  assert.equal(f.by('create-failed')[0].id, null);
  assert.doesNotMatch(JSON.stringify(f.events), /private/);
});

test('Claude bindings and background attaches stay distinct from untagged commands', () => {
  const f = fixture();
  const binding = bindings.find(b => b.command === 'scmDiffStats.claude.new');
  const run = f.commands.get(binding.command);
  run(binding.args);
  run();
  f.claudeTerminal('/private', ['attach', 'private'], undefined, 'claude.background');
  assert.deepEqual(f.by('create').map(e => e.source), ['claude.new.binding', 'claude.new.command', 'claude.background']);
  assert.equal(f.by('show').length, 2);
  assert.doesNotMatch(JSON.stringify(f.events), /private/);
});

test('New Claude Session leaves the model to the shell and the Fable command names it', () => {
  const f = fixture();
  for (const command of ['scmDiffStats.claude.new', 'scmDiffStats.claude.newFable']) {
    f.commands.get(command)(bindings.find(b => b.command === command).args);
  }
  assert.deepEqual(f.window.terminals.slice(-2).map(t => [...t.creationOptions.shellArgs]),
    [['-ic', 'claude'], ['-ic', 'claude --model fable --effort xhigh']]);
  assert.deepEqual(f.by('create').map(e => e.source), ['claude.new.binding', 'claude.newFable.binding']);
});

test('a known Codex thread links to the same pane once and reveals no prompt or log path', async () => {
  const f = fixture();
  await f.openCodex(null);
  const t = f.window.terminals.at(-1);
  const key = t.creationOptions.env.MINION_HQ_CODEX;
  const file = '/private/rollout-private-' + thread + '.jsonl';
  f.provider.terminalList.panes.set('-L minion-codex\n=' + key, { title: 'private', pid: 9 });
  const view = { visible: true, webview: { postMessage() {} } };
  f.prompts.loaded([], new Map([[file, 9]]));
  f.prompts.view = view;
  await f.prompts.select(t);
  await f.prompts.select(t);
  assert.deepEqual(f.by('thread').map(e => [e.id, e.pane, e.thread]), [[f.by('create')[0].id, key, thread]]);
  assert.doesNotMatch(JSON.stringify(f.events), /private/);
});

test('automatic focus after close and a row click have separate sources and create no terminal', async () => {
  const f = fixture();
  const t = { name: 'private', show() {} };
  f.window.terminals.push(t);
  const list = f.provider.terminalList;
  list.order = [list.key(f.prev), list.key(t)];
  list.readAt = Date.now();
  f.listeners.close(f.prev);
  await f.provider.onMessage({ type: 'terminal', key: list.key(t) });
  assert.deepEqual(f.by('show').map(e => [e.source, e.id]), [['after-close', list.key(t)], ['row', list.key(t)]]);
  assert.equal(f.by('create').length, 0);
});

test('a closed output channel cannot prevent a launch or a switch', async () => {
  const f = fixture();
  f.provider.channel.appendLine = () => { throw new Error('disposed'); };
  await f.openCodex(null);
  const t = f.window.terminals.at(-1);
  assert.equal(t.preserve, false);
  f.listeners.active(t);
  assert.equal(f.provider.terminalList.active, t);
});
