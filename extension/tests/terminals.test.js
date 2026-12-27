const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');

// The terminal list with a stub window and commands. `modules` replaces Node
// modules of the extension, such as fs and child_process.
function fixture(modules = {}) {
  const shown = [], commands = new Map();
  const vscode = {
    window: { terminals: [], activeTerminal: undefined, createOutputChannel: () => ({ appendLine() {} }) },
    commands: { registerCommand: (id, handler) => { commands.set(id, handler); return { dispose() {} }; } },
  };
  const terminal = (name, extra = {}) => ({
    name, ...extra,
    show() { shown.push(this.name); vscode.window.activeTerminal = this; },
  });
  const api = vm.runInNewContext(source + '\n({ StatsViewProvider, TerminalList, terminalSessions, tmuxTerminals, tmuxAttachOf });', {
    module: { exports: {} }, Buffer, process, setTimeout, clearTimeout, setInterval, clearInterval,
    require: (name) => name === 'vscode' ? vscode : modules[name] || require(name),
  });
  const provider = new api.StatsViewProvider();
  const list = new api.TerminalList();
  provider.terminalList = list;
  list.commands(provider);
  return { list, provider, terminalSessions: api.terminalSessions, vscode, terminal, shown, commands,
    tmuxTerminals: api.tmuxTerminals, tmuxAttachOf: api.tmuxAttachOf };
}

const look = (f, t) => JSON.parse(JSON.stringify(f.list.look(t)));

test('a terminal has a stable key, and its process name as label when its name is empty, with the folder its process runs in', async (t) => {
  const f = fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-terminal-'));
  const child = spawn('sleep', ['30'], { cwd: dir });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const blank = f.terminal('', { processId: Promise.resolve(child.pid) });
  const named = f.terminal('◐ pr-7 working');
  f.vscode.window.terminals.push(blank, named);
  const key = f.list.track(blank);
  assert.notEqual(f.list.track(named), key);
  assert.equal(f.list.track(blank), key, 'a terminal keeps its key');
  assert.deepEqual(look(f, blank), { label: 'terminal', cwd: '' }, 'before the pid is known');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(look(f, blank), { label: 'sleep', cwd: fs.realpathSync(dir) });
  assert.deepEqual(look(f, named), { label: '◐ pr-7 working', cwd: '' });
});

test('a tmux client command line names its socket and target', () => {
  const f = fixture();
  const attach = (argv) => JSON.parse(JSON.stringify(f.tmuxAttachOf(argv)));
  assert.deepEqual(attach(['/usr/bin/tmux', '-L', 'claude', 'attach-session', '-t', '=claude-kylie-3']),
    { socket: ['-L', 'claude'], target: '=claude-kylie-3' });
  assert.deepEqual(attach(['tmux', '-S', '/tmp/tmux-1000/default', 'attach', '-t', '%0']),
    { socket: ['-S', '/tmp/tmux-1000/default'], target: '%0' });
  assert.equal(f.tmuxAttachOf(['/bin/bash', '--init-file', 'x']), null);
  assert.equal(f.tmuxAttachOf(['/usr/bin/tmux', '-L', 'claude', 'new-session']), null);
});

