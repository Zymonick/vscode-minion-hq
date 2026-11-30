const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
const id = (n) => '11111111-1111-7111-8111-' + String(n).padStart(12, '0');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minion-codex-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'kylie');
  const repo = path.join(root, 'kylie-worktrees', 'pr-7');
  const state = path.join(root, 'kylie-worktrees', '.ci');
  const titles = path.join(state, 'session-titles');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  for (const dir of [repo, workspace, titles, home, bin]) fs.mkdirSync(dir, { recursive: true });
  const codex = path.join(bin, 'codex');
  fs.writeFileSync(codex, '#!/bin/sh\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: bin, CODEX_HOME: '', CODEX_SQLITE_HOME: '' };
  let age = 0;
  const session = (n, { title = 'pr-7: resume prompt session', cwd = workspace, source = 'cli', runtime } = {}) => {
    if (title !== null) fs.writeFileSync(path.join(titles, id(n)), title);
    if (runtime) {
      fs.mkdirSync(path.join(state, 'codex-runtimes'), { recursive: true });
      fs.writeFileSync(path.join(state, 'codex-runtimes', id(n)), JSON.stringify(runtime));
    }
    if (cwd === null) return;
    const dir = path.join(runtime?.CODEX_HOME || env.CODEX_HOME || path.join(home, '.codex'), 'sessions', '2026', '10', '08');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'rollout-2026-10-08T12-00-00-' + id(n) + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: id(n), cwd, source } }) + '\n');
    const when = new Date(Date.UTC(2026, 9, 8) + 60000 * ++age);
    fs.utimesSync(file, when, when);
    return file;
  };

  // Process fixtures isolate liveness checks from real user sessions.
  const processes = new Map();
  const procFs = { ...fs,
    readdirSync(file, ...args) {
      if (file === '/proc') return [...processes.keys()].map(String);
      const match = file.match(/^\/proc\/(\d+)\/fd$/);
      if (match) return Object.keys(processes.get(+match[1]).fds || {});
      return fs.readdirSync(file, ...args);
    },
    readFileSync(file, ...args) {
      const match = file.match(/^\/proc\/(\d+)\/(cmdline|stat)$/);
      if (!match) return fs.readFileSync(file, ...args);
      const proc = processes.get(+match[1]);
      if (!proc) throw new Error('Process exited');
      if (match[2] === 'cmdline') return Buffer.from(proc.args.join('\0') + '\0');
      return Buffer.from(`${match[1]} (codex) S ${proc.ppid || 1} ` + Array(18).fill('0').join(' '));
    },
    readlinkSync(file, ...args) {
      const match = file.match(/^\/proc\/(\d+)\/fd\/(\d+)$/);
      return match ? processes.get(+match[1]).fds[match[2]] : fs.readlinkSync(file, ...args);
    },
  };
  const serverStarts = [];
  let serverError = null;
  const childProcess = { ...require('node:child_process'),
    execFile(executable, args, options, callback) {
      assert.deepEqual(Array.from(args), ['app-server', 'daemon', 'start']);
      serverStarts.push({ executable, options });
      callback(serverError, '', serverError ? serverError.message : '');
    },
  };
  const vscode = {
    window: { terminals: [], createOutputChannel: () => ({ appendLine() {} }) },
    workspace: { workspaceFolders: [{ uri: { fsPath: workspace } }], getConfiguration: () => ({ get: () => '' }) },
  };
  const api = vm.runInNewContext(source + '\n({ codexSessionForPr, codexSessionPid, prepareCodexServer, agentExecutable });', {
    module: { exports: {} }, Buffer, setTimeout, clearTimeout,
    process: Object.assign(Object.create(process), { env }),
    require: (name) => name === 'vscode' ? vscode : name === 'fs' ? procFs : name === 'child_process' ? childProcess : require(name),
  });
  // The terminal sidebar's `x` key looks the session of pr-7 up.
  const lookup = async () => JSON.parse(JSON.stringify(await api.codexSessionForPr(repo, 7)));
  return { ...api, root, repo, workspace, home, codex, env, session, processes, serverStarts, lookup,
    failServer: (error) => { serverError = error; } };
}

