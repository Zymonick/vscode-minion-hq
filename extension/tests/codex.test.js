const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const id = '00000000-1111-2222-3333-444444444444';
const repo = { pr: { serial: 7 }, repoPath: '/home/azrael/kylie-worktrees/pr-7' };

function fixture(result, panes = () => '', sessions = '') {
  const calls = [], errors = [], terminals = [];
  const window = {
    createOutputChannel: () => ({ appendLine() {} }),
    terminals, showErrorMessage: text => errors.push(text), showInformationMessage() {},
    createTerminal: creationOptions => {
      const t = { name: creationOptions.name, creationOptions, shown: [], show: bg => t.shown.push(bg) };
      terminals.push(t);
      window.activeTerminal = t;
      return t;
    }
  };
  const cp = { execFile: (file, args, opts, done) => {
    calls.push([file, ...args]);
    if (args.includes('list-clients')) return done(null, sessions ||
      'S\tpr-7\t10\t0\t17\nS\tpr-8\t11\t1\t18\nC\tpr-8\t' + process.pid + '\t/dev/pts/1\nS\tunrelated\t12\t0\t19\n');
    if (args.includes('list-panes')) return done(null, panes());
    done(null, JSON.stringify(result), '');
  }};
  const api = vm.runInNewContext(source + '\nagentExecutable = x => x; ({ TerminalList, StatsViewProvider, openCodex, restoreCodex, toggleCodexWait, deliverCodexWaits });', {
    module: { exports: {} }, process, Buffer,
    require: name => name === 'vscode' ? { window } : name === 'child_process' ? cp : require(name),
  });
  return { ...api, window, calls, errors, terminals };
}

test('two clicks and a later focus resume one thread without a new prompt', async () => {
  const f = fixture({ thread: id });
  await Promise.all([f.openCodex(repo), f.openCodex(repo)]);
  await f.openCodex(repo);
  assert.equal(f.calls.length, 1);
  assert.equal(f.terminals.length, 1);
  const { creationOptions: options, shown } = f.terminals[0];
  assert.deepEqual([...options.shellArgs.slice(-3)], ['codex', 'resume', id]);
  assert.equal(options.env.MINION_HQ_CODEX_PR, repo.repoPath);
  assert.equal(shown.length, 2);
});

test('new thread receives the worktree and handoff, conflicting ownership refuses a launch', async () => {
  const f = fixture({ thread: null });
  await f.openCodex(repo);
  const prompt = f.terminals[0].creationOptions.shellArgs.at(-1);
  assert.match(prompt, /kylie-worktrees\/pr-7.*PR_7\/handoff.md/);
  for (const result of [{error: 'Busy'}, {thread: '--last'}]) {
    const bad = fixture(result);
    await bad.openCodex(repo);
    assert.equal(bad.terminals.length, 0);
    assert.equal(bad.errors.length, 1);
  }
});

test('Continue Next PR reattaches a detached Codex pane that predates its PR', async () => {
  const f = fixture({ thread: id }, undefined,
    'S\tnew-0000000000000001\t10\t0\t13\t0\tpr-70 other\n' +
    'S\tnew-0000000000000002\t11\t0\t14\t0\t⠸ pr-7 tools [ready to land] | kylie\n');
  const provider = new f.StatsViewProvider();
  provider.repos = [repo.repoPath];
  provider.data.set(repo.repoPath, { ...repo, pr: { serial: 7, status: 'ready-to-land', lastAgent: { kind: 'codex' } } });
  await provider.continueNextPr();
  assert.equal(f.terminals.length, 1);
  const options = f.terminals[0].creationOptions;
  assert.equal(options.env.MINION_HQ_CODEX, 'new-0000000000000002');
  assert.deepEqual([...options.shellArgs.slice(-3)], ['attach-session', '-t', '=new-0000000000000002']);
});

test('a missing or conflicting Codex owner never starts a new task through Continue Next PR', async () => {
  for (const result of [{ thread: null }, { error: 'Another session owns this PR' }]) {
    const f = fixture(result);
    const provider = new f.StatsViewProvider();
    provider.repos = [repo.repoPath];
    provider.data.set(repo.repoPath, { ...repo, pr: { serial: 7, status: 'ready-to-land', lastAgent: { kind: 'codex' } } });
    await provider.continueNextPr();
    assert.equal(f.terminals.length, 0);
    assert.equal(f.errors.length, 1);
  }
});

test('restore attaches only detached Codex panes and keeps focus', async () => {
  const f = fixture({});
  await f.restoreCodex();
  await f.restoreCodex();
  assert.equal(f.terminals.length, 1);
  assert.deepEqual([...f.terminals[0].creationOptions.shellArgs.slice(-3)], ['attach-session', '-t', '=pr-7']);
  assert.deepEqual(f.terminals[0].shown, [true]);
});

test('restore attaches a Codex client left on a disconnected server without starting another thread', async () => {
  const f = fixture({});
  await f.restoreCodex(new Set([process.pid]));
  await f.restoreCodex(new Set([process.pid]));
  assert.deepEqual(f.terminals.map(t => [...t.creationOptions.shellArgs.slice(-3)]),
    [['attach-session', '-t', '=pr-7'], ['attach-session', '-t', '=pr-8']]);
  assert.deepEqual(f.terminals.map(t => t.shown), [[true], [true]]);
});