test('a terminal that shows a tmux pane has its title and folder, read with one tmux call per socket', async (t) => {
  // Terminals: VS Code restored kylie-3 with an empty name and pid 4040; the
  // agent scan found kylie-9 below its shell; pid 4041 attaches a pane of the
  // default socket; pid 4042 is a plain shell without a name.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-tmux-'));
  fs.writeFileSync(path.join(bin, 'tmux'), '', { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = PATH; fs.rmSync(bin, { recursive: true, force: true }); });
  const proc = {
    4040: { cmdline: ['/usr/bin/tmux', '-L', 'claude', 'attach-session', '-t', '=claude-kylie-3'], cwd: '/home/u/kylie', comm: 'tmux' },
    4041: { cmdline: ['/usr/bin/tmux', '-S', '/tmp/tmux-1000/default', 'attach-session', '-t', '%0'], cwd: '/home/u/kylie', comm: 'tmux' },
    4042: { cmdline: ['/bin/bash', '--init-file', 'x'], cwd: '/home/u/kylie', comm: 'bash' },
    4043: { cmdline: ['/bin/bash', '--init-file', 'x'], cwd: '/home/u/.local/state/claude-tmux/claude-kylie-9', comm: 'bash' },
  };
  const entry = (file, field) => { const m = /^\/proc\/(\d+)\/(\w+)$/.exec(file); return m && m[2] === field ? proc[m[1]] : null; };
  const stubFs = { ...fs,
    readFileSync: (file, ...rest) => entry(file, 'cmdline') ? entry(file, 'cmdline').cmdline.join('\0') + '\0'
      : entry(file, 'comm') ? entry(file, 'comm').comm + '\n' : fs.readFileSync(file, ...rest),
    readlinkSync: (file, ...rest) => entry(file, 'cwd') ? entry(file, 'cwd').cwd : fs.readlinkSync(file, ...rest) };
  const calls = [], pending = [];
  const output = {
    '-L claude': 'claude-kylie-3\t%3\t11\t/home/u/kylie-worktrees/pr-1316\t✳ pr-1316 leaveMgmt\n'
      + 'claude-kylie-9\t%9\t11\t/home/u/kylie\t◐ Image attachment\n',
    '-S /tmp/tmux-1000/default': 'claude\t%0\t11\t/home/u/ops\t✳ pr-1311 ci [landed]\ntest\t%1\t11\t/home/u\tminion-factory\n',
  };
  const execFile = (file, args, options, done) => {
    calls.push([path.basename(file), ...args.slice(2)].join(' ').replace(/ -F .*/, '') + ' ' + args.slice(0, 2).join(' '));
    pending.push(() => done(null, output[args.slice(0, 2).join(' ')]));
  };
  const f = fixture({ fs: stubFs, child_process: { ...require('node:child_process'), execFile } });
  const kylie3 = f.terminal('', { processId: Promise.resolve(4040) });
  const kylie9 = f.terminal('✳ Claude Code', { processId: Promise.resolve(4043) });
  const remote = f.terminal('tmux', { processId: Promise.resolve(4041) });
  const plain = f.terminal('', { processId: Promise.resolve(4042) });
  f.vscode.window.terminals.push(kylie3, kylie9, remote, plain);
  f.tmuxTerminals.set(kylie9, 'claude-kylie-9');
  f.vscode.window.terminals.forEach((terminal) => f.list.track(terminal));
  await new Promise((resolve) => setImmediate(resolve));
  let read = 0;
  f.list.readPanes(() => read++);
  assert.deepEqual(calls, ['tmux list-panes -a -L claude', 'tmux list-panes -a -S /tmp/tmux-1000/default']);
  f.list.readPanes(() => read++);
  assert.equal(calls.length, 2, 'a read that still runs skips the next one');
  pending.splice(0).forEach((reply) => reply());
  assert.equal(read, 2, 'the end of a read calls back the read and the one that it skipped');
  assert.deepEqual(f.vscode.window.terminals.map((terminal) => look(f, terminal)), [
    { label: '✳ pr-1316 leaveMgmt', cwd: '/home/u/kylie-worktrees/pr-1316' },
    { label: '◐ Image attachment', cwd: '/home/u/kylie' },
    { label: '✳ pr-1311 ci [landed]', cwd: '/home/u/ops' },
    { label: 'bash', cwd: '/home/u/kylie' },
  ]);
  f.list.withPanes(() => read++);
  assert.deepEqual([read, calls.length], [3, 2], 'a fresh read serves a cycling key at once, without a tmux call');
  f.list.readAt -= 2000;
  f.list.withPanes(() => read++);
  assert.deepEqual([read, calls.length], [3, 4], 'an old read: a new one first');
  pending.splice(0).forEach((reply) => reply());
  assert.equal(read, 4);
});

test('Ctrl+PageDown and Ctrl+PageUp in a terminal follow the order of the Minion HQ rows, then opening order, skip a hidden terminal and wrap around', () => {
  const f = fixture();
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => f.terminal(n));
  const install = f.terminal('install', { creationOptions: { hideFromUser: true } });
  f.vscode.window.terminals.push(a, install, b, c, d);
  f.list.order = [c, a, b].map((t) => f.list.track(t)).concat('terminal-gone');
  const next = f.commands.get('scmDiffStats.terminal.focusNext'), previous = f.commands.get('scmDiffStats.terminal.focusPrevious');
  next();
  assert.equal(f.vscode.window.activeTerminal, c, 'without an active terminal, the first row');
  next(); next(); next(); next();
  assert.deepEqual(f.shown, ['c', 'a', 'b', 'd', 'c']);
  previous();
  assert.equal(f.vscode.window.activeTerminal, d);
});

