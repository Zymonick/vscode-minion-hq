const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
const vscode = {
  window: { createOutputChannel: () => ({ appendLine() {} }) },
  workspace: { getConfiguration: () => ({ get: () => '' }) },
};
const api = vm.runInNewContext(source + '\n({ queueSummary, postlandRun, codexRuns, getHtml });', {
  module: { exports: {} }, Buffer, setTimeout, clearTimeout, process,
  require: (name) => (name === 'vscode' ? vscode : require(name)),
});
const seconds = (...parts) => new Date(...parts).getTime() / 1000;
const now = seconds(2026, 11, 10, 11, 40);

// postland.json of `ci postland` with two fix jobs, a sweep and the findings of earlier fix PRs.
const state = {
  jobs: [{ kind: 'fix', needs_approval: true }, { kind: 'fix', needs_approval: false }, { kind: 'sweep' }],
  findings: [{ state: 'open', fix_pr: 1650 }, { state: 'open', fix_pr: 1650 }, { state: 'landed', fix_pr: 1601 },
    { state: 'rejected', fix_pr: 1602 }],
  budgets: { codex: { used: 0.9, checked: seconds(2026, 11, 9, 13, 32), line: 0.85 },
    claude: { used: 0.83, checked: seconds(2026, 11, 8, 12, 42), line: 0.14 } },
  wakes: { codex: seconds(2026, 11, 10, 14, 36), claude: seconds(2026, 11, 14, 14, 0) },
  finish: { queue: [471], skipped: { 'wait for Simon': 1, 'in a running session': 0 } },
  finish_wake_at: seconds(2026, 11, 14, 14, 0),
};
const journal = ['finish: 1 PR(s) queued (pr-471); 1 wait for Simon', 'post-land review: 3 job(s) queued',
  'automatic todos: 3', '  Remove the Aufgaben of the logs: due', '  Refactor the page access rule: waits for pr-1565',
  '  Remove the skill jahresgespraeche: due', 'post-land job 412: fix 2 findings of pr-1488 (attempt 1)',
  'post-land fix 1/3: Codex runs'];

test('the queue names each topic, its numbers and the work in progress', () => {
  const run = api.postlandRun(journal);
  assert.deepEqual(plain(run), { step: 'post-land job 412: fix 2 findings of pr-1488 (attempt 1)',
    todos: { due: 2, 'waits for pr-1565': 1 } });
  const service = { running: true, start: seconds(2026, 11, 10, 11, 30), exit: seconds(2026, 11, 10, 11, 15) };
  const verify = { status: 'green', finished: '2026-12-10 11:28:01', master_sha: '132fd2bc399ca84b' };
  const q = api.queueSummary({ state, verify, service, run, codex: ['postland', 'review 1641'], testing: [1641] }, now);
  assert.equal(q.head, 'Codex 2 running · 2 fixes queued · 1 fix PR open');
  assert.deepEqual(plain(q.items), [
    { label: 'Codex', busy: true, lines: ['running: post-land job 412: fix 2 findings of pr-1488 (attempt 1); review 1641',
      '90 % of the week used on Wed 13:32, 85 % allowed · next job 14:36'] },
    { label: 'Claude', lines: ['83 % of the week used on Tue 12:42, 14 % allowed · next job Mon 14:00'] },
    { label: 'Run', busy: true, lines: ['since 11:30'] },
    { label: 'Fixes', lines: ['2 queued, 1 need approval · 1 fix PR open', 'done: 1 landed, 1 rejected'] },
    { label: 'Sweep', lines: ['1 queued'] },
    { label: 'Finish', finish: [471], lines: ['1 wait for Simon', 'next Mon 14:00'] },
    { label: 'Todos', lines: ['2 due, 1 waits for pr-1565'] },
    { label: 'Master', busy: false, lines: ['green · 11:28 · 132fd2b'] },
    { label: 'Tests', busy: true, lines: ['pr-1641'] },
  ]);

  // Between runs: no Codex run, the last and next run, a Claude step of a run in progress named under Run.
  const idle = api.queueSummary({ state: null, verify: null, service: { ...service, running: false, exit: seconds(2026, 11, 10, 11, 31) },
    run, codex: [], testing: [] }, now);
  assert.equal(idle.head, 'Codex idle');
  assert.deepEqual(plain(idle.items.map((i) => [i.label, i.lines])),
    [['Codex', ['idle']], ['Run', ['last 11:31 · next 11:46']], ['Todos', ['2 due, 1 waits for pr-1565']]]);
  const finishing = api.queueSummary({ state, verify: null, service, run: api.postlandRun(['finish job: pr-471 in Claude session 9be6']),
    codex: [], testing: [] }, now);
  assert.deepEqual(plain(finishing.items.find((i) => i.label === 'Run').lines), ['since 11:30: finish job: pr-471 in Claude session 9be6']);
  assert.deepEqual(plain(finishing.items.find((i) => i.label === 'Finish').finish), []);
});

test('the finish queue excludes the job taken in this run and allows a later retry', () => {
  const waiting = (entry, service) => plain(api.queueSummary({
    state: { finish: { queue: [1811, 1812] }, finished: { 1811: entry } }, service, codex: [], testing: [],
  }, now).items.find((i) => i.label === 'Finish').finish);
  const started = { at: now - 100, session: 'a' };
  assert.deepEqual(waiting(started, null), [1812], 'the job starts before the journal is available');
  const done = { ...started, snapshot: ['sha', ['status_wip'], 40] };
  assert.deepEqual(waiting(done, { start: now - 110, running: false }), [1812]);
  assert.deepEqual(waiting(done, { start: now - 10, running: true }), [1811, 1812]);
});

