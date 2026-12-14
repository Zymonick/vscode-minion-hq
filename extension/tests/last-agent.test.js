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
const load = () => vm.runInNewContext(source + '\n({ scanLastAgents, getHtml });', {
  module: { exports: {} }, Buffer, setTimeout, clearTimeout, process,
  require: (name) => (name === 'vscode' ? vscode : require(name)),
});

const CLAUDE = '11111111-1111-4111-8111-111111111111';
const CODEX = '01a2743b-f4f7-76c3-8743-9e152f0ea10c';
const line = (at) => JSON.stringify({ type: 'user', timestamp: at, message: { content: 'x' } }) + '\n';
// Kylie's rename-session appends a title line without a timestamp at each status change.
const title = JSON.stringify({ type: 'custom-title', sessionId: CLAUDE, customTitle: 'pr-7 [ready] x' }) + '\n';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'last-agent-'));
  const ci = path.join(root, 'worktrees', '.ci'), home = path.join(root, 'home');
  const transcript = path.join(home, '.claude', 'projects', '-home-azrael-kylie', CLAUDE + '.jsonl');
  const log = path.join(home, '.codex', 'sessions', '2026', '12', '14', 'rollout-2026-12-14T12-06-56-' + CODEX + '.jsonl');
  for (const dir of [path.join(ci, 'session-titles'), path.join(ci, 'codex-session-titles'), path.dirname(transcript), path.dirname(log)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(ci, 'session-titles', CLAUDE), 'pr-7: photo import evaluation\n');
  fs.writeFileSync(path.join(ci, 'session-titles', CODEX), 'pr-7: photo import evaluation\n');
  fs.writeFileSync(path.join(ci, 'codex-session-titles', CODEX), '');
  const repo = (serial) => path.join(root, 'worktrees', 'pr-' + serial);
  return { ...load(), ci, home, transcript, log, repo };
}

test('the agent with the newest timestamped line in its transcript or log worked last on the PR', () => {
  const f = fixture();
  fs.writeFileSync(f.transcript, line('2026-12-14T10:00:00Z'));
  fs.writeFileSync(f.log, line('2026-12-14T11:00:00Z'));
  // A status change after the Codex turn touches only the Claude transcript.
  fs.appendFileSync(f.transcript, title);
  const scan = () => plain(f.scanLastAgents([f.repo(7), f.repo(70)], f.ci, f.home));
  assert.deepEqual(scan(), { [f.repo(7)]: { kind: 'codex', at: Date.parse('2026-12-14T11:00:00Z') } },
    'a title line does not count, and pr-70 has no session');

  fs.appendFileSync(f.transcript, line('2026-12-14T12:00:00Z') + '{"type":"user","timestamp":"2026-12-14T13');
  assert.deepEqual(scan(), { [f.repo(7)]: { kind: 'claude', at: Date.parse('2026-12-14T12:00:00Z') } },
    'a later Claude turn wins; a partial last line waits');
});

test('the control of the other agent is grey and both tooltips name the last agent', () => {
  const f = load();
  const root = { innerHTML: '' };
  let receive;
  vm.runInNewContext(f.getHtml('N').match(/<script nonce="N">([^]*)<\/script>/)[1], {
    acquireVsCodeApi: () => ({ getState: () => ({}), setState() {}, postMessage() {} }),
    document: { getElementById: () => root, addEventListener() {} },
    window: { addEventListener: (type, handler) => { if (type === 'message') receive = handler; } },
  });
  const row = (serial, lastAgent) => ({ repoPath: '/w/pr-' + serial, name: 'pr-' + serial, branch: 'pr-' + serial,
    totals: { add: 0, del: 0 }, staged: [], unstaged: [], untracked: [], commits: [],
    pr: { serial, status: 'wip', lastAgent } });
  receive({ data: { type: 'data', repos: [row(7, { kind: 'codex', at: Date.parse('2026-12-14T15:36:00Z') }), row(8, null)] } });
  const html = root.innerHTML;
  assert.match(html, /<span class="claude other-agent" data-claude="\/w\/pr-7" title="[^"]*Codex worked last on this PR, [^"]*">✻/);
  assert.match(html, /<span class="codex" role="button" tabindex="0" data-codex="\/w\/pr-7" title="Open Codex for this PR\. Codex worked last/);
  assert.match(html, /<span class="claude" data-claude="\/w\/pr-8" title="[^"]*start one">✻/, 'a PR without a session keeps both bright');
  assert.match(html, /<span class="codex" role="button" tabindex="0" data-codex="\/w\/pr-8" title="Open Codex for this PR"/);
});
