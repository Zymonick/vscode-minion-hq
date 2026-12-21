const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

// The provider and its terminal list with a stub window, webview and interval
// timer.
function fixture() {
  const posted = [], shown = [], intervals = new Map();
  let nextTimer = 0;
  const terminal = (name, env) => ({ name, creationOptions: env ? { env } : {}, show() { shown.push(this.name); } });
  const vscode = {
    window: { terminals: [], activeTerminal: undefined, createOutputChannel: () => ({ appendLine() {} }) },
    commands: { executeCommand: async () => {} },
  };
  const api = vm.runInNewContext(source + '\n({ StatsViewProvider, TerminalList, terminalPr, tmuxTerminals, getHtml });', {
    module: { exports: {} }, Buffer, setTimeout, clearTimeout, process,
    setInterval: (fn, ms) => { intervals.set(++nextTimer, { fn, ms }); return nextTimer; },
    clearInterval: (id) => intervals.delete(id),
    require: (name) => name === 'vscode' ? vscode : require(name),
  });
  const provider = new api.StatsViewProvider();
  provider.terminalList = new api.TerminalList();
  const pr = (serial) => ({ repoPath: '/w/pr-' + serial, name: 'pr-' + serial, pr: { serial } });
  for (const r of [{ repoPath: '/w/kylie', name: 'kylie', pr: null }, pr(7), pr(70)]) provider.data.set(r.repoPath, r);
  let visibility;
  const view = { visible: false, webview: { postMessage: (m) => posted.push(plain(m)) },
    onDidChangeVisibility: (listener) => { visibility = listener; return { dispose() {} }; } };
  provider.view = view;
  const show = (visible) => { view.visible = visible; visibility(); };
  return { ...api, provider, vscode, terminal, view, show, posted, shown, intervals };
}

