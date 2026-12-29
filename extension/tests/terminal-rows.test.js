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
  for (const name of ['bash local', 'bash prd', 'dobby']) {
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

test('PR rows show one mark for each agent terminal, a Claude terminal replaces the Claude control, others come first under a terminals header, and clicks show a terminal', () => {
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
  assert.match(html, /data-act="x\|4"><span class="twist"><\/span><span class="name"><span class="mark mark-claude mark-idle" title="✳ pr-9 gone"><svg [^>]*aria-label="Claude">.*?<\/svg><\/span>pr-9 gone<\/span>/,
    'the mark replaces the glyph of the title');
  assert.match(html, /<div class="row hdr term-on" [^>]*data-act="t\|r\|\/w\/pr-7\|1">/);
  assert.match(html, /<span class="marks"><span class="mark mark-claude mark-idle term-on" data-term="2" title="✳ pr-7 idle"><svg [^>]*aria-label="Claude">.*?<\/svg><\/span><span class="term" data-term="3" title="codex &lt;b&gt;">›_<\/span><\/span>/);
  assert.match(html, /data-term="5" title="bash">›_<\/span><\/span><span class="acts"><span class="claude" data-claude="\/w\/pr-8"/, 'a shell without Claude keeps the control, under the mouse');
  assert.equal([...html.matchAll(/class="claude"/g)].length, 1, 'the row with a Claude terminal has no Claude control');
  assert.deepEqual(plain(posted.filter((m) => m.type === 'order').map((m) => m.keys)), [['1', '4', '2', '3', '5']],
    'the cycling order is the order of the rows');

  click({ target: { closest: (selector) => selector === '[data-term]' ? { dataset: { term: '3' } } : null } });
  click({ target: { closest: (selector) => selector === '.row' ? { dataset: { act: 'x|1' } } : null } });
  assert.deepEqual(plain(posted.filter((m) => m.type === 'terminal')), [{ type: 'terminal', key: '3' }, { type: 'terminal', key: '1' }]);

  receive({ data: { type: 'terminals', terminals: [{ key: '1', name: 'bash local', repoPath: null, active: true }] } });
  assert.match(root.innerHTML, /<div class="row  term-on" [^>]*data-act="x\|1">/);
  assert.doesNotMatch(root.innerHTML, /class="term/);

  f.vscode.window.terminals.push(f.terminal('✳ pr-7 review'), f.terminal('Codex', { MINION_HQ_CODEX: 'new-1' }));
  f.provider.terminalList.panes.set('-L minion-codex\n=new-1', { title: 'pr-7 fix' });
  receive({ data: { type: 'data', repos: [row('/w/pr-7', { serial: 7, status: 'wip' })],
    terminals: f.provider.terminals(), agents: { '/w/pr-7': [{ kind: 'codex', pid: 7, waiting: true }] } } });
  assert.match(root.innerHTML, /class="mark mark-claude mark-idle" data-term="[^"]*" title="✳ pr-7 review"><svg [^>]*aria-label="Claude">/);
  assert.match(root.innerHTML, /class="mark mark-codex mark-idle" data-term="[^"]*" title="◆ pr-7 fix"><svg [^>]*aria-label="Codex">/);
  assert.doesNotMatch(root.innerHTML, /data-codex=|class="agent"/, 'the Codex terminal stands for the scanned Codex session');

  receive({ data: { type: 'terminals', terminals: [
    { key: '1', name: '⏰ check <orders>', wait: '7 min', repoPath: null },
    { key: '2', name: '⏰ pr-7 review', wait: 'PR 1801', repoPath: '/w/pr-7', codex: true },
    { key: '3', name: '⏰ pr-7 other', repoPath: '/w/pr-7', claude: true },
    { key: '4', name: '⏰ pr-7 timed', wait: '3 min', repoPath: '/w/pr-7', claude: true },
  ] } });
  assert.match(root.innerHTML, /class="name">⏰ 7 min · check &lt;orders&gt;<\/span>/);
  const clock = '<svg [^>]*aria-label="Wait">.*?</svg>';
  assert.match(root.innerHTML, new RegExp('class="mark mark-codex mark-wait" data-term="2" title="⏰ PR 1801 · pr-7 review">' + clock
    + '<span class="wait"><span class="long">PR 1801</span><span class="short">1801</span>'));
  assert.match(root.innerHTML, new RegExp('class="mark mark-claude mark-wait" data-term="3" title="⏰ pr-7 other">' + clock + '</span>'));
  assert.match(root.innerHTML, new RegExp('data-term="4" title="⏰ 3 min · pr-7 timed">' + clock
    + '<span class="wait"><span class="long">3 min</span><span class="short">3m</span>'));
});

test('a terminal whose Claude session runs on Fable has a purple mark in its PR row and in its terminal row', () => {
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
  assert.match(html, /<span class="name"><span class="mark mark-fable mark-idle" title="✳ kylie-b7 · Fable"><svg [^>]*aria-label="Claude">.*?<\/svg><\/span>kylie-b7<\/span>/);
  assert.match(html, /<span class="mark mark-claude mark-idle" data-term="2" title="✳ pr-7 opus">/);
  assert.match(html, /<span class="mark mark-fable mark-work" data-term="3" title="◐ pr-7 fable · Fable">/, 'a spinner shows work');
  assert.equal([...html.matchAll(/mark-fable/g)].length, 2);
});

test('a session without a terminal in this window has a mark that opens it, and the pin of an unpinned row waits under the mouse', () => {
  const f = fixture();
  const root = { innerHTML: '' }, posted = [];
  let receive, click;
  const script = f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({ collapsed: {} }), setState() {}, postMessage: (m) => posted.push(m) }),
    document: { getElementById: () => root, addEventListener: (type, handler) => { if (type === 'click') click = handler; } },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  const row = (n) => ({ repoPath: '/w/pr-' + n, name: 'pr-' + n, branch: 'pr-' + n, totals: { add: 0, del: 0 }, staged: [], unstaged: [],
    untracked: [], commits: [], pr: { serial: n, status: 'wip' } });
  const cut = (n) => {
    const from = root.innerHTML.indexOf('data-act="t|r|/w/pr-' + n + '|1"'), to = root.innerHTML.indexOf('<div class="row', from);
    return root.innerHTML.slice(from, to < 0 ? undefined : to);
  };
  receive({ data: { type: 'data', repos: [row(7), row(8), row(9), row(10), row(11)], pins: { '/w/pr-9': 5 }, terminals: [
    { key: '1', name: '◐ pr-7 work', repoPath: '/w/pr-7', claude: true, pid: 71 },
    { key: '2', name: '✳ pr-8 attached', repoPath: '/w/pr-8', claude: true },
  ], agents: {
    '/w/pr-7': [{ kind: 'claude', pid: 71, name: 'pr-7 work' }, { kind: 'claude', pid: 72, name: 'pr-7 job', idle: true, fable: true }, { kind: 'codex', pid: 73, name: '' }],
    '/w/pr-8': [{ kind: 'claude', pid: 81, name: 'pr-8 attached' }],
    '/w/pr-11': [{ kind: 'claude', pid: 85, name: 'pr-11 sleeps', wait: '261 min' }],
    '/w/pr-10': [{ kind: 'codex', pid: 91, name: 'pr-10: fix', waiting: true }],
  } } });

  const pr7 = cut(7);
  assert.match(pr7, /<span class="marks"><span class="mark mark-claude mark-work" data-term="1" /, 'the terminal stands for the session of its process');
  assert.match(pr7, /<span class="mark mark-fable mark-idle" data-claude="\/w\/pr-7" title="Claude “pr-7 job” \(pid 72\) · Fable: no terminal in this window; a click opens it">/);
  assert.match(pr7, /<span class="mark mark-codex mark-work" data-codex="\/w\/pr-7" title="Codex \(pid 73\): no terminal/);
  assert.equal([...pr7.matchAll(/class="mark /g)].length, 3, 'one mark for each of the three sessions');
  assert.match(cut(11), /<span class="mark mark-claude mark-wait" data-claude="\/w\/pr-11"[^>]*><svg [^>]*aria-label="Wait">.*?<span class="long">261 min<\/span>/, 'a session whose shells sleep has a clock');
  assert.doesNotMatch(pr7, /class="(claude|codex)/, 'a row with an agent terminal has no start control');
  assert.match(pr7, /<span class="acts"><span class="pin" data-pin="\/w\/pr-7"/, 'the pin of an unpinned row shows under the mouse');

  assert.equal([...cut(8).matchAll(/class="mark /g)].length, 1, 'a terminal without a session process stands for one session of its kind');
  const pr9 = cut(9);
  assert.doesNotMatch(pr9, /class="marks"/, 'a PR without a session has no mark');
  assert.match(pr9, /<span class="acts"><span class="claude" data-claude="\/w\/pr-9"[^]*<span class="codex" [^>]*data-codex="\/w\/pr-9"[^]*<\/span><\/span><span class="pin pin-on" data-pin="\/w\/pr-9"/,
    'the start controls show under the mouse, and the pin of a pinned row always');
  const pr10 = cut(10);
  assert.match(pr10, /<span class="mark mark-codex mark-idle" data-codex="\/w\/pr-10"/);
  assert.match(pr10, /<span class="acts"><span class="claude" data-claude="\/w\/pr-10"/, 'the other kind keeps its start control');
  assert.doesNotMatch(pr10, /class="codex/, 'the mark of a kind replaces its start control');
  assert.match(f.getHtml('N'), /\.acts \{ display: none;[^}]*\}[^]*\.row:hover \.acts \{ display: inline-flex; \}/);

  click({ target: { closest: (selector) => selector === '[data-claude]' ? { dataset: { claude: '/w/pr-7' } } : null } });
  click({ target: { closest: (selector) => selector === '[data-codex]' ? { dataset: { codex: '/w/pr-10' } } : null } });
  assert.deepEqual(plain(posted.filter((m) => m.type === 'claude' || m.type === 'codex')),
    [{ type: 'claude', repoPath: '/w/pr-7' }, { type: 'codex', repoPath: '/w/pr-10' }]);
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