test('Ctrl+PageDown and Ctrl+PageUp skip a terminal that works or that the user waits for', () => {
  const f = fixture();
  const [a, b, c, d, e] = ['✳ pr-1 a', '◐ pr-2 b', '⏳ pr-3 c', '✳ pr-4 d', '⏰ pr-5 e'].map((n) => f.terminal(n));
  f.vscode.window.terminals.push(a, b, c, d, e);
  f.list.order = [a, b, c, d, e].map((t) => f.list.track(t));
  const next = f.commands.get('scmDiffStats.terminal.focusNext'), previous = f.commands.get('scmDiffStats.terminal.focusPrevious');
  next(); next(); next();
  assert.deepEqual(f.shown, ['✳ pr-1 a', '✳ pr-4 d', '✳ pr-1 a']);
  f.vscode.window.activeTerminal = c;
  previous();
  assert.equal(f.vscode.window.activeTerminal, a, 'from a busy terminal, the idle one above');
  d.name = '◑ pr-4 d';
  next();
  assert.equal(f.vscode.window.activeTerminal, a, 'without another idle terminal, the active one stays');
});

test('both cycling keys skip postponed shells, restored sessions and all terminals of a postponed PR', async () => {
  const f = fixture();
  const [a, shell, session, pr, b] = ['a', 'bash', '✳ Notes', '✳ pr-7', 'b'].map((name) => f.terminal(name));
  const other = f.terminal('Codex', { creationOptions: { env: { MINION_HQ_CODEX_PR: '/w/pr-7' } } });
  f.vscode.window.terminals.push(a, shell, session, pr, b, other);
  f.provider.store = { get: (key) => key === 'minionHq.postponedTerminals' ? ['session:s1'] : undefined };
  f.terminalSessions.set(session, { id: 's1', cwd: '/w' });
  const row = { repoPath: '/w/pr-7', pr: { serial: 7 }, postponed: true };
  f.provider.data.set(row.repoPath, row);
  await f.provider.postponeTerminal(f.list.key(shell), true);
  f.list.order = [a, pr, shell, session, b].map((t) => f.list.key(t)); // other has no row yet
  const next = f.commands.get('scmDiffStats.terminal.focusNext'), previous = f.commands.get('scmDiffStats.terminal.focusPrevious');
  f.vscode.window.activeTerminal = shell;
  next(); previous(); previous(); next();
  assert.deepEqual(f.shown, ['b', 'a', 'b', 'a'], 'keep the starting position, skip in both directions and wrap');
  b.name = '◐ busy';
  next();
  assert.equal(f.shown.length, 4, 'no other eligible terminal');
  await f.provider.postponeTerminal(f.list.key(shell), false);
  next();
  row.postponed = false;
  previous();
  assert.deepEqual(f.shown.slice(4), ['bash', '✳ pr-7'], 'resuming works before the view sends another order');
});

test('with only postponed rows, neither cycling key selects a terminal but a row click still does', async () => {
  const f = fixture();
  const shell = f.terminal('bash');
  f.vscode.window.terminals.push(shell);
  f.provider.store = { get: () => undefined };
  const key = f.list.track(shell);
  await f.provider.postponeTerminal(key, true);
  f.commands.get('scmDiffStats.terminal.focusNext')();
  f.commands.get('scmDiffStats.terminal.focusPrevious')();
  assert.deepEqual(f.shown, []);
  await f.provider.onMessage({ type: 'terminal', key });
  assert.deepEqual(f.shown, ['bash']);
});

test('Ctrl+PageDown before VS Code reports the last switch continues from the terminal that it showed', () => {
  const f = fixture();
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((n) => f.terminal(n));
  f.vscode.window.terminals.push(a, b, c, d);
  f.list.order = [a, b, c, d].map((t) => f.list.track(t));
  for (const t of [a, b, c, d]) t.show = function () { f.shown.push(this.name); }; // the report comes later
  f.vscode.window.activeTerminal = a;
  const next = f.commands.get('scmDiffStats.terminal.focusNext');
  next(); next();
  assert.deepEqual(f.shown, ['b', 'c'], 'each key moves one terminal on');
  f.vscode.window.activeTerminal = b; // the report of the first switch
  next();
  assert.deepEqual(f.shown, ['b', 'c', 'd'], 'a late report of an earlier switch does not count');
  f.vscode.window.activeTerminal = a; // a click on a terminal outside the keys' path
  f.list.switched.path = [b, c, d];
  next();
  assert.deepEqual(f.shown, ['b', 'c', 'd', 'b'], 'from the clicked terminal');
  f.list.switched.at -= 1000;
  next();
  assert.deepEqual(f.shown, ['b', 'c', 'd', 'b', 'b'], 'after a second, from the reported terminal');
});