test('a Codex run takes the name of the scripts/ci command that started it; the Codex app server is no run', async (t) => {
  const ci = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '/home/x/kylie/scripts/ci', 'review', '1641']);
  t.after(() => ci.kill());
  await new Promise((resolve) => ci.once('spawn', resolve));
  const procs = [
    { pid: 900001, ppid: ci.pid, kind: 'codex', cwd: '/w/kylie', server: false },
    { pid: 900002, ppid: 900001, kind: 'codex', cwd: '/w/kylie', server: false },
    { pid: 900003, ppid: 1, kind: 'codex', cwd: '/w/kylie', server: true },
    { pid: 900004, ppid: 999999999, kind: 'codex', cwd: '/w/pr-7', server: false },
    { pid: 900005, ppid: ci.pid, kind: 'claude', cwd: '/w/kylie', server: false },
  ];
  assert.deepEqual(plain(api.codexRuns(procs)), ['review 1641', 'pr-7']);
});

function view() {
  const root = { innerHTML: '' };
  let receive, click;
  vm.runInNewContext(api.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ getState: () => ({ collapsed: {} }), setState() {}, postMessage() {} }),
    document: { getElementById: () => root, addEventListener: (type, handler) => { if (type === 'click') click = handler; } },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  return { root, receive, click };
}

test('the Queue section follows the rows and collapses to its summary', () => {
  const { root, receive, click } = view();
  const repos = [{ repoPath: '/w/kylie', name: 'kylie', branch: 'master', totals: { add: 0, del: 0 },
    staged: [], unstaged: [], untracked: [], commits: [], pr: null, group: '' }];
  receive({ data: { type: 'data', repos, terminals: [] } });
  assert.ok(!root.innerHTML.includes('class="queue"'), 'no section before the first reading');
  const queue = { head: 'Codex idle · 2 fixes queued', items: [{ label: 'Codex', busy: false, lines: ['idle', '90 % <used>'] },
    { label: 'Tests', busy: true, lines: ['pr-1641'] }] };
  receive({ data: { type: 'queue', queue } });
  assert.match(root.innerHTML, /<div class="queue"><div class="row grp" style="--depth:0" data-act="t\|q\|queue\|0"><span class="twist">▾<\/span><span class="name">queue<\/span><span class="spacer"><\/span><\/div><div class="ql"><b>Codex<\/b><div>idle<br>90 % &lt;used&gt;<\/div><\/div><div class="ql ql-busy"><b>Tests<\/b><div>pr-1641<\/div><\/div><\/div>$/);
  click({ target: { closest: (s) => (s === '.row' ? { dataset: { act: 't|q|queue|0' } } : null) } });
  assert.match(root.innerHTML, /<div class="queue"><div class="row grp" [^>]*><span class="twist">▸<\/span><span class="name">queue<\/span><span class="dim">Codex idle · 2 fixes queued<\/span><span class="spacer"><\/span><\/div><\/div>$/);
  receive({ data: { type: 'data', repos, terminals: [] } });
  assert.match(root.innerHTML, /Codex idle · 2 fixes queued/, 'a row update keeps the section');
});

test('only waiting WIP rows show queue, with live updates and the full CI tooltip', () => {
  const { root, receive } = view();
  const repoPath = '/home/azrael/kylie-worktrees/pr-471';
  const pr = { serial: 471, status: 'wip', statusLabel: 'wip', reason: 'Agent: finish work', customLabel: 'A & B' };
  const repo = { repoPath, name: 'pr-471', pr, ci: { checkLabel: 'Checks outdated', reviewLabel: 'Review missing' },
    totals: { add: 0, del: 0 }, staged: [], unstaged: [], untracked: [], commits: [] };
  const rows = (agents = [], status = 'wip') => receive({ data: { type: 'data', agents: { [repoPath]: agents },
    repos: [{ ...repo, pr: { ...pr, status, statusLabel: status.replaceAll('-', ' ') } }] } });
  const update = (state) => receive({ data: { type: 'queue',
    queue: api.queueSummary({ state, codex: [], testing: [] }, now) } });
  rows();
  assert.match(root.innerHTML, /\[wip\]/, 'no queue report yet');
  update(state);
  assert.match(root.innerHTML, /\[A &amp; B\]<\/span><span class="prst prst-queue" title="Waiting.*Agent: finish work.*Checks outdated.*Review missing">\[queue\]/s);
  assert.match(root.innerHTML, /1 PR queued: pr-471 · 1 wait for Simon · next Mon 14:00/);
  assert.doesNotMatch(root.innerHTML, /\[wip\]/);
  rows([{ kind: 'claude', pid: 72 }]);
  assert.match(root.innerHTML, /\[wip\]/);
  assert.match(root.innerHTML, /0 PRs queued · 1 wait for Simon/);
  rows([{ kind: 'codex', pid: 73, waiting: true }]);
  assert.match(root.innerHTML, /\[queue\]/, 'an idle thread does no work');
  receive({ data: { type: 'terminals', terminals: [{ repoPath, codex: true, name: '◐ pr-471', key: 'term' }] } });
  assert.match(root.innerHTML, /\[wip\]/, 'the terminal can report work before the agent scan');
  for (const status of ['testing', 'blocked', 'checks-failed', 'ready-to-land', 'landed', 'deployed', 'status-unavailable']) {
    rows([], status);
    assert.match(root.innerHTML, new RegExp('prst-' + status + '"'));
    assert.doesNotMatch(root.innerHTML, /\[queue\]/);
  }
  rows();
  for (const changed of [{ finish: { queue: [470] } }, { finish: {} }, null]) {
    update(changed);
    assert.match(root.innerHTML, /\[wip\]/, 'leaving the queue restores the CI label');
  }
});