test('the newest PR Codex session is found with its original folder, excluding other agents and projects', async (t) => {
  const f = fixture(t);
  f.session(1);
  const newest = f.session(2, { title: 'PR-7: newest interactive session', cwd: f.repo, source: 'vscode' });
  f.session(3, { title: 'pr-70: another PR' });
  f.session(4, { cwd: '/another/project' });
  f.session(5, { source: 'exec' });
  f.session(6, { source: { subagent: { thread_spawn: {} } } });
  f.session(7, { title: null });
  f.session(8, { cwd: null }); // Claude association without a Codex rollout.
  const malformed = f.session(9);
  fs.writeFileSync(malformed, 'invalid\n');
  const mismatch = f.session(10);
  fs.writeFileSync(mismatch, JSON.stringify({ type: 'session_meta', payload: { id: id(99), cwd: f.repo, source: 'cli' } }) + '\n');
  const archived = f.session(11);
  fs.renameSync(archived, path.join(f.home, '.codex', 'archived-' + path.basename(archived)));
  const found = await f.lookup();
  assert.deepEqual({ ...found, mtime: undefined }, { id: id(2), cwd: f.repo, mtime: undefined, file: newest,
    home: path.join(f.home, '.codex'), runtime: null });

  f.session(12);
  assert.equal((await f.lookup()).id, id(12));
  assert.equal((await f.lookup()).cwd, f.workspace);
});

test('desktop sessions retain their recorded executable, CODEX_HOME and SQLite store', async (t) => {
  const f = fixture(t);
  const executable = path.join(f.root, 'desktop codex');
  fs.writeFileSync(executable, '#!/bin/sh\n', { mode: 0o755 });
  const runtime = { executable, CODEX_HOME: path.join(f.root, 'desktop home'), CODEX_SQLITE_HOME: path.join(f.root, 'sqlite') };
  f.session(1);
  f.session(2, { runtime, source: 'vscode' });
  const found = await f.lookup();
  assert.equal(found.id, id(2));
  assert.equal(found.home, runtime.CODEX_HOME);
  assert.deepEqual(found.runtime, runtime);
  assert.equal(f.agentExecutable('codex', executable), executable);
  fs.unlinkSync(executable);
  assert.equal(f.agentExecutable('codex', executable), f.codex, 'an obsolete recorded binary falls back to the installed CLI');
});

test('CODEX_HOME is honored for sessions without recorded runtimes', async (t) => {
  const f = fixture(t);
  f.env.CODEX_HOME = path.join(f.root, 'custom codex');
  f.session(1);
  const found = await f.lookup();
  assert.equal(found.id, id(1));
  assert.equal(found.home, f.env.CODEX_HOME);
  assert.equal(found.runtime, null);
});

test('a Codex CLI is found by its resume arguments or its open rollout, while app servers and unrelated processes are not', async (t) => {
  const f = fixture(t);
  const file = f.session(1);
  const session = await f.codexSessionForPr(f.repo, 7);
  f.processes.set(40, { args: ['/bin/codex', 'app-server'], fds: { 5: file } });
  f.processes.set(41, { args: ['/bin/editor', file], fds: { 5: file } });
  assert.equal(f.codexSessionPid(session), null);
  f.processes.set(42, { args: ['/bin/codex'], fds: { 5: file } });
  assert.equal(f.codexSessionPid(session), 42);
  f.processes.delete(42);
  f.processes.set(43, { args: ['/bin/codex', 'resume', id(1)], fds: {} });
  assert.equal(f.codexSessionPid(session), 43);
});

test('the shared server starts with the stores of the session, and a failure is reported', async (t) => {
  const f = fixture(t);
  const env = { MINION_HQ_CODEX_PR: f.repo, CODEX_HOME: path.join(f.root, 'desktop home'), CODEX_SQLITE_HOME: null };
  f.env.CODEX_SQLITE_HOME = path.join(f.root, 'unrelated store');
  await f.prepareCodexServer(f.codex, { cwd: f.workspace, env });
  assert.equal(f.serverStarts.length, 1);
  assert.equal(f.serverStarts[0].executable, f.codex);
  assert.equal(f.serverStarts[0].options.cwd, f.workspace);
  assert.equal(f.serverStarts[0].options.env.CODEX_HOME, env.CODEX_HOME);
  assert.equal(Object.hasOwn(f.serverStarts[0].options.env, 'CODEX_SQLITE_HOME'), false);

  f.failServer(new Error('Could not connect to the local server'));
  await assert.rejects(f.prepareCodexServer(f.codex, { cwd: f.workspace, env }), /Could not connect to the local server/);
});