test('a terminal belongs to the PR row whose control opened it, whose number its label starts with, or in whose worktree it runs, and is known to run Claude; a hidden terminal has no row', () => {
  const f = fixture();
  const w = f.vscode.window;
  w.terminals.push(
    f.terminal('bash local'),
    f.terminal('✳ pr-7 ci [wip] three words'),
    f.terminal('◐ PR-70 working'),
    f.terminal('node', { MINION_HQ_CLAUDE_PR: '/w/pr-70' }),
    f.terminal('Claude pr-7'),
    f.terminal('✳ pr-9 a PR without a row'),
    f.terminal('notes about pr-7'),
    f.terminal('✳ pr-70 renamed', { MINION_HQ_CLAUDE_PR: '/w/pr-7' }),
    f.terminal('tmux'),
    { name: 'install', creationOptions: { hideFromUser: true }, show() {} });
  f.tmuxTerminals.set(w.terminals[8], 'claude-kylie-3');
  w.activeTerminal = w.terminals[2];
  assert.deepEqual(plain(f.provider.terminals()).map((t) => [t.name, t.repoPath, t.active, t.claude]), [
    ['bash local', null, false, false],
    ['✳ pr-7 ci [wip] three words', '/w/pr-7', false, true],
    ['◐ PR-70 working', '/w/pr-70', true, true],
    ['node', '/w/pr-70', false, true],
    ['Claude pr-7', '/w/pr-7', false, true],
    ['✳ pr-9 a PR without a row', null, false, true],
    ['notes about pr-7', null, false, false],
    ['✳ pr-70 renamed', '/w/pr-7', false, true],
    ['tmux', null, false, true],
  ]);
  const keys = f.provider.terminals().map((t) => t.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(plain(f.provider.terminals().map((t) => t.key)), plain(keys), 'a terminal keeps its key');

  const prs = [...f.provider.data.values()].filter((r) => r.pr);
  const bash = f.terminal('bash');
  assert.equal(f.terminalPr(bash, { label: 'bash', cwd: '/w/pr-70/docs' }, prs), '/w/pr-70');
  assert.equal(f.terminalPr(bash, { label: 'bash', cwd: '/w/pr-7' }, prs), '/w/pr-7');
  assert.equal(f.terminalPr(bash, { label: 'bash', cwd: '/w/kylie' }, prs), null, 'a row without a PR gets no terminal');
  for (const name of ['bash local', 'bash prd']) {
    assert.equal(f.terminalPr(f.terminal(name), { label: '✳ pr-7 ci [wip] three words', cwd: '/w/pr-7' }, prs), null,
      name + ' stays a terminal row, also in a worktree or with Claude in it');
  }

  f.provider.onMessage({ type: 'terminal', key: keys[1] });
  f.provider.onMessage({ type: 'terminal', key: 'gone' });
  assert.deepEqual(f.shown, ['✳ pr-7 ci [wip] three words']);
  f.provider.onMessage({ type: 'order', keys: [keys[2], 7, keys[0]] });
  assert.deepEqual([...f.provider.terminalList.order], [keys[2], keys[0]], 'the rows give the cycling order');
});

test('a visible view compares the terminals each second and posts only a change; a hidden one runs no timer', () => {
  const f = fixture();
  const a = f.terminal('◐ pr-7 working');
  f.vscode.window.terminals.push(a);
  f.provider.watchTerminals(f.view);
  assert.equal(f.intervals.size, 0, 'a hidden view must not poll');
  f.show(true);
  assert.deepEqual([...f.intervals.values()].map((i) => i.ms), [1000]);
  assert.equal(f.posted.length, 1);
  const tick = () => [...f.intervals.values()][0].fn();
  tick();
  assert.equal(f.posted.length, 1, 'unchanged terminals post nothing');
  a.name = '✳ pr-7 idle';
  tick();
  assert.deepEqual(f.posted.at(-1).terminals.map((t) => t.name), ['✳ pr-7 idle']);
  f.vscode.window.activeTerminal = a;
  f.provider.pushTerminals();
  assert.equal(f.posted.at(-1).terminals[0].active, true);
  f.show(false);
  assert.equal(f.intervals.size, 0, 'hiding the view stops its timer');
});

test('PR rows show their terminals, a Claude terminal replaces the Claude control, others come first under a terminals header, and clicks show a terminal', () => {
  const f = fixture();
  const root = { innerHTML: '' }, posted = [];
  let receive, click;
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({ collapsed: {} }), setState() {}, postMessage: (m) => posted.push(m) }),
    document: { getElementById: () => root, addEventListener: (type, handler) => { if (type === 'click') click = handler; } },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  const row = (repoPath, pr) => ({ repoPath, name: path.basename(repoPath), branch: path.basename(repoPath),
    totals: { add: 0, del: 0 }, staged: [], unstaged: [], untracked: [], commits: [], pr });
  receive({ data: { type: 'data', repos: [row('/w/kylie', null), row('/w/pr-7', { serial: 7, status: 'wip' }),
    row('/w/pr-8', { serial: 8, status: 'wip' })], terminals: [
    { key: '1', name: 'bash local', repoPath: null, active: false, claude: false },
    { key: '2', name: '✳ pr-7 idle', repoPath: '/w/pr-7', active: true, claude: true },
    { key: '3', name: 'codex <b>', repoPath: '/w/pr-7', active: false, claude: false },
    { key: '4', name: '✳ pr-9 gone', repoPath: '/w/pr-9', active: false, claude: true },
    { key: '5', name: 'bash', repoPath: '/w/pr-8', active: false, claude: false },
  ] } });
  const html = root.innerHTML;
  assert.match(html, /^<div class="row grp" [^>]*data-act="t\|p\|~terminals\|0">.*terminals \(2\)/);
  assert.ok(html.indexOf('bash local') < html.indexOf('>kylie<'), 'terminals without a PR row come first');
  assert.match(html, /data-act="x\|4"><span class="twist"><\/span><span class="name">✳ pr-9 gone/);
  assert.match(html, /<div class="row hdr term-on" [^>]*data-act="t\|r\|\/w\/pr-7\|1">/);
  assert.match(html, /<span class="term term-on" data-term="2" title="✳ pr-7 idle">✳<\/span><span class="term" data-term="3" title="codex &lt;b&gt;">›_<\/span>/);
  assert.match(html, /data-term="5" title="bash">›_<\/span><span class="claude" data-claude="\/w\/pr-8"/, 'a shell without Claude keeps the control');
  assert.equal([...html.matchAll(/class="claude"/g)].length, 1, 'the row with a Claude terminal has no Claude control');
  assert.deepEqual(plain(posted.filter((m) => m.type === 'order').map((m) => m.keys)), [['1', '4', '2', '3', '5']],
    'the cycling order is the order of the rows');

  click({ target: { closest: (selector) => selector === '.term' ? { dataset: { term: '3' } } : null } });
  click({ target: { closest: (selector) => selector === '.row' ? { dataset: { act: 'x|1' } } : null } });
  assert.deepEqual(plain(posted.filter((m) => m.type === 'terminal')), [{ type: 'terminal', key: '3' }, { type: 'terminal', key: '1' }]);

  receive({ data: { type: 'terminals', terminals: [{ key: '1', name: 'bash local', repoPath: null, active: true }] } });
  assert.match(root.innerHTML, /<div class="row  term-on" [^>]*data-act="x\|1">/);
  assert.doesNotMatch(root.innerHTML, /class="term/);

  f.vscode.window.terminals.push(f.terminal('✳ pr-7 review'), f.terminal('Codex', { MINION_HQ_CODEX: 'new-1' }));
  f.provider.terminalList.panes.set('-L minion-codex\n=new-1', { title: 'pr-7 fix' });
  receive({ data: { type: 'data', repos: [row('/w/pr-7', { serial: 7, status: 'wip' })],
    terminals: f.provider.terminals(), agents: { '/w/pr-7': [{ kind: 'codex', pid: 7, waiting: true }] } } });
  assert.match(root.innerHTML, /title="✳ pr-7 review">✳<\/span>/);
  assert.match(root.innerHTML, /title="◆ pr-7 fix">◆<\/span>/);
  assert.match(root.innerHTML, /class="agent" [^>]*>◆ codex<\/span>/);

  receive({ data: { type: 'terminals', terminals: [
    { key: '1', name: '⏰ check <orders>', wait: '7 min', repoPath: null },
    { key: '2', name: '⏰ pr-7 review', wait: 'PR 1801', repoPath: '/w/pr-7', codex: true },
    { key: '3', name: '⏰ pr-7 other', repoPath: '/w/pr-7', claude: true },
    { key: '4', name: '⏰ pr-7 timed', wait: '3 min', repoPath: '/w/pr-7', claude: true },
  ] } });
  assert.match(root.innerHTML, /class="name">⏰ 7 min · check &lt;orders&gt;<\/span>/);
  assert.match(root.innerHTML, /data-term="2" title="⏰ PR 1801 · pr-7 review">⏰<span class="wait"><span class="long">PR 1801<\/span><span class="short">1801<\/span>/);
  assert.match(root.innerHTML, /data-term="3" title="⏰ pr-7 other">⏰<\/span>/);
  assert.match(root.innerHTML, /data-term="4" title="⏰ 3 min · pr-7 timed">⏰<span class="wait"><span class="long">3 min<\/span><span class="short">3m<\/span>/);
});

