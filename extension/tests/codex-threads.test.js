const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
const vscode = {
  window: { createOutputChannel: () => ({ appendLine() {} }) },
  workspace: { getConfiguration: () => ({ get: () => '' }) },
};
const api = vm.runInNewContext(source + '\n({ codexLogs, codexThreads, scanAgents });', {
  module: { exports: {} }, Buffer, setTimeout, clearTimeout, process,
  require: (name) => (name === 'vscode' ? vscode : require(name)),
});

const PR = '/home/azrael/kylie-worktrees/pr-1696';
const OTHER = '/home/azrael/kylie-worktrees/pr-16960';
const event = (type) => JSON.stringify({ timestamp: '2026-12-14T09:03:12Z', ordinal: 1, type: 'event_msg', payload: { type } }) + '\n';
// A tool output that quotes a turn event is a string in the log, so its quotes are escaped.
const quoted = JSON.stringify({ type: 'response_item', payload: { type: 'message', text: event('task_started') } }) + '\n';

function thread(dir, id, title) {
  const file = path.join(dir, `rollout-2026-12-14T09-23-23-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  if (title) fs.writeFileSync(path.join(dir, 'titles', id), title + '\n');
  return file;
}

test('a loaded Codex thread of a PR marks the PR while its turn runs, then waits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-threads-'));
  fs.mkdirSync(path.join(dir, 'titles'));
  const own = thread(dir, '01a273a6-3b62-7cd1-80ca-c42af9d0d19f', 'pr-1696: codex session continuity');
  const sub = thread(dir, '01a273c0-40ad-7783-aba8-4bf8430ac4ef', null);
  const other = thread(dir, '01a24058-c3a9-71f1-b983-f4a565a817bd', '#8661 - formula repairs recheck');
  // The app server holds the logs open; the test process stands in for it.
  const fds = [own, sub, other].map((f) => fs.openSync(f, 'r'));
  try {
    const logs = api.codexLogs([{ pid: process.pid, kind: 'codex' }, { pid: 1, kind: 'claude' }]);
    assert.deepEqual([...logs.keys()].sort(), [own, sub, other].sort());
    const scan = () => plain(api.codexThreads(logs, [PR, OTHER], path.join(dir, 'titles')));
    const mark = (waiting) => ({ [PR]: [{ pid: process.pid, kind: 'codex', name: 'pr-1696: codex session continuity', waiting }] });

    assert.deepEqual(scan(), mark(true), 'a thread without a turn waits');
    fs.appendFileSync(own, event('task_started') + quoted);
    assert.deepEqual(scan(), mark(false));
    fs.appendFileSync(own, event('task_complete') + quoted);
    assert.deepEqual(scan(), mark(true), 'a quoted event in a tool output is no turn event');
    fs.appendFileSync(own, event('task_started').slice(0, 60));
    assert.deepEqual(scan(), mark(true), 'a partial line waits for the next scan');
    fs.appendFileSync(own, event('task_started').slice(60));
    assert.deepEqual(scan(), mark(false));
    fs.appendFileSync(own, event('turn_aborted'));
    assert.deepEqual(scan(), mark(true));

    fs.writeFileSync(path.join(dir, 'titles', '01a273a6-3b62-7cd1-80ca-c42af9d0d19f'), 'pr-16960: other');
    assert.deepEqual(Object.keys(scan()), [OTHER], 'pr-1696 is no prefix of pr-16960');
    assert.deepEqual(plain(api.codexThreads(logs, [PR], path.join(dir, 'titles'))), {}, 'a PR without a row has no mark');
  } finally {
    fds.forEach((fd) => fs.closeSync(fd));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an app server without a loaded thread is no agent at work', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-threads-'));
  const fd = fs.openSync(thread(dir, '01a2a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b', null), 'r');
  try {
    const helper = { pid: 999990001, ppid: 1, kind: 'codex', cwd: PR, server: true };
    const tui = { pid: 999990002, ppid: 1, kind: 'codex', cwd: OTHER + '/env', server: false };
    assert.deepEqual(plain(api.scanAgents([PR, OTHER], [helper, tui])),
      { [OTHER]: [{ pid: 999990002, kind: 'codex', name: '' }] });
    // The test process holds a thread log open, as a working app server does.
    const working = { pid: process.pid, ppid: 1, kind: 'codex', cwd: PR, server: true };
    assert.deepEqual(plain(api.scanAgents([PR], [working])), { [PR]: [{ pid: process.pid, kind: 'codex', name: '' }] });
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('each Claude session marks the PR that its name begins with, also in the background', () => {
  const KYLIE = '/home/azrael/kylie';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-'));
  const sessions = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const record = (pid, name, status = 'busy') => fs.writeFileSync(path.join(sessions, pid + '.json'),
    JSON.stringify({ pid, sessionId: 'session-' + pid, cwd: KYLIE, procStart: '7', name, status }));
  const claude = (pid, ppid, start = '7') => ({ pid, ppid, kind: 'claude', cwd: KYLIE, start, server: false });
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    record(999990011, 'pr-1696 goodsin [wip] page layout');
    record(999990012, 'pr-16960 tools [wip] other', 'idle');
    // The last reply of the background session came from a Fable model.
    const project = path.join(home, '.claude', 'projects', KYLIE.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'session-999990012.jsonl'),
      JSON.stringify({ type: 'assistant', message: { model: 'claude-fable-5-2' } }) + '\n');
    record(999990013, 'pr-1795 goodsin [landed] gone');
    record(999990014, 'Blinking session icons');
    record(999990017, 'pr-1696 an earlier process with this pid');
    const scan = api.scanAgents([KYLIE, PR, OTHER], [
      claude(999990010, 1), // the daemon of background sessions has no record
      claude(999990015, 999990010), // nor its pty host
      claude(999990012, 999990015), // the background session itself
      claude(999990016, 1), // nor the `claude attach` client of that session
      claude(999990011, 1),
      claude(999990013, 1),
      claude(999990014, 1),
      claude(999990017, 1, '8'),
    ]);
    assert.deepEqual(plain(scan), {
      [PR]: [{ pid: 999990011, kind: 'claude', name: 'pr-1696 goodsin [wip] page layout' }],
      [OTHER]: [{ pid: 999990012, kind: 'claude', name: 'pr-16960 tools [wip] other', idle: true, fable: true }],
      [KYLIE]: [{ pid: 999990014, kind: 'claude', name: 'Blinking session icons' }],
    }, 'a PR without a row shows its session nowhere; a session tells when it waits for a prompt and when it runs on Fable');
  } finally {
    process.env.HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a Codex terminal marks the PR that its pane title names', () => {
  const KYLIE = '/home/azrael/kylie';
  const tui = (pid) => ({ pid, ppid: 1, kind: 'codex', cwd: KYLIE, server: false });
  const panes = new Map([
    ['-L minion-codex\n%1', { pid: 999990021, title: '⠋ pr-1696 tools [wip] fix | kylie' }],
    ['-L minion-codex\n=new-1', { pid: 999990021, title: '⠋ pr-1696 tools [wip] fix | kylie' }],
    ['-L minion-codex\n%2', { pid: 999990022, title: 'Check PR-1696 landing | kylie' }],
  ]);
  assert.deepEqual(plain(api.scanAgents([KYLIE, PR], [tui(999990021), tui(999990022)], new Map(), panes)), {
    [PR]: [{ pid: 999990021, kind: 'codex', name: 'pr-1696 tools [wip] fix | kylie' }],
    [KYLIE]: [{ pid: 999990022, kind: 'codex', name: 'Check PR-1696 landing | kylie' }],
  });
});