test('a deployment of the selected PR releases its thread once, unless cancelled', async () => {
  for (const cancel of [true, false]) {
    const f = fixture({ thread: id });
    await f.openCodex(repo);
    await f.toggleCodexWait();
    if (cancel) await f.toggleCodexWait();
    const queued = () => f.calls.filter(c => c[1] === 'queue');
    f.deliverCodexWaits([{pr:{serial:7,status:'landed'}},{pr:{serial:8,status:'deployed'}}]);
    assert.equal(queued().length, 0);
    for (let i = 0; i < 2; i++) f.deliverCodexWaits([{pr:{serial:7,status:'deployed'}}]);
    assert.equal(queued().length, cancel ? 0 : 1);
    if (!cancel) assert.deepEqual(queued()[0].slice(2, 5), ['--thread', id, '--resume']);
  }
});


test('finish offers idle agent work only, then checks again after selection', async () => {
  const f = fixture({ thread: id });
  const provider = new f.StatsViewProvider();
  const ready = { ...repo, ci: {agentNext:true}, pr: {serial:7, status:'wip'} };
  provider.data.set(repo.repoPath, ready);
  provider.data.set('waiting', { ...repo, ci: {agentNext:false} });
  provider.data.set('later', { ...ready, postponed:true });
  f.window.showQuickPick = items => {
    assert.equal(items.length, 1);
    provider.data.delete(repo.repoPath);
    return items[0];
  };
  await provider.finishCodex();
  assert.equal(f.terminals.length, 0);
  provider.data.set(repo.repoPath, ready);
  f.window.showQuickPick = items => items[0];
  await provider.finishCodex();
  assert.match(f.terminals[0].creationOptions.shellArgs.at(-1), /Finish this PR unattended/);
});

test('each new Codex session focuses a fresh Kylie terminal without a PR or prompt', async () => {
  const f = fixture({});
  await f.openCodex(null);
  await f.openCodex(null);
  assert.equal(f.terminals.length, 2);
  const [first, second] = f.terminals;
  assert.notEqual(first.creationOptions.env.MINION_HQ_CODEX, second.creationOptions.env.MINION_HQ_CODEX);
  for (const { creationOptions: opts, shown } of f.terminals) {
    assert.equal(opts.cwd, '/home/azrael/kylie');
    assert.deepEqual([...opts.shellArgs.slice(-3)], ['codex', '-C', opts.cwd]);
    assert.equal(opts.env.MINION_HQ_CODEX_PR, undefined);
    assert.deepEqual(shown, [false]);
  }
  assert.equal(f.calls.length, 0);
});

test('new and restored Codex terminals follow their own titles and activity on one socket', async () => {
  let panes;
  const f = fixture({}, () => panes);
  await f.openCodex(null);
  await f.openCodex(null);
  await f.restoreCodex();
  const [first, second] = f.terminals.map(t => t.creationOptions.env.MINION_HQ_CODEX);
  const provider = new f.StatsViewProvider();
  provider.data.set(repo.repoPath, repo);
  const list = new f.TerminalList();
  provider.terminalList = list;
  const names = () => Array.from(provider.terminals(), t => t.name);
  assert.deepEqual(names(), ['Codex kylie', 'Codex kylie', 'Codex pr-7']);
  panes = [
    'pr-7\t%0\t11\t/home/azrael/kylie\t✳ pr-7 review',
    second + '\t%4\t11\t/home/azrael/kylie\tFix titles | kylie',
    first + '\t%3\t11\t/home/azrael/kylie\t⠹ Add two slides | kylie',
  ].join('\n');
  await new Promise(done => list.readPanes(done));
  assert.deepEqual(f.calls.map(c => c.slice(0, 4)), [
    ['tmux', '-L', 'minion-codex', 'list-panes'],
    ['tmux', '-L', 'minion-codex', 'list-panes'],
  ]);
  assert.deepEqual(names(), ['⠹ Add two slides', '◆ Fix titles', '◆ pr-7 review'], 'a title ends without the name of its folder');
  assert.equal(provider.terminals()[2].repoPath, repo.repoPath);
  assert.ok(provider.terminals().every(t => t.codex && !t.claude));
  assert.equal(list.idle(f.terminals[0]), false);
  panes = panes.replace('⠹ ', '').replace('Fix titles', '◆ Fix titles');
  await new Promise(done => list.readPanes(done));
  assert.deepEqual(names(), ['◆ Add two slides', '◆ Fix titles', '◆ pr-7 review']);
  assert.equal(list.idle(f.terminals[0]), true);
});

test('separate project sessions retain their launch folder and normal permissions', async () => {
  const f = fixture({});
  for (const cwd of ['/home/azrael/business-operations', '/home/azrael/vscode-minion-hq']) {
    await f.openCodex(null, cwd);
    const opts = f.terminals.at(-1).creationOptions;
    assert.equal(opts.cwd, cwd);
    assert.deepEqual([...opts.shellArgs.slice(-3)], ['codex', '-C', cwd]);
    assert.equal(opts.env.MINION_HQ_CODEX_PR, undefined);
  }
  assert.equal(f.calls.length, 0);
});