test('when the active terminal closes, the terminal of the next row below shows, or of the nearest row above after the last row', () => {
  const f = fixture();
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map((n) => f.terminal(n));
  f.vscode.window.terminals.push(a, b, c, d, e);
  f.list.order = [c, a, b, d].map((t) => f.list.track(t));
  const close = (t) => { f.vscode.window.terminals.splice(f.vscode.window.terminals.indexOf(t), 1); f.list.closed(t, f.provider); };
  f.vscode.window.activeTerminal = a;
  close(a);
  assert.deepEqual(f.shown, ['b'], 'the row below, not the next tab in opening order');
  f.vscode.window.activeTerminal = d;
  close(d);
  assert.deepEqual(f.shown, ['b', 'b'], 'after the last row, the nearest row above');
  // VS Code reports its own choice e just before the close of the active b.
  f.list.activeChanged(b);
  f.vscode.window.activeTerminal = e;
  f.list.activeChanged(e);
  close(b);
  assert.deepEqual(f.shown, ['b', 'b', 'c']);
  close(e);
  assert.deepEqual(f.shown, ['b', 'b', 'c'], 'a terminal that closes while another is active changes nothing');
});

test('when the active terminal closes, the next idle row shows, and the next row when no row is idle', () => {
  const f = fixture();
  const [a, b, c, d] = ['✳ a', '◐ b', '⏳ c', '✳ d'].map((n) => f.terminal(n));
  f.vscode.window.terminals.push(a, b, c, d);
  f.list.order = [a, b, c, d].map((t) => f.list.track(t));
  const close = (t) => { f.vscode.window.terminals.splice(f.vscode.window.terminals.indexOf(t), 1); f.list.closed(t, f.provider); };
  f.vscode.window.activeTerminal = a;
  close(a);
  assert.deepEqual(f.shown, ['✳ d'], 'below the closed row, past a busy and a waiting row');
  close(d);
  assert.deepEqual(f.shown, ['✳ d', '⏳ c'], 'no idle row left: the nearest row above');
});

test('when the active terminal closes, no postponed terminal shows, also when only a busy row is left', async () => {
  const f = fixture();
  const [a, b, shell, pr] = ['✳ a', '✳ b', 'bash', '✳ pr-7'].map((n) => f.terminal(n));
  f.vscode.window.terminals.push(a, b, shell, pr);
  f.provider.store = { get: () => undefined };
  f.list.order = [a, b, shell, pr].map((t) => f.list.track(t));
  f.provider.data.set('/w/pr-7', { repoPath: '/w/pr-7', pr: { serial: 7 }, postponed: true });
  await f.provider.postponeTerminal(f.list.key(shell), true);
  const close = (t) => { f.vscode.window.terminals.splice(f.vscode.window.terminals.indexOf(t), 1); f.list.closed(t, f.provider); };
  a.name = '◐ a';
  f.vscode.window.activeTerminal = b;
  close(b);
  assert.deepEqual(f.shown, ['◐ a'], 'the busy row above, not the idle postponed rows below');
  close(a);
  assert.deepEqual(f.shown, ['◐ a'], 'only postponed terminals left: no choice of Minion HQ');
});

test('the manifest has no Terminals view, keeps the cycling keys, the new-session and continue keys and Shift+Enter, and hides the terminal tab list', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes;
  assert.deepEqual(manifest.views.diffStats.map((v) => v.id), ['scmDiffStats']);
  assert.deepEqual(manifest.keybindings.map((k) => [k.key, k.command, k.when]), [
    ['ctrl+pagedown', 'scmDiffStats.terminal.focusNext', 'terminalFocus && !terminalEditorFocus'],
    ['ctrl+pageup', 'scmDiffStats.terminal.focusPrevious', 'terminalFocus && !terminalEditorFocus'],
    ['ctrl+shift+n', 'scmDiffStats.claude.new', undefined],
    ['ctrl+shift+f', 'scmDiffStats.claude.newFable', undefined],
    ['ctrl+shift+c', 'scmDiffStats.codex.new', '!terminalTextSelectedInFocused'],
    ['ctrl+shift+j', 'scmDiffStats.claude.continueNext', undefined],
    ['shift+enter', 'workbench.action.terminal.sendSequence', 'terminalFocus'],
  ]);
  const shortcut = (key) => manifest.keybindings.find((binding) => binding.key === key);
  assert.equal(shortcut('ctrl+shift+c').mac, 'cmd+shift+c');
  assert.deepEqual(shortcut('shift+enter').args, { text: '\u001b\r' }, 'Shift+Enter sends the bytes of Alt+Enter');
  assert.equal(manifest.configurationDefaults['terminal.integrated.tabs.enabled'], false);
});