test('a terminal whose Claude session runs on Fable carries the Fable mark in its PR row and in its terminal row', () => {
  const f = fixture();
  const root = { innerHTML: '' };
  let receive;
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({ collapsed: {} }), setState() {}, postMessage() {} }),
    document: { getElementById: () => root, addEventListener() {} },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  const pr7 = { repoPath: '/w/pr-7', name: 'pr-7', branch: 'pr-7', totals: { add: 0, del: 0 }, staged: [], unstaged: [],
    untracked: [], commits: [], pr: { serial: 7, status: 'wip' } };
  receive({ data: { type: 'data', repos: [pr7], terminals: [
    { key: '1', name: '✳ kylie-b7', repoPath: null, active: false, claude: true, fable: true },
    { key: '2', name: '✳ pr-7 opus', repoPath: '/w/pr-7', active: false, claude: true, fable: false },
    { key: '3', name: '◐ pr-7 fable', repoPath: '/w/pr-7', active: false, claude: true, fable: true },
  ] } });
  const html = root.innerHTML;
  const mark = '<svg class="fable" [^>]*aria-label="Fable"><title>Fable</title>';
  assert.match(html, new RegExp('<span class="name">✳ kylie-b7</span>' + mark));
  assert.match(html, /<span class="term" data-term="2" title="✳ pr-7 opus">✳<\/span>/);
  assert.match(html, new RegExp('<span class="term" data-term="3" title="◐ pr-7 fable · Fable">◐' + mark));
  assert.equal([...html.matchAll(/class="fable"/g)].length, 2);
});

test('a publish with unchanged rows leaves the rows in place, so a click during a refresh is not lost', () => {
  const f = fixture();
  let html = '', writes = 0, receive;
  const root = { get innerHTML() { return html; }, set innerHTML(value) { html = value; writes++; } };
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({ collapsed: {} }), setState() {}, postMessage() {} }),
    document: { getElementById: () => root, addEventListener() {} },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  const repos = [{ repoPath: '/w/kylie', name: 'kylie', branch: 'master', totals: { add: 0, del: 0 },
    staged: [], unstaged: [], untracked: [], commits: [], pr: null }];
  const terminals = [{ key: '1', name: 'bash local', repoPath: null, active: false, claude: false }];
  receive({ data: { type: 'data', repos, terminals } });
  receive({ data: { type: 'data', repos, terminals } });
  receive({ data: { type: 'terminals', terminals } });
  assert.equal(writes, 1);
  receive({ data: { type: 'terminals', terminals: [{ ...terminals[0], active: true }] } });
  assert.equal(writes, 2, 'a change replaces the rows');
  assert.match(html, /term-on/);
});
